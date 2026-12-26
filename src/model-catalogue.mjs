import { CommerceError } from './commerce.mjs';
import { canonicalAllergens } from './contracts.mjs';
import { additionsWithin, combineLimits, effectiveLimits, tighterCap, unverifiableAllergen } from './cart-restrictions.mjs';
import { preferenceOnly } from './ordering-request.mjs';

const pageSize = 8;
const key = value => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const clean = values => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
export const publicDish = ({ id, name, price, spice_level, veg_type, eta_minutes, quantity }) => clean({
  id, name, price, spice_level, veg_type, eta_minutes, quantity,
});
const publicVenue = ({ id, name, cuisine, rating }) => ({ id, name, cuisine, rating });
const checked = (condition, code, message) => {
  if (!condition) throw new CommerceError(code, message);
};

export function createCatalogue({ profile, command, edit, chatLimits, minRating, request, call, emit }) {
  const { chosen, canAdd, searchable } = request;
  const candidates = new Map(chosen ? [[chosen.dish.id, chosen]] : []);
  const options = new Map();
  let searchedCatalogue = false;
  let restaurantSuggestion;
  let retried = false;
  function record(dish, venue) {
    const option = { dish, venue };
    candidates.set(dish.id, option);
    options.set(dish.id, option);
  }

  function guardedLimits(cart, input) {
    const confirmed = combineLimits(cart?.limits ?? {}, chatLimits);
    // A provider may paraphrase a confirmed exclusion. Resolve only redundant aliases.
    // An unknown restriction from the customer or profile must still block the request.
    const known = effectiveLimits(profile, confirmed).exclude_allergens;
    const exclusions = input.exclude_allergens?.flatMap(term => {
      const label = term.toLowerCase().replace(/[-_ ]free$/, '');
      const aliases = canonicalAllergens([label === 'lactose' ? 'dairy' : label]);
      if (term !== label || label === 'lactose') {
        if (aliases.every(name => known.includes(name))) {
          emit('decision', { code: 'corrected_model_filter' });
          return aliases;
        }
      }
      return [term];
    });
    const merged = combineLimits(confirmed, { ...input, exclude_allergens: exclusions });
    if (input.max_total !== undefined && confirmed.max_total === undefined) {
      merged.max_total = Math.min(input.max_total, profile.budget);
    }
    const unknown = unverifiableAllergen(effectiveLimits(profile, merged));
    checked(!unknown, 'ALLERGEN_UNVERIFIED', 'The catalogue can’t verify one of the requested allergens. Which allergen should I exclude?');
    return merged;
  }

  async function lookup(cart, name, input) {
    const limits = guardedLimits(cart, input);
    const effective = effectiveLimits(profile, limits);
    const quantity = command.quantity ?? edit?.target.quantity ?? 1;
    const retained = cart.items.filter(item => item.id !== edit?.target.id);
    const { maxPrice, violation } = additionsWithin(effective, retained, Math.max(1, quantity));
    if (violation) throw new CommerceError(violation.code, violation.message);
    checked(maxPrice > 0, 'BUDGET_EXCEEDED', 'There is no room for another item within your budget.');
    const nameFilter = value => {
      if (!preferenceOnly(value, command)) return value;
      emit('decision', { code: 'normalized_search' });
    };
    const filters = clean({
      ...input, ...limits,
      dish_query: command.dish ?? nameFilter(input.dish_query),
      cuisine: command.cuisine ?? nameFilter(input.cuisine),
      query: (name === 'search_restaurants' ? command.restaurant : undefined) ?? nameFilter(input.query),
      max_price: tighterCap(input.max_price, Math.min(maxPrice, 100_000)),
      min_rating: Math.max(input.min_rating ?? 0, minRating),
      min_spice_level: Math.max(input.min_spice_level ?? 0, command.minSpice ?? 0),
      max_spice_level: Math.min(input.max_spice_level ?? 5, command.maxSpice ?? 5),
      limit: Math.min(input.limit ?? pageSize, pageSize),
    });
    emit('decision', { code: 'search_filters', proposed: Object.keys(input), applied: Object.keys(filters) });
    let result = await call(name, filters);
    // Only the model supplied a name in this preference-only request. Drop that
    // guess once. Keep every structured limit, including any tighter model cap.
    if (!retried && searchable && !edit && !command.dish && !command.restaurant && !command.cuisine
      && name === 'search_restaurants' && !result.restaurants.length
      && (filters.query || filters.dish_query || filters.cuisine)) {
      retried = true;
      const { query, dish_query, cuisine, ...structured } = filters;
      emit('decision', { code: 'retry_search', applied: Object.keys(structured) });
      result = await call(name, structured);
    }
    searchedCatalogue = true;
    options.clear();
    if (name === 'get_menu') {
      const { restaurant, dishes } = result;
      checked(restaurant.is_open && restaurant.city === profile.city, 'VENUE_UNAVAILABLE', 'That restaurant is unavailable for delivery.');
      checked(!cart.restaurant || restaurant.id === cart.restaurant.id, 'MIXED_RESTAURANTS', 'Order from one restaurant per cart.');
      checked(!command.restaurant || key(restaurant.name) === key(command.restaurant),
        'WRONG_RESTAURANT', 'Use the restaurant requested by the customer.');
      if (restaurant.rating < filters.min_rating) return { restaurant: publicVenue(restaurant), dishes: [] };
      for (const dish of dishes) record(dish, restaurant);
      return { restaurant: publicVenue(restaurant), dishes: dishes.map(publicDish) };
    }
    const requestedVenue = command.restaurant && key(command.restaurant);
    if (canAdd && requestedVenue && !cart.restaurant
      && !result.restaurants.some(venue => key(venue.name) === requestedVenue)) {
      const number = requestedVenue.match(/\b(\d{1,3})$/)?.[1];
      if (number) {
        const id = `R${number.padStart(3, '0')}`;
        const nearby = await call('search_restaurants', { ...filters, query: id, limit: pageSize });
        restaurantSuggestion = nearby.restaurants.find(venue => venue.id === id && key(venue.name) !== requestedVenue)?.name;
      }
    }
    const venues = result.restaurants.filter(venue => (!cart.restaurant || venue.id === cart.restaurant.id)
      && (!requestedVenue || key(venue.name) === requestedVenue));
    return { restaurants: venues.map(venue => {
      for (const dish of venue.matching_dishes) record(dish, venue);
      return { ...publicVenue(venue), matching_dishes: venue.matching_dishes.map(publicDish) };
    }) };
  }

  return {
    guardedLimits,
    async search(cart, name, input) {
      const result = await lookup(cart, name, input);
      emit('decision', { code: 'matches', count: options.size });
      return result;
    },
    candidate: id => candidates.get(id),
    get offered() { return [...options.values()].slice(0, 4); },
    get searched() { return searchedCatalogue; },
    get suggestion() { return restaurantSuggestion; },
  };
}
