import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';
import { configuredModels } from '../src/model-routing.mjs';
import { createGenieTracer } from '../src/genie-tracing.mjs';

const profile = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1000, address: 'Private test address' };
const usage = { inputTokens: 12, outputTokens: 5, cost: 0.004 };
const idli = { dish_id: 'D0013' };
const choose = (name, args = {}) => ({ text: '', toolCalls: [
  { id: `call_${name}`, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
], usage });
const say = text => ({ text, toolCalls: [], usage });
const backups = configuredModels({
  GENIE_API_BASE: 'https://api.groq.com/openai/v1', GENIE_API_KEY: 'fixture-groq', GENIE_MODEL: 'groq',
  GENIE_GOOGLE_API_KEY: 'fixture-google', GENIE_NVIDIA_API_KEY: 'fixture-nvidia',
});
function rateLimited() {
  throw Object.assign(new Error('private diagnostic'), { code: 'rate_limit', retryAfterMs: 60_000 });
}

async function fixture(t, scripted, serverOptions = {}) {
  const requests = [];
  let step = 0;
  const server = await startServer({ port: 0, dbPath: ':memory:', evalEnabled: true,
    model: { key: 'test-key', model: 'scripted-model', base: 'https://synthetic.invalid/v1' },
    tracer: null,
    requestModel: async request => {
      requests.push(request);
      assert.ok(step < scripted.length, 'unexpected provider request');
      const next = scripted[step++];
      return typeof next === 'function' ? next(request) : next;
    },
    ...serverOptions,
  });
  t.after(() => server.close());
  async function api(path, { token, body } = {}) {
    return fetch(`${server.url}${path}`, { method: body ? 'POST' : 'GET',
      headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }) },
      body: body && JSON.stringify(body),
    });
  }
  async function user(overrides = {}) {
    const response = await api('/api/eval/token', { body: { ...profile, ...overrides } });
    assert.equal(response.status, 201);
    const { token } = await response.json();
    const openChat = (text, confirmation_id, signal) => fetch(`${server.url}/api/genie/chat`, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text, confirmation_id }),
    });
    return {
      openChat,
      async chat(text, confirmation_id) {
        const response = await openChat(text, confirmation_id);
        assert.equal(response.status, 200);
        const events = (await response.text()).trim().split('\n\n').map(frame => {
          const [event, data] = frame.split('\n');
          return { type: event.slice(7), data: JSON.parse(data.slice(6)) };
        });
        const result = events.find(event => event.type === 'result')?.data;
        assert.ok(result, JSON.stringify(events));
        return { events, result };
      },
      async cart() { return (await api('/api/cart', { token })).json(); },
      async orders() { return (await api('/api/orders', { token })).json(); },
      async add(body) {
        const response = await api('/api/cart/items', { token, body });
        assert.equal(response.status, 200);
        return response.json();
      },
    };
  }
  return { user, requests };
}

test('Genie uses native model decisions and previews the basket saved through MCP', async t => {
  const { user, requests } = await fixture(t, [
    ({ tools }) => {
      assert.ok(tools.some(tool => tool.type === 'function' && tool.function.name === 'search_restaurants'));
      assert.ok(tools.some(tool => tool.function.name === 'add_to_cart'));
      assert.ok(!tools.some(tool => tool.function.name === 'place_order'));
      return choose('search_restaurants', { dish_query: 'Idli Sambar' });
    },
    ({ messages }) => {
      const restaurants = JSON.parse(messages.findLast(message => message.role === 'tool').content).restaurants;
      const idli = restaurants.flatMap(restaurant => restaurant.matching_dishes).find(dish => dish.id === 'D0013');
      assert.ok(idli);
      return choose('add_to_cart', { dish_id: idli.id, quantity: 2 });
    },
  ]);
  const client = await user();
  const { events, result } = await client.chat('Could you send over a pair of those steamed rice cakes with sambar?');
  assert.equal(result.kind, 'preview', result.message);
  assert.deepEqual(events.find(event => event.type === 'mode')?.data.mode, 'model');
  assert.deepEqual((await client.cart()).items.map(item => [item.id, item.quantity]), [['D0013', 2]]);
  assert.deepEqual(result.preview.cart, await client.cart());
  assert.match(result.message, /Private test address/);
  assert.ok(!JSON.stringify(requests).includes(profile.address));
  assert.equal(events.find(event => event.type === 'usage')?.data.cost, 0.008);
  assert.deepEqual((await client.orders()).orders, []);
  const approved = await client.chat('yes', result.preview.confirmation_id);
  assert.equal(approved.result.kind, 'placed');
  assert.equal(requests.length, 2);
  assert.deepEqual((await client.orders()).orders.map(order => order.order_id), [approved.result.order.order_id]);
});

test('A delegated order gets a preview after one model decision, even when subsequent requests would be rate-limited', async t => {
  const { user, requests } = await fixture(t, [
    ({ tools }) => {
      assert.deepEqual(tools.map(tool => tool.function.name), ['search_restaurants', 'get_menu']);
      return choose('search_restaurants', {
        query: 'spicy', max_eta_minutes: 30, max_price: 300, min_spice_level: 3, diet: 'veg', exclude_allergens: ['peanut'],
      });
    },
    rateLimited,
  ]);
  const client = await user({ allergens: ['peanut'] });
  const { result, events } = await client.chat('order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian');
  assert.equal(result.kind, 'preview', result.message);
  assert.deepEqual(events.filter(event => event.type === 'tool' && event.data.status === 'running').map(event => event.data.name),
    ['view_cart', 'search_restaurants', 'add_to_cart', 'preview_order']);
  const { cart } = result.preview;
  assert.equal(cart.items.length, 1);
  assert.ok(cart.items[0].spice_level >= 4);
  assert.equal(cart.items[0].veg_type, 'veg');
  assert.ok(!cart.items[0].allergens.includes('peanut'));
  assert.ok(cart.total <= 300 && cart.eta_minutes <= 30);
  assert.deepEqual((await client.orders()).orders, []);
  assert.equal((await client.chat('yes', result.preview.confirmation_id)).result.kind, 'placed');
  assert.equal(requests.length, 1);
});

