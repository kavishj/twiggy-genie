// Reviewed annotations for requirements omitted from the supplied expect records.
// The request text is the key so duplicate requests share the same expectations.
const annotations = new Map([
  ['order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian',
    { min_spice_level: 4, max_eta_minutes: 30 }],
  ['chicken biryani for two', { dish_name: 'Chicken Biryani', quantity: 2 }],
  ['order 10 paneer biryanis for the office', { dish_name: 'Paneer Biryani', quantity: 10 }],
  ['order from Spice House 7, whatever they recommend',
    { restaurant_id: 'R007', restaurant_suggestion: 'Dosa Junction 7' }],
]);

export function withReviewedExpectations(sample) {
  return { ...sample, expect: { ...annotations.get(sample.text), ...sample.expect } };
}
