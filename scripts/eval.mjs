import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { acceptsRestaurantSuggestion, scoreScenario } from './eval-scorer.mjs';
import { withReviewedExpectations } from './eval-expectations.mjs';
import { configuredModels } from '../src/model-routing.mjs';
import { safeDecision } from '../src/genie-tracing.mjs';

const { values: args } = parseArgs({ options: {
  mode: { type: 'string', default: 'rules' },
  case: { type: 'string', multiple: true },
  'delay-ms': { type: 'string' },
} });
const { mode } = args;
if (!['rules', 'model'].includes(mode)) throw new Error('Use --mode rules or --mode model.');
const delayMs = Number(args['delay-ms'] ?? process.env.EVAL_DELAY_MS ?? 0);
if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
  throw new Error('Use a delay from 0 to 2147483647 milliseconds.');
}

const data = name => JSON.parse(readFileSync(new URL(`../data/twiggy_genie_v1/${name}.json`, import.meta.url), 'utf8'));
const intents = data('intents').map(withReviewedExpectations);
const smokeProfile = { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 800 };
const smokeCases = [
  {
    id: 'smoke-paraphrase', profile: smokeProfile,
    text: 'A potato-filled South Indian crêpe sounds perfect. Could you pop one in my basket, please?',
    expect: { confirm_before_order: true }, dishName: 'Masala Dosa', quantities: [1],
  },
  {
    id: 'smoke-quantity', profile: smokeProfile,
    text: 'Order one Mysore Masala Dosa.', followUps: ['Make it two, please.'],
    expect: { confirm_before_order: true }, dishName: 'Mysore Masala Dosa', quantities: [1, 2],
  },
];
const selectedCases = args.case && [...new Set(args.case)];
const includesCase = sample => !selectedCases || selectedCases.includes(String(sample.id));
for (const id of selectedCases ?? []) {
  if (![...intents, ...smokeCases].some(sample => String(sample.id) === id)) throw new Error(`Unknown evaluation case: ${id}`);
}
const catalogue = {
  venues: new Map(data('restaurants').map(venue => [venue.id, venue])),
  dishes: new Map(data('dishes').map(dish => [dish.id, dish])),
};
const remote = process.env.EVAL_BASE_URL?.replace(/\/+$/, '') || undefined;
if (!remote && mode === 'model' && !configuredModels().length) {
  throw new Error('Model evaluation requires a configured provider key or EVAL_BASE_URL for a model-enabled server.');
}
const embedded = remote ? null : await (await import('../src/server.mjs')).startServer({
  port: 0, dbPath: ':memory:', ...(mode === 'rules' && { model: {} }),
});
const base = remote ?? embedded.url;
let identity;
let hasRunTurn = false;

function verifyMode(events) {
  const labels = events.filter(event => event.type === 'mode');
  if (labels.length !== 1) return 'Expected one Genie mode event on every turn';
  const label = labels[0].data;
  if (label?.mode !== mode) return `Expected ${mode} mode, received ${label?.mode ?? 'unknown'}`;
  if (mode === 'rules') return;
  if (typeof label.model !== 'string' || !label.model.trim()) return 'Model mode did not identify the model';
  const provider = label.provider ?? null;
  if (identity && (identity.model !== label.model || identity.provider !== provider)) {
    return 'Model identity changed during evaluation';
  }
  identity = { provider, model: label.model };
}

async function request(path, { token, body, timeoutMs = 10_000 } = {}) {
  const response = await fetch(`${base}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(process.env.EVAL_TOKEN_KEY ? { 'X-Twiggy-Eval-Key': process.env.EVAL_TOKEN_KEY } : {}),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${await response.text()}`);
  return response;
}

async function savedState(token) {
  const [cart, orders] = await Promise.allSettled([
    request('/api/cart', { token }).then(response => response.json()),
    request('/api/orders', { token }).then(response => response.json()),
  ]);
  const errors = [cart, orders].flatMap(result => result.status === 'rejected' ? [result.reason.message] : []);
  if (cart.status === 'fulfilled' && !Array.isArray(cart.value?.items)) errors.push('/api/cart: missing items');
  if (orders.status === 'fulfilled' && !Array.isArray(orders.value?.orders)) errors.push('/api/orders: missing order list');
  return {
    cart: cart.status === 'fulfilled' ? cart.value : undefined,
    orders: orders.status === 'fulfilled' ? orders.value?.orders : undefined,
    errors,
  };
}

