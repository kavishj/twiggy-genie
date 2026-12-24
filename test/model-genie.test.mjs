import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startServer } from '../src/server.mjs';

const profile = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1000, address: 'Private test address' };
const usage = { inputTokens: 12, outputTokens: 5, cost: 0.004 };
const idli = { dish_id: 'D0013' };
const choose = (name, args = {}) => ({ text: '', toolCalls: [
  { id: `call_${name}`, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
], usage });
const say = text => ({ text, toolCalls: [], usage });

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
    return {
      async chat(text, confirmation_id) {
        const response = await api('/api/genie/chat', { token, body: { text, confirmation_id } });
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

test('Browsing streams a model-written question beside verified options', async t => {
  const { user } = await fixture(t, [
    choose('search_restaurants', { dish_query: 'Idli Sambar' }),
    ({ onText }) => {
      onText('Which of these');
      onText(' would you like?');
      return say('Which of these would you like?');
    },
  ]);
  const client = await user();
  const { result, events } = await client.chat('What idli options do you have?');
  assert.equal(result.kind, 'options');
  assert.deepEqual(events.filter(event => event.type === 'text').slice(-2).map(event => event.data.text),
    ['Which of these', ' would you like?']);
  assert.match(result.message, /Idli Sambar/);
  assert.doesNotMatch(result.message, /was placed/i);
  assert.deepEqual((await client.cart()).items, []);
  assert.deepEqual((await client.orders()).orders, []);
});

test('Explicit high-value checkout skips the provider and binds both reviews to the cart', async t => {
  const { user, requests } = await fixture(t, []);
  const client = await user({ budget: 3000 });
  await client.add({ ...idli, quantity: 8 });
  const { result: first } = await client.chat('checkout');
  assert.equal(first.kind, 'high_value', first.message);
  const { result: refreshed } = await client.chat('yes', first.preview.confirmation_id);
  assert.equal(refreshed.kind, 'preview');
  assert.notEqual(refreshed.preview.confirmation_id, first.preview.confirmation_id);
  assert.deepEqual((await client.orders()).orders, []);
  assert.equal((await client.chat('yes', first.preview.confirmation_id)).result.kind, 'unavailable');
  assert.equal((await client.chat('yes', refreshed.preview.confirmation_id)).result.kind, 'placed');
  assert.equal((await client.chat('yes', refreshed.preview.confirmation_id)).result.kind, 'unavailable');
  assert.equal((await client.orders()).orders.length, 1);
  assert.equal(requests.length, 0);
});

test('An unverified success claim is replaced by a model-written clarification', async t => {
  const { user } = await fixture(t, [
    say('Your order was placed.'),
    ({ tools, onText }) => {
      assert.deepEqual(tools, []);
      onText('What cuisine');
      onText(' sounds good today?');
      return say('What cuisine sounds good today?');
    },
  ]);
  const client = await user();
  const { result, events } = await client.chat('something nice');
  assert.equal(result.kind, 'clarification');
  assert.equal(result.message, 'What cuisine sounds good today?');
  assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.data.text),
    ['What cuisine', ' sounds good today?']);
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
    ({ messages }) => {
      const { restaurants } = JSON.parse(messages.findLast(message => message.role === 'tool').content);
      firstDishId = restaurants[0].matching_dishes[0].id;
      return say('Which of these would you like?');
    },
    () => choose('add_to_cart', { dish_id: firstDishId, max_total: 800 }),
  ]);
  const client = await user();
  const offered = await client.chat('Show me Idli Sambar under ₹450');
  assert.equal(offered.result.kind, 'options', offered.result.message);
  assert.deepEqual((await client.cart()).items, []);
  const selected = await client.chat('The first one, please');
  assert.equal(selected.result.kind, 'preview', selected.result.message);
  assert.equal(selected.result.preview.cart.items[0].id, firstDishId);
  assert.equal(selected.result.preview.cart.limits.max_total, 450);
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
