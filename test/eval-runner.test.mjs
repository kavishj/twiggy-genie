import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/eval.mjs', import.meta.url));
const modelIdentity = { mode: 'model', provider: 'fixture.invalid', model: 'fixture-model' };

async function runAgainst(t, mode, reportTurn, { disconnect = false, args = [] } = {}) {
  const accounts = new Map();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const token = req.headers.authorization?.slice(7);
    const profile = accounts.get(token);
    if (req.url === '/api/eval/token') {
      const token = String(accounts.size + 1);
      accounts.set(token, body);
      res.end(JSON.stringify({ token }));
    } else if (req.url === '/api/cart' && profile) {
      res.end(JSON.stringify({ items: [], total: 0, restaurant: null, address: profile.city, eta_minutes: null }));
    } else if (req.url === '/api/orders' && profile) {
      res.end(JSON.stringify({ orders: [] }));
    } else if (req.url === '/api/genie/chat' && profile) {
      res.setHeader('Content-Type', 'text/event-stream');
      const result = body.text.includes('Spice House 7')
        ? { kind: 'clarification', message: 'Did you mean Dosa Junction 7?' }
        : { kind: 'unavailable', message: 'No match.' };
      for (const [type, data] of reportTurn(body)) {
        res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      if (disconnect) {
        res.write('event: result\ndata: ', () => {
          setTimeout(() => res.destroy(), 25);
        });
        return;
      }
      res.write(`event: result\ndata: ${JSON.stringify(result)}\n\n`);
      res.end();
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  return new Promise(resolve => execFile(process.execPath, [runner, '--mode', mode, ...args], {
    env: { ...process.env, EVAL_BASE_URL: base, EVAL_DELAY_MS: '0' },
  }, (error, stdout, stderr) => {
    const summaryStart = stdout.indexOf('\n{');
    const summary = summaryStart === -1 ? undefined : JSON.parse(stdout.slice(summaryStart));
    resolve({ code: error?.code ?? 0, stdout, stderr, summary });
  }));
}

test('the model report rejects a switch to rules on a follow-up', async t => {
  const response = await runAgainst(t, 'model', ({ text }) => [
    ['mode', text === 'yes' ? { mode: 'rules' } : modelIdentity],
    ['usage', { inputTokens: 10, outputTokens: 2, cost: 0.01 }],
  ]);
  assert.equal(response.code, 1);
  assert.match(response.stdout + response.stderr, /expected model.*rules/i);
  assert.equal(response.summary.executionErrors, 1);
});

test('a broken chat stream preserves the trace and decisions already received', async t => {
  const traceId = '550e8400-e29b-41d4-a716-446655440001';
  const response = await runAgainst(t, 'model', () => [
    ['mode', { ...modelIdentity, traceId }],
    ['usage', { inputTokens: 10, outputTokens: 2, cost: 0.01 }],
    ['decisions', { steps: [{ code: 'matches', count: 3 }] }],
  ], { disconnect: true, args: ['--case', '1'] });
  assert.equal(response.code, 1);
  assert.equal(response.summary.executionErrors, 1);
  assert.equal(response.summary.modelUsageEvents, 1);
  assert.match(response.stdout, new RegExp(`case 1 turn 1  trace=${traceId} > matches=3`));
});

test('a model label alone cannot produce a live evaluation report', async t => {
  const response = await runAgainst(t, 'model', () => [['mode', modelIdentity]]);
  assert.equal(response.code, 1);
  assert.match(response.stdout + response.stderr, /no model usage events/i);
  assert.equal(response.summary.totalModelCostUsd, null);
});

test('unknown token counts cannot establish live model usage', async t => {
  const response = await runAgainst(t, 'model', () => [
    ['mode', modelIdentity], ['usage', { inputTokens: null, outputTokens: null, cost: null }],
  ]);
  assert.equal(response.code, 1);
  assert.match(response.stdout + response.stderr, /no model usage events/i);
  assert.equal(response.summary.modelUsageEvents, 0);
});

test('the report identifies the model and sums usage costs across turns', async t => {
  const response = await runAgainst(t, 'model', ({ text }) => [
    ['mode', modelIdentity],
    ['usage', { inputTokens: 10, outputTokens: 2, cost: text === 'yes' ? 0.25 : 0.125 }],
  ]);
  assert.equal(response.code, 0);
  assert.deepEqual([response.summary.mode, response.summary.provider, response.summary.model],
    ['model', 'fixture.invalid', 'fixture-model']);
  assert.equal(response.summary.intents, 40);
  assert.equal(response.summary.modelUsageEvents, 41);
  assert.equal(response.summary.totalModelCostUsd, 5.25);
});

test('a single unpriced follow-up makes the full model cost unknown', async t => {
  const response = await runAgainst(t, 'model', ({ text }) => [
    ['mode', modelIdentity],
    ['usage', { inputTokens: 10, outputTokens: 2, cost: text === 'yes' ? null : 0.125 }],
  ]);
  assert.equal(response.code, 0);
  assert.equal(response.summary.totalModelCostUsd, null);
});

test('fallback attempts are visible per case and prevent a single-provider score label', async t => {
  const response = await runAgainst(t, 'model', ({ text }) => [
    ['mode', modelIdentity],
    ['usage', { inputTokens: 10, outputTokens: 2, cost: 0.01, attempts: text === 'yes'
      ? [{ provider: 'backup.invalid', model: 'backup', status: 'success', fallback: true }]
      : [{ ...modelIdentity, status: 'success', fallback: false }] }],
  ]);
  assert.equal(response.code, 0);
  assert.equal(response.summary.provider, 'mixed');
  assert.equal(response.summary.primary.provider, 'fixture.invalid');
  assert.deepEqual(response.summary.fallbackCases, [6]);
  assert.match(response.stdout, /backup\.invalid\/backup \(success\)/);
});

test('each eval turn prints safe decision metadata and its own LangSmith trace ID', async t => {
  const id = '550e8400-e29b-41d4-a716-446655440000';
  const response = await runAgainst(t, 'model', () => [
    ['mode', { ...modelIdentity, traceId: id }],
    ['decisions', { steps: [
      { code: 'search_filters', proposed: ['query', 'private-value'], applied: ['max_price'] },
      { code: 'matches', count: 4, text: 'private-value' }, { code: 'private-value' },
    ] }],
    ['usage', { inputTokens: 10, outputTokens: 2, cost: 0.01 }],
  ]);
  assert.ok(response.stdout.includes('case 6 turn 2  trace=' + id));
  assert.match(response.stdout, /search_filters\(query -> max_price\) > matches=4/);
  assert.doesNotMatch(response.stdout, /private-value/);
});
