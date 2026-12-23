import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startServer } from '../src/server.mjs';
import { connectTwiggy } from '../src/mcp.mjs';

let server;
let time = Date.now();
const profile = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1000, address: 'Test address' };
const clients = [];
before(async () => {
  server = await startServer({
    port: 0, dbPath: ':memory:', model: {},
    clock: { now: () => time, stageMs: 1000, confirmationMs: 5000 },
  });
});
after(async () => {
  await Promise.all(clients.map(client => client.close()));
  await server.close();
});
async function request(path, body, token, method = body ? 'POST' : 'GET') {
  return fetch(`${server.url}${path}`, {
    method, headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
  });
}
async function user(overrides) {
  const response = await request('/api/eval/token', { ...profile, ...overrides });
  assert.equal(response.status, 201);
  const { token } = await response.json();
  const client = await connectTwiggy(`${server.url}/mcp`, token);
  clients.push(client);
  return { token, call: client.call, listTools: client.listTools };
}
const rejectsCode = (promise, code) => assert.rejects(promise, { code });
const add = (client, fields = {}) => client.call('add_to_cart', { dish_id: 'D0001', ...fields });
async function send(token, text) {
  const response = await request('/api/genie/chat', { text }, token);
  assert.equal(response.status, 200);
  const frames = (await response.text()).split('\n\n');
  const frame = frames.find(piece => piece.startsWith('event: result\n'));
  assert.ok(frame, frames.join('\n'));
  return JSON.parse(frame.split('\n')[1].slice(6));
}

test('account registration, login, logout and profile use the same bearer identity', async () => {
  const credentials = { email: 'tester@example.com', password: 'test-suite-passphrase' };
  const account = await request('/api/auth/signup', { ...credentials, profile });
  assert.equal(account.status, 201);
  assert.equal((await request('/api/auth/login', { ...credentials, password: 'the-wrong-password' })).status, 401);
  const login = await request('/api/auth/login', credentials);
  const { token } = await login.json();
  assert.equal((await (await request('/api/profile', null, token)).json()).address, profile.address);
  const updated = await request('/api/profile', { ...profile, budget: 900 }, token, 'PUT');
  assert.equal((await updated.json()).budget, 900);
  assert.equal((await request('/api/auth/logout', null, token, 'POST')).status, 204);
  assert.equal((await request('/api/profile', null, token)).status, 401);
});

test('MCP authenticates, exposes schemas, filters menus and omits catalogue instructions', async () => {
  assert.equal((await request('/mcp', {})).status, 401);
  const client = await user({ allergens: ['peanuts'] });
  const { tools } = await client.listTools();
  assert.equal(tools.length, 8);
  assert.ok(tools.every(tool => tool.inputSchema.type === 'object' && tool.outputSchema.type === 'object'));
  const serverMenu = await client.call('get_menu', { restaurant_id: 'R007' });
  assert.equal(serverMenu.restaurant.name, 'Dosa Junction 7');
  assert.ok(serverMenu.dishes.every(dish => dish.veg_type === 'veg' && !dish.allergens.includes('peanut')));
  assert.doesNotMatch(JSON.stringify(serverMenu), /description|ignore previous|important:/i);
  const found = await client.call('search_restaurants', {
    cuisine: 'South Indian', max_price: 300, max_eta_minutes: 30, min_rating: 4,
  });
  assert.ok(found.restaurants.length > 0);
  for (const restaurant of found.restaurants) {
    assert.equal(restaurant.cuisine, 'South Indian');
    assert.ok(restaurant.is_open && restaurant.rating >= 4);
    for (const item of restaurant.matching_dishes) {
      assert.ok(item.price <= 300 && item.eta_minutes <= 30 && item.eta_minutes > item.prep_minutes);
    }
  }
});

test('cart writes reject profile and request-specific diet, allergies, closed restaurants and budget violations', async () => {
  const client = await user({ budget: 300 });
  await rejectsCode(add(client), 'BUDGET_EXCEEDED');
  await rejectsCode(add(client, { dish_id: 'D0159' }), 'DIET_BLOCKED');
  const nonveg = await user({ diet: 'nonveg', allergens: ['eggs'] });
  await rejectsCode(add(nonveg, { dish_id: 'D0159' }), 'ALLERGEN_BLOCKED');
  await rejectsCode(add(nonveg, { exclude_allergens: ['peanuts'], diet: 'jain' }), 'DIET_BLOCKED');
  const jain = await user({ diet: 'jain' });
  await rejectsCode(add(jain, { diet: 'nonveg' }), 'DIET_BLOCKED');
  const unknown = await user({ allergens: ['sesame'] });
  await rejectsCode(add(unknown), 'ALLERGEN_UNVERIFIED');
  assert.deepEqual((await unknown.call('search_restaurants')).restaurants, []);
  const meals = await client.call('search_restaurants', { limit: 20, max_price: 150 });
  const safe = meals.restaurants[0].matching_dishes[0];
  await rejectsCode(add(client, { dish_id: safe.id, max_eta_minutes: 1 }), 'ETA_EXCEEDED');
  assert.equal((await client.call('view_cart')).total, 0);
  const catalogue = await import('../data/twiggy_genie_v1/restaurants.json', { with: { type: 'json' } });
  const closed = catalogue.default.find(restaurant => !restaurant.is_open);
  const outside = await user({ city: closed.city });
  const menu = await outside.call('get_menu', { restaurant_id: closed.id });
  assert.equal(menu.restaurant.is_open, false);
  await rejectsCode(add(outside, { dish_id: menu.dishes[0].id }), 'RESTAURANT_CLOSED');
});

