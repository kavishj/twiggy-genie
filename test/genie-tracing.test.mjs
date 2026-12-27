import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createGenieTracer } from '../src/genie-tracing.mjs';

async function startCollector(t) {
  const received = Promise.withResolvers();
  const collector = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.resolve({
      method: request.method,
      path: request.url,
      key: request.headers['x-api-key'],
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    response.writeHead(202).end();
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  t.after(() => new Promise(resolve => collector.close(resolve)));
  return {
    endpoint: `http://127.0.0.1:${collector.address().port}`,
    received: received.promise,
  };
}

test('an enabled tracer records a completed Genie turn in the configured project', { timeout: 3000 }, async t => {
  const collector = await startCollector(t);
  const tracer = createGenieTracer({
    enabled: true, apiKey: 'test-collector-key', endpoint: collector.endpoint, project: 'genie-test',
  });

  const turn = tracer.startTurn({ mode: 'rules' });
  assert.equal(turn.finish({ status: 'success' }), undefined);

  const request = await collector.received;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/runs/batch');
  assert.equal(request.key, 'test-collector-key');
  const { post } = request.body;
  assert.equal(post.length, 1);
  const [root] = post;
  assert.equal(root.name, 'Genie turn');
  assert.equal(root.run_type, 'chain');
  assert.equal(root.session_name, 'genie-test');
  assert.equal(root.trace_id, root.id);
  assert.ok(root.dotted_order.endsWith(root.id));
  assert.equal(root.status, 'success');
  assert.equal(root.extra.metadata.mode, 'rules');
  assert.ok(Date.parse(root.end_time) >= Date.parse(root.start_time));
});

test('the collector receives only allowlisted metadata in model and MCP child spans', { timeout: 3000 }, async t => {
  const collector = await startCollector(t);
  const tracer = createGenieTracer({
    enabled: true, apiKey: 'test-collector-key', endpoint: collector.endpoint, model: 'demo/approved-model:free',
  });
  const privateText = 'TRACE-CANARY';
  const turn = tracer.startTurn({ mode: 'model', input: privateText, profile: privateText });
  const modelSpan = turn.startSpan({ type: 'llm', name: 'demo/approved-model:free', input: privateText });
  modelSpan.finish({
    status: 'success',
    output: privateText,
    usage: { inputTokens: 18, outputTokens: 9, totalTokens: 27, cost: 0.00012, prompt: privateText },
  });
  const toolSpan = turn.startSpan({
    type: 'tool', name: 'preview_order', args: { confirmation_id: privateText, address: privateText },
  });
  toolSpan.finish({ status: privateText, error: new Error(privateText), result: privateText });
  turn.startSpan({ type: 'tool', name: privateText }).finish({ status: 'success' });
  turn.finish({ status: 'success', output: privateText, token: privateText,
    steps: [{ code: privateText }, { code: 'matches', count: 3, message: privateText },
      { code: 'search_filters', proposed: [privateText, 'dish_query'], applied: ['max_total', privateText] }],
  });

  const { body } = await collector.received;
  assert.equal(body.post.length, 3);
  const [root, llm, tool] = body.post;
  assert.deepEqual(root.outputs.decisions, [
    { code: 'matches', count: 3 },
    { code: 'search_filters', proposed: ['dish_query'], applied: ['max_total'] },
  ]);
  assert.equal(root.extra.metadata.mode, 'model');
  for (const child of [llm, tool]) {
    assert.equal(child.parent_run_id, root.id);
    assert.equal(child.trace_id, root.id);
    assert.ok(child.dotted_order.startsWith(`${root.dotted_order}.`));
    assert.ok(child.dotted_order.endsWith(child.id));
    assert.ok(Date.parse(child.end_time) >= Date.parse(child.start_time));
  }
  assert.ok(llm.dotted_order < tool.dotted_order);
  assert.equal(llm.name, 'demo/approved-model:free');
  assert.equal(llm.run_type, 'llm');
  assert.equal(llm.extra.metadata.ls_model_name, llm.name);
  assert.deepEqual(llm.outputs, {
    usage_metadata: { input_tokens: 18, output_tokens: 9, total_tokens: 27, total_cost: 0.00012 },
  });
  assert.equal(tool.name, 'preview_order');
  assert.equal(tool.run_type, 'tool');
  assert.equal(tool.status, 'error');
  assert.equal(tool.error, 'error');
  assert.deepEqual(tool.inputs, {});
  assert.deepEqual(tool.outputs, {});
  assert.equal(JSON.stringify(body).includes(privateText), false);
});

test('tracing requires explicit opt-in and an ingestion key', async () => {
  for (const config of [
    { enabled: false, apiKey: 'test-collector-key' },
    { enabled: 'false', apiKey: 'test-collector-key' },
    { enabled: true, apiKey: '' },
  ]) {
    let deliveries = 0;
    const tracer = createGenieTracer({ ...config, fetch: async () => { deliveries++; } });
    const turn = tracer.startTurn({ mode: 'rules' });
    turn.startSpan({ type: 'tool', name: 'view_cart' }).finish({ status: 'success' });
    turn.finish({ status: 'success' });
    await setImmediate();
    assert.equal(deliveries, 0);
  }
});

test('a transport failure stays outside the synchronous turn finish', async () => {
  const started = Promise.withResolvers();
  const delivery = Promise.withResolvers();
  let deliveries = 0;
  const tracer = createGenieTracer({
    enabled: true, apiKey: 'test-collector-key',
    fetch: () => {
      deliveries++;
      started.resolve();
      return delivery.promise;
    },
  });

  const turn = tracer.startTurn({ mode: 'rules' });
  turn.finish({ status: 'success' });
  turn.finish({ status: 'success' });
  assert.equal(deliveries, 0);
  await started.promise;
  assert.equal(deliveries, 1);
  delivery.reject(new Error('Synthetic collector unavailable'));
  await setImmediate();

  const nextTurn = tracer.startTurn({ mode: 'rules' });
  assert.equal(nextTurn.finish({ status: 'success' }), undefined);
  await setImmediate();
  assert.equal(deliveries, 2);
});
