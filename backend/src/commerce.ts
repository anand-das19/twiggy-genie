import type { PoolClient } from "pg";
import type { AuthContext } from "./auth.js";
import {
  findRestaurant, getMenu, searchRestaurants, type DishRow, type RestaurantRow, type SearchWithDiagnostics,
} from "./catalog.js";
import { ApiError } from "./errors.js";
import type { Payloads } from "./payloads.js";
import {
  confirmationLifetimeMs, foodBlock, highValueThreshold, isRestaurantAvailable, maxCartLines, maxCartTotal, maxEta,
  mergeConstraints, orderLimitBlocks, restrictions, travelMinutes,
} from "./policy.js";
import { profileColumns } from "./profile.js";
import { getValidator } from "./schemas.js";

type Profile = Payloads["Profile"] & { revision: number };
type Cart = Payloads["Cart"];
type Order = Payloads["Order"];
type Place = Payloads["Place"];
type Preview = Payloads["Preview"];
type CartRow = Pick<Cart, "revision" | "restaurant_id" | "constraints">;
type CartDish = DishRow & { quantity: number };

interface OrderRow {
  order_id: string;
  restaurant_id: string;
  total_inr: number;
  eta_minutes: number;
  placed_at: Date;
  cancelled_at: Date | null;
}

interface ConfirmationRow {
  cart_revision: number;
  profile_revision: number;
  total_inr: number;
  expires_at: Date;
  invalidated_at: Date | null;
  consumed_at: Date | null;
}

const inputSchemas = {
  searchRestaurants: "Search", getMenu: "MenuInput", editCart: "CartEdit", viewCart: "Empty",
  previewOrder: "Empty", placeOrder: "Place", trackOrder: "OrderRef", cancelOrder: "OrderRef",
} as const;

interface CommerceResults {
  searchRestaurants: Payloads["SearchResult"];
  getMenu: Payloads["MenuResult"];
  editCart: Cart;
  viewCart: Cart;
  previewOrder: Preview;
  placeOrder: Order;
  trackOrder: Order;
  cancelOrder: Order;
}

export type CommerceOperation = keyof CommerceResults;
type Input<Id extends CommerceOperation> = Payloads[(typeof inputSchemas)[Id]];

async function loadProfile(client: PoolClient, userId: string, lock = false): Promise<Profile | undefined> {
  const { rows: [profile] } = await client.query<Profile>(`
    SELECT ${profileColumns}, revision FROM profiles WHERE user_id = $1 ${lock ? "FOR UPDATE" : ""}
  `, [userId]);
  return profile;
}

function requireProfile(profile: Profile | undefined): Profile {
  if (!profile) throw new ApiError("PROFILE_REQUIRED");
  return profile;
}

async function loadCart(client: PoolClient, userId: string, lock = false): Promise<CartRow> {
  const { rows: [cart] } = await client.query<CartRow>(`
    SELECT revision, restaurant_id, constraints FROM carts WHERE user_id = $1 ${lock ? "FOR UPDATE" : ""}
  `, [userId]);
  return cart ?? { revision: 0, restaurant_id: null, constraints: {} };
}

async function loadCartDishes(client: PoolClient, userId: string): Promise<CartDish[]> {
  const { rows } = await client.query<CartDish>(`
    SELECT d.*, ci.quantity FROM cart_items AS ci JOIN dishes AS d USING (dish_id, restaurant_id)
    WHERE ci.user_id = $1 ORDER BY d.dish_id
  `, [userId]);
  return rows;
}

async function invalidateConfirmations(client: PoolClient, userId: string, now: Date) {
  await client.query(`UPDATE confirmations SET invalidated_at = $2
    WHERE user_id = $1 AND invalidated_at IS NULL AND consumed_at IS NULL`, [userId, now]);
}

async function saveCart(client: PoolClient, userId: string, state: CartRow, dishes: CartDish[]) {
  await client.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
  await client.query(`UPDATE carts SET restaurant_id = $2, revision = $3, constraints = $4 WHERE user_id = $1`,
    [userId, state.restaurant_id, state.revision, state.constraints]);
  if (dishes.length) {
    await client.query(`INSERT INTO cart_items (user_id, restaurant_id, dish_id, quantity)
      SELECT $1, $2, dish_id, quantity FROM unnest($3::text[], $4::integer[]) AS lines(dish_id, quantity)`,
    [userId, state.restaurant_id, dishes.map(({ dish_id }) => dish_id), dishes.map(({ quantity }) => quantity)]);
  }
}