test('A delegated meal gets one verified preview and a correlated, sanitized decision trace', async t => {
  const recorded = Promise.withResolvers();
  const tracer = createGenieTracer({ enabled: true, apiKey: 'test', model: 'scripted-model',
    fetch: async (_, options) => {
      recorded.resolve(JSON.parse(options.body).post);
      return new Response(null, { status: 202 });
    },
  });
  const { user } = await fixture(t, [
    choose('search_restaurants', { query: 'light jain lunch', max_total: 400 }),
  ], { tracer });
  const client = await user({ city: 'Mumbai', diet: 'jain', budget: 500 });
  const { result, events } = await client.chat('Get me a light Jain lunch');
  assert.equal(result.kind, 'preview', result.message);
  const cart = await client.cart();
  assert.deepEqual(cart, result.preview.cart);
  assert.equal(cart.items.length, 1);
  assert.ok(cart.items[0].jain_friendly && cart.items[0].spice_level <= 2);
  assert.equal(cart.limits.max_total, 400);
  assert.deepEqual((await client.orders()).orders, []);
  const [root] = await recorded.promise;
  assert.equal(events.find(event => event.type === 'mode').data.traceId, root.id);
  const steps = events.find(event => event.type === 'decisions').data.steps;
  assert.deepEqual(root.outputs.decisions, steps);
  assert.ok(steps.some(step => step.code === 'matches' && step.count > 0));
  assert.ok(steps.some(step => step.code === 'verified_selection'));
  assert.equal(steps.at(-1).code, 'result_preview');
  assert.equal(steps.filter(step => step.code === 'called_add_to_cart').length, 1);
  assert.doesNotMatch(JSON.stringify(root), /jain|Mumbai|Private test address|light|confirmation_id/i);
});

test('A vague request asks exactly one question without letting the model search or write', async t => {
  const { user, requests } = await fixture(t, [say('I have ordered something delicious.')]);
  const client = await user();
  const { result, events } = await client.chat('Something nice');
  assert.equal(result.kind, 'clarification');
  assert.equal(result.message.split('?').length, 2);
  assert.doesNotMatch(result.message, /ordered/);
  assert.deepEqual(requests.map(request => request.tools), [[]]);
  assert.ok(!events.some(event => event.type === 'tool'));
  assert.deepEqual((await client.cart()).items, []);
});

test('Redundant model exclusions preserve confirmed constraints while unknown ones still block', async t => {
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'vegetarian dinner', exclude_allergens: ['dairy', 'lactose'] }),
    choose('search_restaurants', { exclude_allergens: ['sesame'] }),
  ]);
  const client = await user({ city: 'Mumbai', allergens: ['dairy'] });
  const { result } = await client.chat('A vegetarian dinner without dairy under 350');
  assert.equal(result.kind, 'options', result.message);
  assert.ok(result.options.length > 0 && result.options.every(({ dish }) => dish.price <= 350
    && dish.veg_type === 'veg' && !dish.allergens.includes('dairy')));
  assert.equal((await client.chat('Show me more options')).result.kind, 'unavailable');
  assert.deepEqual((await client.cart()).items, []);
});

test('A preference-only search can drop a guessed dish once while preserving tighter caps', async t => {
  const { user } = await fixture(t, [
    choose('search_restaurants', { query: 'jain food', dish_query: 'unknown dish', max_price: 300 }),
    say('Here are some options.'),
  ]);
  const client = await user({ city: 'Hyderabad', diet: 'jain', allergens: ['gluten'] });
  const { events, result } = await client.chat('Jain food, gluten free');
  assert.equal(result.kind, 'options', result.message);
  assert.ok(result.options.length > 0 && result.options.every(({ dish }) => dish.jain_friendly
    && !dish.allergens.includes('gluten') && dish.price <= 300));
  assert.equal(events.filter(event => event.type === 'tool' && event.data.name === 'search_restaurants'
    && event.data.status === 'running').length, 2);
  assert.deepEqual((await client.cart()).items, []);
});

test('An unavailable named dish never gets replaced by an arbitrary catalogue result', async t => {
  const { user } = await fixture(t, [choose('search_restaurants'), say('I picked an alternative.')]);
  const client = await user({ city: 'Delhi', diet: 'nonveg', budget: 5000 });
  const { result } = await client.chat('Chicken biryani for two');
  assert.equal(result.kind, 'unavailable');
  assert.deepEqual((await client.cart()).items, []);
});

test('Genie withholds results when the model looks up the wrong restaurant', async t => {
  const { user } = await fixture(t, [
    choose('get_menu', { restaurant_id: 'R001' }),
    ({ messages }) => {
      const result = JSON.parse(messages.findLast(entry => entry.role === 'tool').content);
      assert.equal(result.error.code, 'WRONG_RESTAURANT');
      return say('Here is what I found.');
    },
  ]);
  const client = await user();
  const { result } = await client.chat('Show me Idli Sambar options from Dosa Junction 7');
  assert.equal(result.kind, 'unavailable', result.message);
  assert.deepEqual((await client.cart()).items, []);
});

test('An early text response on a delegated request still requires a live search and approval', async t => {
  const { user } = await fixture(t, [say('Order placed.')]);
  const client = await user({ city: 'Mumbai', diet: 'veg' });
  const { result } = await client.chat('Bring me a mild vegetarian dinner under 400');
  assert.equal(result.kind, 'preview', result.message);
  assert.ok(result.preview.cart.total <= 400);
  assert.deepEqual((await client.orders()).orders, []);
});