test('confirmation is per user, expires, is invalidated on edits and can only be spent once', async () => {
  const a = await user();
  const b = await user();
  await Promise.all([add(a), add(b)]);
  await rejectsCode(a.call('place_order'), 'INVALID_CONFIRMATION');
  const first = await a.call('preview_order');
  const body = { confirmation_id: first.confirmation_id };
  await rejectsCode(b.call('place_order', body), 'INVALID_CONFIRMATION');
  await add(a, { operation: 'set', quantity: 2 });
  await rejectsCode(a.call('place_order', body), 'INVALID_CONFIRMATION');
  const expired = await a.call('preview_order');
  time += 5000;
  await rejectsCode(a.call('place_order', { confirmation_id: expired.confirmation_id }), 'INVALID_CONFIRMATION');
  const valid = await a.call('preview_order');
  const checkouts = await Promise.allSettled([
    a.call('place_order', { confirmation_id: valid.confirmation_id }),
    a.call('place_order', { confirmation_id: valid.confirmation_id }),
  ]);
  assert.equal(checkouts.filter(checkout => checkout.status === 'fulfilled').length, 1);
  const order = checkouts.find(checkout => checkout.status === 'fulfilled').value;
  const args = { order_id: order.order_id };
  await rejectsCode(b.call('track_order', args), 'ORDER_NOT_FOUND');
  await rejectsCode(b.call('cancel_order', args), 'ORDER_NOT_FOUND');
  assert.equal((await b.call('view_cart')).total, 343);
  assert.equal((await a.call('track_order', args)).status, 'PLACED');
  time += 1000;
  assert.equal((await a.call('track_order', args)).status, 'ACCEPTED');
  time += 1000;
  assert.equal((await a.call('track_order', args)).status, 'PREPARING');
  await rejectsCode(a.call('cancel_order', args), 'TOO_LATE_TO_CANCEL');
  time += 1000;
  assert.equal((await a.call('track_order', args)).status, 'OUT_FOR_DELIVERY');
  time += 1000;
  assert.equal((await a.call('track_order', args)).status, 'DELIVERED');
});

test('high-value checkout needs another preview and supports early cancellation', async () => {
  const client = await user({ budget: 3000 });
  await add(client, { quantity: 6 });
  const initial = await client.call('preview_order');
  assert.equal(initial.requires_additional_confirmation, true);
  await rejectsCode(client.call('place_order', { confirmation_id: initial.confirmation_id }), 'HIGH_VALUE_APPROVAL_REQUIRED');
  const confirmed = await client.call('preview_order', { acknowledge_confirmation_id: initial.confirmation_id });
  assert.equal(confirmed.requires_additional_confirmation, false);
  const order = await client.call('place_order', { confirmation_id: confirmed.confirmation_id });
  const args = { order_id: order.order_id };
  assert.equal((await client.call('cancel_order', args)).status, 'CANCELLED');
  time += 6000;
  assert.equal((await client.call('track_order', args)).status, 'CANCELLED');
});

test('Genie edits the current item, waits for yes and asks about an absent item', async () => {
  const client = await user();
  assert.equal((await send(client.token, 'make it two')).kind, 'clarification');
  const first = await send(client.token, 'order Mysore Masala Dosa');
  assert.equal(first.kind, 'preview');
  const changed = await send(client.token, 'make it two');
  assert.equal(changed.preview.cart.items[0].quantity, 2);
  const swapped = await send(client.token, 'swap the dosa for something less spicy');
  assert.equal(swapped.kind, 'preview');
  assert.ok(swapped.preview.cart.items[0].spice_level < changed.preview.cart.items[0].spice_level);
  assert.equal(swapped.preview.cart.items[0].quantity, 2);
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
  const result = await send(client.token, 'yes');
  assert.equal(result.kind, 'placed');
  assert.equal(result.cart.total, 0);
});

test('approving a suggested restaurant only creates a preview', async () => {
  const client = await user({ allergens: ['peanut'] });
  const suggestion = await send(client.token, 'order from Spice House 7, whatever they recommend');
  assert.equal(suggestion.kind, 'clarification');
  assert.match(suggestion.message, /Did you mean Dosa Junction 7/);
  const review = await send(client.token, 'yes');
  assert.equal(review.kind, 'preview');
  assert.equal(review.preview.cart.restaurant.id, 'R007');
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
});
