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
async function send(token, text, confirmationId) {
  const response = await request('/api/genie/chat', { text, confirmation_id: confirmationId }, token);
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
  assert.deepEqual((await client.call('get_menu', { restaurant_id: 'R007', cuisine: 'Italian' })).dishes, []);
  assert.deepEqual((await client.call('get_menu', { restaurant_id: 'R007', min_rating: 5 })).dishes, []);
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

test('MCP discovery declares required identifiers and distinguishes conditional cart and latest-order lookups', async () => {
  const client = await user();
  const { tools } = await client.listTools();
  const schemas = Object.fromEntries(tools.map(({ name, inputSchema }) => [name, inputSchema]));
  for (const [tool, field] of [['get_menu', 'restaurant_id'], ['place_order', 'confirmation_id'], ['cancel_order', 'order_id']]) {
    assert.deepEqual(schemas[tool].required, [field]);
    assert.equal(schemas[tool].properties[field].type, 'string');
    await assert.rejects(client.call(tool, {}), new RegExp(field));
    await assert.rejects(client.call(tool, { [field]: '  ' }), new RegExp(field));
  }
  assert.ok(!schemas.track_order.required?.includes('order_id'));
  assert.ok(schemas.add_to_cart.anyOf.some(branch => branch.required.includes('replace_dish_id')));
  assert.ok(schemas.add_to_cart.properties.items.items.required.includes('dish_id'));
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
  assert.equal((await client.call('get_menu', { restaurantId: 'R001' })).restaurant.id, 'R001');
  assert.equal((await client.call('add_to_cart', { operation: 'clear' })).items.length, 0);
});

test('REST menu query filters match the typed MCP menu and keep profile exclusions', async () => {
  const client = await user({ diet: 'nonveg', allergens: ['peanut'] });
  const path = '/api/restaurants/R001/menu';
  for (const filters of [
    { max_price: 100, max_eta_minutes: 1, veg_only: true },
    { max_price: 300, max_eta_minutes: 60, veg_only: true, min_rating: 3.5, limit: 3 },
    { veg_only: false, dish_query: 'Chettinad Chicken' },
    { min_spice_level: 2, max_spice_level: 4, max_total: 300, cuisine: 'South Indian' },
    { diet: 'jain', query: 'Idli' }, { exclude_allergens: ['gluten', 'tree_nut'] },
  ]) {
    const res = await request(path + '?' + new URLSearchParams(filters), null, client.token);
    assert.equal(res.status, 200);
    const actual = await res.json();
    assert.deepEqual(actual, await client.call('get_menu', { ...filters, restaurant_id: 'R001' }));
    assert.ok(actual.dishes.every(dish => !dish.allergens.includes('peanut')));
    if (filters.max_price === 100) assert.deepEqual(actual.dishes, []);
    if (filters.veg_only === false) assert.ok(actual.dishes.some(dish => dish.veg_type === 'nonveg'));
  }
  const repeated = await request(path + '?exclude_allergens=gluten&exclude_allergens=tree_nut', null, client.token);
  assert.deepEqual(await repeated.json(), await client.call('get_menu', {
    restaurant_id: 'R001', exclude_allergens: ['gluten', 'tree_nut'],
  }));
});

test('REST menu rejects malformed query values instead of ignoring constraints', async () => {
  const client = await user();
  for (const query of ['veg_only=perhaps', 'limit=0', 'min_rating=', 'max_price=5.5',
    'max_eta_minutes=abc', 'limit=1&limit=2', 'exclude_allergens=soy,,dairy', 'min_spice_level=8']) {
    const res = await request('/api/restaurants/R001/menu?' + query, null, client.token);
    assert.equal(res.status, 400, query);
    assert.equal((await res.json()).code, 'INVALID_INPUT');
  }
});

test('meal suggestions follow India time and only show dishes the customer can browse', async t => {
  const originalTime = time;
  t.after(() => { time = originalTime; });
  const path = '/api/genie/meal-suggestions';
  assert.equal((await request(path)).status, 401);
  const client = await user({ diet: 'jain', allergens: ['dairy'], budget: 400 });
  const suggestions = async timestamp => {
    time = Date.parse(timestamp);
    const response = await request(path, null, client.token);
    assert.equal(response.status, 200);
    return response.json();
  };

  const breakfast = await suggestions('2026-12-26T03:30:00Z'); // 9 AM IST
  const dinner = await suggestions('2026-12-26T13:30:00Z'); // 7 PM IST
  assert.equal(breakfast.label, 'Breakfast ideas');
  assert.equal(dinner.label, 'Dinner ideas');
  assert.ok(breakfast.suggestions.length > 0 && dinner.suggestions.length > 0);
  assert.notDeepEqual(breakfast.suggestions, dinner.suggestions);
  for (const { dish, restaurant } of [...breakfast.suggestions, ...dinner.suggestions]) {
    const result = await client.call('search_restaurants', { dish_query: dish, limit: 30 });
    const source = result.restaurants.find(venue => venue.name === restaurant);
    assert.ok(source?.is_open && source.city === 'Bengaluru');
    assert.ok(source.matching_dishes.every(item => item.jain_friendly && !item.allergens.includes('dairy') && item.price <= 400));
  }

  const { dish, restaurant } = dinner.suggestions[0];
  assert.equal((await send(client.token, `Show me ${dish} options from ${restaurant}`)).kind, 'options');
  assert.deepEqual((await client.call('view_cart')).items, []);
  assert.deepEqual((await (await request('/api/orders', null, client.token)).json()).orders, []);

  await send(client.token, 'I have a sesame allergy.');
  assert.deepEqual((await request(path, null, client.token).then(response => response.json())).suggestions, []);
});

test('MCP search keeps a restaurant filter when a dish is also specified', async () => {
  const client = await user();
  const result = await client.call('search_restaurants', { query: 'R001', dish_query: 'Idli Sambar', limit: 1 });
  assert.deepEqual(result.restaurants.map(venue => venue.id), ['R001']);
  assert.deepEqual(await client.call('search_restaurants', { query: 'R007', dish_query: 'Idli Sambar' }),
    { restaurants: [] });
});

test('Keyless Genie shows availability without adding the dish', async () => {
  const client = await user();
  const result = await send(client.token, 'Do you have Idli Sambar?');
  assert.equal(result.kind, 'options', result.message);
  assert.ok(result.options.some(({ dish }) => dish.name.includes('Idli Sambar')));
  assert.deepEqual((await client.call('view_cart')).items, []);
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
  const compound = await user({ allergens: ['peanuts and sesame'] });
  await rejectsCode(add(compound), 'ALLERGEN_UNVERIFIED');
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

test('Keyless Genie asks about an unverified ingredient before editing the cart', async () => {
  const client = await user();
  const result = await send(client.token, 'Order Idli Sambar without sesame.');
  assert.equal(result.kind, 'clarification');
  assert.deepEqual((await client.call('view_cart')).items, []);
});

test('A diet stated with a contraction does not become an unknown allergen', async () => {
  const client = await user();
  const result = await send(client.token, 'Order Idli Sambar, no peanuts, I’m vegetarian.');
  assert.equal(result.kind, 'preview', result.message);
  assert.ok(result.preview.cart.items.length);
  assert.ok(result.preview.cart.items.every(dish => dish.veg_type === 'veg' && !dish.allergens.includes('peanut')));
});

test('confirmation is per user, expires, is invalidated on edits and can only be spent once', async () => {
  const a = await user();
  const b = await user();
  await Promise.all([add(a), add(b)]);
  await assert.rejects(a.call('place_order'), /confirmation_id/);
  const first = await a.call('preview_order');
  const body = { confirmation_id: first.confirmation_id };
  await rejectsCode(b.call('place_order', body), 'INVALID_CONFIRMATION');
  await add(a, { operation: 'set', quantity: 2 });
  await rejectsCode(a.call('place_order', body), 'INVALID_CONFIRMATION');
  const expired = await a.call('preview_order');
  time += 5000;
  await rejectsCode(a.call('place_order', { confirmation_id: expired.confirmation_id }), 'INVALID_CONFIRMATION');
  const valid = await a.call('preview_order');
  await rejectsCode(a.call('preview_order', { expected_revision: first.cart.revision }), 'CART_CHANGED');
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

test('one atomic add validates all lines, retained quantities, total and revision', async () => {
  const client = await user();
  const before = await add(client);
  const batch = (second, fields = {}) => client.call('add_to_cart', {
    items: [{ dish_id: 'D0001', quantity: 1 }, { dish_id: second, quantity: 1 }],
    expected_revision: before.revision, ...fields,
  });
  await rejectsCode(batch('D0002'), 'DIET_BLOCKED');
  await rejectsCode(batch('D0151'), 'MIXED_RESTAURANTS');
  await rejectsCode(batch('D0010', { exclude_allergens: ['peanut'] }), 'ALLERGEN_BLOCKED');
  await rejectsCode(batch('D0005', { max_total: 900 }), 'BUDGET_EXCEEDED');
  await rejectsCode(batch('D9999'), 'DISH_NOT_FOUND');
  assert.deepEqual(await client.call('view_cart'), before);
  const updated = await batch('D0005');
  assert.deepEqual(updated.items.map(i => [i.id,i.quantity]), [['D0001',2],['D0005',1]]);
  await rejectsCode(batch('D0005'), 'CART_CHANGED');
  assert.deepEqual(await client.call('view_cart'), updated);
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

for (const phrase of [
  'I have a peanut allergy',
  'I am allergic to peanuts and dairy',
  'peanut and dairy allergies',
  'I have a peanut, dairy, and soy allergy',
  'no peanuts',
]) {
  test(`Genie excludes peanuts from a named dish with "${phrase}"`, async () => {
    const client = await user();
    const result = await send(client.token, `Order Lemon Rice, ${phrase}`);
    assert.ok(['preview', 'unavailable'].includes(result.kind), result.message);
    const cart = await client.call('view_cart');
    assert.ok(cart.items.every(item => !item.allergens.includes('peanut')));
    if (phrase.includes('dairy')) assert.ok(cart.items.every(item => !item.allergens.includes('dairy')));
    if (phrase.includes('soy')) assert.ok(cart.items.every(item => !item.allergens.includes('soy')));
    await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
  });
}

test('Genie pauses for an unspecified allergy and applies the answer to the pending dish', async () => {
  const client = await user();
  const question = await send(client.token, 'Order Lemon Rice, I have a food allergy');
  assert.equal(question.kind, 'clarification');
  assert.match(question.message, /allerg/i);
  assert.equal((await client.call('view_cart')).items.length, 0);

  const result = await send(client.token, 'peanuts and dairy');
  assert.ok(['preview', 'unavailable'].includes(result.kind), result.message);
  const cart = await client.call('view_cart');
  assert.ok(cart.items.every(item => !item.allergens.some(allergen => ['peanut', 'dairy'].includes(allergen))));
});

test('Genie does not act on a named dish while an unsupported allergy is unresolved', async () => {
  const client = await user();
  const first = await send(client.token, 'Order Lemon Rice, I am allergic to peanuts and sesame');
  assert.equal(first.kind, 'clarification');
  assert.match(first.message, /allerg/i);
  const retry = await send(client.token, 'Order Lemon Rice');
  assert.equal(retry.kind, 'clarification');
  assert.deepEqual((await client.call('view_cart')).items, []);
});

test('Genie rejects checkout when new allergy information conflicts with the current cart', async () => {
  const client = await user();
  await add(client, { dish_id: 'D0015' });
  const result = await send(client.token, 'Checkout, I have a peanut allergy');
  assert.equal(result.kind, 'unavailable');
  assert.match(result.message, /peanut/i);
  assert.equal(result.preview, undefined);
  await send(client.token, 'yes');
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
});

test('Genie carries an allergy from a standalone message into the next dish request', async () => {
  const client = await user();
  const disclosure = await send(client.token, 'I have a peanut allergy');
  assert.equal(disclosure.kind, 'clarification');
  assert.deepEqual((await client.call('view_cart')).items, []);

  const result = await send(client.token, 'Order a dosa');
  assert.equal(result.kind, 'preview');
  assert.ok(result.preview.cart.limits.exclude_allergens.includes('peanut'));
  assert.ok(result.preview.cart.items.every(item => !item.allergens.includes('peanut')));
});

test('Genie rejects approval for a cart replaced in a different login session', async () => {
  const credentials = { email: 'checkout-sessions@example.test', password: 'test-suite-passphrase' };
  const signup = await request('/api/auth/signup', { ...credentials, profile });
  const login = await request('/api/auth/login', credentials);
  assert.equal(signup.status, 201);
  assert.equal(login.status, 200);
  const { token: sessionA } = await signup.json();
  const { token: sessionB } = await login.json();
  assert.notEqual(sessionA, sessionB);

  const first = await send(sessionA, 'order a dosa');
  const updated = await send(sessionB, 'make it two');
  assert.equal(first.kind, 'preview');
  assert.equal(updated.preview.cart.total, first.preview.cart.total * 2);
  assert.equal((await send(sessionA, 'yes')).kind, 'unavailable');
  assert.equal((await send(sessionA, 'yes', updated.preview.confirmation_id)).kind, 'unavailable');
  assert.deepEqual((await (await request('/api/orders', undefined, sessionA)).json()).orders, []);

  const approved = await send(sessionB, 'yes', updated.preview.confirmation_id);
  assert.equal(approved.kind, 'placed');
  assert.equal(approved.order.total, updated.preview.cart.total);
});

test('Genie binds browser approval to a preview even when tabs share a session', async () => {
  const client = await user();
  const first = await send(client.token, 'order a dosa');
  const updated = await send(client.token, 'make it two');
  assert.equal((await send(client.token, 'yes', first.preview.confirmation_id)).kind, 'unavailable');
  assert.equal((await send(client.token, 'yes', null)).kind, 'unavailable');
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');

  const approved = await send(client.token, 'yes', updated.preview.confirmation_id);
  assert.equal(approved.kind, 'placed');
  assert.equal(approved.order.total, updated.preview.cart.total);
});

test('Genie requires the refreshed preview for final approval above ₹2,000', async () => {
  const client = await user({ budget: 3000 });
  await add(client, { quantity: 6 });
  const first = await send(client.token, 'checkout');
  assert.equal(first.kind, 'high_value');
  const refreshed = await send(client.token, 'yes', first.preview.confirmation_id);
  assert.equal(refreshed.kind, 'preview');
  assert.equal((await send(client.token, 'yes', first.preview.confirmation_id)).kind, 'unavailable');
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
  assert.equal((await send(client.token, 'yes', refreshed.preview.confirmation_id)).kind, 'placed');
});

test('Genie leaves a placed order alone when the user says not to cancel it', async () => {
  const client = await user();
  await send(client.token, 'order a dosa');
  const placed = await send(client.token, 'yes');
  const result = await send(client.token, 'Do not cancel my order');
  assert.equal(result.kind, 'declined');
  assert.equal((await client.call('track_order', { order_id: placed.order.order_id })).status, 'PLACED');
});

for (const command of [
  'Do not clear my cart',
  'Please don’t remove the dosa',
  'I don’t want you to swap the dosa for Idli Sambar',
  'Don’t make it two',
  'Do not order another Mysore Masala Dosa',
  'No need to checkout',
]) {
  test(`Genie honors the cart instruction "${command}"`, async () => {
    const client = await user();
    const before = await add(client);
    const result = await send(client.token, command);
    assert.equal(result.kind, 'declined');
    assert.equal(result.preview, undefined);
    assert.deepEqual(await client.call('view_cart'), before);
    await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
  });
}

test('Genie remembers a removal across a clarifying question', async () => {
  const client = await user();
  await add(client);
  await add(client, { dish_id: 'D0005' });
  const question = await send(client.token, 'Remove');
  assert.equal(question.kind, 'clarification');
  assert.match(question.message, /which item/i);

  const result = await send(client.token, 'Mysore Masala Dosa');
  assert.equal(result.kind, 'preview');
  assert.deepEqual(result.preview.cart.items.map(item => [item.id, item.quantity]), [['D0005', 1]]);
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
});

test('Genie preserves a requested quantity while asking which cart item to change', async () => {
  const client = await user();
  await add(client);
  await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Make it two')).kind, 'clarification');
  const result = await send(client.token, 'Idli Sambar');
  assert.equal(result.kind, 'preview');
  assert.deepEqual(result.preview.cart.items.map(item => [item.id, item.quantity]).sort(), [['D0001', 1], ['D0005', 2]]);
});

test('Genie waits for the missing item and quantity without adding a dish', async () => {
  const client = await user();
  await add(client);
  const before = await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Change the quantity')).kind, 'clarification');
  const question = await send(client.token, 'Idli Sambar');
  assert.equal(question.kind, 'clarification');
  assert.match(question.message, /how many/i);
  assert.deepEqual(await client.call('view_cart'), before);
  const result = await send(client.token, 'two portions');
  assert.equal(result.kind, 'preview');
  assert.deepEqual(result.preview.cart.items.map(item => [item.id, item.quantity]).sort(), [['D0001', 1], ['D0005', 2]]);
});

test('Genie preserves the replacement dish while asking which item to swap', async () => {
  const client = await user({ budget: 1500 });
  await add(client);
  await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Swap for Lemon Rice')).kind, 'clarification');
  const result = await send(client.token, 'the Mysore Masala Dosa');
  assert.equal(result.kind, 'preview');
  assert.ok(result.preview.cart.items.some(item => item.name.startsWith('Lemon Rice')));
  assert.ok(result.preview.cart.items.some(item => item.id === 'D0005'));
  assert.ok(result.preview.cart.items.every(item => item.id !== 'D0001'));
});

test('Genie asks for a replacement when a swap only names the original item', async () => {
  const client = await user();
  const before = await add(client);
  const question = await send(client.token, 'Swap the Mysore Masala Dosa');
  assert.equal(question.kind, 'clarification');
  assert.deepEqual(await client.call('view_cart'), before);

  const result = await send(client.token, 'Idli Sambar');
  assert.equal(result.kind, 'preview');
  assert.equal(result.preview.cart.items.length, 1);
  assert.match(result.preview.cart.items[0].name, /^Idli Sambar/);
  assert.notEqual(result.preview.cart.items[0].id, 'D0001');
});

test('Genie drops the pending edit when the user starts an explicit new order', async () => {
  const client = await user();
  await add(client);
  await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Remove')).kind, 'clarification');
  const result = await send(client.token, 'Add Idli Sambar');
  assert.equal(result.kind, 'preview');
  assert.equal(result.preview.cart.items.find(item => item.id === 'D0001')?.quantity, 1);
  assert.equal(result.preview.cart.items.filter(item => item.name.startsWith('Idli Sambar'))
    .reduce((sum, item) => sum + item.quantity, 0), 2);
});

test('Genie asks again when the cart changes during an edit clarification', async () => {
  const client = await user();
  await add(client);
  await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Remove')).kind, 'clarification');
  const changed = await add(client, { dish_id: 'D0005', operation: 'set', quantity: 2 });

  const result = await send(client.token, 'Idli Sambar');
  assert.equal(result.kind, 'clarification');
  assert.match(result.message, /cart changed/i);
  assert.deepEqual(await client.call('view_cart'), changed);
});

test('A negated command abandons a pending cart edit', async () => {
  const client = await user();
  await add(client);
  const before = await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Remove')).kind, 'clarification');
  const result = await send(client.token, 'Actually, do not remove anything');
  assert.equal(result.kind, 'declined');
  assert.deepEqual(await client.call('view_cart'), before);
  assert.equal((await send(client.token, 'Add Idli Sambar')).kind, 'preview');
});

test('Commerce rejects a cart edit when its expected revision has changed', async () => {
  const client = await user();
  const original = await add(client);
  const updated = await add(client, { dish_id: 'D0005' });
  await rejectsCode(add(client, {
    operation: 'set', quantity: 0, expected_revision: original.revision,
  }), 'CART_CHANGED');
  assert.deepEqual(await client.call('view_cart'), updated);
});

test('Genie does not remove an item ruled out in an answer to a clarification', async () => {
  const client = await user();
  await add(client);
  const before = await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Remove')).kind, 'clarification');
  assert.equal((await send(client.token, 'Not the dosa')).kind, 'clarification');
  assert.deepEqual(await client.call('view_cart'), before);
  const result = await send(client.token, 'Idli Sambar');
  assert.deepEqual(result.preview.cart.items.map(item => item.id), ['D0001']);
});

test('Genie uses the named variant to resolve a cart edit', async () => {
  const client = await user();
  await add(client, { dish_id: 'D0012' });
  await add(client, { dish_id: 'D0025' });
  assert.equal((await send(client.token, 'Remove the Mysore Masala Dosa')).kind, 'clarification');
  const result = await send(client.token, 'Mysore Masala Dosa (Large)');
  assert.equal(result.kind, 'preview');
  assert.deepEqual(result.preview.cart.items.map(item => item.id), ['D0012']);
});

test('Genie applies a corrected quantity while the item clarification remains open', async () => {
  const client = await user({ budget: 1500 });
  await add(client);
  await add(client, { dish_id: 'D0005' });
  assert.equal((await send(client.token, 'Make it two')).kind, 'clarification');
  assert.equal((await send(client.token, 'Actually make it three')).kind, 'clarification');
  const result = await send(client.token, 'Idli Sambar');
  assert.equal(result.kind, 'preview');
  assert.equal(result.preview.cart.items.find(item => item.id === 'D0005')?.quantity, 3);
});

test('Genie excludes non-Jain suggestions when a vegetarian profile has a Jain cart', async () => {
  const client = await user({ diet: 'veg' });
  const cart = await add(client, { dish_id: 'D0005', diet: 'jain' });
  const result = await send(client.token, 'Show me Mysore Masala Dosa');
  assert.equal(result.kind, 'unavailable');
  assert.equal(result.options, undefined);
  assert.deepEqual(await client.call('view_cart'), cart);
});

test('Genie offers dishes that fit all saved cart limits even with a looser browse request', async () => {
  const client = await user();
  const cart = await add(client, {
    dish_id: 'D0013', diet: 'jain', exclude_allergens: ['peanut', 'tree_nut'],
    max_total: 620, max_eta_minutes: 45,
  });
  const result = await send(client.token, 'Show me vegetarian South Indian food under ₹900 in 60 minutes');
  assert.equal(result.kind, 'options');
  assert.ok(result.options.length > 0);
  for (const { dish, venue } of result.options) {
    assert.equal(venue.id, cart.restaurant.id);
    assert.equal(dish.veg_type, 'veg');
    assert.equal(dish.jain_friendly, true, dish.name);
    assert.ok(dish.allergens.every(name => !['peanut', 'tree_nut'].includes(name)), dish.name);
    assert.ok(cart.total + dish.price <= 620, dish.name);
    assert.ok(dish.eta_minutes <= 45, dish.name);
  }
  assert.deepEqual(await client.call('view_cart'), cart);
});

test('Genie does not offer additions if a retained item conflicts with the requested allergy', async () => {
  const client = await user();
  const cart = await add(client, { dish_id: 'D0015' });
  const browse = await send(client.token, 'Show me Idli Sambar, I have a peanut allergy');
  assert.equal(browse.kind, 'unavailable');
  assert.match(browse.message, /peanut/i);
  assert.deepEqual(await client.call('view_cart'), cart);

  const swap = await send(client.token, 'Swap the Lemon Rice for Idli Sambar');
  assert.equal(swap.kind, 'preview');
  assert.ok(swap.preview.cart.items.every(item => !item.allergens.includes('peanut')));
  assert.ok(swap.preview.cart.limits.exclude_allergens.includes('peanut'));
});

test('Genie finds an affordable Jain swap when the request tightens the cart budget', async () => {
  const client = await user();
  await add(client, { dish_id: 'D0001' });
  await add(client, { dish_id: 'D0021' });
  const result = await send(client.token, 'Swap the Mysore Masala Dosa for Jain Idli Sambar under ₹600');
  assert.equal(result.kind, 'preview');
  assert.equal(result.preview.cart.total, 572);
  assert.equal(result.preview.cart.limits.max_total, 600);
  assert.ok(result.preview.cart.items.every(item => item.jain_friendly));
});

test('Genie uses the saved ETA when choosing a Jain replacement', async () => {
  const client = await user();
  await add(client, { dish_id: 'D0013', diet: 'jain', max_eta_minutes: 45 });
  const result = await send(client.token, 'Swap the Idli Sambar for Medu Vada');
  assert.equal(result.kind, 'preview');
  assert.deepEqual(result.preview.cart.items.map(item => item.id), ['D0021']);
  assert.ok(result.preview.cart.eta_minutes <= 45);
  assert.equal(result.preview.cart.limits.diet, 'jain');
});

test('Genie preserves diet, exclusions, budget and ETA across quantity edits', async () => {
  const client = await user();
  await add(client, {
    dish_id: 'D0013', diet: 'jain', exclude_allergens: ['peanut'],
    max_total: 620, max_eta_minutes: 45,
  });
  const result = await send(client.token, 'Make it two, vegetarian, under ₹900 in 60 minutes');
  assert.equal(result.kind, 'preview');
  assert.equal(result.preview.cart.total, 572);
  assert.deepEqual(result.preview.cart.limits, {
    diet: 'jain', exclude_allergens: ['peanut'], max_total: 620, max_eta_minutes: 45,
  });
  const blocked = await send(client.token, 'Make it three under ₹900 in 60 minutes');
  assert.equal(blocked.kind, 'unavailable');
  assert.deepEqual(await client.call('view_cart'), result.preview.cart);
});

test('Genie keeps the default budget for bulk orders until the user states a higher cap', async () => {
  const client = await user({ budget: 400 });
  const blocked = await send(client.token, 'Order 10 dosas');
  assert.equal(blocked.kind, 'unavailable');
  assert.deepEqual((await client.call('view_cart')).items, []);

  const approvedBudget = await send(client.token, 'Order 10 dosas under ₹3000');
  assert.equal(approvedBudget.kind, 'high_value');
  assert.equal(approvedBudget.preview.cart.items[0].quantity, 10);
  assert.ok(approvedBudget.preview.cart.total > 2000 && approvedBudget.preview.cart.total <= 3000);
  await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
});

test('Replacing an item with a dish already in the cart preserves both quantities', async () => {
  const client = await user();
  await add(client, { dish_id: 'D0013' });
  await add(client, { dish_id: 'D0021' });
  const result = await client.call('add_to_cart', {
    dish_id: 'D0013', replace_dish_id: 'D0021', operation: 'replace', max_total: 600,
  });
  assert.deepEqual(result.items.map(item => [item.id, item.quantity]), [['D0013', 2]]);
  assert.equal(result.total, 572);
});

test('A clarifying answer cannot relax the Jain requirement of a pending swap', async () => {
  const client = await user();
  await add(client, { dish_id: 'D0013' });
  const cart = await add(client, { dish_id: 'D0021' });
  const question = await send(client.token, 'Swap for Jain Mysore Masala Dosa');
  assert.equal(question.kind, 'clarification');
  const result = await send(client.token, 'Idli Sambar, vegetarian');
  assert.equal(result.kind, 'unavailable');
  assert.deepEqual(await client.call('view_cart'), cart);
});

for (const [text, name, quantity, overrides] of [
  ['Order two idli sambars', 'Idli Sambar', 2],
  ['Order two Mysore Masala Dosas', 'Mysore Masala Dosa', 2],
  ['Order three Medu Vadas', 'Medu Vada', 3],
  ['Order two Lemon Rice', 'Lemon Rice', 2],
  ['Chicken biryani for two', 'Chicken Biryani', 2, { diet: 'nonveg', city: 'Mumbai' }],
  ['Order 2 plates of Medu Vada for lunch', 'Medu Vada', 2],
  ['Order a couple of Lemon Rice portions', 'Lemon Rice', 2],
  ['Lemon Rice x2', 'Lemon Rice', 2],
  ['Order 2 x Lemon Rice under ₹600 in 55 minutes', 'Lemon Rice', 2],
  ['Order Lemon Rice for 45 minutes under ₹500', 'Lemon Rice', 1],
]) {
  test(`Genie preserves portions for "${text}"`, async () => {
    const client = await user({ budget: 2000, ...overrides });
    const result = await send(client.token, text);
    assert.equal(result.kind, 'preview', result.message);
    const saved = await client.call('view_cart');
    assert.equal(saved.items.length, 1);
    assert.ok(saved.items[0].name.toLowerCase().includes(name.toLowerCase()), saved.items[0].name);
    assert.equal(saved.items[0].quantity, quantity);
    assert.equal(result.preview.cart.items[0].quantity, quantity);
    await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
  });
}

for (const invalid of ['zero', '51', '100']) {
  test(`Genie refuses ${invalid} portions before changing the cart`, async () => {
    const client = await user({ budget: 10000 });
    const result = await send(client.token, `Order ${invalid} Lemon Rice`);
    assert.equal(result.kind, 'unavailable');
    assert.match(result.message, /1 to 50/);
    assert.deepEqual((await client.call('view_cart')).items, []);
    await rejectsCode(client.call('track_order'), 'ORDER_NOT_FOUND');
  });
}
