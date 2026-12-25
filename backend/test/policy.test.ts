import { expect, it } from "vitest";
import { isRestaurantAvailable } from "../src/policy.js";

it("evaluates local opening schedules, stored flags, overnight hours, and boundaries", () => {
  const daytime = { is_open: true, open_hours: "10:00-23:00" };
  expect(isRestaurantAvailable(daytime, new Date("2027-01-01T04:30:00Z"))).toBe(true);
  expect(isRestaurantAvailable(daytime, new Date("2027-01-01T04:29:00Z"))).toBe(false);
  expect(isRestaurantAvailable(daytime, new Date("2027-01-01T17:29:59Z"))).toBe(true);
  expect(isRestaurantAvailable(daytime, new Date("2027-01-01T17:30:00Z"))).toBe(false);
  expect(isRestaurantAvailable({ ...daytime, is_open: false }, new Date("2027-01-01T06:00:00Z"))).toBe(false);

  const overnight = { is_open: true, open_hours: "18:00-02:00" };
  expect(isRestaurantAvailable(overnight, new Date("2027-01-01T12:30:00Z"))).toBe(true);
  expect(isRestaurantAvailable(overnight, new Date("2027-01-01T20:29:59Z"))).toBe(true);
  expect(isRestaurantAvailable(overnight, new Date("2027-01-01T20:30:00Z"))).toBe(false);
  expect(isRestaurantAvailable(overnight, new Date("2027-01-01T06:00:00Z"))).toBe(false);
});
