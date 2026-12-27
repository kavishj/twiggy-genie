import { z } from 'zod';

export const cities = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
export const diets = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const centers = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};
export const allergenPatterns = {
  peanut: '\\b(?:peanuts?|groundnuts?)\\b', tree_nut: '\\b(?:tree[ _-]?nuts?|almonds?|cashews?|walnuts?)\\b',
  shellfish: '\\b(?:shellfish|prawns?|shrimps?|crabs?|lobsters?)\\b',
  dairy: '\\b(?:dairy|milk|paneer|butter|cream|cheese|custard|rasmalai)\\b',
  egg: '\\beggs?\\b', soy: '\\b(?:soy|soya|soybeans?)\\b',
  gluten: '\\b(?:gluten|wheat)\\b',
};
export function canonicalAllergen(value) {
  const code = value.trim().toLowerCase();
  if (/^nuts?$/.test(code)) return ['peanut', 'tree_nut'];
  const match = Object.entries(allergenPatterns).find(([, pattern]) =>
    new RegExp(`^(?:${pattern})(?: (?:oil|products?|sauce))?$`).test(code));
  return [match?.[0] ?? code];
}
export function canonicalAllergens(values) {
  return [...new Set(values.flatMap(canonicalAllergen))].sort();
}

const short = z.string().trim().min(1).max(120);
const list = z.array(short).max(30);
const money = z.number().int().positive().max(100_000);
export const maxCartQuantity = 50;
export const maxCartLines = 12;
const minutes = z.number().int().positive().max(300);
const diet = z.enum(diets);
const city = z.enum(cities);
export const profileSchema = z.object({
  city, diet, allergens: list.default([]), budget: money.default(500),
  address: z.string().trim().min(1).max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
}).refine(p => (p.lat === undefined) === (p.lng === undefined), 'Provide both coordinates');

export function normalizeProfile(input) {
  const p = profileSchema.parse(input);
  const [lat, lng] = centers[p.city];
  return { ...p, address: p.address ?? p.city, lat: p.lat ?? lat, lng: p.lng ?? lng,
    allergens: canonicalAllergens(p.allergens) };
}

const dish = z.object({
  id: short, restaurant_id: short, name: short, veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(), spice_level: z.number(), allergens: z.array(z.string()),
  price: z.number(), prep_minutes: z.number(), rating: z.number(), eta_minutes: z.number(),
});
const restaurant = z.object({
  id: short, name: short, city, cuisine: short, lat: z.number(), lng: z.number(),
  rating: z.number(), open_hours: short, is_open: z.boolean(), price_band: z.number(),
});
const cart = z.object({
  items: z.array(dish.extend({ quantity: z.number(), line_total: z.number() })),
  restaurant: restaurant.nullable(), subtotal: z.number(), delivery_fee: z.number(),
  total: z.number(), eta_minutes: z.union([z.number().int().nonnegative(), z.null()]),
  address: z.string(), revision: z.string(),
  limits: z.object({ diet: diet.optional(), exclude_allergens: z.array(z.string()),
    max_total: z.number().optional(), max_eta_minutes: z.number().optional() }),
});
const order = cart.extend({
  restaurant, eta_minutes: z.number().int().nonnegative(),
  order_id: short, status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  placed_at: z.string(), updated_at: z.string(),
});
export const limitFields = {
  diet: diet.optional(), exclude_allergens: list.optional(), allergens: list.optional(),
  max_total: money.optional(), max_eta_minutes: minutes.optional(),
};
const filters = {
  ...limitFields, query: short.optional(), dish_query: short.optional(), cuisine: short.optional(),
  max_price: money.optional(), min_rating: z.number().min(0).max(5).optional(),
  min_spice_level: z.number().int().min(0).max(5).optional(),
  max_spice_level: z.number().int().min(0).max(5).optional(), veg_only: z.boolean().optional(),
  limit: z.number().int().min(1).max(30).optional(),
};
// Decode HTTP query strings before applying the same typed bounds as MCP.
// Only allergen lists may have multiple values.
const queryNumber = z.string().trim().min(1).pipe(z.coerce.number()).optional();
const queryList = z.union([z.string(), z.array(z.string())])
  .transform(value => [value].flat().flatMap(entry => entry.split(','))).optional();