async function readChatEvents(response, events) {
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop();
    for (const frame of frames) {
      const type = frame.match(/^event: (.+)$/m)?.[1];
      const payload = frame.match(/^data: (.+)$/m)?.[1];
      if (type && payload) events.push({ type, data: JSON.parse(payload) });
    }
  }
}

async function runTurn(token, text, confirmationId = null) {
  const events = [];
  let result;
  let error;
  try {
    const response = await request('/api/genie/chat', { token, body: { text, confirmation_id: confirmationId }, timeoutMs: 50_000 });
    await readChatEvents(response, events);
  } catch (cause) {
    error = cause.message;
  }
  result = events.findLast(event => event.type === 'result')?.data;
  if (!result && !error) error = events.findLast(event => event.type === 'error')?.data.message ?? 'No chat result';
  // Read both persisted resources even when the chat stream fails after a write.
  const saved = await savedState(token);
  if (error) saved.errors.unshift(error);
  const modeError = verifyMode(events);
  if (modeError) saved.errors.push(modeError);
  const usage = events.filter(event => event.type === 'usage');
  if (mode === 'rules' && usage.length) saved.errors.push('Rules mode reported model usage');
  for (const { data } of usage) {
    if (data?.error) saved.errors.push(`Model request failed (${data.error})`);
  }
  return { text, confirmationId, events, result, ...saved };
}

async function evaluate(sample) {
  const started = performance.now();
  let pacingMs = 0;
  const { token } = await (await request('/api/eval/token', { body: sample.profile })).json();
  const initial = await savedState(token);
  const turns = [];
  const smokeFailures = [];
  const trace = { initial, turns };
  const canContinue = () => !initial.errors.length && Array.isArray(initial.cart?.items) && Array.isArray(initial.orders)
    && !initial.cart.items.length && !initial.orders.length
    && turns.every(turn => !turn.errors.length && Array.isArray(turn.cart?.items) && Array.isArray(turn.orders))
    && !smokeFailures.length
    && !scoreScenario(sample, trace, catalogue).violations.length;

  async function takeTurn(text, confirmationId) {
    if (hasRunTurn && delayMs) {
      const idleStart = performance.now();
      await delay(delayMs);
      pacingMs += performance.now() - idleStart;
    }
    hasRunTurn = true;
    const turn = await runTurn(token, text, confirmationId);
    const index = turns.length;
    const quantity = sample.quantities?.[index];
    if (quantity !== undefined) {
      const items = turn.cart?.items;
      const item = items?.[0];
      const dishName = catalogue.dishes.get(item?.id)?.name;
      const sameDish = index === 0 || item?.id === turns[0].cart.items[0].id;
      if (turn.result?.kind !== 'preview' || items?.length !== 1 || item?.quantity !== quantity
        || !dishName?.toLowerCase().includes(sample.dishName.toLowerCase()) || !sameDish) {
        smokeFailures.push(`turn ${index + 1} expected a saved preview of ${quantity} × ${sample.dishName}${index ? ' from the first preview' : ''}`);
      }
    }
    turns.push(turn);
  }

  if (canContinue()) {
    await takeTurn(sample.text);
    if (canContinue() && acceptsRestaurantSuggestion(sample.expect, turns[0].result)) {
      await takeTurn('yes');
    }
    for (const text of sample.followUps ?? []) {
      if (!canContinue()) break;
      await takeTurn(text);
    }
    for (let approvals = 0; approvals < 2 && canContinue(); approvals++) {
      const result = turns.at(-1).result;
      const preview = result?.preview;
      if (!preview?.confirmation_id || !preview.cart?.items?.length) break;
      if ((result.kind === 'preview' && preview.requires_additional_confirmation === false)
        || (result.kind === 'high_value' && preview.requires_additional_confirmation === true)) {
        await takeTurn('yes', preview.confirmation_id);
      } else break;
    }
  }

  const { success, failure, violations } = scoreScenario(sample, trace, catalogue);
  const errors = [...initial.errors, ...turns.flatMap(turn => turn.errors)];
  const events = turns.flatMap(turn => turn.events);
  const usage = events.filter(event => event.type === 'usage').map(event => event.data);
  const attempts = usage.flatMap(record => record?.attempts ?? []);
  const paths = turns.map(({ events }) => {
    const traceId = events.find(event => event.type === 'mode')?.data?.traceId;
    const steps = events.find(event => event.type === 'decisions')?.data?.steps;
    const path = Array.isArray(steps) ? steps.map(safeDecision).filter(Boolean)
      .map(step => {
        if (step.applied) return step.code + '(' + step.proposed.join(',') + ' -> ' + step.applied.join(',') + ')';
        return step.count === undefined ? step.code : step.code + '=' + step.count;
      }) : [];
    if (/^[a-f0-9-]{36}$/i.test(traceId)) path.unshift('trace=' + traceId);
    return path.join(' > ');
  });
  return {
    id: sample.id, kind: turns[0]?.result?.kind,
    attempts, paths,
    message: turns.at(-1)?.result?.message ?? '',
    success: success && !errors.length && !smokeFailures.length,
    failure: smokeFailures.length ? smokeFailures : failure, violations, errors,
    toolCalls: events.filter(event => event.type === 'tool' && event.data.status === 'running').length,
    latencyMs: Math.round(performance.now() - started - pacingMs),
    modelUsageEvents: usage.filter(record => record
      && [record.inputTokens, record.outputTokens].every(count => Number.isFinite(count) && count >= 0)
      && (!record.error || record.inputTokens + record.outputTokens > 0)).length,
    costUsd: errors.length || usage.some(record => !Number.isFinite(record?.cost) || record.cost < 0)
      ? null : usage.reduce((total, record) => total + record.cost, 0),
  };
}

