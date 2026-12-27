import { allergenPatterns } from './contracts.mjs';
import { cuisines, dishNames, restaurantNames } from './commerce.mjs';
import { readAllergyIntent } from './allergy-intent.mjs';

const quantityWords = {
  'a couple': 2, couple: 2, 'a pair': 2, zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, a: 1,
};
const quantityPattern = `([0-9]+|${Object.keys(quantityWords).join('|')})`;
const quantityReply = new RegExp(`^(?:to )?${quantityPattern}(?: portions?| servings?| please)*[.! ]*$`);
const countUnit = '(?:portions?|servings?|plates?|bowls?|orders?)';
const countBeforeDish = new RegExp(
  `(?<!\\d[.,])\\b${quantityPattern}\\b(?:\\s+${countUnit})?(?:\\s+of|\\s*[x×])?\\s+(?:(?:mild|spicy|vegetarian|veg|jain)\\s+)*$`,
);
const countAfterDish = new RegExp(
  `^\\s+(?:for\\s+|[x×]\\s*)${quantityPattern}\\b(?![.,]\\d|\\s*(?:min(?:ute)?s?|rupees?|rs|stars?|rating)\\b)`,
);
const countAfterEdit = new RegExp(`\\b(?:make (?:it|that)|set (?:it |that )?to|quantity (?:of|to))\\s+${quantityPattern}\\b(?![.,]\\d)`);
const countForDescription = new RegExp(
  `\\b(?:add|order|get me|send me|send over|bring me|have|get|want|like)\\s+${quantityPattern}\\s+(?:${countUnit}\\s+of|of)\\b`,
);
const precedingBudget = /(?:₹|\b(?:under|below|up to|at most|budget(?: of)?|less than|within)\s*(?:₹|rs\.?|inr)?)\s*$/;
const number = value => quantityWords[value] ?? Number(value);
const normalize = text => text.toLowerCase().replace(/[’']/g, '').replace(/-/g, ' ');
const textKey = value => value.toLowerCase().replace(/[^a-z0-9 ]/g, '');
const whole = (value, term) => new RegExp(`\\b${term}\\b`, 'i').test(value);
const dishPatterns = [...new Set([...dishNames, 'Chicken Biryani', 'Biryani', 'Paneer', 'Dosa', 'Salad', 'Noodles'])]
  .sort((a, b) => b.length - a.length)
  .map(name => {
    const key = textKey(name);
    const plural = /(?:s|rice|paneer)$/.test(key) ? key : key + (/(?:ch|sh|x|z)$/.test(key) ? 'es' : 's');
    return { name, pattern: new RegExp(`\\b(?:${plural}|${key})\\b`, 'i') };
  });
const genericFood = /\b(?:vegetarian|veg|jain|meal|dinner|lunch|breakfast|snack|dessert|bowls?)\b/;

function matchDish(text) {
  for (const { name, pattern } of dishPatterns) {
    const match = pattern.exec(text);
    if (match) return { name, match };
  }
}

// Collect non-overlapping catalogue mentions, longest first. This is a
// completeness check for a proposed order, not a quantity or intent parser.
export function namedDishes(text, restaurant) {
  let remaining = normalize(text);
  if (restaurant) remaining = remaining.replace(restaurant.toLowerCase(), '');
  const names = [];
  for (const { name, pattern } of dishPatterns) {
    if (!pattern.test(remaining)) continue;
    names.push(name);
    remaining = remaining.replace(new RegExp(pattern, 'gi'), ' ');
  }
  return names;
}

function portionsNear(text, food) {
  if (!food) return undefined;
  const prefix = text.slice(0, food.index);
  const leading = countBeforeDish.exec(prefix);
  if (leading && !precedingBudget.test(prefix.slice(0, leading.index))) return number(leading[1]);
  const suffix = text.slice(food.index + food[0].length);
  const trailing = countAfterDish.exec(suffix);
  return trailing ? number(trailing[1]) : undefined;
}

export const affirmative = text => /^(?:yes(?: please| place (?:it|the order)| confirm)?|place (?:it|the order)|confirm(?: order)?|go ahead|haan)[.! ]*$/i.test(text.trim());
export const negative = text => /^(?:no(?: thanks)?|dont order|do not order|not yet|nope)[.! ]*$/i.test(normalize(text.trim()));
export const portionAnswer = text => {
  const match = normalize(text.trim()).match(quantityReply);
  return match ? number(match[1]) : undefined;
};
const negatedMutation = /\b(?:do not|dont|never|no need to|not|shouldnt|mustnt)(?:\s+(?:want(?: you)? to|please|actually|ever|yet|go ahead and))*\s+(?:cancel|clear|empty|remove|drop|swap|replace|change|adjust|set|make|increase|decrease|reduce|double|halve|add|order|place|confirm|check\s*out|get me|go ahead|send|bring|deliver|put)\b/;
const quantityCommand = /\b(?:make (?:it|that)|set (?:it |that )?to|quantity (?:of|to)|(?:change|adjust) (?:the )?quantity)\b/;

export function parseIntent(text) {
  const input = normalize(text);
  const budget = input.match(/(?:under|below|up to|at most|budget(?: of)?|less than|within|<=|<=?)\s*(?:₹|rs\.?\s*|inr\s*)?\s*([\d,]+)(?![\d,])(?!\s*(?:min|minutes|items))/)
    ?? input.match(/₹\s*([\d,]+)\s*(?:max|budget|or less)/);
  const eta = input.match(/\b(\d{1,3})\s*(?:min(?:ute)?s?)\b/);
  const rating = input.match(/\b([0-5](?:\.\d)?)\s*(?:\+?\s*stars?|rating)/);
  const allergy = readAllergyIntent(input);
  const excluded = [...allergy?.excluded ?? []];
  for (const [allergen, pattern] of Object.entries(allergenPatterns)) {
    const terms = input.match(new RegExp(pattern, 'gi')) ?? [];
    if (terms.some(term => new RegExp(`(?:\\b(?:no|without|avoid|cannot eat|cant eat) (?:[a-z]+ ){0,3}${term}\\b|\\b${term} free\\b)`).test(input))) {
      excluded.push(allergen);
    }
  }
  if (/\b(?:no|without|avoid) nuts\b|\bnut free\b/.test(input)) excluded.push('tree_nut', 'peanut');
  const meal = input.match(/\b(?:dinner|lunch|breakfast|snack|dessert)\b/)?.[0];
  const swap = /\b(?:swap|replace|instead|something else|less spicy)\b/.test(input);
  const explicitOrder = /\b(?:order|add|get me|check\s*out|preview (?:my |the )?order)\b/.test(input);
  const action = negatedMutation.test(input) ? 'decline'
    : /\b(?:track|where is my order|order status)\b/.test(input) ? 'track'
    : /\bcancel (?:my |the )?(?:last )?order\b/.test(input) ? 'cancel'
    : /\b(?:empty|clear) (?:the |my )?cart\b/.test(input) ? 'clear'
    : /\b(?:remove|drop)\b/.test(input) ? 'remove'
    : quantityCommand.test(input) ? 'quantity'
    : swap ? 'replace'
    : /^(?:show|see|view) (?:my |the )?cart[.! ]*$/.test(input) ? 'view'
    : /\b(?:show me|find|recommend|suggest|options|browse)\b/.test(input)
      && !/\b(?:order|add|get me)\b/.test(input) ? 'browse' : 'order';
  const restaurant = restaurantNames.find(name => whole(input, textKey(name)))
    ?? input.match(/\bfrom ([a-z]+(?: [a-z]+){0,3} \d{1,3})\b/)?.[1];
  const foodText = restaurant ? input.replace(new RegExp(`\\b${textKey(restaurant)}\\b`, 'i'), '') : input;
  const swapParts = swap ? foodText.match(/^(.*?)\b(?:for|with|to)\b(.*)$/) : null;
  const target = swap ? swapParts?.[2] ?? '' : foodText;
  const dish = matchDish(target);
  const cartEditCount = countAfterEdit.exec(input);
  const describedCount = countForDescription.exec(target);
  const quantity = cartEditCount ? number(cartEditCount[1])
    : portionsNear(target, dish?.match ?? genericFood.exec(target)) ?? (describedCount ? number(describedCount[1]) : undefined);
  return {
    action, explicitOrder, meal, quantity, excluded, allergy,
    dish: dish?.name,
    replace: swap ? matchDish(swapParts?.[1] ?? foodText)?.name : undefined,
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

export function explicitlyBrowsing(text) {
  const input = normalize(text);
  if (/\b(?:maybe|perhaps|might|thinking about|considering)\b/.test(input)) return true;
  if (/\b(?:just|only) (?:looking|browsing|curious)|^(?:what|which|how (?:much|long)|is there|are there|do you (?:have|serve|offer)|should i)\b/.test(input)) return true;
  if (/\b(?:know|find out|check|see|tell me|wonder(?:ing)?)\s+(?:if|whether|what|which|how|about)\b|\b(?:available|on the menu)\s*[?!.]*$/.test(input)) return true;
  return /\b(?:recommend|suggest|options|browse|menu options)\b/.test(input)
    && !/\b(?:order from|add .*?(?:to (?:my |the )?cart)|get me|send (?:me |over)|ill (?:take|have))\b/.test(input);
}

export function requestsFood(text, intent) {
  const input = normalize(text);
  return intent.explicitOrder || Boolean(intent.dish && (intent.quantity || /\bplease\b/.test(input)))
    || /\b(?:send (?:me|over)|bring me|deliver me|ill (?:take|have)|id like|i (?:want|need)|(?:can|could|may) i (?:have|get)|put .* in (?:my |the )?cart)\b/.test(input);
}
