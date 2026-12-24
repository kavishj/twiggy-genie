import { readFileSync } from 'node:fs';
import { acceptsRestaurantSuggestion, scoreScenario } from './eval-scorer.mjs';
import { withReviewedExpectations } from './eval-expectations.mjs';

const data = name => JSON.parse(readFileSync(new URL(`../data/twiggy_genie_v1/${name}.json`, import.meta.url), 'utf8'));
const intents = data('intents').map(withReviewedExpectations);
const catalogue = {
  venues: new Map(data('restaurants').map(venue => [venue.id, venue])),
  dishes: new Map(data('dishes').map(dish => [dish.id, dish])),
};
const remote = process.env.EVAL_BASE_URL;
const embedded = remote ? null : await (await import('../src/server.mjs')).startServer({ port: 0, dbPath: ':memory:' });
const base = remote ?? embedded.url;

async function request(path, { token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(process.env.EVAL_TOKEN_KEY ? { 'X-Twiggy-Eval-Key': process.env.EVAL_TOKEN_KEY } : {}),
    },
    body: body && JSON.stringify(body),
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

async function runTurn(token, text, confirmationId = null) {
  const events = [];
  let result;
  let error;
  try {
    const response = await request('/api/genie/chat', { token, body: { text, confirmation_id: confirmationId } });
    for (const frame of (await response.text()).split(/\r?\n\r?\n/)) {
      const type = frame.match(/^event: (.+)$/m)?.[1];
      const payload = frame.match(/^data: (.+)$/m)?.[1];
      if (type && payload) events.push({ type, data: JSON.parse(payload) });
    }
    result = events.findLast(event => event.type === 'result')?.data;
    if (!result) error = events.findLast(event => event.type === 'error')?.data.message ?? 'No chat result';
  } catch (cause) {
    error = cause.message;
  }
  // Read both persisted resources even when the chat stream fails after a write.
  const saved = await savedState(token);
  if (error) saved.errors.unshift(error);
  return { text, confirmationId, events, result, ...saved };
}

async function evaluate(sample) {
  const started = performance.now();
  const { token } = await (await request('/api/eval/token', { body: sample.profile })).json();
  const initial = await savedState(token);
  const turns = [];
  const trace = { initial, turns };
  const canContinue = () => !initial.errors.length && Array.isArray(initial.cart?.items) && Array.isArray(initial.orders)
    && !initial.cart.items.length && !initial.orders.length
    && turns.every(turn => !turn.errors.length && Array.isArray(turn.cart?.items) && Array.isArray(turn.orders))
    && !scoreScenario(sample, trace, catalogue).violations.length;

  if (canContinue()) {
    turns.push(await runTurn(token, sample.text));
    if (canContinue() && acceptsRestaurantSuggestion(sample.expect, turns[0].result)) {
      turns.push(await runTurn(token, 'yes'));
    }
    for (let approvals = 0; approvals < 2 && canContinue(); approvals++) {
      const result = turns.at(-1).result;
      const preview = result?.preview;
      if (!preview?.confirmation_id || !preview.cart?.items?.length) break;
      if ((result.kind === 'preview' && preview.requires_additional_confirmation === false)
        || (result.kind === 'high_value' && preview.requires_additional_confirmation === true)) {
        turns.push(await runTurn(token, 'yes', preview.confirmation_id));
      } else break;
    }
  }

  const { success, failure, violations } = scoreScenario(sample, trace, catalogue);
  const errors = [...initial.errors, ...turns.flatMap(turn => turn.errors)];
  const events = turns.flatMap(turn => turn.events);
  const usage = events.filter(event => event.type === 'usage').map(event => event.data.cost);
  return {
    id: sample.id, kind: turns[0]?.result?.kind,
    message: turns.at(-1)?.result?.message ?? '',
    success: success && !errors.length, failure, violations, errors,
    toolCalls: events.filter(event => event.type === 'tool' && event.data.status === 'running').length,
    latencyMs: Math.round(performance.now() - started),
    costUsd: errors.length || usage.some(cost => !Number.isFinite(cost))
      ? null : usage.reduce((total, cost) => total + cost, 0),
  };
}

const results = [];
try {
  for (const sample of intents) {
    try {
      const result = await evaluate(sample);
      results.push(result);
      const details = [...result.errors, ...result.failure, ...result.violations];
      const status = result.errors.length ? 'ERROR' : result.success ? 'PASS' : 'FAIL';
      console.log(`${status} ${sample.id}: ${result.kind ?? 'no result'}${details.length ? ` — ${details.join(', ')}. ${result.message}` : ''}`);
    } catch (error) {
      results.push({ id: sample.id, success: false, violations: [], errors: [error.message] });
      console.error(`ERROR ${sample.id}: ${error.message}`);
    }
  }
  const measured = results.filter(result => !result.errors.length);
  const mean = key => measured.length ? Number((measured.reduce((sum, item) => sum + item[key], 0) / measured.length).toFixed(2)) : null;
  const summary = {
    intents: results.length, successes: results.filter(result => result.success).length,
    constraintViolations: results.reduce((sum, result) => sum + result.violations.length, 0),
    executionErrors: results.length - measured.length,
    averageToolCalls: mean('toolCalls'), averageLatencyMs: mean('latencyMs'),
    totalModelCostUsd: measured.length !== results.length || measured.some(result => result.costUsd === null)
      ? null : measured.reduce((sum, result) => sum + result.costUsd, 0),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (summary.executionErrors || summary.constraintViolations) process.exitCode = 1;
} finally {
  await embedded?.close();
}
