import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import schemas from "../../contracts/schemas.json";
import { ApiError } from "./errors.js";
import type { Payloads } from "./payloads.js";

export interface ActiveRequest {
  version: 1;
  intent: {
    action: "search" | "add" | "set_quantity" | "remove" | "swap" | "view_cart" | "preview" | "cancel_request" | "clarify";
    query: string | null;
    quantity: number | null;
    selected_item: number | null;
    diet: Payloads["Diet"] | null;
    allergens: Payloads["Allergen"][] | null;
    budget_inr: number | null;
    min_rating: number | null;
    spice: number | null;
    max_eta: number | null;
    restaurant: string | null;
    quoted_price_inr: number | null;
  };
  options: {
    restaurant_id: string;
    dish_id: string;
    unit_price_inr: number;
    eta_minutes: number;
  }[];
  selection_expires_at: string | null;
  spice_preference: "spicy" | "mild" | null;
}

const nullable = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
const { Search, Profile, Restaurant, Dish, Diet, Allergen } = schemas.$defs;
const intent = {
  action: { enum: ["search", "add", "set_quantity", "remove", "swap", "view_cart", "preview", "cancel_request", "clarify"] },
  query: nullable({ ...Search.properties.query, pattern: "\\S" }),
  quantity: nullable(Search.properties.quantity),
  selected_item: nullable({ type: "integer", minimum: 1, maximum: 50 }),
  diet: nullable({ $ref: "#/$defs/Diet" }),
  allergens: nullable(Profile.properties.allergens),
  budget_inr: Profile.properties.budget_inr,
  min_rating: nullable(Search.properties.min_rating),
  spice: nullable(Search.properties.spice),
  max_eta: nullable(Search.properties.max_eta),
  restaurant: nullable(Restaurant.properties.name),
  quoted_price_inr: nullable(Dish.properties.unit_price_inr),
};
const option = {
  restaurant_id: Restaurant.properties.restaurant_id,
  dish_id: Dish.properties.dish_id,
  unit_price_inr: Dish.properties.unit_price_inr,
  eta_minutes: Dish.properties.eta_minutes,
};
const ajv = new Ajv2020({ strict: true, ownProperties: true });
addFormats(ajv);
const validate = ajv.compile<ActiveRequest>({
  $defs: { Diet, Allergen },
  type: "object", additionalProperties: false,
  required: ["version", "intent", "options", "selection_expires_at", "spice_preference"],
  properties: {
    version: { const: 1 },
    intent: { type: "object", additionalProperties: false, required: Object.keys(intent), properties: intent },
    options: { type: "array", maxItems: 50,
      items: { type: "object", additionalProperties: false, required: Object.keys(option), properties: option } },
    selection_expires_at: nullable({ type: "string", format: "date-time" }),
    spice_preference: { enum: [null, "spicy", "mild"] },
  },
});

export function serializeActiveRequest(state: ActiveRequest): string {
  if (!validate(state)) throw new ApiError("VALIDATION");
  const json = JSON.stringify(state);
  if (Buffer.byteLength(json, "utf8") > 16 * 1024) throw new ApiError("VALIDATION");
  return json;
}
