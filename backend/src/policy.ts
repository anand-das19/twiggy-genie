import type { Payloads } from "./payloads.js";
import schemas from "../../contracts/schemas.json";

type Constraints = Payloads["Constraints"];
type Profile = Payloads["Profile"];
type Diet = Payloads["Diet"];
type Allergen = Payloads["Allergen"];

export type FoodBlock = NonNullable<Payloads["Dish"]["blocked_reason"]>;

export const maxCartLines = schemas.$defs.Cart.properties.items.maxItems;
export const maxCartTotal = schemas.$defs.Cart.properties.total_inr.maximum;
export const maxEta = schemas.$defs.Dish.properties.eta_minutes.maximum;
export const highValueThreshold = 2000;
export const confirmationLifetimeMs = 5 * 60_000;

const dietRank: Record<Diet, number> = { any: 0, nonveg: 0, egg: 1, eggetarian: 1, veg: 2, jain: 3 };
const validAllergens = new Set<string>(schemas.$defs.Allergen.enum);

export function mergeConstraints(current: Constraints, additional: Constraints = {}): Constraints {
  const diet = [current.diet, additional.diet].reduce<Diet | undefined>((strictest, next) => {
    if (!next || dietRank[next] === 0) return strictest;
    return !strictest || dietRank[next] > dietRank[strictest] ? next : strictest;
  }, undefined);
  const allergens = [...new Set([...(current.exclude_allergens ?? []), ...(additional.exclude_allergens ?? [])])].sort();
  const total = Math.min(current.max_total_inr ?? Infinity, additional.max_total_inr ?? Infinity);
  const eta = Math.min(current.max_eta_minutes ?? Infinity, additional.max_eta_minutes ?? Infinity);
  const result: Constraints = {};
  if (diet) result.diet = diet;
  if (allergens.length) result.exclude_allergens = allergens;
  if (Number.isFinite(total)) result.max_total_inr = total;
  if (Number.isFinite(eta)) result.max_eta_minutes = eta;
  return result;
}

export function restrictions(profile: Profile, constraints: Constraints = {}) {
  const food = mergeConstraints({ diet: profile.diet, exclude_allergens: profile.allergens }, constraints);
  return {
    diet: food.diet ?? "any",
    allergens: new Set(food.exclude_allergens),
    total: Math.min(profile.budget_inr ?? Infinity, constraints.max_total_inr ?? Infinity, maxCartTotal),
    eta: Math.min(constraints.max_eta_minutes ?? Infinity, maxEta),
  } as const;
}

export function knownAllergens(value: unknown): value is Allergen[] {
  return Array.isArray(value) && value.length <= validAllergens.size && new Set(value).size === value.length &&
    value.every((entry) => typeof entry === "string" && validAllergens.has(entry));
}

const restaurantClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const openingHoursPattern = /^(?:([01][0-9]|2[0-3]):([0-5][0-9]))-(?:([01][0-9]|2[0-3]):([0-5][0-9]))$/;

/** The catalog uses one local daily interval, such as 10:00-23:00 or 18:00-02:00. */
export function isRestaurantAvailable(
  restaurant: { is_open: boolean; open_hours: string },
  now: Date,
): boolean {
  if (!restaurant.is_open || !Number.isFinite(now.getTime())) return false;
  const match = openingHoursPattern.exec(restaurant.open_hours);
  if (!match) return false;
  const [, openHour, openMinute, closeHour, closeMinute] = match;
  const opensAt = Number(openHour) * 60 + Number(openMinute);
  const closesAt = Number(closeHour) * 60 + Number(closeMinute);
  if (opensAt === closesAt) return false;
  const parts = restaurantClock.formatToParts(now);
  const local = new Map(parts.map(({ type, value }) => [type, value]));
  const currentMinute = Number(local.get("hour")) * 60 + Number(local.get("minute"));
  return closesAt > opensAt
    ? currentMinute >= opensAt && currentMinute < closesAt
    : currentMinute >= opensAt || currentMinute < closesAt;
}

export function foodBlocks(
  isOpen: boolean,
  dish: { allergens: unknown; veg_type: unknown; jain_friendly: unknown },
  limits: ReturnType<typeof restrictions>,
): FoodBlock[] {
  const blocks: FoodBlock[] = [];
  if (!isOpen) blocks.push("RESTAURANT_CLOSED");
  const { allergens, veg_type, jain_friendly } = dish;
  if (!knownAllergens(allergens) || (veg_type !== "veg" && veg_type !== "egg" && veg_type !== "nonveg") ||
      typeof jain_friendly !== "boolean") {
    blocks.push("UNKNOWN_FOOD_DATA");
    return blocks;
  }
  if (allergens.some((allergen) => limits.allergens.has(allergen))) blocks.push("ALLERGEN_BLOCKED");
  const dishRank = veg_type === "veg" ? (jain_friendly ? 3 : 2) : veg_type === "egg" ? 1 : 0;
  if (dishRank < dietRank[limits.diet]) blocks.push("DIET_BLOCKED");
  return blocks;
}

export function foodBlock(...args: Parameters<typeof foodBlocks>): FoodBlock | null {
  return foodBlocks(...args).at(0) ?? null;
}

export type OrderLimitBlock = "BUDGET_EXCEEDED" | "ETA_EXCEEDED";

export function orderLimitBlocks(total: number, eta: number, limits: { total: number; eta: number }): OrderLimitBlock[] {
  const blocks: OrderLimitBlock[] = [];
  if (total > limits.total) blocks.push("BUDGET_EXCEEDED");
  if (eta > limits.eta) blocks.push("ETA_EXCEEDED");
  return blocks;
}

interface Coordinates { lat: number; lng: number }

export function travelMinutes(from: Coordinates, to: Coordinates): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const deltaLat = radians(to.lat - from.lat);
  const deltaLng = radians(to.lng - from.lng);
  const haversine = Math.sin(deltaLat / 2) ** 2 +
    Math.cos(radians(from.lat)) * Math.cos(radians(to.lat)) * Math.sin(deltaLng / 2) ** 2;
  const kilometers = 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, haversine))));
  return Math.ceil(kilometers * 60 / 20);
}
