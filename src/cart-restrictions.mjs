import { allergenPatterns, canonicalAllergens } from './contracts.mjs';

const stricterDiet = (...values) => ['jain', 'veg', 'eggetarian', 'nonveg'].find(diet => values.includes(diet));

export function tighterCap(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export function combineLimits(saved, input) {
  return {
    diet: stricterDiet(saved.diet, input.diet, input.veg_only ? 'veg' : undefined),
    exclude_allergens: canonicalAllergens([
      ...saved.exclude_allergens ?? [], ...input.exclude_allergens ?? [], ...input.allergens ?? [],
    ]),
    max_total: tighterCap(saved.max_total, input.max_total),
    max_eta_minutes: tighterCap(saved.max_eta_minutes, input.max_eta_minutes),
  };
}

export function limitsFromIntent(intent) {
  return {
    diet: intent.diet, exclude_allergens: intent.excluded,
    max_total: intent.budget, max_eta_minutes: intent.eta,
  };
}

export function mergeIntentLimits(previous, current) {
  const limits = combineLimits(limitsFromIntent(previous), limitsFromIntent(current));
  return {
    diet: limits.diet, excluded: limits.exclude_allergens,
    budget: limits.max_total, eta: limits.max_eta_minutes,
  };
}

export function effectiveLimits(profile, limits) {
  const effective = combineLimits(limits, { diet: profile.diet, exclude_allergens: profile.allergens });
  return { ...effective, max_total: effective.max_total ?? profile.budget };
}

export function dietAllows(dish, diet) {
  if (diet === 'jain') return dish.veg_type === 'veg' && dish.jain_friendly;
  if (diet === 'veg') return dish.veg_type === 'veg';
  if (diet === 'eggetarian') return dish.veg_type !== 'nonveg';
  return true;
}

export function unverifiableAllergen(limits) {
  return limits.exclude_allergens.find(allergen => !Object.hasOwn(allergenPatterns, allergen));
}

export function dishViolation(dish, limits) {
  const allergen = dish.allergens.find(name => limits.exclude_allergens.includes(name));
  if (allergen) return { code: 'ALLERGEN_BLOCKED', message: `${dish.name} contains ${allergen}.` };
  if (!dietAllows(dish, limits.diet)) {
    return { code: 'DIET_BLOCKED', message: `${dish.name} does not match your diet.` };
  }
}

export function cartViolation(items, total, eta, limits) {
  const unknown = unverifiableAllergen(limits);
  if (unknown) return { code: 'ALLERGEN_UNVERIFIED', message: `Twiggy cannot verify ${unknown} in this catalogue.` };
  for (const dish of items) {
    const violation = dishViolation(dish, limits);
    if (violation) return violation;
  }
  const budget = limits.max_total;
  if (total > budget) {
    return { code: 'BUDGET_EXCEEDED', message: `The cart totals ₹${total}, above your ₹${budget} limit.` };
  }
  if (eta > (limits.max_eta_minutes ?? Infinity)) {
    return { code: 'ETA_EXCEEDED', message: 'The delivery estimate exceeds your time limit.' };
  }
}

export function additionsWithin(limits, retainedItems, quantity) {
  const subtotal = retainedItems.reduce((total, item) => total + item.line_total, 0);
  const eta = Math.max(0, ...retainedItems.map(item => item.eta_minutes));
  return {
    violation: cartViolation(retainedItems, subtotal, eta, limits),
    maxPrice: Math.floor((limits.max_total - subtotal) / quantity),
  };
}