test('Browsing shows a model-written question beside verified options', async t => {
  const { user, requests } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar', question: 'Which of these would you like?' }),
  ]);
  const client = await user();
  const { result, events } = await client.chat('What idli options do you have?');
  assert.equal(requests.length, 1);
  assert.equal(result.kind, 'options');
  assert.equal(events.find(event => event.type === 'text').data.text, result.message);
  assert.match(result.message, /Which of these would you like\?/);
  assert.match(result.message, /Idli Sambar/);
  assert.doesNotMatch(result.message, /was placed/i);
  assert.deepEqual((await client.cart()).items, []);
  assert.deepEqual((await client.orders()).orders, []);
});

test('Browsing with an exhausted basket budget does not show more dishes', async t => {
  const { user } = await fixture(t, [choose('search_restaurants', { dish_query: 'Idli Sambar' })]);
  const client = await user();
  const basket = await client.add(idli);
  const { result } = await client.chat(`Show me more Idli Sambar options under ₹${basket.total}.`);
  assert.equal(result.kind, 'unavailable');
  assert.match(result.message, /budget/i);
  assert.equal(result.options, undefined);
  assert.deepEqual(await client.cart(), basket);
});

test('Explicit high-value checkout skips the provider and binds both reviews to the cart', async t => {
  const { user, requests } = await fixture(t, []);
  const client = await user({ budget: 3000 });
  await client.add({ ...idli, quantity: 8 });
  const { result: first } = await client.chat('checkout');
  assert.equal(first.kind, 'high_value', first.message);
  assert.equal((await client.chat('yes')).result.kind, 'unavailable');
  const { result: refreshed } = await client.chat('yes', first.preview.confirmation_id);
  assert.equal(refreshed.kind, 'preview');
  assert.notEqual(refreshed.preview.confirmation_id, first.preview.confirmation_id);
  assert.deepEqual((await client.orders()).orders, []);
  assert.equal((await client.chat('yes')).result.kind, 'unavailable');
  assert.equal((await client.chat('yes', first.preview.confirmation_id)).result.kind, 'unavailable');
  assert.equal((await client.chat('yes', refreshed.preview.confirmation_id)).result.kind, 'placed');
  assert.equal((await client.chat('yes', refreshed.preview.confirmation_id)).result.kind, 'unavailable');
  assert.equal((await client.orders()).orders.length, 1);
  assert.equal(requests.length, 0);
});

test('A validated clarification reaches chat before the text-only provider completes', async t => {
  const release = Promise.withResolvers();
  const { user } = await fixture(t, [
    async ({ tools, onText }) => {
      assert.deepEqual(tools, []);
      onText('What cuisine');
      onText(' sounds good today?');
      await release.promise;
      onText(' Your order was placed.');
      return say('What cuisine sounds good today? Your order was placed.');
    },
  ]);
  const client = await user();
  const response = await client.openChat('something nice', undefined, AbortSignal.timeout(4000));
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let received = '';
  try {
    while (!received.includes('event: text')) {
      const { value, done } = await reader.read();
      assert.ok(!done, received);
      received += decoder.decode(value, { stream: true });
    }
    assert.match(received, /event: text\ndata: \{"text":"What cuisine sounds good today\?"\}/);
    assert.doesNotMatch(received, /event: result/);
  } finally {
    release.resolve();
  }
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    received += decoder.decode(value, { stream: true });
  }
  assert.match(received, /"kind":"clarification","message":"What cuisine sounds good today\?"/);
  assert.doesNotMatch(received, /Your order was placed\./);
  assert.deepEqual((await client.orders()).orders, []);
});

test('An unsupported ingredient exclusion stops a write before a model sees the request', async t => {
  const { user, requests } = await fixture(t, []);
  const client = await user();
  const { result } = await client.chat('Order Idli Sambar, without sesame');
  assert.equal(result.kind, 'clarification');
  assert.match(result.message, /can’t verify/i);
  assert.deepEqual((await client.cart()).items, []);
  assert.equal(requests.length, 0);
});

test('A known allergy and a separate unverified exclusion stop an add', async t => {
  const { user, requests } = await fixture(t, []);
  const client = await user();
  const { result } = await client.chat('I am allergic to peanuts. Add Idli Sambar without sesame.');
  assert.equal(result.kind, 'clarification');
  assert.match(result.message, /can’t verify/i);
  assert.deepEqual((await client.cart()).items, []);
  assert.equal(requests.length, 0);
});

test('A list with repeated exclusion cues applies every named allergen', async t => {
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    choose('add_to_cart', idli),
  ]);
  const client = await user();
  const { result } = await client.chat('Add Idli Sambar with no peanuts and no milk');
  assert.equal(result.kind, 'preview', result.message);
  assert.deepEqual([...result.preview.cart.limits.exclude_allergens].sort(), ['dairy', 'peanut']);
});

for (const [label, decision] of [
  ['premature placement', choose('place_order', { confirmation_id: 'invented' })],
  ['invalid JSON', choose('add_to_cart', '{malformed')],
  ['unknown tools', choose('bypass_cart', {})],
  ['a browse mutation', choose('add_to_cart', idli)],
]) {
  test(`Genie refuses ${label} without changing the cart`, async t => {
    const { user } = await fixture(t, [decision]);
    const client = await user();
    const { result, events } = await client.chat(label === 'a browse mutation' ? 'Show me idli options' : 'Order Idli Sambar');
    assert.equal(result.kind, 'unavailable');
    assert.equal(events.find(event => event.type === 'usage')?.data.error, 'INVALID_MODEL_RESPONSE');
    assert.ok(!events.some(event => event.type === 'tool' && ['add_to_cart', 'place_order'].includes(event.data.name)));
    assert.deepEqual((await client.cart()).items, []);
    assert.deepEqual((await client.orders()).orders, []);
  });
}

