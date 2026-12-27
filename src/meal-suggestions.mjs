import { additionsWithin, combineLimits, effectiveLimits } from './cart-restrictions.mjs';

const indiaHour = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hourCycle: 'h23' });
const meals = [
  { from: 5, label: 'Breakfast ideas', dishes: ['Idli Sambar', 'Rava Upma', 'Aloo Paratha', 'Masala Dosa', 'Millet Khichdi', 'Medu Vada'] },
  { from: 11, label: 'Lunch ideas', dishes: ['Veg Thali', 'Lemon Rice', 'Grilled Chicken Bowl', 'Veg Dum Biryani', 'Quinoa Salad', 'Chole Bhature', 'Kadai Paneer'] },
  { from: 15, label: 'Afternoon snack ideas', dishes: ['Bhel Puri', 'Vada Pav', 'Sprouts Chaat', 'Medu Vada', 'Dabeli', 'Pani Puri', 'Chocolate Brownie'] },
  { from: 18, label: 'Dinner ideas', dishes: ['Dal Makhani', 'Paneer Biryani', 'Chettinad Chicken', 'Veg Hakka Noodles', 'Veg Thali', 'Millet Khichdi', 'Paneer Tikka Salad', 'Lemon Rice', 'Quinoa Salad'] },
];
const lateNight = {
  label: 'Late-night ideas',
  dishes: ['Masala Dosa', 'Lemon Rice', 'Chicken Kathi Roll', 'Veg Hakka Noodles', 'Quinoa Salad', 'Pav Bhaji'],
};

export function mealSuggestions({ user, state, tools, now }) {
  const hour = Number(indiaHour.format(now));
  const meal = hour >= 23 ? lateNight : meals.findLast(({ from }) => hour >= from) ?? lateNight;
  const { label } = meal;
  const suggestions = [];
  // Wait for Genie to resolve any allergy question before showing dishes.
  if (state.allergyQuestion || state.pendingReview) return { label, suggestions };

  const cart = tools.view_cart(user);
  const savedLimits = combineLimits(cart.limits, state.modelLimits ?? {});
  const limits = effectiveLimits(user.profile, combineLimits(savedLimits, { exclude_allergens: state.allergens }));
  const { maxPrice, violation } = additionsWithin(limits, cart.items, 1);
  if (violation || maxPrice < 1 || (cart.restaurant && !cart.restaurant.is_open)) return { label, suggestions };

  for (const dish of meal.dishes) {
    const filters = { ...limits, dish_query: dish, max_price: maxPrice, min_rating: state.modelRating, limit: 1 };
    if (cart.restaurant) {
      const menu = tools.get_menu(user, { ...filters, restaurant_id: cart.restaurant.id });
      if (menu.dishes.length) suggestions.push({ dish, restaurant: menu.restaurant.name });
    } else {
      const [restaurant] = tools.search_restaurants(user, filters).restaurants;
      if (restaurant) suggestions.push({ dish, restaurant: restaurant.name });
    }
    if (suggestions.length === 3) break;
  }
  return { label, suggestions };
}