export const menuQuery = z.strictObject({
  ...filters,
  max_price: queryNumber, max_total: queryNumber, max_eta_minutes: queryNumber, min_rating: queryNumber,
  min_spice_level: queryNumber, max_spice_level: queryNumber, limit: queryNumber,
  veg_only: z.stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] }).optional(),
  allergens: queryList, exclude_allergens: queryList,
});

// Older clients can send camelCase. The public contracts use one required
// name per identifier. A canonical value always takes precedence.
const aliases = { restaurantId: 'restaurant_id', confirmationId: 'confirmation_id', orderId: 'order_id', dishId: 'dish_id' };
export function normalizeIdentifiers(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const args = { ...input };
  for (const [legacy, canonical] of Object.entries(aliases)) {
    if (Object.hasOwn(args, legacy) && !Object.hasOwn(args, canonical)) args[canonical] = args[legacy];
    delete args[legacy];
  }
  return args;
}

export const toolContracts = {
  search_restaurants: {
    description: 'Find open restaurants in your delivery city and matching dishes. Filters are combined with your profile. max_price is per dish, max_total is a cart total ceiling, and min_rating is the restaurant rating.',
    input: z.object({ ...filters, city: city.optional() }),
    output: z.object({ restaurants: z.array(restaurant.extend({
      eta_minutes: z.number(), min_price: z.number(), matching_dishes: z.array(dish),
    })) }),
  },
  get_menu: {
    description: 'Get a restaurant and its menu. Results respect your profile and your optional filters.',
    input: z.object({ ...filters, restaurant_id: short }),
    output: z.object({ restaurant, dishes: z.array(dish) }),
  },
  add_to_cart: {
    description: 'Add one dish or supply items for an atomic multi-dish add. Use set to change quantity (zero removes), replace with replace_dish_id to swap atomically, or clear to empty the cart. Pass user-stated diet, allergen exclusions, total and ETA limits so they persist through checkout.',
    input: z.object({ ...limitFields, dish_id: short.optional(),
      items: z.array(z.object({ dish_id: short, quantity: z.number().int().min(1).max(maxCartQuantity) }).strict())
        .min(1).max(maxCartLines).optional(),
      quantity: z.number().int().min(0).max(maxCartQuantity).optional(),
      operation: z.enum(['add', 'set', 'replace', 'clear']).default('add'), replace_dish_id: short.optional(),
      expected_revision: short.optional() }).meta({
      // Operation-dependent fields for tools/list. Commerce validates the
      // operation and all selected dishes together in its transaction.
      anyOf: [
        { properties: { operation: { enum: ['add', 'set'] } }, required: ['dish_id'] },
        { properties: { operation: { const: 'add' } }, required: ['items'] },
        { properties: { operation: { const: 'replace' } }, required: ['operation', 'dish_id', 'replace_dish_id'] },
        { properties: { operation: { const: 'clear' } }, required: ['operation'] },
      ],
    }),
    output: cart,
  },
  view_cart: {
    description: 'Read the current cart, including totals, delivery estimate and constraints.',
    input: z.object({}), output: cart,
  },
  preview_order: {
    description: 'Preview the exact cart and return a five-minute confirmation_id. Show the preview and wait for explicit approval before calling place_order. If requires_additional_confirmation is true, obtain explicit approval of the high total, call preview_order with acknowledge_confirmation_id, show the new preview and wait for final approval.',
    input: z.object({ ...limitFields, acknowledge_confirmation_id: short.optional(),
      expected_revision: short.optional() }),
    output: z.object({
      confirmation_id: short, expires_at: z.string(), requires_additional_confirmation: z.boolean(), cart,
    }),
  },
  place_order: {
    description: 'Place the reviewed order after explicit user approval. Requires the valid confirmation_id returned by preview_order.',
    input: z.object({ confirmation_id: short }), output: order,
  },
  track_order: {
    description: 'Track one of your orders. Omit order_id for your most recent order.',
    input: z.object({ order_id: short.optional() }), output: order,
  },
  cancel_order: {
    description: 'Cancel one of your orders before preparation starts. Requires the order id.',
    input: z.object({ order_id: short }), output: order,
  },
};