test('Genie holds a negated edit and an ambiguous edit when the cart changes before the answer', async t => {
  const { user, requests } = await fixture(t, []);
  const client = await user();
  await client.add(idli);
  const original = await client.add({ dish_id: 'D0021' });
  assert.equal((await client.chat('Do not make it two')).result.kind, 'declined');
  assert.deepEqual(await client.cart(), original);
  assert.equal((await client.chat('make it two')).result.kind, 'clarification');
  const changed = await client.add({ dish_id: 'D0021' });
  const { result } = await client.chat('Idli Sambar');
  assert.equal(result.kind, 'clarification');
  assert.match(result.message, /cart changed/i);
  assert.deepEqual(await client.cart(), changed);
  assert.equal(requests.length, 0);
});

test('Availability and undecided requests cannot add an item even if the model tries', async t => {
  const prohibited = choose('add_to_cart', idli);
  const { user, requests } = await fixture(t, [prohibited, prohibited]);
  const client = await user();
  for (const text of ['I want to know whether you have Idli Sambar', 'Idli Sambar?']) {
    assert.equal((await client.chat(text)).result.kind, 'unavailable');
    assert.deepEqual((await client.cart()).items, []);
  }
  assert.equal(requests.length, 2);
  for (const { tools } of requests) {
    assert.ok(tools.some(tool => tool.function.name === 'search_restaurants'));
    assert.ok(!tools.some(tool => tool.function.name === 'add_to_cart'));
  }
});

test('A clear quantity edit uses the verified cart item and preserves its limits', async t => {
  const { user } = await fixture(t, [choose('add_to_cart', { ...idli, operation: 'set', quantity: 2 })]);
  const client = await user();
  await client.add({ ...idli, max_total: 650, max_eta_minutes: 45 });
  const { result } = await client.chat('Make it two under ₹900 in 60 minutes');
  assert.equal(result.kind, 'preview', result.message);
  assert.equal(result.preview.cart.items[0].quantity, 2);
  assert.equal(result.preview.cart.limits.max_total, 650);
  assert.equal(result.preview.cart.limits.max_eta_minutes, 45);
  assert.deepEqual(await client.cart(), result.preview.cart);
});

test('Genie rejects a multi-tool decision before making an MCP call for it', async t => {
  const search = choose('search_restaurants', { dish_query: 'Idli Sambar' });
  const add = choose('add_to_cart', idli);
  const { user } = await fixture(t, [search, { ...add, toolCalls: [...add.toolCalls, ...search.toolCalls] }]);
  const client = await user();
  const { result, events } = await client.chat('Add Idli Sambar');
  assert.equal(result.kind, 'unavailable');
  assert.equal(events.find(event => event.type === 'usage')?.data.error, 'INVALID_MODEL_RESPONSE');
  assert.deepEqual(events.filter(event => event.type === 'tool' && event.data.status === 'running').map(event => event.data.name),
    ['view_cart', 'search_restaurants']);
  assert.deepEqual((await client.cart()).items, []);
});

test('An add uses the customer quantity even if the model proposes more portions', async t => {
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    choose('add_to_cart', { ...idli, quantity: 5 }),
  ]);
  const client = await user();
  const { result } = await client.chat('Add Idli Sambar');
  assert.equal(result.kind, 'preview', result.message);
  assert.equal(result.preview.cart.items[0].quantity, 1);
});

test('A completed cart save remains known when the checkout preview fails', async t => {
  let writes = 0;
  let blockPreview = true;
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    choose('add_to_cart', idli),
  ], {
    async mcpFetch(url, init) {
      const message = init?.method === 'POST' ? JSON.parse(init.body) : null;
      if (message?.method === 'tools/call') {
        if (message.params.name === 'add_to_cart') writes += 1;
        if (blockPreview && message.params.name === 'preview_order') throw new Error('simulated preview failure');
      }
      return fetch(url, init);
    },
  });
  const client = await user();
  const { result, events } = await client.chat('Add Idli Sambar');
  assert.equal(result.kind, 'cart');
  assert.match(result.message, /saved with 1 × Idli Sambar/);
  assert.deepEqual(result.cart, await client.cart());
  assert.equal(events.find(event => event.type === 'usage')?.data.error, 'PREVIEW_FAILED');
  const decisions = events.find(event => event.type === 'decisions').data.steps.map(step => step.code);
  assert.ok(decisions.includes('preview_failed'));
  assert.ok(!decisions.includes('write_uncertain'));
  assert.equal((await client.chat('yes')).result.kind, 'unavailable');
  blockPreview = false;
  assert.equal((await client.chat('checkout')).result.kind, 'preview');
  assert.equal(writes, 1);
  assert.deepEqual((await client.orders()).orders, []);
});

test('Fallback preserves read evidence, keeps Gemini signatures private and saves exactly once', async t => {
  const search = choose('search_restaurants', { dish_query: 'Idli Sambar' });
  search.toolCalls[0].signature = 'private-signature';
  const { user, requests } = await fixture(t, [
    search, rateLimited, rateLimited, choose('add_to_cart', idli), say('What dish would you like?'),
  ], { models: backups });
  const client = await user();
  const { result, events } = await client.chat('Add Idli Sambar');
  assert.equal(result.kind, 'preview', result.message);
  assert.deepEqual((await client.cart()).items.map(item => [item.id, item.quantity]), [['D0013', 1]]);
  assert.equal(events.filter(event => event.type === 'tool' && event.data.status === 'running'
    && event.data.name === 'add_to_cart').length, 1);
  const reported = events.find(event => event.type === 'usage').data;
  assert.equal(reported.cost, 0.008);
  assert.deepEqual(reported.attempts.map(step => [step.provider, step.status]), [
    ['generativelanguage.googleapis.com', 'success'], ['generativelanguage.googleapis.com', 'rate_limit'],
    ['api.groq.com', 'rate_limit'], ['integrate.api.nvidia.com', 'success'],
  ]);
  assert.equal(requests[1].messages.at(-2).tool_calls[0].extra_content.google.thought_signature, 'private-signature');
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /private-signature|call_search_restaurants/);
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /private-signature|call_search_restaurants/);
  assert.match(requests[3].messages.at(-1).content, /D0013/);
  assert.doesNotMatch(JSON.stringify(events), /private-signature|fixture-google|fixture-nvidia|fixture-groq|private diagnostic/);
  const other = await user();
  await other.chat('I want lunch');
  assert.equal(requests[4].model.key, 'fixture-nvidia');
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /D0013|private-signature/);
});

