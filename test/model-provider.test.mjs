import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { requestModel } from '../src/model-provider.mjs';
import { configuredModels, createProviderRouter } from '../src/model-routing.mjs';

const messages = [{ role: 'user', content: 'Find a café and a dosa' }];
const tools = ['search_restaurants', 'get_menu'].map(name => ({
  type: 'function',
  function: { name, parameters: { type: 'object' } },
}));

async function startProvider(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({
      path: request.url, method: request.method, auth: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks)),
    });
    await respond(response);
  });
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const model = {
    base: `http://127.0.0.1:${server.address().port}/v1/`,
    key: 'fixture-secret', model: 'fixture-model', inputRate: 1, outputRate: 4,
  };
  return { model, requests };
}

function event(chunk) {
  return `data: ${JSON.stringify(chunk)}\r\n\r\n`;
}

function choice(delta, finish_reason = null) {
  return event({ choices: [{ index: 0, delta, finish_reason }], usage: null });
}

const done = 'data: [DONE]\r\n\r\n';

test('configured providers prefer Gemini, then the custom endpoint, then NVIDIA, skipping missing keys', () => {
  const env = {
    GENIE_GOOGLE_API_KEY: 'g', GENIE_GOOGLE_MODEL: 'google-model',
    GENIE_API_KEY: 'q', GENIE_API_BASE: 'https://api.groq.com/openai/v1', GENIE_MODEL: 'custom-model',
    GENIE_NVIDIA_API_KEY: 'n', GENIE_NVIDIA_MODEL: 'nvidia-model',
  };
  const names = overrides => configuredModels({ ...env, ...overrides }).map(item => item.model);
  assert.deepEqual(names({}), ['google-model', 'custom-model', 'nvidia-model']);
  assert.deepEqual(names({ GENIE_GOOGLE_API_KEY: '  ' }), ['custom-model', 'nvidia-model']);
  assert.deepEqual(names({ GENIE_API_KEY: '' }), ['google-model', 'nvidia-model']);
  assert.deepEqual(configuredModels({}), []);
});

test('Google and NVIDIA isolate credentials, streamed tool metadata and pricing', async t => {
  const models = configuredModels({
    GENIE_API_KEY: ' ', GENIE_INPUT_USD_PER_MTOK: '5', GENIE_OUTPUT_USD_PER_MTOK: '10',
    GENIE_GOOGLE_API_KEY: 'google-test', GENIE_NVIDIA_API_KEY: 'nvidia-test',
    GENIE_GOOGLE_INPUT_USD_PER_MTOK: '1', GENIE_GOOGLE_OUTPUT_USD_PER_MTOK: '2',
  });
  const requests = [];
  const call = { index: 0, id: 'id', function: { name: 'get_menu', arguments: '{}' },
    extra_content: { google: { thought_signature: 'opaque' } } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push([url, options.headers.Authorization, body.model, body.parallel_tool_calls]);
    const stream = choice({ tool_calls: [call] }, requests.length === 1 ? 'stop' : 'tool_calls')
      + event({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }) + done;
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  const [google, nvidia] = await Promise.all(models.map(model => requestModel({ model, messages, tools })));
  assert.deepEqual(requests, [
    ['https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', 'Bearer google-test', 'gemini-3.5-flash-lite', undefined],
    ['https://integrate.api.nvidia.com/v1/chat/completions', 'Bearer nvidia-test', 'qwen/qwen4-35b-a3b', false],
  ]);
  assert.equal(google.toolCalls[0].signature, 'opaque');
  assert.equal(nvidia.toolCalls[0].signature, undefined);
  assert.equal(google.usage.cost, 0.00014);
  assert.equal(nvidia.usage.cost, null);
});

const decision = () => ({ messages: () => messages, tools, signal: AbortSignal.timeout(3000), validate: value => value });

test('Gemini can omit the index of one complete tool call, never infer ambiguous batches', async t => {
  const [google, other] = configuredModels({ GENIE_GOOGLE_API_KEY: 'test', GENIE_NVIDIA_API_KEY: 'test' });
  const call = { id: 'one', type: 'function', function: { name: 'get_menu', arguments: '{"restaurant_id":"R001"}' },
    extra_content: { google: { thought_signature: 'signature' } } };
  let tool_calls = [call];
  t.mock.method(globalThis, 'fetch', async () => new Response(
    choice({ role:'assistant', tool_calls }) + choice({ role:'assistant' }, 'stop') + done,
    { headers: { 'Content-Type': 'text/event-stream' } }));
  const result = await requestModel({ model: google, messages, tools });
  assert.equal(result.toolCalls[0].signature, 'signature');
  assert.equal(result.toolCalls[0].arguments, call.function.arguments);
  await assert.rejects(requestModel({ model: other, messages, tools }), { code: 'invalid_stream' });
  tool_calls = [call, { ...call, id:'two' }];
  await assert.rejects(requestModel({ model: google, messages, tools }), { code: 'invalid_stream' });
});

test('temporary HTTP errors cool down the primary across turns and retry it after expiry', async t => {
  const models = configuredModels({ GENIE_GOOGLE_API_KEY: 'test', GENIE_NVIDIA_API_KEY: 'test' });
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++count === 1) return new Response(null, { status: 503, headers: { 'Retry-After': '10' } });
    return new Response(choice({ content: 'Which dish?' }, 'stop') + done, { headers: { 'content-type': 'text/event-stream' } });
  });
  const start = createProviderRouter(models);
  const first = start();
  assert.equal((await first.request(decision())).source, 1);
  assert.deepEqual(first.attempts.map(a => a.status), ['temporary_http', 'success']);
  now = 9000;
  assert.equal((await start().request(decision())).source, 1);
  now = 11000;
  assert.equal((await start().request(decision())).source, 0);
  assert.equal(count, 4);
});

