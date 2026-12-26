import { explicitlyBrowsing, requestsFood } from './intent.mjs';
import { mergeIntentLimits } from './cart-restrictions.mjs';
import { resolveOfferedDish } from './model-context.mjs';

const checkoutRequest = /\b(?:check\s*out|preview (?:my |the )?(?:cart|order)|place (?:my |the )?order|ready to order|review (?:my |the )?(?:basket|cart|order))\b/i;
const generic = new Set('please can could would you i me get bring send order add want like some something anything a an the to eat nice good great tasty delicious hungry food surprise today now for am im id really different yummy'.split(' '));
const words = value => value.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Only skip interpretation for the checkout command itself. Additional
// customer text, including non-English text, may introduce a new condition.
export function plainCheckout(text, address) {
  const command = text.trim().toLowerCase();
  const match = command.match(checkoutRequest);
  if (!match || match.index !== 0) return false;
  const rest = command.slice(match[0].length).trim();
  return !rest || rest === 'to ' + address.toLowerCase();
}

// A preference is a structured filter only when it can be enforced by the catalogue.
// Never drop an unfamiliar dish name, an ingredient or a restaurant from a query.
export function preferenceOnly(value, intent) {
  if (!value) return false;
  const allowed = new Set(['a', 'an', 'some', 'something', 'anything', 'meal', 'food', 'dish', 'dishes', 'options']);
  if (intent.meal) allowed.add(intent.meal);
  if (intent.cuisine) for (const word of words(intent.cuisine).split(' ')) allowed.add(word);
  if (intent.diet) allowed.add(intent.diet);
  if (intent.diet === 'veg') allowed.add('vegetarian');
  if (intent.minSpice || intent.maxSpice) {
    for (const word of ['light', 'mild', 'very', 'extra', 'less', 'not', 'non', 'spicy']) allowed.add(word);
  }
  if (intent.excluded.length) {
    for (const word of ['free', 'without', 'no', ...intent.excluded]) allowed.add(word);
  }
  return words(value).split(' ').every(word => allowed.has(word));
}

export function resolveOrderingRequest({ state, text, intent, acceptedSuggestion }) {
  const browse = intent.action === 'browse' || explicitlyBrowsing(text);
  const previous = state.question;
  const correction = acceptedSuggestion && previous?.correction;
  const resuming = !browse && previous?.action === 'order' && intent.action === 'order'
    && (acceptedSuggestion || !intent.explicitOrder && Boolean(intent.dish || intent.cuisine || intent.restaurant || intent.meal));
  if (resuming) {
    const supplied = Object.fromEntries(Object.entries(intent).filter(([, value]) => value !== undefined));
    intent = { ...previous, ...supplied, ...mergeIntentLimits(previous, intent) };
    if (acceptedSuggestion) intent.restaurant = acceptedSuggestion;
    delete intent.correction;
    delete state.question;
  } else if (!browse && (intent.action === 'clear' || intent.action === 'order' && requestsFood(text, intent))) {
    delete state.question;
    delete state.restaurantSuggestion;
  }
  if (!browse && (intent.action === 'clear' || intent.action === 'order' && intent.explicitOrder)) delete state.cartEdit;
  const explicitExclusions = intent.excluded.length > 0;
  intent = { ...intent, excluded: [...new Set([...intent.excluded, ...state.allergens ?? []])] };
  const { chosen, ambiguous } = resolveOfferedDish(state, { text, intent, browse });
  const checkout = !browse && (checkoutRequest.test(text)
    || Boolean(state.pendingReview && intent.action === 'order' && !intent.explicitOrder));
  const canAdd = intent.action === 'order' && !browse && !checkout
    && (Boolean(chosen) || resuming || requestsFood(text, intent));
  if (canAdd && !chosen) delete state.modelOptions;
  const constrained = Boolean(intent.minSpice || intent.maxSpice || intent.diet || intent.budget
    || intent.eta || intent.rating || explicitExclusions || intent.cuisine);
  const unspecified = !intent.dish && !intent.restaurant && !chosen && !resuming;
  const clarify = !browse && !checkout && intent.action === 'order' && unspecified
    && !intent.meal && !constrained && words(text).split(' ').every(word => generic.has(word));
  const description = words(text)
    .replace(/\b(?:please|order|add|get me|send me|bring me|that arrives|arrives|i am|im|i m|and)\b/g, ' ')
    .replace(/\b(?:in|within|under|below|up to|at most)\s+(?:rs\s+)?\d+(?:\s+min(?:ute)?s?)?\b/g, ' ')
    .replace(/\bpeanuts\b/g, 'peanut');
  const delegated = Boolean(correction?.choose && canAdd && !intent.dish) || canAdd && unspecified && constrained && !state.cartEdit
    && (intent.explicitOrder || /\b(?:send me|bring me|choose|pick)\b/i.test(text))
    && preferenceOnly(description, intent)
    && (Boolean(intent.meal) || /\b(?:something|anything|food|meal|you choose|you pick)\b/i.test(text));
  const goal = checkout ? 'checkout' : clarify ? 'clarify_first' : delegated ? 'choose_for_user'
    : canAdd ? 'specific_order' : browse ? 'browse' : intent.action === 'order' ? 'interpret'
      : ['track', 'cancel', 'view'].includes(intent.action) ? 'lookup' : 'cart_edit';
  const searchable = delegated || (['browse', 'interpret'].includes(goal) && constrained && preferenceOnly(description, intent));
  return { intent, browse, chosen, ambiguous, checkout, canAdd, goal, searchable, pendingEdit: state.cartEdit,
    correctedVenue: correction?.id };
}