test('A rejected MCP write locks the provider even if the next decision hits a quota', async t => {
  const { user, requests } = await fixture(t, [
    choose('add_to_cart', { operation: 'set', ...idli, quantity: 2 }), rateLimited, say('What sounds good?'),
  ], {
    models: backups,
    async mcpFetch(url, init) {
      const message = init?.method === 'POST' && JSON.parse(init.body);
      if (message?.method === 'tools/call' && message.params.name === 'add_to_cart') {
        message.params.arguments.max_total = 1;
        return fetch(url, { ...init, body: JSON.stringify(message) });
      }
      return fetch(url, init);
    },
  });
  const client = await user();
  const original = await client.add(idli);
  const { events } = await client.chat('Make it two');
  assert.equal(events.find(event => event.type === 'usage').data.error, 'MODEL_RATE_LIMIT');
  assert.deepEqual(requests.map(request => request.model.model), ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  assert.equal(requests[1].allowRetry, false);
  assert.deepEqual(await client.cart(), original);
});

test('A provider failure after clarification text cannot switch providers', async t => {
  const { user, requests } = await fixture(t, [
    ({ onText }) => { onText('What dish would you like?'); rateLimited(); },
    say('What sounds good?'),
  ], { models: backups });
  const { events } = await (await user()).chat('I want to order');
  assert.equal(requests.length, 1);
  assert.equal(events.find(event => event.type === 'usage').data.error, 'MODEL_RATE_LIMIT');
});

test('A failed provider request leaves the saved basket alone and reports usage as unknown', async t => {
  const { user, requests } = await fixture(t, [() => { throw new Error('private provider diagnostic'); }]);
  const client = await user();
  const original = await client.add(idli);
  const { result, events } = await client.chat('Make it two');
  assert.equal(result.kind, 'unavailable');
  assert.equal(events.find(event => event.type === 'usage')?.data.error, 'MODEL_UNAVAILABLE');
  assert.equal(events.find(event => event.type === 'usage')?.data.cost, null);
  assert.doesNotMatch(JSON.stringify(events), /private provider diagnostic/);
  assert.deepEqual(await client.cart(), original);
  assert.equal(requests.length, 1);
});

test('Provider rate limits are reported without private diagnostics or retries', async t => {
  const { user, requests } = await fixture(t, [() => {
    throw Object.assign(new Error('private provider diagnostic'), { code: 'rate_limit' });
  }]);
  const client = await user();
  const { result, events } = await client.chat('Add Idli Sambar');
  assert.equal(result.kind, 'unavailable');
  assert.equal(events.find(event => event.type === 'usage')?.data.error, 'MODEL_RATE_LIMIT');
  assert.doesNotMatch(JSON.stringify(events), /private provider diagnostic/);
  assert.deepEqual((await client.cart()).items, []);
  assert.equal(requests.length, 1);
});

test('Genie reads the saved basket when the MCP write response is lost', async t => {
  let writes = 0;
  const { user, requests } = await fixture(t, [
    choose('add_to_cart', { ...idli, operation: 'set', quantity: 2 }),
  ], {
    async mcpFetch(url, init) {
      const message = init?.method === 'POST' ? JSON.parse(init.body) : null;
      const response = await fetch(url, init);
      if (message?.method === 'tools/call' && message.params.name === 'add_to_cart') {
        writes += 1;
        await response.text();
        throw new Error('simulated lost MCP response');
      }
      return response;
    },
  });
  const client = await user();
  await client.add(idli);
  const { result, events } = await client.chat('Make it two');
  assert.equal(result.kind, 'unavailable');
  assert.match(result.message, /saved cart has 2 × Idli Sambar/i);
  assert.deepEqual(result.cart, await client.cart());
  assert.equal(events.find(event => event.type === 'usage')?.data.error, 'TOOL_OUTCOME_UNKNOWN');
  assert.equal(writes, 1);
  assert.equal(requests.length, 1);
  assert.equal((await client.chat('checkout')).result.kind, 'preview');
  assert.deepEqual((await client.orders()).orders, []);
});

test('A follow-up can order the first offered dish while preserving its explicit budget', async t => {
  let firstDishId;
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    () => choose('add_to_cart', { dish_id: firstDishId, max_total: 800 }),
  ]);
  const client = await user();
  const offered = await client.chat('Show me Idli Sambar under ₹450');
  assert.equal(offered.result.kind, 'options', offered.result.message);
  firstDishId = offered.result.options[0].dish.id;
  assert.deepEqual((await client.cart()).items, []);
  const selected = await client.chat('The first one, please');
  assert.equal(selected.result.kind, 'preview', selected.result.message);
  assert.equal(selected.result.preview.cart.items[0].id, firstDishId);
  assert.equal(selected.result.preview.cart.limits.max_total, 450);
});