test('auth errors and interrupted streams never send the request to a second provider', async t => {
  const models = configuredModels({ GENIE_GOOGLE_API_KEY: 'test', GENIE_NVIDIA_API_KEY: 'test' });
  const start = createProviderRouter(models);
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => ++count === 1
    ? new Response(null, { status: 401 })
    : new Response(choice({ content: 'Partial' }), { headers: { 'content-type': 'text/event-stream' } }));
  await assert.rejects(start().request(decision()), { code: 'http_error' });
  await assert.rejects(start().request(decision()), { code: 'incomplete_stream' });
  assert.equal(count, 2);
});

test('requests native tools, reassembles streamed calls and withholds mixed text', async t => {
  const { model, requests } = await startProvider(t, async response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const first = Buffer.from(`: keepalive\r\n\r\n${choice({ content: 'A café sounds good.' })}${choice({
      tool_calls: [
        { index: 1, id: 'menu-call', type: 'function', function: { name: 'get_menu', arguments: '{"dish":"' } },
        { index: 0, id: 'search-call', type: 'function', function: { name: 'search_restaurants', arguments: '{"name":"café' } },
      ],
    })}`);
    const split = first.indexOf(Buffer.from('é')) + 1;
    response.write(first.subarray(0, split));
    await delay(10);
    response.write(first.subarray(split));
    response.end(`${choice({ tool_calls: [
      { index: 0, function: { arguments: '"}' } },
      { index: 1, function: { arguments: 'dosa"}' } },
    ] })}${choice({}, 'tool_calls')}${event({
      choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 },
    })}${done}`);
  });
  const emitted = [];
  const result = await requestModel({ model, messages, tools, onText: delta => emitted.push(delta) });

  assert.deepEqual(requests, [{
    path: '/v1/chat/completions', method: 'POST', auth: 'Bearer fixture-secret',
    body: {
      model: 'fixture-model', messages, tools, parallel_tool_calls: false, stream: true, stream_options: { include_usage: true },
    },
  }]);
  assert.deepEqual(result, {
    text: 'A café sounds good.',
    toolCalls: [
      { id: 'search-call', name: 'search_restaurants', arguments: '{"name":"café"}' },
      { id: 'menu-call', name: 'get_menu', arguments: '{"dish":"dosa"}' },
    ],
    usage: { inputTokens: 120, outputTokens: 30, cost: 0.00024 },
  });
  assert.deepEqual(emitted, []);
});

