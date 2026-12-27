import type { AppDependencies } from "./index.js";
import { searchRestaurants } from "./catalog.js";
import { ApiError } from "./errors.js";
import type { Payloads } from "./payloads.js";

const keywords = {
  breakfast: ["dosa", "idli", "vada", "poha", "upma", "paratha", "omelette", "uttapam"],
  lunch: ["thali", "biryani", "rice", "dal", "roti", "bowl", "curry"],
  snack: ["samosa", "chaat", "pakora", "sandwich", "momos", "vada", "puri", "roll"],
  dinner: ["curry", "biryani", "paneer", "roti", "naan", "thali", "tikka", "noodles"],
  late_night: ["roll", "wrap", "sandwich", "burger", "noodles", "momos", "pizza"],
} as const;

export type MealCategory = keyof typeof keywords;
export interface MealTimeRecommendations {
  meal_category: MealCategory;
  as_of: string;
  matches: Payloads["SearchResult"]["matches"];
}

type Match = MealTimeRecommendations["matches"][number];
const kolkataClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23",
});
const dishLimit = 4;

export function mealCategoryAt(now: Date): MealCategory {
  const hour = Number(kolkataClock.format(now));
  if (hour < 5 || hour >= 23) return "late_night";
  if (hour < 11) return "breakfast";
  if (hour < 16) return "lunch";
  if (hour < 19) return "snack";
  return "dinner";
}

export async function recommendMealTime(
  database: AppDependencies["database"],
  profile: Payloads["Profile"] | null,
  now: Date,
): Promise<MealTimeRecommendations> {
  const meal_category = mealCategoryAt(now);
  const as_of = now.toISOString();
  if (!profile) return { meal_category, as_of, matches: [] };

  if (!database.connect) throw new ApiError("UNAVAILABLE");
  const client = await database.connect();
  let matches: Match[];
  try {
    ({ matches } = await searchRestaurants(client, profile, {}, now));
  } finally {
    client.release();
  }
  const preferredWords = new Set<string>(keywords[meal_category]);
  const ranked = matches.flatMap(({ restaurant, dishes }) => dishes.map((dish) => ({
    restaurant,
    dish,
    preferred: dish.name.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((word) => preferredWords.has(word)),
  }))).sort((a, b) =>
    Number(b.preferred) - Number(a.preferred) ||
    b.dish.rating - a.dish.rating ||
    a.dish.eta_minutes - b.dish.eta_minutes ||
    a.dish.dish_id.localeCompare(b.dish.dish_id),
  );

  const selected = new Map<string, Match>();
  for (const { restaurant, dish } of ranked.slice(0, dishLimit)) {
    const match = selected.get(restaurant.restaurant_id);
    if (match) {
      match.dishes.push(dish);
      match.eta_minutes = Math.min(match.eta_minutes, dish.eta_minutes);
    } else {
      selected.set(restaurant.restaurant_id, { restaurant, dishes: [dish], eta_minutes: dish.eta_minutes });
    }
  }
  return { meal_category, as_of, matches: [...selected.values()] };
}