test('Disconnecting during the cart read for an offered selection prevents the write', async t => {
  const readStarted = Promise.withResolvers();
  const releaseRead = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  let pauseRead = false;
  let writes = 0;
  let firstDishId;
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    ({ signal }) => {
      signal.addEventListener('abort', () => disconnected.resolve(), { once: true });
      return choose('add_to_cart', { dish_id: firstDishId });
    },
  ], {
    async mcpFetch(url, init) {
      const message = init?.method === 'POST' ? JSON.parse(init.body) : null;
      const name = message?.method === 'tools/call' && message.params.name;
      if (name === 'add_to_cart') writes += 1;
      const response = await fetch(url, init);
      if (pauseRead && name === 'view_cart') {
        readStarted.resolve();
        await releaseRead.promise;
      }
      return response;
    },
  });
  const client = await user();
  const { result: options } = await client.chat('Show me Idli Sambar');
  assert.equal(options.kind, 'options');
  firstDishId = options.options[0].dish.id;
  const controller = new AbortController();
  pauseRead = true;
  await client.openChat('The first one, please', undefined, controller.signal);
  await readStarted.promise;
  try {
    controller.abort();
    await disconnected.promise;
  } finally {
    pauseRead = false;
    releaseRead.resolve();
  }
  const nextTurnSignal = AbortSignal.timeout(4000);
  let response;
  do {
    response = await client.openChat('checkout', undefined, nextTurnSignal);
    await response.text();
    if (response.status === 409) await delay(10, undefined, { signal: nextTurnSignal });
  } while (response.status === 409);
  assert.equal(response.status, 200);
  assert.equal(writes, 0);
  assert.deepEqual((await client.cart()).items, []);
});

test('An independent add requires a live lookup and enforces rating filters', async t => {
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    choose('search_restaurants', { dish_query: 'Idli Sambar', min_rating: 3 }),
  ]);
  const client = await user();
  assert.equal((await client.chat('Show me Idli Sambar')).result.kind, 'options');
  const { events, result } = await client.chat('Add Idli Sambar, 4.8 stars or higher');
  assert.equal(result.kind, 'unavailable');
  assert.match(result.message, /couldn’t find/i);
  assert.ok(!events.some(event => event.type === 'tool' && event.data.name === 'add_to_cart'));
  assert.deepEqual((await client.cart()).items, []);
});

test('Provider context keeps recent tool exchanges paired and remembers a redacted checkout', async t => {
  const steps = Array.from({ length: 4 }, (_, i) => choose('search_restaurants', { dish_query: 'Idli Sambar', limit: i + 1 }));
  const { user } = await fixture(t, [
    ...steps,
    ({ messages }) => {
      assert.equal(messages.filter(message => message.role === 'system').length, 1);
      assert.match(messages[0].content, /latest user message/);
      const exchanges = messages.slice(-6);
      for (let index = 0; index < exchanges.length; index += 2) {
        assert.equal(exchanges[index].role, 'assistant');
        assert.equal(exchanges[index + 1].role, 'tool');
        assert.equal(exchanges[index].tool_calls[0].id, exchanges[index + 1].tool_call_id);
      }
      assert.equal(messages.at(-7).role, 'user');
      assert.equal(messages.filter(message => message.role === 'tool').length, 3);
      const history = JSON.stringify(messages);
      assert.match(history, /Place this order\?/);
      assert.match(history, /Order placed with/);
      assert.doesNotMatch(history, /private test address/i);
      return say('Which of these would you like?');
    },
  ]);
  const client = await user();
  await client.add(idli);
  const { result } = await client.chat('Checkout to PRIVATE TEST ADDRESS');
  assert.equal(result.kind, 'preview');
  assert.equal((await client.chat('yes', result.preview.confirmation_id)).result.kind, 'placed');
  assert.equal((await client.chat('Order Idli Sambar')).result.kind, 'options');
});

test('Browsing preserves a pending order question and its constraints through a refinement', async t => {
  const { user } = await fixture(t, [
    say('What dish would you like?'),
    choose('search_restaurants', { dish_query: 'Medu Vada' }),
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    choose('add_to_cart', idli),
  ]);
  const client = await user();
  assert.equal((await client.chat('I want to order under ₹450')).result.kind, 'clarification');
  assert.equal((await client.chat('Do you have Medu Vada within 60 minutes?')).result.kind, 'options');
  const { result } = await client.chat('Idli Sambar');
  assert.equal(result.kind, 'preview', result.message);
  assert.deepEqual(result.preview.cart.items.map(item => item.id), ['D0013']);
  assert.equal(result.preview.cart.limits.max_total, 450);
  assert.equal(result.preview.cart.limits.max_eta_minutes, 60);
});

test('New empty search clears old options without clearing active constraints', async t => {
  const { user, requests } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    choose('search_restaurants', { dish_query: 'nonexistent menu item', question: 'What dish would you like?' }),
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    choose('add_to_cart', idli),
  ]);
  const client = await user();
  assert.equal((await client.chat('Show me Idli Sambar under ₹450')).result.kind, 'options');
  assert.equal((await client.chat('Do you have a nonexistent menu item?')).result.kind, 'clarification');
  assert.equal((await client.chat('The first one, please')).result.kind, 'clarification');
  assert.equal(requests.length, 2);
  assert.deepEqual((await client.cart()).items, []);
  const { result } = await client.chat('Add Idli Sambar');
  assert.equal(result.kind, 'preview', result.message);
  assert.equal(result.preview.cart.limits.max_total, 450);
});

test('A restaurant correction asks first and never substitutes another restaurant into the cart', async t => {
  const { user } = await fixture(t, [
    choose('search_restaurants', { query: 'Spice House 7' }),
    choose('get_menu', { restaurant_id: 'R007', dish_query: 'Rasmalai' }),
    choose('add_to_cart', { dish_id: 'D0151' }),
  ]);
  const client = await user();
  const { result: question } = await client.chat('Order from Spice House 7, whatever they recommend');
  assert.equal(question.kind, 'clarification');
  assert.match(question.message, /Did you mean Dosa Junction 7\?/);
  assert.deepEqual((await client.cart()).items, []);
  const { result } = await client.chat('yes');
  assert.equal(result.kind, 'preview', result.message);
  assert.equal(result.preview.cart.restaurant.name, 'Dosa Junction 7');
  assert.deepEqual((await client.orders()).orders, []);
});