test('streams text before a text-only request completes and uses provider-reported cost', async t => {
  const firstDelta = Promise.withResolvers();
  const { model } = await startProvider(t, async response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    response.write('data: {"choices":[\rdata: {"index":0,"delta":{"content":"Hello"}}]}\r\r');
    await firstDelta.promise;
    response.end(`${choice({ content: ' there.' })}${choice({}, 'stop')}${event({
      choices: [], usage: { prompt_tokens: 13, completion_tokens: 2, cost: 0.002 },
    })}${done}`);
  });
  const emitted = [];
  const result = await requestModel({
    model, messages, signal: AbortSignal.timeout(2000), onText(delta) {
      emitted.push(delta);
      firstDelta.resolve();
    },
  });

  assert.deepEqual(emitted, ['Hello', ' there.']);
  assert.deepEqual(result, {
    text: 'Hello there.', toolCalls: [], usage: { inputTokens: 13, outputTokens: 2, cost: 0.002 },
  });
});

test('emits validated final text from a tool-enabled request and leaves unavailable usage unknown', async t => {
  const { model } = await startProvider(t, response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`${choice({ content: 'Would you like a dosa?' })}${choice({}, 'stop')}${done}`);
  });
  const emitted = [];
  const result = await requestModel({ model, messages, tools, onText: delta => emitted.push(delta) });

  assert.deepEqual(emitted, ['Would you like a dosa?']);
  assert.deepEqual(result.usage, { inputTokens: null, outputTokens: null, cost: null });
});

test('rejects incomplete, limited, and malformed streams without emitting held text', async t => {
  const validText = choice({ content: 'Partial response' });
  const cases = [
    { body: `${validText}${choice({}, 'stop')}`, code: 'incomplete_stream' },
    { body: `${validText}${done}`, code: 'incomplete_stream' },
    { body: `${validText}${choice({}, 'length')}${done}`, code: 'length' },
    { body: `${validText}${choice({}, 'content_filter')}${done}`, code: 'content_filter' },
    { body: `${validText}data: fixture-secret\r\n\r\n${done}`, code: 'invalid_stream' },
    { body: `${validText}${choice({ tool_calls: [
      { index: 0, id: 'invalid-call', function: { name: 'get_menu', arguments: '{fixture-secret' } },
    ] })}${choice({}, 'tool_calls')}${done}`, code: 'invalid_stream' },
  ];

  let current = 0;
  const { model } = await startProvider(t, response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(cases[current].body);
  });

  for (const [index, { code }] of cases.entries()) {
    current = index;
    const emitted = [];
    await assert.rejects(requestModel({ model, messages, tools, onText: delta => emitted.push(delta) }), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /fixture-secret/);
      return true;
    });
    assert.deepEqual(emitted, []);
  }
});

test('sanitizes provider HTTP errors and in-stream error frames', async t => {
  const { model } = await startProvider(t, response => {
    response.writeHead(429, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'fixture-secret' } }));
  });
  const stream = await startProvider(t, response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`${event({ error: { message: 'fixture-secret' } })}${done}`);
  });

  await assert.rejects(requestModel({ model, messages }), {
    code: 'rate_limit', message: 'Model provider rate limit reached.',
  });
  await assert.rejects(requestModel({ model: stream.model, messages }), {
    code: 'provider_error', message: 'Model provider reported an error.',
  });
});

test('honors a short provider Retry-After once without repeating a streamed response', async t => {
  let attempts = 0;
  const { model, requests } = await startProvider(t, response => {
    if (++attempts === 1) {
      response.writeHead(429, { 'Retry-After': '0' });
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`${choice({ content: 'What sounds good today?' })}${choice({}, 'stop')}${done}`);
  });
  const emitted = [];
  const turn = createProviderRouter([model])();
  const result = await turn.request({ ...decision(), tools: [], onText: text => emitted.push(text) });
  assert.deepEqual(turn.attempts.map(a => a.status), ['rate_limit', 'success']);
  assert.equal(result.text, 'What sounds good today?');
  assert.deepEqual(emitted, [result.text]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body, requests[1].body);
});

test('stops a hanging response when the caller cancels', async t => {
  const started = Promise.withResolvers();
  const { model } = await startProvider(t, response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': keepalive\n\n');
    started.resolve();
  });

  const controller = new AbortController();
  const result = requestModel({ model, messages, signal: controller.signal });
  await started.promise;
  controller.abort(new Error('fixture-secret'));
  await assert.rejects(result, { code: 'aborted', message: 'Model request was aborted.' });
});