function nextRevision(revision: number): number {
  if (revision === 2147483647) throw new ApiError("CONFLICT", "The cart has reached its revision limit.");
  return revision + 1;
}

function cartDetails(profile: Profile, restaurant: RestaurantRow | null, dishes: CartDish[], constraints: Cart["constraints"], now: Date) {
  const items = dishes.map(({ dish_id, name, quantity, unit_price_inr }) => ({ dish_id, name, quantity, unit_price_inr }));
  const total = items.reduce((sum, line) => sum + line.quantity * line.unit_price_inr, 0);
  if (!restaurant || !dishes.length) return { items, total, eta: null, block: null };
  const eta = travelMinutes(profile, restaurant) + Math.max(...dishes.map((dish) => dish.prep_minutes));
  const limits = restrictions(profile, constraints);
  const available = isRestaurantAvailable(restaurant, now);
  const food = dishes.map((dish) => foodBlock(available, dish, limits)).find((reason) => reason !== null);
  const block = restaurant.city !== profile.city ? "NOT_FOUND" : food ?? orderLimitBlocks(total, eta, limits).at(0) ?? null;
  return { items, total, eta, block } as const;
}

function cartPayload(state: CartRow, details: ReturnType<typeof cartDetails>): Cart {
  return {
    ...state, items: details.items, total_inr: Math.min(details.total, maxCartTotal),
    eta_minutes: details.eta === null ? null : Math.min(details.eta, maxEta),
    warnings: details.block ? [new ApiError(details.block).message] : [],
  };
}

function assertOrderable(state: CartRow, details: ReturnType<typeof cartDetails>) {
  if (!state.restaurant_id || details.eta === null) throw new ApiError("EMPTY_CART");
  if (details.block) throw new ApiError(details.block);
  return { restaurantId: state.restaurant_id, eta: details.eta };
}

const preparationStartsMs = 30_000;
const statusTimes = [
  [0, "PLACED"], [15_000, "ACCEPTED"], [preparationStartsMs, "PREPARING"],
  [90_000, "OUT_FOR_DELIVERY"], [150_000, "DELIVERED"],
] as const;

function orderPayload(row: OrderRow, items: Order["items"], now: Date): Order {
  const elapsed = (row.cancelled_at ?? now).getTime() - row.placed_at.getTime();
  const timeline: Order["timeline"] = statusTimes.filter(([offset]) => offset <= Math.max(0, elapsed))
    .map(([offset, status]) => ({
      status, at: new Date(row.placed_at.getTime() + offset).toISOString(),
    }));
  if (row.cancelled_at) timeline.push({ status: "CANCELLED", at: row.cancelled_at.toISOString() });
  return {
    order_id: row.order_id, restaurant_id: row.restaurant_id, status: timeline[timeline.length - 1].status,
    items, total_inr: row.total_inr, eta_minutes: row.eta_minutes, placed_at: row.placed_at.toISOString(), timeline,
  };
}

async function readOrderItems(client: PoolClient, userId: string, orderId: string): Promise<Order["items"]> {
  const { rows } = await client.query<Order["items"][number]>(`
    SELECT dish_id, name, quantity, unit_price_inr FROM order_items
    WHERE user_id = $1 AND order_id = $2 ORDER BY dish_id
  `, [userId, orderId]);
  return rows;
}

interface CommerceDependencies {
  connect: () => Promise<PoolClient>;
  clock: () => Date;
}