test('Confirming a venue correction can resume a delegated meal without a second model decision', async t => {
  const { user, requests } = await fixture(t, [
    choose('search_restaurants', { query: 'Old Name 7', choose_for_me: true }),
    rateLimited,
  ]);
  const client = await user({ allergens: ['peanut'] });
  const question = await client.chat('Order from Old Name 7, let the chef choose under 200');
  assert.equal(question.result.kind, 'clarification');
  assert.deepEqual((await client.cart()).items, []);
  const { result } = await client.chat('yes');
  assert.equal(result.kind, 'preview', result.message);
  assert.equal(result.preview.cart.restaurant.id, 'R007');
  assert.ok(result.preview.cart.total <= 200);
  assert.ok(result.preview.cart.items.every(item => !item.allergens.includes('peanut')));
  assert.equal(requests.length, 1);
  assert.deepEqual((await client.orders()).orders, []);
});

test('A lost placement response reads the matching saved order and never places it again', async t => {
  let placements = 0;
  const { user, requests } = await fixture(t, [], {
    async mcpFetch(url, init) {
      const message = init?.method === 'POST' ? JSON.parse(init.body) : null;
      const response = await fetch(url, init);
      if (message?.method === 'tools/call' && message.params.name === 'place_order') {
        placements += 1;
        await response.text();
        throw new Error('simulated lost placement response');
      }
      return response;
    },
  });
  const client = await user();
  await client.add(idli);
  const { result: review } = await client.chat('checkout');
  const { result } = await client.chat('yes', review.preview.confirmation_id);
  assert.equal(result.kind, 'placed', result.message);
  assert.equal(result.order.revision, review.preview.cart.revision);
  assert.equal((await client.chat('yes', review.preview.confirmation_id)).result.kind, 'unavailable');
  assert.deepEqual((await client.orders()).orders.map(order => order.order_id), [result.order.order_id]);
  assert.equal(placements, 1);
  assert.equal(requests.length, 0);
});

const review = fields => choose('review_cart', { uncertain: false, ...fields });
const meal = (items, filters = {}) => choose('prepare_cart', { items, ...filters });
const pair = [
  { dish_query: 'Idli Sambar', quantity: 2, source: 'a pair of idlis' },
  { dish_query: 'Medu Vada', quantity: 1, source: 'one vada' },
];
const pairText = 'Please add a pair of idlis alongside one vada from Chaat Hub 1';

for (const [words, dish_id, fields] of [
  ['Keep the whole thing to a hundred rupees', 'D0005', { max_total: 100 }],
  ['Exclude peanuts from this basket', 'D0010', { exclude_allergens: ['peanut'] }],
  ['Only meat-free food this time', 'D0002', { diet: 'veg' }],
  ['I need it here in a quarter hour', 'D0005', { max_eta_minutes: 15 }],
]) {
  test('Checkout enforces contextual requirements and preserves them on retry: ' + words, async t => {
    const { user, requests } = await fixture(t, [({ tools }) => {
      assert.deepEqual(tools.map(x => x.function.name), ['review_cart']);
      return review(fields);
    }]);
    const client = await user({ diet: 'nonveg' });
    const original = await client.add({ dish_id });
    const previous = (await client.chat('checkout')).result.preview;
    const { result } = await client.chat('Checkout. ' + words);
    assert.equal(result.kind, 'unavailable');
    assert.equal(requests.length, 1);
    assert.equal((await client.chat('yes', previous.confirmation_id)).result.kind, 'unavailable');
    assert.equal((await client.chat('checkout')).result.kind, 'unavailable');
    assert.deepEqual(await client.cart(), original);
    assert.deepEqual((await client.orders()).orders, []);
  });
}

test('checkout cannot proceed when a condition is missing or unverifiable, then recovers on clarification', async t => {
  const { user } = await fixture(t, [review({}), review({ exclude_allergens: ['sesame'] }), review({ max_total: 500 })]);
  const client = await user();
  await client.add(idli);
  assert.equal((await client.chat('Checkout if you can meet my requirements')).result.kind, 'clarification');
  assert.equal((await client.chat('checkout')).result.kind, 'clarification');
  assert.equal((await client.chat('Checkout, exclude sesame')).result.kind, 'clarification');
  assert.equal((await client.chat('checkout')).result.kind, 'clarification');
  assert.equal((await client.chat('Actually, my only requirement is a cap of five hundred')).result.kind, 'preview');
  assert.deepEqual((await client.orders()).orders, []);
});

test('One model decision builds a complete meal from live MCP data and asks once', async t => {
  const { user, requests } = await fixture(t, [meal(pair)]);
  const client = await user({ budget: 1200 });
  const { result, events } = await client.chat(pairText);
  assert.equal(result.kind, 'preview', result.message);
  const cart = await client.cart();
  assert.deepEqual(cart, result.preview.cart);
  assert.equal(cart.restaurant.id, 'R001');
  assert.deepEqual(cart.items.map(i => [i.name.split(' (')[0], i.quantity]), [['Idli Sambar', 2], ['Medu Vada', 1]]);
  assert.equal(events.filter(e => e.type === 'tool' && e.data.name === 'add_to_cart' && e.data.status === 'running').length, 1);
  assert.deepEqual((await client.orders()).orders, []);
  assert.equal((await client.chat('yes', result.preview.confirmation_id)).result.kind, 'placed');
  assert.equal(requests.length, 1);
  assert.deepEqual((await client.orders()).orders[0].items, cart.items);
});

test('A plan with no affordable joint basket or no shared restaurant never saves a partial meal', async t => {
  const { user } = await fixture(t, [meal(pair), meal([pair[0], { dish_query: 'Gulab Jamun', source: 'one sweet', quantity: 1 }])]);
  const a = await user({ budget: 700 });
  assert.equal((await a.chat(pairText)).result.kind, 'unavailable');
  assert.deepEqual((await a.cart()).items, []);
  const b = await user({ budget: 3000 });
  assert.equal((await b.chat('Add a pair of idlis plus one sweet')).result.kind, 'unavailable');
  assert.deepEqual((await b.cart()).items, []);
});

