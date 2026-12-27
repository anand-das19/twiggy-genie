import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };

test("saving a profile refreshes recommendations while preserving the cart and chat", async ({ page }) => {
  const profile = { ...fixtures.Profile, budget_inr: 1000 };
  const signup = await page.request.post("/api/auth/signup", {
    data: { email: `enhancement-${randomUUID()}@example.invalid`, password: randomUUID() },
  });
  expect(signup.status()).toBe(201);
  expect((await page.request.put("/api/profile", { data: profile })).ok()).toBe(true);
  await page.goto("/#genie");
  await page.getByRole("button", { name: /^Select .+ from / }).first().click();
  const send = page.getByRole("button", { name: "Send", exact: true });
  await send.click();
  await expect(page.getByRole("heading", { name: "Order preview" })).toBeVisible();
  await page.getByLabel("Message to Genie").fill("Make the quantity two.");
  const updated = page.waitForResponse(r => r.url().endsWith("/api/chat/turn") && r.ok());
  await send.click();
  expect((await (await updated).json()).cart.items[0].quantity).toBe(2);
  await page.getByRole("link", { name: "Profile", exact: true }).click();
  await page.getByLabel("Default budget (INR)").fill("1");
  const saved = page.waitForResponse(r => r.url().endsWith("/api/profile") && r.request().method() === "PUT" && r.ok());
  await page.getByRole("button", { name: "Save profile" }).click();
  await saved;
  await page.getByRole("link", { name: "Genie chat", exact: true }).click();
  await expect(page.getByText("No dishes match your profile right now.")).toBeVisible();
  await expect(page.getByRole("log", { name: "Chat messages" })).toContainText("Make the quantity two.");
  expect((await (await page.request.get("/api/cart")).json()).items[0].quantity).toBe(2);
});

for (const width of [360, 1280]) {
  test(`enhancements cooperate at ${width}px`, async ({ page, browser, baseURL }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: 850 });
    await page.addInitScript(() => {
      class Recognition {
        onstart?: () => void;
        onresult?: (event: unknown) => void;
        onend?: () => void;
        start() { this.onstart?.(); }
        stop() {
          this.onresult?.({ results: [Object.assign([{ transcript: "please" }], { isFinal: true })] });
          this.onend?.();
        }
        abort() {}
      }
      const streams = new Set<EventSource>();
      const native = window.EventSource;
      class ObservedStream extends native {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          streams.add(this);
        }
        close() { streams.delete(this); super.close(); }
      }
      Object.assign(window, { SpeechRecognition: Recognition, EventSource: ObservedStream, auditStreams: streams });
    });
    const signup = (request: typeof page.request) =>
      request.post("/api/auth/signup", { data: { email: `enhancement-${randomUUID()}@example.invalid`, password: randomUUID() } });
    const other = await browser.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL! } });
    try {
      expect((await other.request.get("/api/recommendations/meal-time")).status()).toBe(401);
      expect((await signup(page.request)).status()).toBe(201);
      const profile = fixtures.Profile;
      expect((await page.request.put("/api/profile", { data: profile })).ok()).toBe(true);
      const response = await page.request.get("/api/recommendations/meal-time");
      expect(response.ok()).toBe(true);
      const { matches } = await response.json();
      expect(matches.length).toBeGreaterThan(0);
      for (const match of matches) {
        expect(match.restaurant.city).toBe(profile.city);
        expect(match.restaurant.is_open).toBe(true);
        for (const dish of match.dishes) {
          expect(dish.unit_price_inr).toBeLessThanOrEqual(profile.budget_inr);
          expect(dish.allergens.some((entry: string) => profile.allergens.includes(entry))).toBe(false);
          expect(dish.veg_type).toBe("veg");
        }
      }
      await page.goto("/#genie");
      const input = page.getByLabel("Message to Genie");
      const choice = page.getByRole("button", { name: /^Select .+ from / }).first();
      await choice.click();
      const draft = await input.inputValue();
      expect(draft).toMatch(/^Add one /);
      await expect(page.locator('[role="log"]')).toBeEmpty();
      await page.getByRole("button", { name: "Start microphone" }).click();
      await page.getByRole("button", { name: "Stop microphone" }).click();
      await expect(input).toHaveValue(draft + " please");
      await expect(page.locator('[role="log"]')).toBeEmpty();
      await input.fill(draft);
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Order preview" })).toBeVisible();
      await expect(choice).toBeDisabled();
      await expect(page.getByRole("button", { name: "Read reply aloud" })).toBeVisible();
      await input.fill("Make the quantity 20.");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByText(/quantity would exceed your budget/i)).toBeVisible();
      const cart = await (await page.request.get("/api/cart")).json();
      expect(cart.items[0].quantity).toBe(1);
      await input.fill("Preview my order.");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const receipt = page.waitForResponse(r => r.url().endsWith("/api/chat/turn") && r.request().postDataJSON().action === "confirm");
      await page.getByRole("button", { name: "Confirm order", exact: true }).click();
      const confirmed = await receipt;
      const { order } = await confirmed.json();
      expect(order.order_id).toBeTruthy();
      const replay = await page.request.post("/api/chat/turn", { data: confirmed.request().postDataJSON() });
      expect((await replay.json()).order.order_id).toBe(order.order_id);
      const events = `/api/orders/${order.order_id}/events`;
      expect((await other.request.get(events)).status()).toBe(401);
      expect((await signup(other.request)).status()).toBe(201);
      expect((await other.request.get(events)).status()).toBe(404);
      await input.fill("Keep this draft");
      await expect(page.getByText("Order accepted", { exact: true })).toHaveCount(1, { timeout: 23_000 });
      await expect(input).toHaveValue("Keep this draft");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await expect.poll(() => page.evaluate(() => Reflect.get(window, "auditStreams").size)).toBe(0);
      await expect(page.getByText("Order accepted", { exact: true })).toHaveCount(0);
    } finally {
      await other.close();
    }
  });
}