export function createCommerce({ connect, clock }: CommerceDependencies) {
  async function transaction<Result>(operation: (client: PoolClient) => Promise<Result>, mode: "read" | "write" | "cart") {
    const client = await connect();
    try {
      await client.query(mode === "read" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      // The seed command uses the exclusive lock while it updates catalog rows.
      if (mode === "cart") await client.query("SELECT pg_advisory_xact_lock_shared(20261221, 2)");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function editCart(userId: string, input: Input<"editCart">): Promise<Cart> {
    return transaction(async (client) => {
      const profile = requireProfile(await loadProfile(client, userId, true));
      const state = await loadCart(client, userId, true);
      if (input.expected_revision !== undefined && input.expected_revision !== state.revision) throw new ApiError("STALE_CART");
      const dishes = await loadCartDishes(client, userId);
      const lines = new Map(dishes.map((dish) => [dish.dish_id, dish]));
      const previousQuantity = lines.get(input.dish_id)?.quantity ?? 0;

      if (input.replace_dish_id) {
        if (!input.quantity || input.replace_dish_id === input.dish_id) throw new ApiError("VALIDATION");
        if (!lines.delete(input.replace_dish_id)) throw new ApiError("CONFLICT", "The item to replace is absent.");
      }
      if (input.quantity === 0) {
        lines.delete(input.dish_id);
      } else {
        const { rows: [dish] } = await client.query<DishRow>("SELECT * FROM dishes WHERE dish_id = $1", [input.dish_id]);
        if (!dish) throw new ApiError("NOT_FOUND");
        if ([...lines.values()].some((line) => line.restaurant_id !== dish.restaurant_id)) throw new ApiError("MIXED_RESTAURANTS");
        lines.set(dish.dish_id, { ...dish, quantity: input.quantity });
      }
      if (lines.size > maxCartLines) throw new ApiError("CONFLICT", "The cart has too many items.");
      const items = [...lines.values()].sort((a, b) => a.dish_id.localeCompare(b.dish_id));
      const restaurant = items.length ? await findRestaurant(client, items[0].restaurant_id) : null;
      const constraints = items.length ? mergeConstraints(state.constraints, input.constraints) : {};
      const details = cartDetails(profile, restaurant, items, constraints, clock());
      if (input.quantity > 0 && details.block) throw new ApiError(details.block);

      const changed = previousQuantity !== input.quantity || Boolean(input.replace_dish_id) ||
        JSON.stringify(mergeConstraints(state.constraints)) !== JSON.stringify(constraints);
      if (!changed) return cartPayload(state, details);
      const updated = { restaurant_id: restaurant?.restaurant_id ?? null, revision: nextRevision(state.revision), constraints };
      await client.query("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [userId]);
      await saveCart(client, userId, updated, items);
      await invalidateConfirmations(client, userId, clock());
      return cartPayload(updated, details);
    }, "cart");
  }

  async function viewCart(userId: string): Promise<Cart> {
    return transaction(async (client) => {
      const profile = requireProfile(await loadProfile(client, userId));
      const state = await loadCart(client, userId);
      const dishes = await loadCartDishes(client, userId);
      const restaurant = state.restaurant_id ? await findRestaurant(client, state.restaurant_id) : null;
      return cartPayload(state, cartDetails(profile, restaurant, dishes, state.constraints, clock()));
    }, "read");
  }

  async function previewOrder(userId: string): Promise<Preview> {
    return transaction(async (client) => {
      const profile = requireProfile(await loadProfile(client, userId, true));
      const state = await loadCart(client, userId, true);
      const dishes = await loadCartDishes(client, userId);
      const restaurant = state.restaurant_id ? await findRestaurant(client, state.restaurant_id) : null;
      const now = clock();
      const details = cartDetails(profile, restaurant, dishes, state.constraints, now);
      assertOrderable(state, details);
      const expires = new Date(now.getTime() + confirmationLifetimeMs);
      await invalidateConfirmations(client, userId, now);
      const { rows: [{ confirmation_id }] } = await client.query<{ confirmation_id: string }>(`
        INSERT INTO confirmations (user_id, cart_revision, profile_revision, total_inr, expires_at)
        VALUES ($1, $2, $3, $4, $5) RETURNING confirmation_id
      `, [userId, state.revision, profile.revision, details.total, expires]);
      return { confirmation_id, expires_at: expires.toISOString(), high_value: details.total > highValueThreshold,
        cart: cartPayload(state, details) };
    }, "cart");
  }

  async function placeOrder(userId: string, input: Place): Promise<{ order: Order; replayed: boolean }> {
    return transaction(async (client) => {
      const savedProfile = await loadProfile(client, userId, true);
      const state = await loadCart(client, userId, true);
      const { rows: [confirmation] } = await client.query<ConfirmationRow>(`
        SELECT cart_revision, profile_revision, total_inr, expires_at, invalidated_at, consumed_at
        FROM confirmations WHERE user_id = $1 AND confirmation_id = $2 FOR UPDATE
      `, [userId, input.confirmation_id]);
      if (!confirmation) throw new ApiError("NOT_FOUND");
      const { rows: [existing] } = await client.query<OrderRow>(`
        SELECT * FROM orders WHERE user_id = $1 AND confirmation_id = $2
      `, [userId, input.confirmation_id]);
      if (existing) {
        const items = await readOrderItems(client, userId, existing.order_id);
        return { order: orderPayload({ ...existing, cancelled_at: null }, items, existing.placed_at), replayed: true };
      }

      const profile = requireProfile(savedProfile);
      if (confirmation.invalidated_at || confirmation.consumed_at || state.revision !== confirmation.cart_revision ||
          profile.revision !== confirmation.profile_revision) throw new ApiError("STALE_CART");
      const dishes = await loadCartDishes(client, userId);
      const restaurant = state.restaurant_id ? await findRestaurant(client, state.restaurant_id) : null;
      const now = clock();
      const details = cartDetails(profile, restaurant, dishes, state.constraints, now);
      if (now >= confirmation.expires_at) throw new ApiError("CONFIRMATION_EXPIRED");
      if (details.total !== confirmation.total_inr) throw new ApiError("STALE_CART");
      const { restaurantId, eta } = assertOrderable(state, details);
      if (details.total > highValueThreshold && input.high_value_ack !== true) throw new ApiError("HIGH_VALUE_ACK_REQUIRED");

      await client.query("UPDATE confirmations SET consumed_at = $3 WHERE user_id = $1 AND confirmation_id = $2",
        [userId, input.confirmation_id, now]);
      const { rows: [order] } = await client.query<OrderRow>(`
        INSERT INTO orders (user_id, confirmation_id, restaurant_id, total_inr, eta_minutes, placed_at)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
      `, [userId, input.confirmation_id, restaurantId, details.total, eta, now]);
      await client.query(`INSERT INTO order_items (user_id, order_id, dish_id, name, quantity, unit_price_inr)
        SELECT $1, $2, dish_id, name, quantity, unit_price_inr FROM jsonb_to_recordset($3::jsonb)
          AS lines(dish_id text, name text, quantity integer, unit_price_inr integer)
      `, [userId, order.order_id, JSON.stringify(details.items)]);
      await saveCart(client, userId, { restaurant_id: null, revision: nextRevision(state.revision), constraints: {} }, []);
      return { order: orderPayload(order, details.items, now), replayed: false };
    }, "cart");
  }

  async function readOrder(userId: string, orderId: string, cancel = false): Promise<Order> {
    return transaction(async (client) => {
      const { rows: [order] } = await client.query<OrderRow>(`
        SELECT * FROM orders WHERE user_id = $1 AND order_id = $2 ${cancel ? "FOR UPDATE" : ""}
      `, [userId, orderId]);
      if (!order) throw new ApiError("NOT_FOUND");
      const now = clock();
      if (cancel && !order.cancelled_at) {
        if (now.getTime() - order.placed_at.getTime() >= preparationStartsMs) throw new ApiError("ORDER_LOCKED");
        order.cancelled_at = now < order.placed_at ? order.placed_at : now;
        await client.query("UPDATE orders SET cancelled_at = $3 WHERE user_id = $1 AND order_id = $2",
          [userId, orderId, order.cancelled_at]);
      }
      return orderPayload(order, await readOrderItems(client, userId, orderId), now);
    }, cancel ? "write" : "read");
  }

  function search(userId: string, input: Input<"searchRestaurants">): Promise<SearchWithDiagnostics> {
    return transaction(async (client) =>
      searchRestaurants(client, requireProfile(await loadProfile(client, userId)), input, clock()), "read");
  }

  const operations: { [Id in CommerceOperation]: (userId: string, input: Input<Id>) => Promise<CommerceResults[Id]> } = {
    searchRestaurants: async (userId, input) => {
      const { matches } = await search(userId, input);
      return { matches };
    },
    getMenu: (userId, input) => transaction(async (client) =>
      getMenu(client, requireProfile(await loadProfile(client, userId)), input, clock()), "read"),
    editCart, viewCart, previewOrder,
    placeOrder: async (userId, input) => (await placeOrder(userId, input)).order,
    trackOrder: (userId, { order_id }) => readOrder(userId, order_id),
    cancelOrder: (userId, { order_id }) => readOrder(userId, order_id, true),
  };

  function validate<Id extends CommerceOperation>(operation: Id, input: unknown): Input<Id> {
    if (!Object.hasOwn(inputSchemas, operation) || !getValidator(inputSchemas[operation])(input)) {
      throw new ApiError("VALIDATION");
    }
    return input as Input<Id>;
  }

  return {
    execute<Id extends CommerceOperation>(operation: Id, auth: AuthContext, input: unknown): Promise<CommerceResults[Id]> {
      const payload = validate(operation, input);
      return operations[operation](auth.user_id, payload);
    },
    searchWithDiagnostics(auth: AuthContext, input: unknown): Promise<SearchWithDiagnostics> {
      return search(auth.user_id, validate("searchRestaurants", input));
    },
    place(auth: AuthContext, input: unknown) {
      return placeOrder(auth.user_id, validate("placeOrder", input));
    },
  };
}
