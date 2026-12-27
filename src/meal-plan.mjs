import { CommerceError } from './commerce.mjs';
import { additionsWithin, effectiveLimits } from './cart-restrictions.mjs';
import { namedDishes, parseIntent } from './intent.mjs';

const key = text => text.toLowerCase().normalize('NFKC').trim().replace(/\s+/g, ' ');
export const quoted = (text, source) => key(text).includes(key(source));
const unavailable = () => new CommerceError('MEAL_UNAVAILABLE',
  'I couldn’t find the complete meal at one restaurant within your limits. Your cart is unchanged.');
const matches = (name, term) => key(name).includes(key(term));

function groundedLine(line, text, multiple) {
  if (!quoted(text, line.source)) return false;
  // Do not let a proposed count contradict an explicit count beside that dish.
  // A shared phrase may cover multiple dishes with different quantities.
  if (multiple && namedDishes(line.source).length > 1) return true;
  const stated = parseIntent(line.source).quantity;
  if (stated !== undefined) return stated === line.quantity;
  return line.quantity === 1 || key(line.source) !== key(line.dish_query);
}

// Find the best ranked combination within the cap. Reserving the cheapest
// possible remaining lines avoids a greedy choice that strands the last item.
function fit(lines, budget) {
  let reserved = lines.reduce((sum, line) => sum + line.minimum, 0);
  if (reserved > budget) return;
  return lines.map(({ dishes, quantity, minimum }) => {
    reserved -= minimum;
    const dish = dishes.find(item => item.price * quantity <= budget - reserved);
    budget -= dish.price * quantity;
    return { dish_id: dish.id, quantity };
  });
}

export async function resolveMeal({ input, text, command, mentions, cart, profile, limits, minRating, call }) {
  const { items } = input;
  if (items.some(line => !groundedLine(line, text, items.length > 1))
      || (items.length === 1 && command.quantity && command.quantity !== items[0].quantity)
      || (command.restaurant && input.restaurant && key(command.restaurant) !== key(input.restaurant))) {
    return { question: 'Could you confirm the dishes, portions and restaurant you want?' };
  }
  const restaurant = command.restaurant ?? input.restaurant;
  const effective = effectiveLimits(profile, limits);
  const { maxPrice: budget, violation } = additionsWithin(effective, cart.items, 1);
  if (violation) throw new CommerceError(violation.code, violation.message);
  const venues = new Map();
  for (const [index, line] of items.entries()) {
    const max_price = Math.floor(budget / line.quantity);
    if (max_price < 1) throw unavailable();
    const filters = { ...effective, dish_query: line.dish_query, min_rating: minRating, max_price,
      min_spice_level: command.minSpice, max_spice_level: command.maxSpice, cuisine: command.cuisine };
    let results;
    if (cart.restaurant) {
      const menu = await call('get_menu', { ...filters, restaurant_id: cart.restaurant.id });
      results = [{ ...menu.restaurant, matching_dishes: menu.dishes }];
    } else {
      results = (await call('search_restaurants', { ...filters, query: restaurant, limit: 30 })).restaurants;
    }
    for (const venue of results) {
      if (!venue.is_open || venue.city !== profile.city || (restaurant && key(venue.name) !== key(restaurant))) continue;
      if (index && !venues.has(venue.id)) continue;
      let dishes = venue.matching_dishes;
      if (!dishes.length) continue;
      // Search displays the top five. A cheaper matching variant may be outside that page.
      if (venue.min_price < Math.min(...dishes.map(d => d.price))) {
        dishes = (await call('get_menu', { ...filters, restaurant_id: venue.id })).dishes;
      }
      const minimum = Math.min(...dishes.map(d => d.price)) * line.quantity;
      const lines = venues.get(venue.id) ?? [];
      lines.push({ dishes, quantity: line.quantity, minimum });
      venues.set(venue.id, lines);
    }
    for (const [id, lines] of venues) if (lines.length !== index + 1) venues.delete(id);
    if (!venues.size) throw unavailable();
  }
  for (const lines of venues.values()) {
    const selected = fit(lines, budget);
    if (!selected) continue;
    const names = lines.map(({ dishes }, i) => dishes.find(d => d.id === selected[i].dish_id).name);
    const required = new Set([...mentions, command.dish].filter(Boolean));
    if ([...required].some(term => !names.some(name => matches(name, term)))) {
      return { question: 'Which dishes and quantities should I include together?' };
    }
    return { items: selected };
  }
  throw unavailable();
}
