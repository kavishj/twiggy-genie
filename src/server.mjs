import express from 'express';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { OAuth2Client } from 'google-auth-library';
import { CommerceError, createCommerce } from './commerce.mjs';
import { cities, diets, menuQuery, normalizeIdentifiers, profileSchema, toolContracts } from './contracts.mjs';
import { runGenie } from './genie.mjs';
import { createGenieTracer, safeDecision } from './genie-tracing.mjs';
import { mealSuggestions } from './meal-suggestions.mjs';
import { connectTwiggy, handleMcp } from './mcp.mjs';
import { configuredModels, createProviderRouter, modelIdentity } from './model-routing.mjs';
import { rememberModelExchange } from './model-context.mjs';
import { openStore } from './store.mjs';

const credentials = z.object({ email: z.email().max(254), password: z.string().min(10).max(128) });
const signup = credentials.extend({ profile: profileSchema });
const chat = z.object({
  text: z.string().trim().min(1).max(2000),
  confirmation_id: z.string().uuid().nullable().optional(),
});
const assetPath = fileURLToPath(new URL('../public/', import.meta.url));

function rateLimit(max, interval) {
  const counts = new Map();
  let sweepAt = 0;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= sweepAt) {
      for (const [key, entry] of counts) if (entry.reset <= now) counts.delete(key);
      sweepAt = now + interval;
    }
    let entry = counts.get(req.ip);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + interval };
      counts.set(req.ip, entry);
    }
    if (++entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.reset - now) / 1000)));
      return next(new CommerceError('RATE_LIMIT', 'Too many requests. Try again shortly.', 429));
    }
    next();
  };
}

