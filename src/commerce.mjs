import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { allergenPatterns, canonicalAllergens, normalizeProfile } from './contracts.mjs';

export class CommerceError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
function requireThat(condition, code, message, status) {
  if (!condition) throw new CommerceError(code, message, status);
}

const catalogue = name => JSON.parse(readFileSync(
  new URL(`../data/twiggy_genie_v1/${name}.json`, import.meta.url), 'utf8'));
// Project only the structured fields that clients need. Descriptions never enter a tool response.
const restaurants = new Map(catalogue('restaurants').map(({ description, ...restaurant }) => [restaurant.id, restaurant]));
const dishes = new Map(catalogue('dishes').map(dish => [dish.id, {
  ...dish,
  allergens: canonicalAllergens([...dish.allergens, ...Object.entries(allergenPatterns)
    .filter(([, pattern]) => new RegExp(pattern, 'i').test(dish.name)).map(([allergen]) => allergen)]),
}]));
const menus = Map.groupBy(dishes.values(), dish => dish.restaurant_id);

const discipline = ['nonveg', 'eggetarian', 'veg', 'jain'];
const stages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
export const highValue = 2000;
const radians = degrees => degrees * Math.PI / 180;
const textKey = value => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const without = value => value === undefined ? Infinity : value;
const tightest = (a, b) => Number.isFinite(Math.min(without(a), without(b)))
  ? Math.min(without(a), without(b)) : undefined;

function matches(value, query) {
  return !query || textKey(query).split(' ').every(word => textKey(value).split(' ').includes(word));
}
function travelMinutes(restaurant, address) {
  const latitude = radians(restaurant.lat - address.lat);
  const longitude = radians(restaurant.lng - address.lng);
  const a = Math.sin(latitude / 2) ** 2
    + Math.cos(radians(address.lat)) * Math.cos(radians(restaurant.lat)) * Math.sin(longitude / 2) ** 2;
  const roadKm = 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, a))) * 1.25;
  return 3 + Math.ceil(roadKm * 60 / 24);
}
function projectDish(dish, restaurant, profile) {
  return { ...dish, eta_minutes: dish.prep_minutes + travelMinutes(restaurant, profile) };
}
function combineLimits(saved, input) {
  const diet = [saved.diet, input.diet, input.veg_only ? 'veg' : undefined]
    .filter(Boolean).sort((a, b) => discipline.indexOf(b) - discipline.indexOf(a))[0];
  return {
    diet,
    exclude_allergens: canonicalAllergens([
      ...saved.exclude_allergens, ...input.exclude_allergens ?? [], ...input.allergens ?? [],
    ]),
    max_total: tightest(saved.max_total, input.max_total),
    max_eta_minutes: tightest(saved.max_eta_minutes, input.max_eta_minutes),
  };
}
function emptyCart() {
  return { revision: randomUUID(), items: [], limits: { exclude_allergens: [] } };
}
export function dietAllows(dish, diet) {
  if (diet === 'jain') return dish.veg_type === 'veg' && dish.jain_friendly;
  if (diet === 'veg') return dish.veg_type === 'veg';
  if (diet === 'eggetarian') return dish.veg_type !== 'nonveg';
  return true;
}
function dietSafe(dish, profile, limits) {
  return dietAllows(dish, profile.diet) && dietAllows(dish, limits.diet);
}
function matchingAllergen(dish, profile, limits) {
  return dish.allergens.find(allergen => profile.allergens.includes(allergen)
    || limits.exclude_allergens.includes(allergen));
}
function unverifiableAllergen(profile, limits) {
  return [...profile.allergens, ...limits.exclude_allergens].find(allergen => !Object.hasOwn(allergenPatterns, allergen));
}

