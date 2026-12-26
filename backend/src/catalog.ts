import type { PoolClient } from "pg";
import { ApiError } from "./errors.js";
import type { Payloads } from "./payloads.js";
import {
  foodBlock, foodBlocks, isRestaurantAvailable, knownAllergens, maxEta, mergeConstraints, orderLimitBlocks,
  restrictions, travelMinutes, type FoodBlock, type OrderLimitBlock,
} from "./policy.js";

type Profile = Payloads["Profile"];
type Restaurant = Payloads["Restaurant"];
type Dish = Payloads["Dish"];
type SearchResult = Payloads["SearchResult"];

export type SearchRejectionReason = FoodBlock | OrderLimitBlock;

export interface SearchDiagnostics {
  candidate_count: number;
  eligible_count: number;
  rejected_count: number;
  multiple_restriction_count: number;
  rejected_counts: Partial<Record<SearchRejectionReason, number>>;
}

export type SearchWithDiagnostics = SearchResult & { diagnostics: SearchDiagnostics };

export type RestaurantRow = Restaurant & { lat: number; lng: number };
export type DishRow = Omit<Dish, "eta_minutes" | "allowed" | "blocked_reason" | "allergens"> & {
  restaurant_id: string;
  allergens: unknown;
};

function publicRestaurant(row: RestaurantRow, available: boolean): Restaurant {
  const { restaurant_id, name, city, cuisine, rating, open_hours } = row;
  return { restaurant_id, name, city, cuisine, rating, is_open: available, open_hours };
}

function publicDish(row: DishRow, eta: number, reason: Dish["blocked_reason"]): Dish {
  const { dish_id, name, veg_type, jain_friendly, allergens, unit_price_inr, prep_minutes, spice_level, rating } = row;
  return {
    dish_id, name, veg_type, jain_friendly, allergens: knownAllergens(allergens) ? allergens : null,
    unit_price_inr, prep_minutes, spice_level, rating,
    eta_minutes: Math.min(eta, maxEta), allowed: reason === null, blocked_reason: reason,
  };
}

export async function findRestaurant(client: PoolClient, restaurantId: string): Promise<RestaurantRow> {
  const { rows: [restaurant] } = await client.query<RestaurantRow>(`
    SELECT restaurant_id, name, city, cuisine, rating, is_open, open_hours, lat, lng
    FROM restaurants WHERE restaurant_id = $1
  `, [restaurantId]);
  if (!restaurant) throw new ApiError("NOT_FOUND");
  return restaurant;
}

export async function getMenu(client: PoolClient, profile: Profile, input: Payloads["MenuInput"], now: Date): Promise<Payloads["MenuResult"]> {
  const restaurant = await findRestaurant(client, input.restaurant_id);
  if (restaurant.city !== profile.city) throw new ApiError("NOT_FOUND");
  const { rows } = await client.query<DishRow>("SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY dish_id",
    [restaurant.restaurant_id]);
  const travel = travelMinutes(profile, restaurant);
  const limits = restrictions(profile, input.constraints);
  const available = isRestaurantAvailable(restaurant, now);
  return {
    restaurant: publicRestaurant(restaurant, available),
    dishes: rows.map((dish) => publicDish(dish, travel + dish.prep_minutes, foodBlock(available, dish, limits))),
  };
}

interface Candidate { dish: Dish; exact: boolean }

function compareCandidates(a: Candidate, b: Candidate): number {
  return Number(b.exact) - Number(a.exact) || b.dish.rating - a.dish.rating ||
    a.dish.eta_minutes - b.dish.eta_minutes || a.dish.dish_id.localeCompare(b.dish.dish_id);
}

export async function searchRestaurants(
  client: PoolClient, profile: Profile, input: Payloads["Search"], now: Date,
): Promise<SearchWithDiagnostics> {
  const { rows } = await client.query<DishRow & { restaurant: RestaurantRow }>(`
    SELECT d.*, to_jsonb(r) AS restaurant
    FROM restaurants AS r JOIN dishes AS d USING (restaurant_id)
    WHERE r.city = $1
      AND ($2::text IS NULL OR lower(r.cuisine) = lower($2))
      AND ($3::text IS NULL OR strpos(lower(r.name), lower($3)) > 0 OR strpos(lower(d.name), lower($3)) > 0)
      AND r.rating >= $4 AND d.spice_level >= $5
  `, [profile.city, input.cuisine ?? null, input.query ?? null, input.min_rating ?? 0, input.spice ?? 1]);
  const constraints = mergeConstraints(input.constraints ?? {}, input.veg ? { diet: "veg" } : {});
  const quantity = input.quantity ?? 1;
  const profileLimits = restrictions(profile, constraints);
  const limits = {
    ...profileLimits,
    total: Math.min(profileLimits.total, (input.max_price ?? Infinity) * quantity),
    eta: Math.min(profileLimits.eta, input.max_eta ?? Infinity),
  };
  const query = input.query?.toLowerCase();
  const matches = new Map<string, { restaurant: Restaurant; candidates: Candidate[] }>();
  const restaurantFacts = new Map<string, { available: boolean; travel: number }>();
  const diagnostics: SearchDiagnostics = {
    candidate_count: rows.length, eligible_count: 0, rejected_count: 0,
    multiple_restriction_count: 0, rejected_counts: {},
  };

  for (const row of rows) {
    let facts = restaurantFacts.get(row.restaurant_id);
    if (!facts) {
      facts = { available: isRestaurantAvailable(row.restaurant, now), travel: travelMinutes(profile, row.restaurant) };
      restaurantFacts.set(row.restaurant_id, facts);
    }
    const eta = facts.travel + row.prep_minutes;
    const blocks = [...foodBlocks(facts.available, row, limits), ...orderLimitBlocks(row.unit_price_inr * quantity, eta, limits)];
    if (blocks.length) {
      diagnostics.rejected_count += 1;
      if (blocks.length > 1) diagnostics.multiple_restriction_count += 1;
      for (const reason of blocks) diagnostics.rejected_counts[reason] = (diagnostics.rejected_counts[reason] ?? 0) + 1;
      continue;
    }
    diagnostics.eligible_count += 1;
    let match = matches.get(row.restaurant_id);
    if (!match) {
      match = { restaurant: publicRestaurant(row.restaurant, facts.available), candidates: [] };
      matches.set(row.restaurant_id, match);
    }
    match.candidates.push({ dish: publicDish(row, eta, null),
      exact: query === row.name.toLowerCase() || query === row.restaurant.name.toLowerCase() });
  }

  return { diagnostics, matches: [...matches.values()]
    .map(({ restaurant, candidates }) => ({ restaurant, candidates: candidates.sort(compareCandidates) }))
    .sort((a, b) => compareCandidates(a.candidates[0], b.candidates[0]))
    .slice(0, 10)
    .map(({ restaurant, candidates }) => ({ restaurant, eta_minutes: candidates[0].dish.eta_minutes,
      dishes: candidates.slice(0, 5).map(({ dish }) => dish) })) };
}
