import { CommerceError, highValue } from './commerce.mjs';
import { affirmative, interpretWithModel, negative, parseIntent } from './intent.mjs';

const rupees = value => `₹${value.toLocaleString('en-IN')}`;
const cartLine = cart => cart.items.map(item => `${item.quantity} × ${item.name}`).join(', ');
const orderStatus = status => status.toLowerCase().replaceAll('_', ' ');
const itemMatches = (item, term) => item.name.toLowerCase().includes(term.toLowerCase());
const tokenKey = value => value.toLowerCase().replace(/ \(.+\)$/, '');
const blank = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
const limits = (intent, previous = {}) => blank({
  diet: intent.diet,
  exclude_allergens: [...new Set([...previous.exclude_allergens ?? [], ...intent.excluded])],
  max_eta_minutes: intent.eta,
  max_total: intent.budget,
});

export async function runGenie({ text, user, state, call, emit, model }) {
  const reply = (kind, message, data = {}) => ({ kind, message, ...data });

  async function preview() {
    const result = await call('preview_order');
    state.preview = result;
    const { cart, requires_additional_confirmation: extra } = result;
    const summary = `${cartLine(cart)} from ${cart.restaurant.name}. Total ${rupees(cart.total)}. Estimated delivery in ${cart.eta_minutes} min to ${cart.address}.`;
    return extra
      ? reply('high_value', `${summary} This is above ₹2,000. Do you approve the higher total?`, { preview: result })
      : reply('preview', `${summary} Place this order?`, { preview: result });
  }

  try {
    const suggested = state.restaurantSuggestion;
    delete state.restaurantSuggestion;
    if (suggested && affirmative(text) && !state.preview) text = `order from ${suggested}`;
    if (affirmative(text)) {
      const previous = state.preview;
      if (!previous) return reply('clarification', 'What would you like to order?');
      if (previous.requires_additional_confirmation) {
        const refreshed = await call('preview_order', { acknowledge_confirmation_id: previous.confirmation_id });
        state.preview = refreshed;
        return reply('preview',
          `You approved the higher total of ${rupees(refreshed.cart.total)} for ${cartLine(refreshed.cart)}. Place this order?`,
          { preview: refreshed });
      }
      delete state.preview;
      const order = await call('place_order', { confirmation_id: previous.confirmation_id });
      const cart = await call('view_cart').catch(() => undefined);
      return reply('placed', `Order placed with ${order.restaurant.name}. Estimated delivery in ${order.eta_minutes} min.`, { order, cart });
    }
    delete state.preview;
    if (negative(text)) {
      delete state.question;
      return suggested ? reply('clarification', 'Which restaurant did you have in mind?')
        : reply('declined', 'Your order is on hold. Your items are still in the cart.');
    }

    let intent = parseIntent(text);
    if (state.question && intent.action === 'order') {
      const previous = state.question;
      intent = { ...previous, ...blank(intent),
        excluded: [...new Set([...previous.excluded, ...intent.excluded])] };
    }
    delete state.question;
    if (intent.action === 'track') {
      const order = await call('track_order', blank({ order_id: intent.orderId }));
      return reply('tracking', `Your order from ${order.restaurant.name} is ${orderStatus(order.status)}.`, { order });
    }
    if (intent.action === 'cancel') {
      const tracked = await call('track_order', blank({ order_id: intent.orderId }));
      const order = await call('cancel_order', { order_id: tracked.order_id });
      return reply('cancelled', `Your order from ${order.restaurant.name} was cancelled.`, { order });
    }
    if (intent.action === 'clear') {
      const cart = await call('add_to_cart', { operation: 'clear' });
      return reply('cart', 'Your cart is empty.', { cart });
    }
    const cart = await call('view_cart');
    if (intent.action === 'view') {
      return reply('cart', cart.items.length ? `${cartLine(cart)}. Total ${rupees(cart.total)}.` : 'Your cart is empty.', { cart });
    }
    if (/\b(?:check\s*out|preview (?:my |the )?order|place (?:my |the )?order)\b/i.test(text) && cart.items.length) {
      return preview();
    }
    if (['quantity', 'remove', 'replace'].includes(intent.action)) {
      const label = intent.action === 'replace' ? intent.replace : intent.dish;
      const targets = label ? cart.items.filter(item => itemMatches(item, label)) : cart.items;
      if (targets.length !== 1) {
        return reply('clarification', cart.items.length ? 'Which item in your cart should I change?' : 'Which dish would you like to order?');
      }
      const target = targets[0];
      const restrictions = limits(intent, cart.limits);
      if (intent.action === 'remove' || intent.action === 'quantity') {
        if (intent.action === 'quantity' && !intent.quantity) return reply('clarification', 'How many portions would you like?');
        const changed = await call('add_to_cart', {
          ...restrictions, dish_id: target.id, operation: 'set',
          quantity: intent.action === 'remove' ? 0 : intent.quantity,
        });
        return changed.items.length ? preview() : reply('cart', 'Your cart is empty.', { cart: changed });
      }
      if (intent.maxSpice && target.spice_level === 0) {
        return reply('unavailable', 'This dish already has the lowest spice level. Would you like to swap it for something else?');
      }
      const available = await call('get_menu', blank({
        ...restrictions, restaurant_id: target.restaurant_id, dish_query: intent.dish,
        max_spice_level: intent.maxSpice ? Math.min(intent.maxSpice, target.spice_level - 1) : undefined,
        max_price: Math.max(1, Math.floor(((cart.limits.max_total ?? user.profile.budget) - cart.total + target.line_total) / target.quantity)),
      }));
      const replacement = available.dishes.find(item => item.id !== target.id);
      if (!replacement) return reply('unavailable', 'I couldn’t find a matching swap at this restaurant. What else would you like to try?');
      await call('add_to_cart', { ...restrictions, dish_id: replacement.id, replace_dish_id: target.id, operation: 'replace' });
      return preview();
    }

    const specific = () => Boolean(intent.dish || intent.cuisine || intent.restaurant || intent.meal
      || intent.minSpice || intent.maxSpice || intent.diet || intent.excluded.length || intent.budget || intent.eta);
    if (!specific() && model?.key) {
      try {
        const interpretation = await interpretWithModel(text, model);
        emit('usage', interpretation.usage);
        const { browse, ...fields } = interpretation.fields;
        intent = { ...intent, ...blank(Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? undefined]))),
          action: browse ? 'browse' : intent.action };
      } catch {
        emit('usage', { cost: null, error: 'MODEL_UNAVAILABLE' });
      }
    }
    if (!specific()) {
      state.question = intent;
      return reply('clarification', 'What sounds good today—a particular dish or a cuisine?');
    }

    const quantity = intent.quantity ?? 1;
    const availableBudget = (intent.budget ?? cart.limits.max_total ?? user.profile.budget) - cart.total;
    const pricePerDish = Math.floor(availableBudget / quantity);
    const fixedBulk = !intent.budget && !cart.items.length && intent.dish && quantity >= 5;
    const restrictions = limits(intent, cart.limits);
    const search = blank({
      ...restrictions, query: intent.restaurant,
      dish_query: intent.dish, cuisine: intent.dish ? undefined : intent.cuisine,
      max_price: fixedBulk ? undefined : Math.max(1, pricePerDish),
      min_rating: intent.rating, min_spice_level: intent.minSpice, max_spice_level: intent.maxSpice, limit: 20,
    });
    let venues;
    if (cart.restaurant && !intent.restaurant) {
      const menu = await call('get_menu', { ...search, restaurant_id: cart.restaurant.id });
      venues = !intent.cuisine || tokenKey(menu.restaurant.cuisine) === tokenKey(intent.cuisine)
        ? [{ ...menu.restaurant, matching_dishes: menu.dishes }] : [];
    } else {
      venues = (await call('search_restaurants', search)).restaurants
        .filter(venue => !intent.restaurant || tokenKey(venue.name) === tokenKey(intent.restaurant));
    }
    const candidates = venues.flatMap(venue => venue.matching_dishes.map(dish => ({ dish, venue })))
      .filter(({ dish }) => dish.price <= pricePerDish || (fixedBulk && dish.price * quantity > highValue))
      .sort((a, b) => {
        if (fixedBulk && (a.dish.price <= pricePerDish) !== (b.dish.price <= pricePerDish)) {
          return a.dish.price <= pricePerDish ? -1 : 1;
        }
        if (fixedBulk) return a.dish.price - b.dish.price;
        const exact = item => intent.dish && tokenKey(item.dish.name) === tokenKey(intent.dish) ? 1 : 0;
        return exact(b) - exact(a) || b.dish.rating - a.dish.rating
          || a.dish.price - b.dish.price || a.dish.eta_minutes - b.dish.eta_minutes;
      });
    if (!candidates.length) {
      if (intent.restaurant && !venues.length) {
        const number = intent.restaurant.match(/\b(\d{1,3})$/)?.[1];
        if (number) {
          const nearby = await call('search_restaurants', { query: `R${number.padStart(3, '0')}`, limit: 1 });
          const [venue] = nearby.restaurants;
          if (venue) {
            state.question = { ...intent, restaurant: undefined };
            state.restaurantSuggestion = venue.name;
            return reply('clarification', `I couldn’t find ${intent.restaurant}. Did you mean ${venue.name}?`);
          }
        }
      }
      const detail = intent.restaurant ? ` at ${intent.restaurant}` : '';
      return reply('unavailable', `I couldn’t find ${intent.dish ?? 'a dish'}${detail} that matches your delivery area and preferences. Would you like to try another dish?`);
    }
    if (intent.action === 'browse') {
      const options = candidates.slice(0, 4);
      return reply('options', options.map(({ dish, venue }) =>
        `${dish.name} · ${venue.name} · ${rupees(dish.price)} · ${dish.eta_minutes} min`).join('\n'), { options });
    }
    const [{ dish }] = candidates;
    const quote = dish.price * quantity;
    await call('add_to_cart', {
      ...restrictions, dish_id: dish.id, quantity,
      ...(fixedBulk && quote > highValue ? { max_total: quote } : {}),
    });
    return preview();
  } catch (error) {
    if (!(error instanceof CommerceError)) throw error;
    if (error.code === 'INVALID_CONFIRMATION') {
      delete state.preview;
      return reply('unavailable', 'That preview is no longer valid. Say “checkout” to review the current cart.');
    }
    return reply('unavailable', error.message);
  }
}
