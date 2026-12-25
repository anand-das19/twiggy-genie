import { expect, it } from "vitest";
import { serializeActiveRequest } from "../src/active-request.js";
import type { ActiveRequest } from "../src/active-request.js";

const base: ActiveRequest = {
  version: 1,
  intent: {
    action: "search", query: null, quantity: null, selected_item: null, diet: null,
    allergens: null, budget_inr: null, min_rating: null, spice: null, max_eta: null,
    restaurant: null, quoted_price_inr: null,
  },
  options: [],
  selection_expires_at: null,
  spice_preference: null,
};

it.each(["", "   ", "\t\n\r"])("rejects a blank stored query %j", (query) => {
  expect(() => serializeActiveRequest({ ...base, intent: { ...base.intent, query } }))
    .toThrow(expect.objectContaining({ code: "VALIDATION" }));
});

it.each(["fried rice", " \tfried rice\n ", null])("preserves a valid stored query %j", (query) => {
  const state = { ...base, intent: { ...base.intent, query } };
  expect(JSON.parse(serializeActiveRequest(state))).toEqual(state);
});

it("requires the query field in stored state", () => {
  const state = structuredClone(base);
  Reflect.deleteProperty(state.intent, "query");
  expect(() => serializeActiveRequest(state)).toThrow(expect.objectContaining({ code: "VALIDATION" }));
});
