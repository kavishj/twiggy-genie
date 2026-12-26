import { CommerceError } from './commerce.mjs';
import { maxCartQuantity } from './contracts.mjs';
import { cartChangedQuestion, resolveCartEdit } from './cart-edit.mjs';
import {
  additionsWithin, cartViolation, combineLimits, effectiveLimits, limitsFromIntent,
  tighterCap, unverifiableAllergen,
} from './cart-restrictions.mjs';
import { requestsFood } from './intent.mjs';
import { modelTranscript, resolveOfferedDish } from './model-context.mjs';
import { createModelTurn } from './model-turn.mjs';

const pageSize = 8;
const previewRequest = /\b(?:check\s*out|preview (?:my |the )?(?:cart|order)|place (?:my |the )?order)\b/i;
const reviewRequest = /\b(?:ready to order|review (?:my |the )?(?:basket|cart|order))\b/i;

const reply = (kind, message, data = {}) => ({ kind, message, ...data });
const rupees = value => `₹${value.toLocaleString('en-IN')}`;
const key = value => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const clean = values => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
const optionText = ({ dish, venue }) => `${dish.name} · ${venue.name} · ${rupees(dish.price)} · ${dish.eta_minutes} min`;
const publicDish = ({ id, name, price, spice_level, veg_type, eta_minutes, quantity }) => clean({
  id, name, price, spice_level, veg_type, eta_minutes, quantity,
});
const publicVenue = ({ id, name, cuisine, rating }) => ({ id, name, cuisine, rating });
const checked = (condition, code, message) => {
  if (!condition) throw new CommerceError(code, message);
};
const knownRejection = error => error instanceof CommerceError && !['INTERNAL_ERROR', 'TOOL_ERROR'].includes(error.code);
const foodPreference = '(?:dish|cuisine|restaurant|food|meal|item|option|spice level|flavou?r)';
const choices = new RegExp(`^(?:what|which) (?:(?:kind|type) of )?${foodPreference} (?:would you like|do you prefer|sounds good)(?: today)?\\?$`, 'i');
const generalQuestions = [choices,
  /^(?:what (?:sounds good|would you like|are you in the mood for)|which (?:one|of these) would you like)(?: today)?\?$/i,
  /^(?:would you like (?:to try )?(?:another|a different) (?:dish|cuisine|restaurant|option)|how many portions would you like)\?$/i,
];

function safeQuestion(text, hasOptions = false) {
  const candidate = text.trim();
  if (!hasOptions && /^which (?:one|of these)\b/i.test(candidate)) return null;
  return generalQuestions.some(pattern => pattern.test(candidate)) ? candidate : null;
}

