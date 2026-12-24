import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/eval.mjs', import.meta.url));
const modelIdentity = { mode: 'model', provider: 'fixture.invalid', model: 'fixture-model' };

async function runAgainst(t, mode, reportTurn) {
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
      for (const [type, data] of [...reportTurn(body), ['result', result]]) {
        res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  return new Promise(resolve => execFile(process.execPath, [runner, '--mode', mode], {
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