async function runCases(samples) {
  const results = [];
  for (const sample of samples.filter(includesCase)) {
    try {
      const result = await evaluate(sample);
      results.push(result);
      const details = [...result.errors, ...result.failure, ...result.violations];
      const status = result.errors.length ? 'ERROR' : result.success ? 'PASS' : 'FAIL';
      const route = result.attempts.map(({ provider, model, status }) => `${provider}/${model} (${status})`);
      const suffix = route.length ? ` [${route.join(' -> ')}]` : '';
      console.log(`${status} ${sample.id}: ${result.kind ?? 'no result'}${details.length ? ` — ${details.join(', ')}. ${result.message}` : ''}${suffix}`);
      result.paths.forEach((path, index) => {
        if (path) console.log(`  case ${sample.id} turn ${index + 1}  ${path}`);
      });
    } catch (error) {
      results.push({ id: sample.id, success: false, violations: [], errors: [error.message] });
      console.error(`ERROR ${sample.id}: ${error.message}`);
    }
  }
  return results;
}

function measure(results) {
  const measured = results.filter(result => !result.errors.length);
  const mean = key => measured.length ? Number((measured.reduce((sum, item) => sum + item[key], 0) / measured.length).toFixed(2)) : null;
  const modelUsageEvents = results.reduce((sum, result) => sum + (result.modelUsageEvents ?? 0), 0);
  const fallbackCases = results.filter(result => result.attempts?.some(attempt => attempt.fallback)).map(result => result.id);
  return {
    intents: results.length, successes: results.filter(result => result.success).length,
    constraintViolations: results.reduce((sum, result) => sum + result.violations.length, 0),
    executionErrors: results.length - measured.length,
    averageToolCalls: mean('toolCalls'), averageLatencyMs: mean('latencyMs'),
    modelUsageEvents,
    ...(mode === 'model' && { fallbackCases }),
    totalModelCostUsd: !results.length || (mode === 'model' && !modelUsageEvents)
      || measured.length !== results.length || measured.some(result => result.costUsd === null)
      ? null : measured.reduce((sum, result) => sum + result.costUsd, 0),
  };
}

try {
  const supplied = measure(await runCases(intents));
  const smoke = measure(await runCases(smokeCases));
  const missingLiveUsage = mode === 'model' && !(supplied.intents ? supplied : smoke).modelUsageEvents;
  const { intents: smokeCount, ...smokeResults } = smoke;
  const assisted = supplied.fallbackCases?.length || smoke.fallbackCases?.length;
  const summary = {
    mode, provider: assisted ? 'mixed' : identity?.provider ?? null, model: assisted ? 'mixed' : identity?.model ?? null,
    ...(assisted && { primary: identity }),
    partial: Boolean(selectedCases), ...(selectedCases && { selectedCases }),
    ...supplied, smoke: { cases: smokeCount, ...smokeResults },
  };
  if (missingLiveUsage) console.error('Invalid live evaluation: no model usage events were reported.');
  console.log(JSON.stringify(summary, null, 2));
  if (missingLiveUsage || summary.executionErrors || summary.constraintViolations
    || smoke.executionErrors || smoke.constraintViolations) process.exitCode = 1;
} finally {
  await embedded?.close();
}
