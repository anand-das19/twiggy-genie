import { describe, expect, it } from "vitest";
import fixtures from "../../contracts/fixtures.json";
import { getValidator, type SchemaName } from "../src/schemas.js";

describe("Shared contract fixtures", () => {
  it.each(Object.keys(fixtures) as (keyof typeof fixtures)[])(
    "accepts the %s fixture",
    (name) => {
      const validate = getValidator(name);
      expect(validate(fixtures[name]), JSON.stringify(validate.errors)).toBe(true);
    },
  );
});

const invalidPayloads: [string, SchemaName, unknown, string][] = [
  ["unknown fields", "CartEdit", { ...fixtures.CartEdit, extra: true }, "additionalProperties"],
  ["invalid email addresses", "Credentials", { ...fixtures.Credentials, email: "invalid" }, "format"],
  ["invalid UUIDs", "OrderRef", { order_id: "invalid" }, "format"],
  ["invalid timestamps", "Token", { ...fixtures.Token, expires_at: "2027-02-30T12:00:00Z" }, "format"],
  ["a missing chat confirmation", "ChatTurn", {
    turn_id: fixtures.ChatTurn.turn_id,
    chat_id: fixtures.ChatResult.chat_id,
    action: "confirm",
  }, "required"],
];

it.each(invalidPayloads)("rejects %s", (_label, name, payload, keyword) => {
  const validate = getValidator(name);
  expect(validate(payload)).toBe(false);
  expect(validate.errors).toEqual(expect.arrayContaining([expect.objectContaining({ keyword })]));
});
