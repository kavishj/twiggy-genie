import { z } from 'zod';
import { allergenPatterns } from './contracts.mjs';
import { cuisines, dishNames, restaurantNames } from './commerce.mjs';

const quantityWords = { a: 1, one: 1, two: 2, couple: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const quantityPattern = '([0-9]{1,2}|one|two|couple|three|four|five|six|seven|eight|nine|ten)';
const number = value => quantityWords[value] ?? Number(value);
const normalize = text => text.toLowerCase().replace(/[’']/g, '').replace(/-/g, ' ');
const singular = text => text.replace(/\bbiryanis\b/g, 'biryani').replace(/\bdosas\b/g, 'dosa')
  .replace(/\bsalads\b/g, 'salad').replace(/\bthalis\b/g, 'thali').replace(/\brolls\b/g, 'roll');
const whole = (value, term) => new RegExp(`\\b${term}\\b`, 'i').test(value);
const names = [...dishNames, 'Chicken Biryani', 'Biryani', 'Paneer', 'Dosa', 'Salad', 'Noodles']
  .sort((a, b) => b.length - a.length);

export const affirmative = text => /^(?:yes(?: please| place (?:it|the order)| confirm)?|place (?:it|the order)|confirm(?: order)?|go ahead|haan)[.! ]*$/i.test(text.trim());
export const negative = text => /^(?:no(?: thanks)?|dont order|do not order|not yet|nope)[.! ]*$/i.test(normalize(text.trim()));

export function parseIntent(text) {
  const input = singular(normalize(text));
  const budget = input.match(/(?:under|below|up to|at most|budget(?: of)?|less than|within|<=|<=?)\s*(?:₹|rs\.?\s*|inr\s*)?\s*([\d,]+)(?![\d,])(?!\s*(?:min|minutes|items))/)
    ?? input.match(/₹\s*([\d,]+)\s*(?:max|budget|or less)/);
  const eta = input.match(/\b(\d{1,3})\s*(?:min(?:ute)?s?)\b/);
  const rating = input.match(/\b([0-5](?:\.\d)?)\s*(?:\+?\s*stars?|rating)/);
  const qty = input.match(new RegExp(`\\b(?:make (?:it|that)|set (?:it |that )?to|quantity (?:of|to)) ${quantityPattern}\\b`))
    ?? input.match(new RegExp(`\\b(?:for|x) ${quantityPattern}\\b`))
    ?? input.match(new RegExp(`\\b${quantityPattern} (?:portions? of |servings? of )?(?=paneer|vegetarian|veg |hyderabadi|chicken|egg |masala|idli|biryani|dosa|chole|vada|bowls?)`));
  const excluded = [];
  for (const [allergen, pattern] of Object.entries(allergenPatterns)) {
    const terms = input.match(new RegExp(pattern, 'gi')) ?? [];
    if (terms.some(term => new RegExp(`(?:\\b(?:no|without|avoid|allerg(?:ic to|y to)|cannot eat|cant eat) (?:[a-z]+ ){0,3}${term}\\b|\\b${term} free\\b)`).test(input))) {
      excluded.push(allergen);
    }
  }
  if (/\b(?:no|without|avoid) nuts\b|\bnut free\b/.test(input)) excluded.push('tree_nut', 'peanut');
  const meal = input.match(/\b(?:dinner|lunch|breakfast|snack|dessert)\b/)?.[0];
  const swap = /\b(?:swap|replace|instead|something else|less spicy)\b/.test(input);
  const action = /\b(?:track|where is my order|order status)\b/.test(input) ? 'track'
    : /\bcancel (?:my |the )?(?:last )?order\b/.test(input) ? 'cancel'
    : /\b(?:empty|clear) (?:the |my )?cart\b/.test(input) ? 'clear'
    : /\b(?:remove|drop)\b/.test(input) ? 'remove'
    : swap ? 'replace'
    : /\b(?:make (?:it|that)|set (?:it |that )?to|quantity (?:of|to))\b/.test(input) ? 'quantity'
    : /^(?:show|see|view) (?:my |the )?cart[.! ]*$/.test(input) ? 'view'
    : /\b(?:show me|find|recommend|suggest|options|browse)\b/.test(input)
      && !/\b(?:order|add|get me)\b/.test(input) ? 'browse' : 'order';
  const restaurant = restaurantNames.find(name => whole(input, textKey(name)))
    ?? input.match(/\bfrom ([a-z]+(?: [a-z]+){0,3} \d{1,3})\b/)?.[1];
  const foodText = restaurant ? input.replace(new RegExp(`\\b${textKey(restaurant)}\\b`, 'i'), '') : input;
  const target = swap && /\b(?:for|with|to)\b/.test(foodText)
    ? foodText.split(/\b(?:for|with|to)\b/).slice(1).join(' ') : foodText;
  return {
    action, meal, quantity: qty ? number(qty[1]) : undefined, excluded,
    dish: names.find(name => whole(target, textKey(name))),
    replace: swap ? names.find(name => whole(input.split(/\b(?:for|with|to)\b/)[0], textKey(name))) : undefined,
    restaurant,
    orderId: input.match(/[0-9a-f]{8} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{12}/)?.[0].replaceAll(' ', '-'),
    cuisine: cuisines.find(name => whole(foodText, textKey(name))) ?? (meal === 'dessert' ? 'Desserts' : undefined),
    diet: /\bjain\b/.test(input) ? 'jain'
      : /\b(?:eggetarian|ovo vegetarian)\b/.test(input) ? 'eggetarian'
      : /\b(?:non veg(?:etarian)?|nonveg)\b/.test(input) ? 'nonveg'
      : /\b(?:veg(?:etarian)?|shakahari)\b/.test(input) ? 'veg' : undefined,
    budget: budget && Number(budget[1].replaceAll(',', '')) || undefined,
    eta: eta && Number(eta[1]) || undefined,
    rating: rating && Number(rating[1]) || undefined,
    minSpice: /\b(?:very spicy|extra spicy)\b/.test(input) ? 5
      : /\bspicy\b/.test(input) && !/\b(?:less|not|non) spicy\b/.test(input) ? 4 : undefined,
    maxSpice: /\b(?:mild|less spicy|not spicy|non spicy|light)\b/.test(input) ? 2 : undefined,
  };
}
const textKey = value => value.toLowerCase().replace(/[^a-z0-9 ]/g, '');

const modelFields = z.object({
  dish: z.string().trim().min(1).max(80).nullable(),
  cuisine: z.enum(cuisines).nullable(),
  restaurant: z.string().trim().min(1).max(80).nullable(),
  meal: z.enum(['breakfast', 'lunch', 'dinner', 'snack', 'dessert']).nullable(),
  browse: z.boolean(),
});

export async function interpretWithModel(text, config) {
  if (!config.key) return null;
  const response = await fetch(`${config.base.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.model, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `Extract explicitly requested food terms. Return JSON with dish, cuisine, restaurant, meal (null for omitted fields) and browse (boolean). Allowed cuisines: ${cuisines.join(', ')}. Allowed meals: breakfast, lunch, dinner, snack, dessert. Do not choose a dish, approve, execute, or infer allergies. Return null for vague requests.` },
        { role: 'user', content: text },
      ],
    }),
  });
  if (!response.ok) throw new Error(`Model returned HTTP ${response.status}`);
  const data = await response.json();
  const fields = modelFields.parse(JSON.parse(data.choices[0].message.content));
  const inputTokens = data.usage?.prompt_tokens;
  const outputTokens = data.usage?.completion_tokens;
  const cost = data.usage?.cost ?? (
    [inputTokens, outputTokens, config.inputRate, config.outputRate].every(Number.isFinite)
      ? (inputTokens * config.inputRate + outputTokens * config.outputRate) / 1_000_000 : null);
  return { fields, usage: { inputTokens, outputTokens, cost } };
}