export function createCommerce(store, { now = Date.now, stageMs = 15_000, confirmationMs = 300_000 } = {}) {
  const state = user => store.cart(user.id) ?? emptyCart();
  function view(user, cart = state(user)) {
    const restaurant = cart.items.length ? restaurants.get(dishes.get(cart.items[0].id).restaurant_id) : null;
    const items = cart.items.map(({ id, quantity }) => {
      const dish = projectDish(dishes.get(id), restaurant, user.profile);
      return { ...dish, quantity, line_total: dish.price * quantity };
    });
    const subtotal = items.reduce((total, item) => total + item.line_total, 0);
    return {
      items, restaurant, subtotal, delivery_fee: 0, total: subtotal,
      eta_minutes: items.length ? Math.max(...items.map(item => item.eta_minutes)) : null,
      address: user.profile.address, revision: cart.revision, limits: cart.limits,
    };
  }
  function validate(user, cart) {
    requireThat(cart.restaurant.is_open, 'RESTAURANT_CLOSED', 'This restaurant is closed.', 409);
    requireThat(cart.restaurant.city === user.profile.city, 'OUTSIDE_DELIVERY_CITY',
      'This restaurant cannot deliver to your city.');
    const unknown = unverifiableAllergen(user.profile, cart.limits);
    requireThat(!unknown, 'ALLERGEN_UNVERIFIED', `Twiggy cannot verify ${unknown} in this catalogue.`);
    for (const dish of cart.items) {
      const allergen = matchingAllergen(dish, user.profile, cart.limits);
      requireThat(!allergen, 'ALLERGEN_BLOCKED', `${dish.name} contains ${allergen}.`);
      requireThat(dietSafe(dish, user.profile, cart.limits), 'DIET_BLOCKED',
        `${dish.name} does not match your diet.`);
    }
    const budget = cart.limits.max_total ?? user.profile.budget;
    requireThat(cart.total <= budget, 'BUDGET_EXCEEDED', `The cart totals ₹${cart.total}, above your ₹${budget} limit.`);
    requireThat(cart.eta_minutes <= without(cart.limits.max_eta_minutes),
      'ETA_EXCEEDED', 'The delivery estimate exceeds your time limit.');
  }
  function filteredMenu(user, restaurant, input) {
    const limits = combineLimits({ exclude_allergens: [] }, input);
    if (unverifiableAllergen(user.profile, limits)) return [];
    const cap = tightest(input.max_price, input.max_total);
    return menus.get(restaurant.id)
      .filter(dish => dietSafe(dish, user.profile, limits) && !matchingAllergen(dish, user.profile, limits)
        && dish.price <= without(cap) && matches(dish.name, input.dish_query ?? input.query)
        && dish.spice_level >= (input.min_spice_level ?? 0) && dish.spice_level <= (input.max_spice_level ?? 5))
      .map(dish => projectDish(dish, restaurant, user.profile))
      .filter(dish => dish.eta_minutes <= without(input.max_eta_minutes))
      .sort((a, b) => b.rating - a.rating || a.price - b.price || a.eta_minutes - b.eta_minutes);
  }
  function search(user, input) {
    const city = input.city ?? user.profile.city;
    if (city !== user.profile.city) return { restaurants: [] };
    const results = [];
    for (const restaurant of restaurants.values()) {
      if (restaurant.city !== city || !restaurant.is_open || !matches(restaurant.cuisine, input.cuisine)
        || restaurant.rating < (input.min_rating ?? 0)) continue;
      const venueMatches = matches(`${restaurant.name} ${restaurant.cuisine} ${restaurant.id}`, input.query);
      const query = input.dish_query ?? (venueMatches ? undefined : input.query);
      const menu = filteredMenu(user, restaurant, { ...input, query: undefined, dish_query: query });
      if (menu.length) results.push({
        ...restaurant, min_price: Math.min(...menu.map(dish => dish.price)),
        eta_minutes: Math.min(...menu.map(dish => dish.eta_minutes)), matching_dishes: menu.slice(0, 5),
      });
    }
    return { restaurants: results.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes).slice(0, input.limit ?? 12) };
  }
  function menu(user, input) {
    const restaurant = restaurants.get(input.restaurant_id ?? input.restaurantId);
    requireThat(restaurant, 'RESTAURANT_NOT_FOUND', 'Restaurant not found.', 404);
    return { restaurant, dishes: filteredMenu(user, restaurant, input).slice(0, input.limit ?? 25) };
  }
  function edit(user, input) {
    return store.transaction(() => {
      const old = state(user);
      const next = input.operation === 'clear' ? emptyCart() : {
        revision: randomUUID(), items: [...old.items], limits: combineLimits(old.limits, input),
      };
      if (input.operation !== 'clear') {
        const id = input.dish_id ?? input.dishId;
        const dish = dishes.get(id);
        requireThat(dish, 'DISH_NOT_FOUND', 'Dish not found.', 404);
        const existing = next.items.find(item => item.id === id);
        const replaced = next.items.find(item => item.id === input.replace_dish_id);
        if (input.operation === 'replace') {
          requireThat(replaced, 'ITEM_NOT_FOUND', 'The item to replace is not in your cart.', 404);
          next.items = next.items.filter(item => item.id !== replaced.id);
        }
        const requested = input.quantity ?? replaced?.quantity ?? 1;
        const quantity = input.operation === 'add' ? (existing?.quantity ?? 0) + requested : requested;
        requireThat(quantity <= 50 && (requested > 0 || input.operation === 'set'),
          'INVALID_QUANTITY', 'Choose a quantity from 1 to 50, or set it to zero to remove an item.');
        next.items = next.items.filter(item => item.id !== id);
        if (quantity) next.items.push({ id, quantity });
        requireThat(new Set(next.items.map(item => dishes.get(item.id).restaurant_id)).size <= 1,
          'MIXED_RESTAURANTS', 'Order from one restaurant per cart. Remove the other items first.', 409);
        if (!next.items.length) next.limits = emptyCart().limits;
      }
      const snapshot = view(user, next);
      if (snapshot.items.length) validate(user, snapshot);
      store.saveCart(user.id, next);
      store.invalidate(user.id);
      return snapshot;
    });
  }
  function checkedCart(user) {
    const cart = view(user);
    requireThat(cart.items.length, 'EMPTY_CART', 'Your cart is empty.');
    validate(user, cart);
    return cart;
  }
  function checkedConfirmation(user, id, cart) {
    const confirmation = id && store.confirmation(user.id, id);
    requireThat(confirmation && confirmation.revision === cart.revision && confirmation.expires > now(),
      'INVALID_CONFIRMATION', 'Review a fresh order preview before confirming.', 409);
    return confirmation;
  }
  function preview(user, input) {
    return store.transaction(() => {
      const cart = checkedCart(user);
      const expensive = cart.total > highValue;
      let acknowledged = false;
      if (input.acknowledge_confirmation_id) {
        const previous = checkedConfirmation(user, input.acknowledge_confirmation_id, cart);
        requireThat(expensive && !previous.high_value_ack, 'INVALID_ACKNOWLEDGEMENT',
          'Use the first high-total preview for the additional approval.', 409);
        acknowledged = true;
      }
      const id = randomUUID();
      const expires = now() + confirmationMs;
      store.invalidate(user.id);
      store.saveConfirmation(user.id, id, cart.revision, expires, acknowledged);
      return { confirmation_id: id, expires_at: new Date(expires).toISOString(),
        requires_additional_confirmation: expensive && !acknowledged, cart };
    });
  }
  function place(user, input) {
    return store.transaction(() => {
      const cart = checkedCart(user);
      const confirmation = checkedConfirmation(user, input.confirmation_id ?? input.confirmationId, cart);
      requireThat(cart.total <= highValue || confirmation.high_value_ack, 'HIGH_VALUE_APPROVAL_REQUIRED',
        'Acknowledge the high total and review the refreshed preview before placing the order.', 409);
      const timestamp = new Date(now()).toISOString();
      const order = { ...cart, order_id: randomUUID(), status: 'PLACED', placed_at: timestamp, updated_at: timestamp };
      store.saveOrder(user.id, order);
      store.saveCart(user.id, emptyCart());
      store.invalidate(user.id);
      return order;
    });
  }
  function status(order) {
    if (order.status === 'CANCELLED') return order;
    const started = Date.parse(order.placed_at);
    const index = Math.min(stages.length - 1, Math.max(0, Math.floor((now() - started) / stageMs)));
    return { ...order, status: stages[index], updated_at: new Date(started + stageMs * index).toISOString() };
  }
  function track(user, input) {
    const order = store.getOrder(user.id, input.order_id ?? input.orderId);
    requireThat(order, 'ORDER_NOT_FOUND', 'Order not found.', 404);
    return status(order);
  }
  function cancel(user, input) {
    return store.transaction(() => {
      requireThat(input.order_id ?? input.orderId, 'ORDER_ID_REQUIRED', 'Provide the order id to cancel.');
      const order = track(user, input);
      if (order.status === 'CANCELLED') return order;
      requireThat(stages.indexOf(order.status) < 2, 'TOO_LATE_TO_CANCEL',
        'The restaurant has started preparing this order.', 409);
      const cancelled = { ...order, status: 'CANCELLED', updated_at: new Date(now()).toISOString() };
      store.updateOrder(user.id, cancelled);
      return cancelled;
    });
  }
  return {
    tools: { search_restaurants: search, get_menu: menu, add_to_cart: edit, view_cart: user => view(user),
      preview_order: preview, place_order: place, track_order: track, cancel_order: cancel },
    listOrders: user => store.listOrders(user.id).map(status),
    updateProfile(user, input) {
      const profile = normalizeProfile(input);
      store.transaction(() => {
        const cart = state(user);
        const changed = { ...user, profile };
        const snapshot = view(changed, cart);
        if (snapshot.items.length) validate(changed, snapshot);
        store.updateProfile(user.id, profile);
      });
      return profile;
    },
  };
}

export const dishNames = [...new Set([...dishes.values()].map(dish => dish.name.split(' (')[0]))];
export const restaurantNames = [...restaurants.values()].map(restaurant => restaurant.name);
export const cuisines = [...new Set([...restaurants.values()].map(restaurant => restaurant.cuisine))];