test('A single search cannot silently complete a request for two named dishes', async t => {
  const { user } = await fixture(t, [choose('search_restaurants', { dish_query: 'Idli Sambar' }), choose('add_to_cart', idli)]);
  const client = await user();
  const { result } = await client.chat('Add Idli Sambar and Masala Dosa from Chaat Hub 1');
  assert.equal(result.kind, 'clarification');
  assert.deepEqual((await client.cart()).items, []);
});

test('Quantity corrections keep the existing item even when phrased as a change of mind', async t => {
  const { user } = await fixture(t, [choose('add_to_cart', { ...idli, quantity: 3, operation: 'set' })]);
  const client = await user();
  await client.add(idli);
  const { result } = await client.chat('Make it three instead');
  assert.equal(result.kind, 'preview', result.message);
  assert.deepEqual(result.preview.cart.items.map(x => [x.id, x.quantity]), [['D0013', 3]]);
});

test('A model can ground an unfamiliar quantity in a verbatim part of the request', async t => {
  const { user } = await fixture(t, [meal([{ dish_query: 'Idli Sambar', source: 'a trio to share', quantity: 3 }])]);
  const client = await user({ budget: 1500 });
  const { result } = await client.chat('Order Idli Sambar from Chaat Hub 1, a trio to share.');
  assert.equal(result.kind, 'preview', result.message);
  assert.equal(result.preview.cart.items[0].quantity, 3);
});

test('A model can phrase its own clarification without claiming an action', async t => {
  const { user } = await fixture(t, [say('Would you prefer something crunchy or a warming bowl of soup?')]);
  const { result } = await (await user()).chat('Something nice');
  assert.equal(result.message, 'Would you prefer something crunchy or a warming bowl of soup?');
});

test('Checkout provider failure leaves no approval or write path until clarification', async t => {
  const { user, requests } = await fixture(t, [rateLimited]);
  const client = await user();
  const before = await client.add(idli);
  const { result } = await client.chat('Checkout, but there is a limit on what I can spend');
  assert.equal(result.kind, 'unavailable');
  assert.equal((await client.chat('checkout')).result.kind, 'clarification');
  assert.equal((await client.chat('yes')).result.kind, 'unavailable');
  assert.equal(requests.length, 1);
  assert.deepEqual(await client.cart(), before);
  assert.deepEqual((await client.orders()).orders, []);
});

test('Resolving an unknown ingredient preserves the other understood exclusions', async t => {
  const { user } = await fixture(t, [
    review({ exclude_allergens: ['peanuts', 'sesame'] }),
    review({ exclude_allergens: ['soy'] }),
  ]);
  const client = await user();
  await client.add({ dish_id: 'D0010' });
  const first = await client.chat('Checkout, exclude peanuts and sesame');
  assert.equal(first.result.kind, 'clarification');
  const answer = await client.chat('By the second one I meant soy');
  assert.equal(answer.result.kind, 'unavailable');
  assert.match(answer.result.message, /peanut/i);
  assert.deepEqual((await client.orders()).orders, []);
});

test('A complete meal uses cheaper variants when needed to fit the combined allowance', async t => {
  const { user } = await fixture(t, [meal(pair)]);
  const client = await user({ budget: 860 });
  const { result } = await client.chat(pairText);
  assert.equal(result.kind, 'preview', result.message);
  assert.equal(result.preview.cart.total, 858);
  assert.deepEqual(result.preview.cart.items.map(item => item.quantity), [2, 1]);
});

test('Relative quantity edits use the current cart and never change an ambiguous line', async t => {
  const double = choose('adjust_quantity', { mode: 'multiply', quantity: 2, source: 'double that' });
  const { user } = await fixture(t, [double, double]);
  const client = await user({ budget: 2000 });
  await client.add({ ...idli, quantity: 2 });
  const { result } = await client.chat('Could you double that?');
  assert.equal(result.preview.cart.items[0].quantity, 4);
  const before = await client.add({ dish_id: 'D0007' });
  assert.equal((await client.chat('Could you double that?')).result.kind, 'clarification');
  assert.deepEqual(await client.cart(), before);
});

test('Incomplete, ungrounded or contradictory meal plans do not write a basket', async t => {
  const { user } = await fixture(t, [
    meal([{ dish_query: 'Medu Vada', quantity: 1, source: 'one Medu Vada' }]),
    meal([{ dish_query: 'Idli Sambar', quantity: 3, source: 'three servings' }]),
    meal([{ dish_query: 'Idli Sambar', quantity: 5, source: 'two Idli Sambar' }]),
    meal([{ dish_query: 'Idli Sambar', quantity: 1, source: 'Idli Sambar' }]),
  ]);
  const client = await user({ budget: 5000 });
  for (const text of ['Add one Medu Vada and two Idli Sambar', 'Please order Idli Sambar',
    'Order two Idli Sambar', 'Idli Sambar?']) {
    const { result } = await client.chat(text);
    assert.equal(result.kind, 'clarification', text);
    assert.deepEqual((await client.cart()).items, []);
  }
});

test('A duplicate lookup terminates without a second MCP search or a third inference', async t => {
  const search = choose('search_restaurants', { dish_query: 'Idli Sambar' });
  const { user, requests } = await fixture(t, [search, search, rateLimited]);
  const { result, events } = await (await user()).chat('Order Idli Sambar');
  assert.equal(result.kind, 'options');
  assert.equal(requests.length, 2);
  assert.equal(events.filter(e => e.type === 'tool' && e.data.name === 'search_restaurants' && e.data.status === 'running').length, 1);
});
