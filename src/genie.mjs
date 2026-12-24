import { CommerceError } from './commerce.mjs';
import { maxCartQuantity } from './contracts.mjs';
import { affirmative, explicitlyBrowsing, negative, parseIntent, requestsFood } from './intent.mjs';
import { parseAllergenList, readIngredientExclusions } from './allergy-intent.mjs';
import { cartChangedQuestion, resolveCartEdit } from './cart-edit.mjs';
import { additionsWithin, combineLimits, effectiveLimits, limitsFromIntent, mergeIntentLimits } from './cart-restrictions.mjs';
import { runModelGenie } from './model-genie.mjs';

const rupees = value => `₹${value.toLocaleString('en-IN')}`;
const cartLine = cart => cart.items.map(item => `${item.quantity} × ${item.name}`).join(', ');
const orderStatus = status => status.toLowerCase().replaceAll('_', ' ');
const tokenKey = value => value.toLowerCase().replace(/ \(.+\)$/, '');
const blank = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
const union = (a, b) => [...new Set([...a ?? [], ...b ?? []])];

export async function runGenie({ text, confirmationId, user, state, call, emit, model, requestModel, turn, signal }) {
  const reply = (kind, message, data = {}) => ({ kind, message, ...data });
  const stalePreview = () => reply('unavailable', 'That preview is no longer valid. Say “checkout” to review the current cart.');
  const allergyLimits = () => ({ exclude_allergens: state.allergens ?? [] });
  function selectionFilters(restrictions, retainedItems, quantity) {
    const effective = effectiveLimits(user.profile, restrictions);
    const { violation, maxPrice } = additionsWithin(effective, retainedItems, quantity);
    if (violation) throw new CommerceError(violation.code, violation.message);
    if (maxPrice < 1) {
      throw new CommerceError('BUDGET_EXCEEDED', `There isn’t enough room in the ₹${effective.max_total} budget for that request.`);
    }
    return { ...effective, max_price: maxPrice };
  }
  function abandonPendingEdit() {
    delete state.question;
    delete state.cartEdit;
    delete state.modelOptions;
    delete state.restaurantSuggestion;
    if (state.allergyQuestion) delete state.allergyQuestion.intent;
  }

  async function preview(excluded = state.allergens ?? [], expectedRevision) {
    const result = await call('preview_order', { exclude_allergens: excluded });
    const { cart, requires_additional_confirmation: extra } = result;
    if (expectedRevision !== undefined && cart.revision !== expectedRevision) {
      throw new CommerceError('CART_CHANGED', cartChangedQuestion);
    }
    state.preview = result;
    const summary = `${cartLine(cart)} from ${cart.restaurant.name}. Total ${rupees(cart.total)}. Estimated delivery in ${cart.eta_minutes} min to ${cart.address}.`;
    return extra
      ? reply('high_value', `${summary} This is above ₹2,000. Do you approve the higher total?`, { preview: result })
      : reply('preview', `${summary} Place this order?`, { preview: result });
  }

  try {
    if ((affirmative(text) || negative(text)) && confirmationId !== undefined
      && confirmationId !== (state.preview?.confirmation_id ?? null)) {
      return stalePreview();
    }
    const suggested = state.restaurantSuggestion;
    const acceptedSuggestion = suggested && affirmative(text) && !state.preview;
    if (acceptedSuggestion) {
      delete state.restaurantSuggestion;
      text = `order from ${suggested}`;
    }
    if (affirmative(text)) {
      const previous = state.preview;
      if (!previous || model?.key && confirmationId !== previous.confirmation_id) return stalePreview();
      if (previous.requires_additional_confirmation) {
        const refreshed = await call('preview_order', {
          ...allergyLimits(), acknowledge_confirmation_id: previous.confirmation_id,
        });
        state.preview = refreshed;
        return reply('preview',
          `You approved the higher total of ${rupees(refreshed.cart.total)} for ${cartLine(refreshed.cart)}. Place this order?`,
          { preview: refreshed });
      }
      delete state.preview;
      let order;
      let cart;
      try {
        order = await call('place_order', { confirmation_id: previous.confirmation_id });
      } catch (error) {
        if (error instanceof CommerceError && !['INTERNAL_ERROR', 'TOOL_ERROR'].includes(error.code)) throw error;
        const tracked = await call('track_order', undefined, { verify: true }).catch(() => null);
        cart = await call('view_cart', undefined, { verify: true }).catch(() => undefined);
        if (tracked?.revision !== previous.cart.revision) {
          return reply('unavailable', 'I couldn’t verify whether the order was placed. Check your order history before trying again.', { cart });
        }
        order = tracked;
      }
      cart ??= await call('view_cart').catch(() => undefined);
      return reply('placed', `Order placed with ${order.restaurant.name}. Estimated delivery in ${order.eta_minutes} min.`, { order, cart });
    }
    delete state.preview;
    if (negative(text)) {
      abandonPendingEdit();
      return suggested ? reply('clarification', 'Which restaurant did you have in mind?')
        : reply('declined', 'Your order is on hold. Your items are still in the cart.');
    }

    let intent = parseIntent(text);
    if (model?.key && intent.action !== 'decline') {
      const ingredients = readIngredientExclusions(text);
      if (ingredients) {
        const allergy = intent.allergy;
        intent.allergy = {
          excluded: union(allergy?.excluded, ingredients.excluded),
          unknown: union(allergy?.unknown, ingredients.unknown),
          unspecified: allergy && !allergy.excluded.length && !allergy.unknown.length,
        };
      }
    }
    const declined = intent.action === 'decline';
    if (declined) {
      abandonPendingEdit();
      if (!intent.allergy) return reply('declined', 'Okay, I’ll leave your cart and orders as they are.');
    }
    const pending = state.allergyQuestion;
    if (pending || intent.allergy) {
      const list = intent.allergy ?? parseAllergenList(text);
      const correction = /^\s*(?:actually\b|correction\b)/i.test(text) && intent.allergy;
      const unknown = union(correction ? [] : pending?.unknown, intent.allergy ? list.unknown : []);
      state.allergens = union(state.allergens, list.excluded);
      if (unknown.length || !list.excluded.length || list.unknown.length || list.unspecified) {
        state.allergyQuestion = {
          // A bare answer fills in the allergen without replacing the original request.
          intent: pending ? pending.intent : intent,
          text: pending?.text ?? text,
          unknown,
        };
        if (unknown.length) {
          return reply('clarification', 'The catalogue can’t verify one or more of those allergens. Can you clarify the allergy before I continue?');
        }
        return reply('clarification', 'Which allergens should I exclude?');
      }
      delete state.allergyQuestion;
      if (pending) {
        if (!pending.intent) return reply('clarification', 'What would you like to order?');
        intent = pending.intent;
        text = pending.text;
      }
    }
    if (declined || intent.action === 'decline') return reply('declined', 'Okay, I’ll leave your cart and orders as they are.');
    const pendingEdit = state.cartEdit;
    if (model?.key) {
      const browse = intent.action === 'browse' || explicitlyBrowsing(text);
      const previous = state.question;
      const resumingOrder = !browse && previous?.action === 'order' && intent.action === 'order'
        && (acceptedSuggestion || !intent.explicitOrder && Boolean(intent.dish || intent.cuisine || intent.restaurant || intent.meal));
      if (resumingOrder) {
        intent = { ...previous, ...blank(intent), ...mergeIntentLimits(previous, intent) };
      } else if (!browse && (intent.action === 'clear' || intent.action === 'order' && requestsFood(text, intent))) {
        delete state.question;
        delete state.restaurantSuggestion;
      }
      if (!browse && (intent.action === 'clear' || intent.action === 'order' && intent.explicitOrder)) delete state.cartEdit;
      intent.excluded = union(intent.excluded, state.allergens);
      return await runModelGenie({ text, intent, user, state, browse, pendingEdit: state.cartEdit, resumingOrder,
        call, emit, model, requestModel, turn, signal, preview });
    }
    delete state.restaurantSuggestion;
    delete state.cartEdit;
    if (state.question && intent.action === 'order') {
      const previous = state.question;
      intent = { ...previous, ...blank(intent), ...mergeIntentLimits(previous, intent) };
    }
    delete state.question;
    const hasExplicitExclusion = !intent.allergy && intent.excluded.length > 0;
    intent.excluded = union(intent.excluded, state.allergens ?? []);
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
      return await preview(intent.excluded);
    }
    const resolvedEdit = resolveCartEdit(cart, intent, text, pendingEdit);
    if (resolvedEdit) {
      if (resolvedEdit.question) {
        state.cartEdit = resolvedEdit.pending;
        return reply('clarification', resolvedEdit.question);
      }
      const { target, intent: edit } = resolvedEdit;
      const restrictions = combineLimits(cart.limits, limitsFromIntent(edit));
      if (edit.action === 'remove' || edit.action === 'quantity') {
        const changed = await call('add_to_cart', {
          ...restrictions, dish_id: target.id, operation: 'set',
          quantity: edit.action === 'remove' ? 0 : edit.quantity,
          expected_revision: cart.revision,
        });
        return changed.items.length ? await preview() : reply('cart', 'Your cart is empty.', { cart: changed });
      }
      if (edit.maxSpice && target.spice_level === 0) {
        return reply('unavailable', 'This dish already has the lowest spice level. Would you like to swap it for something else?');
      }
      const retained = cart.items.filter(item => item.id !== target.id);
      const filters = selectionFilters(restrictions, retained, target.quantity);
      const available = await call('get_menu', blank({
        ...filters, restaurant_id: target.restaurant_id, dish_query: edit.dish,
        min_spice_level: edit.minSpice,
        max_spice_level: edit.maxSpice ? Math.min(edit.maxSpice, target.spice_level - 1) : undefined,
      }));
      const replacement = available.dishes.find(item => item.id !== target.id);
      if (!replacement) return reply('unavailable', 'I couldn’t find a matching swap at this restaurant. What else would you like to try?');
      await call('add_to_cart', {
        ...restrictions, dish_id: replacement.id, replace_dish_id: target.id, operation: 'replace',
        expected_revision: cart.revision,
      });
      return await preview();
    }

    const specific = () => Boolean(intent.dish || intent.cuisine || intent.restaurant || intent.meal
      || intent.minSpice || intent.maxSpice || intent.diet || intent.budget || intent.eta
      || hasExplicitExclusion);
    if (!specific()) {
      state.question = intent;
      return reply('clarification', 'What sounds good today—a particular dish or a cuisine?');
    }

    const quantity = intent.quantity ?? 1;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > maxCartQuantity) {
      return reply('unavailable', `Choose a quantity from 1 to ${maxCartQuantity} portions.`);
    }
    const restrictions = combineLimits(cart.limits, limitsFromIntent(intent));
    const filters = selectionFilters(restrictions, cart.items, quantity);
    const search = blank({
      ...filters, query: intent.restaurant,
      dish_query: intent.dish, cuisine: intent.dish ? undefined : intent.cuisine,
      min_rating: intent.rating, min_spice_level: intent.minSpice, max_spice_level: intent.maxSpice, limit: 20,
    });
    let venues;
    if (cart.restaurant) {
      if (intent.restaurant && tokenKey(intent.restaurant) !== tokenKey(cart.restaurant.name)) {
        return reply('unavailable', `Your cart is from ${cart.restaurant.name}. You can empty it before switching restaurants.`);
      }
      const menu = await call('get_menu', { ...search, query: undefined, restaurant_id: cart.restaurant.id });
      venues = !intent.cuisine || tokenKey(menu.restaurant.cuisine) === tokenKey(intent.cuisine)
        ? [{ ...menu.restaurant, matching_dishes: menu.dishes }] : [];
    } else {
      venues = (await call('search_restaurants', search)).restaurants
        .filter(venue => !intent.restaurant || tokenKey(venue.name) === tokenKey(intent.restaurant));
    }
    const candidates = venues.flatMap(venue => venue.matching_dishes.map(dish => ({ dish, venue })))
      .sort((a, b) => {
        const exact = item => intent.dish && tokenKey(item.dish.name) === tokenKey(intent.dish) ? 1 : 0;
        return exact(b) - exact(a) || b.dish.rating - a.dish.rating
          || a.dish.price - b.dish.price || a.dish.eta_minutes - b.dish.eta_minutes;
      });
    if (!candidates.length) {
      if (intent.restaurant && !venues.length) {
        const number = intent.restaurant.match(/\b(\d{1,3})$/)?.[1];
        if (number) {
          const nearby = await call('search_restaurants', { ...filters, query: `R${number.padStart(3, '0')}`, limit: 1 });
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
    await call('add_to_cart', blank({
      ...restrictions, dish_id: dish.id, quantity,
      expected_revision: cart.items.length ? cart.revision : undefined,
    }));
    return await preview();
  } catch (error) {
    if (!(error instanceof CommerceError)) throw error;
    if (error.code === 'INVALID_CONFIRMATION') {
      delete state.preview;
      return stalePreview();
    }
    if (error.code === 'CART_CHANGED') return reply('clarification', cartChangedQuestion);
    return reply('unavailable', error.message);
  }
}