export async function runModelGenie({ text, intent, user, state, browse, pendingEdit, resumingOrder, call, emit, model, requestModel, turn, signal, preview }) {
  const checkout = !browse && (previewRequest.test(text) || reviewRequest.test(text));
  state.modelLimits = combineLimits(state.modelLimits ?? {}, limitsFromIntent(intent));
  state.modelRating = Math.max(state.modelRating ?? 0, intent.rating ?? 0);
  const { chosen, ambiguous } = resolveOfferedDish(state, { text, intent, browse });
  if (ambiguous) {
    return reply('clarification', 'Which dish would you like to order?');
  }
  const canAdd = intent.action === 'order' && !browse && !checkout
    && (Boolean(chosen) || resumingOrder || requestsFood(text, intent));
  if (canAdd && !chosen) delete state.modelOptions;
  const readCart = options => call('view_cart', undefined, options);
  let cart;
  let edit;
  if (!browse && (pendingEdit || ['quantity', 'replace', 'remove'].includes(intent.action))) {
    cart = await readCart();
    edit = resolveCartEdit(cart, intent, text, pendingEdit);
    if (edit?.question) {
      state.cartEdit = edit.pending;
      return reply('clarification', edit.question);
    }
  }
  const command = edit?.intent ?? intent;
  const chatLimits = combineLimits(state.modelLimits, limitsFromIntent(command));
  const delegatedChoice = canAdd && !edit && !command.dish && /\b(?:order|get me|add|send me)\s+something\b/i.test(text)
    && Boolean(command.minSpice || command.maxSpice || command.diet || command.budget || command.eta || command.excluded.length);
  const minRating = Math.max(state.modelRating, command.rating ?? 0);
  const allowedOrderId = intent.orderId;
  const candidates = new Map(chosen ? [[chosen.dish.id, chosen]] : []);
  const options = new Map();
  const behavior = clean({
    browse_only: browse, cart_add_requested: canAdd,
    requested_dish: intent.dish, requested_restaurant: intent.restaurant,
    requested_quantity: intent.quantity,
    selected_option: chosen?.dish.id,
    selected_dish: chosen && publicDish(chosen.dish),
    cart_edit: edit && clean({ action: command.action, dish_id: edit.target.id, quantity: command.quantity,
      replacement: command.dish, restaurant_id: edit.target.restaurant_id, spice_level: edit.target.spice_level }),
  });
  const transcript = modelTranscript({ state, profile: user.profile, text, facts: behavior });
  const loop = createModelTurn({ transcript, model, requestModel, turn, signal, emit, action: intent.action,
    browse, cartEdit: Boolean(canAdd || edit || intent.action === 'clear') });
  let failure;
  let rejectedWrite;
  let attemptedWrite;
  let savedCart;
  let tracked;
  let restaurantSuggestion;
  let searchedCatalogue = false;
  let consultedTool = false;

  function record(dish, venue) {
    const option = { dish, venue };
    candidates.set(dish.id, option);
    options.set(dish.id, option);
  }

  function guardedLimits(input) {
    const confirmed = combineLimits(cart?.limits ?? {}, chatLimits);
    const merged = combineLimits(confirmed, input);
    if (input.max_total !== undefined && confirmed.max_total === undefined) {
      merged.max_total = Math.min(input.max_total, user.profile.budget);
    }
    const unknown = unverifiableAllergen(effectiveLimits(user.profile, merged));
    checked(!unknown, 'ALLERGEN_UNVERIFIED', 'The catalogue can’t verify one of the requested allergens. Which allergen should I exclude?');
    return merged;
  }

  async function catalogue(name, input) {
    cart ??= await readCart();
    const limits = guardedLimits(input);
    const effective = effectiveLimits(user.profile, limits);
    const quantity = edit?.target.quantity ?? intent.quantity ?? 1;
    const retained = cart.items.filter(item => item.id !== edit?.target.id);
    const { maxPrice, violation } = additionsWithin(effective, retained, Math.max(1, quantity));
    if (violation) throw new CommerceError(violation.code, violation.message);
    checked(maxPrice > 0, 'BUDGET_EXCEEDED', 'There is no room for another item within your budget.');
    const nameFilter = value => (command.minSpice || command.maxSpice)
      && /^(?:(?:very |extra |less |not |non )?spicy|mild)$/i.test(value ?? '') ? undefined : value;
    const filters = clean({
      ...input, ...limits,
      dish_query: command.dish ?? nameFilter(input.dish_query),
      cuisine: command.cuisine ?? input.cuisine,
      query: (name === 'search_restaurants' ? command.restaurant : undefined) ?? nameFilter(input.query),
      max_price: tighterCap(input.max_price, Math.min(maxPrice, 100_000)),
      min_rating: Math.max(input.min_rating ?? 0, minRating),
      min_spice_level: Math.max(input.min_spice_level ?? 0, command.minSpice ?? 0),
      max_spice_level: Math.min(input.max_spice_level ?? 5, command.maxSpice ?? 5),
      limit: Math.min(input.limit ?? pageSize, pageSize),
    });
    const result = await call(name, filters);
    searchedCatalogue = true;
    if (name === 'get_menu') {
      const { restaurant, dishes } = result;
      checked(restaurant.is_open && restaurant.city === user.profile.city, 'VENUE_UNAVAILABLE', 'That restaurant is unavailable for delivery.');
      checked(!cart.restaurant || restaurant.id === cart.restaurant.id, 'MIXED_RESTAURANTS', 'Order from one restaurant per cart.');
      if (restaurant.rating < filters.min_rating) return { restaurant: publicVenue(restaurant), dishes: [] };
      for (const dish of dishes) record(dish, restaurant);
      return { restaurant: publicVenue(restaurant), dishes: dishes.map(publicDish) };
    }
    const requestedVenue = intent.restaurant && key(intent.restaurant);
    if (canAdd && requestedVenue && !cart.restaurant
      && !result.restaurants.some(venue => key(venue.name) === requestedVenue)) {
      const number = requestedVenue.match(/\b(\d{1,3})$/)?.[1];
      if (number) {
        const id = `R${number.padStart(3, '0')}`;
        const nearby = await call('search_restaurants', { ...filters, query: id, limit: pageSize });
        restaurantSuggestion = nearby.restaurants.find(venue => venue.id === id && key(venue.name) !== requestedVenue)?.name;
      }
    }
    const venues = result.restaurants.filter(venue => !cart.restaurant || venue.id === cart.restaurant.id);
    return { restaurants: venues.map(venue => {
      for (const dish of venue.matching_dishes) record(dish, venue);
      return { ...publicVenue(venue), matching_dishes: venue.matching_dishes.map(publicDish) };
    }) };
  }

  async function writeCart(input) {
    cart ??= await readCart();
    const operation = input.operation;
    const expected = edit ? { quantity: 'set', remove: 'set', replace: 'replace' }[command.action]
      : intent.action === 'clear' ? 'clear' : canAdd ? 'add' : null;
    checked(!browse && operation === expected, 'EDIT_NOT_REQUESTED', 'That cart change was not requested.');
    const limits = guardedLimits(input);
    let args = { ...limits, operation, expected_revision: cart.revision };
    if (operation === 'set') {
      const quantity = command.action === 'remove' ? 0 : command.quantity;
      checked(input.dish_id === edit.target.id && (input.quantity === undefined || input.quantity === quantity),
        'WRONG_TARGET', 'Review the requested item and quantity before trying again.');
      args = { ...args, dish_id: edit.target.id, quantity };
    }
    if (operation === 'replace' || operation === 'add') {
      const option = candidates.get(input.dish_id);
      checked(option, 'DISH_NOT_VERIFIED', 'Look up the dish in a live menu before changing the cart.');
      const { dish, venue } = option;
      checked(venue.rating >= minRating, 'RATING_MISMATCH', 'That restaurant is rated below your requested minimum.');
      checked(!chosen || dish.id === chosen.dish.id, 'WRONG_DISH', 'That dish does not match the option you selected.');
      checked(!command.dish || key(dish.name).includes(key(command.dish)), 'WRONG_DISH', 'That dish does not match the request.');
      checked(!command.restaurant || key(venue.name) === key(command.restaurant), 'WRONG_RESTAURANT', 'That restaurant does not match the request.');
      checked(!command.cuisine || key(venue.cuisine) === key(command.cuisine) || command.dish,
        'WRONG_CUISINE', 'That cuisine does not match the request.');
      checked(dish.spice_level >= (command.minSpice ?? 0) && dish.spice_level <= (command.maxSpice ?? 5),
        'SPICE_MISMATCH', 'That dish does not match the requested spice level.');
      let quantity = command.quantity ?? 1;
      if (operation === 'replace') {
        checked(input.replace_dish_id === edit.target.id && dish.id !== edit.target.id, 'WRONG_TARGET', 'Review which item to swap.');
        checked(!command.maxSpice || dish.spice_level < edit.target.spice_level, 'SPICE_MISMATCH', 'That replacement is not less spicy.');
        quantity = command.quantity ?? edit.target.quantity;
        args.replace_dish_id = edit.target.id;
      }
      args = { ...args, dish_id: dish.id, quantity };
    }
    signal.throwIfAborted();
    attemptedWrite = { name: 'add_to_cart' };
    try {
      savedCart = await call('add_to_cart', clean(args));
    } catch (error) {
      if (knownRejection(error)) attemptedWrite = undefined;
      throw error;
    }
  }

  async function previewCart() {
    const reviewed = savedCart ?? cart ?? await readCart();
    checked(!reviewed.restaurant || reviewed.restaurant.rating >= minRating,
      'RATING_MISMATCH', 'That restaurant is rated below your requested minimum.');
    const limits = effectiveLimits(user.profile, combineLimits(reviewed.limits, chatLimits));
    const violation = cartViolation(reviewed.items, reviewed.total, reviewed.eta_minutes, limits);
    if (violation) throw new CommerceError(violation.code, violation.message);
    const result = await preview(limits.exclude_allergens, reviewed.revision);
    delete state.modelOptions;
    return result;
  }

  async function terminal(question, streamed = false) {
    const offered = [...options.values()].slice(0, 4);
    if (!savedCart && !rejectedWrite && delegatedChoice && offered.length) {
      await writeCart({ operation: 'add', dish_id: offered[0].dish.id });
    }
    if (savedCart) {
      delete state.question;
      delete state.cartEdit;
      if (savedCart.items.length) return previewCart();
      delete state.modelOptions;
      return reply('cart', 'Your cart is empty.', { cart: savedCart });
    }
    if (rejectedWrite) {
      return reply('unavailable', rejectedWrite.message);
    }
    const followup = safeQuestion(question, offered.length > 0);
    if (canAdd && searchedCatalogue && !offered.length) {
      const message = `I couldn’t find ${intent.dish ?? 'a dish'} that matches your delivery area and preferences. Would you like to try a different dish?`;
      return reply('unavailable', message);
    }
    if (offered.length && (browse || !canAdd)) {
      state.modelOptions = offered;
      const list = offered.map(optionText).join('\n');
      const message = followup ? `${list}\n${followup}` : list;
      return reply('options', message, { options: offered });
    }
    if (followup || !options.size && !consultedTool) {
      const message = followup ?? 'What sounds good today—a particular dish or a cuisine?';
      if (canAdd) state.question = intent;
      return reply('clarification', message, { streamed });
    }
    return reply('unavailable', 'I didn’t find a matching option to add. Would you like to try a different dish?');
  }

  async function askQuestion() {
    let buffer = '';
    let question;
    const decision = await loop.decide(chunk => {
      if (question || buffer.length > 200 || signal.aborted) return;
      buffer += chunk;
      question = safeQuestion(buffer);
      if (question) emit('text', { text: question });
    });
    return terminal(question ?? decision.text, Boolean(question));
  }

  try {
    if (checkout) return await previewCart();
    if ((canAdd || edit) && command.quantity !== undefined
      && (!Number.isSafeInteger(command.quantity) || command.quantity < 1 || command.quantity > maxCartQuantity)) {
      return reply('unavailable', `Choose a quantity from 1 to ${maxCartQuantity} portions.`);
    }
    while (true) {
      const decision = await loop.decide();
      if (!decision.action) {
        if (safeQuestion(decision.text, options.size > 0) || searchedCatalogue || rejectedWrite) return await terminal(decision.text);
        return await askQuestion();
      }
      const { name, input } = decision.action;
      signal.throwIfAborted();
      let result;
      try {
        if (name === 'search_restaurants' || name === 'get_menu') result = await catalogue(name, input);
        if (name === 'add_to_cart') await writeCart(input);
        if (name === 'view_cart') {
          cart = await readCart();
          const message = cart.items.length ? `${cart.items.map(item => `${item.quantity} × ${item.name}`).join(', ')}. Total ${rupees(cart.total)}.` : 'Your cart is empty.';
          return reply('cart', message, { cart });
        }
        if (name === 'track_order') {
          checked(!input.order_id || input.order_id === allowedOrderId, 'ORDER_NOT_VERIFIED', 'Use the order ID given by the customer.');
          tracked = await call('track_order', clean({ order_id: allowedOrderId }));
          if (intent.action === 'track') {
            const message = `Your order from ${tracked.restaurant.name} is ${tracked.status.toLowerCase().replaceAll('_', ' ')}.`;
            return reply('tracking', message, { order: tracked });
          }
          result = { order_id: tracked.order_id, status: tracked.status };
        }
        if (name === 'cancel_order') {
          checked(!browse && intent.action === 'cancel', 'CANCELLATION_NOT_REQUESTED', 'The customer did not request cancellation.');
          const orderId = allowedOrderId ?? tracked?.order_id;
          checked(orderId && (!input.order_id || input.order_id === orderId), 'ORDER_NOT_VERIFIED', 'Look up the requested order before cancellation.');
          signal.throwIfAborted();
          attemptedWrite = { name, orderId };
          const order = await call(name, { order_id: orderId });
          return reply('cancelled', `Your order from ${order.restaurant.name} was cancelled.`, { order });
        }
      } catch (error) {
        if (!knownRejection(error) || error.code === 'CART_CHANGED') throw error;
        if ((name === 'search_restaurants' || name === 'get_menu') &&
          ['BUDGET_EXCEEDED', 'ALLERGEN_UNVERIFIED', 'ALLERGEN_BLOCKED', 'DIET_BLOCKED', 'ETA_EXCEEDED'].includes(error.code)) {
          return reply('unavailable', error.message);
        }
        if (name === 'cancel_order' && attemptedWrite?.name === name) attemptedWrite = undefined;
        if (['add_to_cart', 'cancel_order'].includes(name)) rejectedWrite = error;
        if (name === 'track_order' && intent.action === 'track') return reply('unavailable', error.message);
        result = { error: { code: error.code } };
      }
      if (savedCart) return await terminal('');
      if (restaurantSuggestion) {
        state.question = { ...intent, restaurant: undefined };
        state.restaurantSuggestion = restaurantSuggestion;
        const message = `I couldn’t find ${intent.restaurant}. Did you mean ${restaurantSuggestion}?`;
        return reply('clarification', message);
      }
      consultedTool = true;
      transcript.record(decision.action, result);
    }
  } catch (error) {
    if (error?.code === 'CART_CHANGED') {
      const current = await readCart().catch(() => undefined);
      return reply('clarification', cartChangedQuestion, { cart: current });
    }
    if (savedCart) {
      delete state.preview;
      failure = 'PREVIEW_FAILED';
      const detail = knownRejection(error) ? error.message : 'I couldn’t prepare a checkout preview. Say “checkout” to try again.';
      const saved = savedCart.items.map(item => `${item.quantity} × ${item.name}`).join(', ');
      return reply('cart', `Your cart was saved with ${saved}. ${detail}`, { cart: savedCart });
    }
    if (knownRejection(error) && !attemptedWrite) {
      return reply('unavailable', error.message);
    }
    if (attemptedWrite) failure = 'TOOL_OUTCOME_UNKNOWN';
    else if (error?.code === 'rate_limit') failure = 'MODEL_RATE_LIMIT';
    else if (error?.code === 'timeout' || error?.name === 'TimeoutError' || signal.reason?.name === 'TimeoutError') failure = 'MODEL_TIMEOUT';
    else if (error?.code === 'aborted' || signal.aborted) failure = 'TURN_ABORTED';
    else if (error?.code === 'invalid_stream' || error?.code === 'incomplete_stream') failure = 'INVALID_MODEL_RESPONSE';
    else if (['MODEL_LIMIT', 'INVALID_MODEL_RESPONSE'].includes(error?.message)) failure = error.message;
    else failure = 'MODEL_UNAVAILABLE';
    delete state.preview;
    if (attemptedWrite?.name === 'cancel_order') {
      const order = await call('track_order', { order_id: attemptedWrite.orderId }, { verify: true }).catch(() => undefined);
      const message = order?.status === 'CANCELLED' ? `Your order from ${order.restaurant.name} was cancelled.`
        : 'I couldn’t verify cancellation. Check your order status before trying again.';
      return reply(order?.status === 'CANCELLED' ? 'cancelled' : 'unavailable', message, { order });
    }
    if (attemptedWrite) {
      const current = await readCart({ verify: true }).catch(() => undefined);
      const message = current ? `Your saved cart has ${current.items.length ? current.items.map(item => `${item.quantity} × ${item.name}`).join(', ') : 'no items'}. Review it before retrying or say “checkout” for a fresh preview.`
        : 'I couldn’t verify your saved cart. Open the cart and review it before trying again.';
      return reply('unavailable', message, { cart: current });
    }
    return reply('unavailable', failure === 'MODEL_RATE_LIMIT'
      ? 'Genie is receiving too many requests right now. Try again shortly.'
      : 'I couldn’t finish that request. Try again or open your cart to review what’s saved.');
  } finally {
    loop.finish(failure);
  }
}