function sendEvent(res, event, data) {
  if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function openEvents(res) {
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
}

export async function startServer({
  port = Number(process.env.PORT ?? '3000'), host = process.env.HOST ?? '127.0.0.1',
  dbPath = process.env.TWIGGY_DB ?? '.local/twiggy.sqlite',
  evalEnabled = process.env.EVAL_TOKEN_ENABLED !== 'false',
  evalKey = process.env.EVAL_TOKEN_KEY,
  originAllowlist = (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean),
  model,
  models = model === undefined ? configuredModels() : model.key ? [model] : [],
  requestModel,
  mcpFetch,
  tracer = createGenieTracer({ models: models.map(item => item.model) }),
  clock,
} = {}) {
  const store = openStore(dbPath);
  const commerce = createCommerce(store, clock);
  const app = express();
  const busy = new Set();
  const mode = models.length ? 'model' : 'rules';
  const startInference = createProviderRouter(models, requestModel);
  const metadata = models.length ? { mode, ...modelIdentity(models[0]) } : { mode };
  let baseURL;
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY_HOPS) app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; style-src 'self' https://accounts.google.com/gsi/style; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    if (req.path.startsWith('/api') || req.path === '/mcp') res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '32kb' }));
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (_req, res) => res.json({ cities, diets, googleClientId: process.env.GOOGLE_CLIENT_ID || null }));

  const accountLimit = rateLimit(30, 60_000);
  app.post('/api/auth/google', accountLimit, async (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) throw new CommerceError('GOOGLE_NOT_CONFIGURED', 'Google sign-in is not configured.', 503);
    const { credential } = z.object({ credential: z.string().min(1).max(10000) }).parse(req.body);
    let payload;
    try {
      payload = (await new OAuth2Client(clientId).verifyIdToken({ idToken: credential, audience: clientId })).getPayload();
    } catch {
      throw new CommerceError('INVALID_LOGIN', 'Google sign-in could not be verified.', 401);
    }
    if (!payload?.sub) throw new CommerceError('INVALID_LOGIN', 'Google sign-in could not be verified.', 401);
    const isNew = !store.googleUser(payload.sub);
    const user = store.createGoogleUser(payload.sub);
    res.json({ profile: user.profile, token: store.createSession(user.id), isNew });
  });
  app.post('/api/auth/signup', accountLimit, async (req, res) => {
    const input = signup.parse(req.body);
    const user = await store.createUser(input.profile, input.email.toLowerCase(), input.password);
    if (!user) throw new CommerceError('ACCOUNT_EXISTS', 'An account already uses that email.', 409);
    res.status(201).json({ profile: user.profile, token: store.createSession(user.id) });
  });
  app.post('/api/auth/login', accountLimit, async (req, res) => {
    const input = credentials.parse(req.body);
    const user = await store.authenticate(input.email.toLowerCase(), input.password);
    if (!user) throw new CommerceError('INVALID_LOGIN', 'Email or password is incorrect.', 401);
    res.json({ profile: user.profile, token: store.createSession(user.id) });
  });
  if (evalEnabled) {
    app.post('/api/eval/token', rateLimit(100, 60_000), async (req, res) => {
      if (evalKey && req.get('X-Twiggy-Eval-Key') !== evalKey) {
        throw new CommerceError('UNAUTHORIZED', 'An evaluation key is required.', 401);
      }
      const user = await store.createUser(req.body);
      res.status(201).json({ token: store.createSession(user.id, 3_600_000) });
    });
  }
  function authenticate(req, res, next) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('Authorization') ?? '')?.[1];
    const user = token && store.session(token);
    if (!user) {
      res.set('WWW-Authenticate', 'Bearer');
      return next(new CommerceError('UNAUTHORIZED', 'Provide a valid Twiggy bearer token.', 401));
    }
    req.user = user;
    req.token = token;
    next();
  }
  app.post('/api/auth/logout', authenticate, (req, res) => {
    store.revoke(req.token);
    res.sendStatus(204);
  });
  app.get('/api/profile', authenticate, (req, res) => res.json(req.user.profile));
  app.put('/api/profile', authenticate, (req, res) => res.json(commerce.updateProfile(req.user, req.body)));
  app.get('/api/genie/meal-suggestions', authenticate, (req, res) => {
    res.json(mealSuggestions({
      user: req.user, state: store.conversation(req.token) ?? {}, tools: commerce.tools,
      now: clock?.now?.() ?? Date.now(),
    }));
  });

  const apiRoutes = [
    ['post', '/api/restaurants/search', 'search_restaurants'],
    ['get', '/api/restaurants/:restaurant_id/menu', 'get_menu'],
    ['get', '/api/cart', 'view_cart'],
    ['post', '/api/cart/items', 'add_to_cart'],
    ['post', '/api/orders/preview', 'preview_order'],
    ['post', '/api/orders', 'place_order'],
    ['get', '/api/orders/:order_id', 'track_order'],
    ['post', '/api/orders/:order_id/cancel', 'cancel_order'],
  ];
  for (const [method, path, tool] of apiRoutes) {
    app[method](path, authenticate, (req, res) => {
      const args = tool === 'get_menu' ? menuQuery.parse(req.query) : normalizeIdentifiers(req.body);
      const input = toolContracts[tool].input.parse({ ...args, ...req.params });
      res.status(tool === 'place_order' ? 201 : 200).json(commerce.tools[tool](req.user, input));
    });
  }
  app.get('/api/orders', authenticate, (req, res) => res.json({ orders: commerce.listOrders(req.user) }));
  app.get('/api/orders/:order_id/events', authenticate, (req, res) => {
    let last = commerce.tools.track_order(req.user, req.params);
    openEvents(res);
    sendEvent(res, 'order', last);
    if (['DELIVERED', 'CANCELLED'].includes(last.status)) return res.end();
    const timer = setInterval(() => {
      const user = store.session(req.token);
      if (!user) return res.end();
      const current = commerce.tools.track_order(user, req.params);
      if (current.status !== last.status) sendEvent(res, 'order', current);
      if (['DELIVERED', 'CANCELLED'].includes(current.status)) res.end();
      last = current;
    }, 1000);
    res.on('close', () => clearInterval(timer));
  });

  app.all('/mcp', (req, res, next) => {
    const origin = req.get('Origin');
    if (origin && !originAllowlist.includes(origin) && origin !== baseURL) {
      return next(new CommerceError('UNTRUSTED_ORIGIN', 'This Origin is not allowed for MCP.', 403));
    }
    if (origin) res.set({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
    if (req.method === 'OPTIONS') {
      res.set({
        'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id',
      });
      return res.sendStatus(204);
    }
    next();
  }, authenticate, (req, res) => handleMcp(req, res, commerce, store));

  app.post('/api/genie/chat', authenticate, async (req, res) => {
    const { text, confirmation_id: confirmationId } = chat.parse(req.body);
    const id = req.user.id;
    if (busy.has(id)) throw new CommerceError('CHAT_BUSY', 'Wait for Genie to finish responding.', 409);
    busy.add(id);
    openEvents(res);
    const state = store.conversation(req.token) ?? {};
    const turn = tracer?.startTurn({ mode });
    const steps = [];
    sendEvent(res, 'mode', { ...metadata, traceId: turn?.traceId });
    const inference = startInference(turn);
    const disconnected = new AbortController();
    res.on('close', () => disconnected.abort());
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(35_000)]);
    let client;
    let status = 'success';
    try {
      client = await connectTwiggy(`${baseURL}/mcp`, req.token, { fetch: mcpFetch, signal });
      const emit = (event, data) => {
        if (event === 'decision') {
          const step = safeDecision(data);
          if (step) steps.push(step);
          return;
        }
        if (event === 'usage' && data.error) status = 'error';
        sendEvent(res, event, data);
      };
      const call = async (name, args, { verify = false } = {}) => {
        if (['add_to_cart', 'cancel_order', 'preview_order', 'place_order'].includes(name)) inference?.lock();
        const requestSignal = verify ? AbortSignal.timeout(3000) : signal;
        requestSignal.throwIfAborted();
        const traceId = crypto.randomUUID();
        const start = performance.now();
        const span = turn?.startSpan({ type: 'tool', name });
        emit('tool', { id: traceId, name, status: 'running' });
        try {
          const result = await client.call(name, args, { timeout: 6000, signal: requestSignal });
          emit('decision', { code: 'called_' + name });
          span?.finish({ status: 'success' });
          emit('tool', { id: traceId, name, status: 'done', ms: Math.round(performance.now() - start) });
          if (name === 'add_to_cart' || name === 'view_cart') emit('cart', result);
          return result;
        } catch (error) {
          emit('decision', { code: 'failed_' + name });
          span?.finish({ status: 'error' });
          const message = error instanceof CommerceError ? error.message : 'Twiggy could not complete that tool call.';
          emit('tool', { id: traceId, name, status: 'error', message });
          throw error;
        }
      };
      const { streamed, ...result } = await runGenie({
        text, confirmationId, user: req.user, state, call, emit, inference, signal,
      });
      if (mode === 'model') rememberModelExchange(state, req.user.profile, text, result);
      store.saveConversation(req.token, state);
      emit('decision', { code: 'result_' + result.kind });
      if (!streamed) emit('text', { text: result.message });
      emit('result', { ...result, mode });
    } catch {
      status = 'error';
      console.error('Genie chat failure');
      sendEvent(res, 'error', { message: 'Genie could not reach Twiggy. Try again shortly.' });
    } finally {
      sendEvent(res, 'decisions', { steps });
      turn?.finish({ status, steps });
      await client?.close().catch(console.error);
      busy.delete(id);
      res.end();
    }
  });
  app.use(express.static(assetPath));
  app.use((_req, _res, next) => next(new CommerceError('NOT_FOUND', 'This page does not exist.', 404)));
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return res.end();
    if (error instanceof z.ZodError) {
      return res.status(400).json({ code: 'INVALID_INPUT', message: error.issues.map(issue =>
        [issue.path.join('.'), issue.message].filter(Boolean).join(' ')).join('. ') });
    }
    if (error instanceof CommerceError) return res.status(error.status).json({ code: error.code, message: error.message });
    if (error.status === 400 || error.status === 413) {
      return res.status(error.status).json({ code: 'INVALID_BODY', message: 'Send a valid JSON body within 32 KB.' });
    }
    console.error(error);
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Twiggy could not complete that request.' });
  });

  const server = app.listen(port, host);
  try { await once(server, 'listening'); } catch (error) { store.close(); throw error; }
  const internalHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? `[${host}]` : host;
  baseURL = `http://${internalHost}:${server.address().port}`;
  return {
    url: baseURL,
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
      store.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startServer();
  console.log(`Twiggy Genie listening at ${server.url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void server.close());
}
