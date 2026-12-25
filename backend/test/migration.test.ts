import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import fixtures from "../../contracts/fixtures.json";
import { createDatabase } from "../src/index.js";

async function expectRejection(client: PoolClient, sql: string, parameters: unknown[], code: string) {
  await client.query("SAVEPOINT constraint_check");
  await expect(client.query(sql, parameters)).rejects.toMatchObject({ code });
  await client.query("ROLLBACK TO SAVEPOINT constraint_check");
  await client.query("RELEASE SAVEPOINT constraint_check");
}

it("enforces ownership, quantities, and confirmation reuse in PostgreSQL", async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("Set TEST_DATABASE_URL to the migrated test database.");

  const pool = createDatabase(connectionString);
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: migrations } = await client.query(
        "SELECT filename FROM schema_migrations WHERE version IN ('001', '002') ORDER BY version",
      );
      expect(migrations).toEqual([{ filename: "001_initial.sql" }, { filename: "002_allow_eggetarian.sql" }]);

      const { rows: [owner, otherUser] } = await client.query<{ user_id: string }>(`
        INSERT INTO users (user_id) VALUES (DEFAULT), (DEFAULT) RETURNING user_id
      `);
      const profile = fixtures.Profile;
      const { rows: [savedProfile] } = await client.query(`
        INSERT INTO profiles (user_id, city, address, lat, lng, diet, allergens, budget_inr)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING revision, diet
      `, [owner.user_id, profile.city, profile.address, profile.lat, profile.lng, "eggetarian",
        profile.allergens, profile.budget_inr]);
      expect(savedProfile).toEqual({ revision: 0, diet: "eggetarian" });
      await expectRejection(client, "UPDATE profiles SET diet = 'unsupported' WHERE user_id = $1", [owner.user_id], "23514");

      const { restaurant } = fixtures.MenuResult;
      const dish = fixtures.MenuResult.dishes[0];
      await client.query(`
        INSERT INTO restaurants (restaurant_id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band)
        VALUES ('R999', $1, $2, $3, $4, $5, $6, $7, $8, 1), ('R998', $1, $2, $3, $4, $5, $6, $7, $8, 1)
      `, [restaurant.name, restaurant.city, restaurant.cuisine, fixtures.Profile.lat, fixtures.Profile.lng,
        restaurant.rating, restaurant.open_hours, restaurant.is_open]);
      await client.query(`
        INSERT INTO dishes (dish_id, restaurant_id, name, veg_type, jain_friendly, allergens, unit_price_inr,
                            prep_minutes, spice_level, rating)
        VALUES ('D9999', 'R999', $1, $2, $3, $4, $5, $6, $7, $8)
      `, [dish.name, dish.veg_type, dish.jain_friendly, dish.allergens, dish.unit_price_inr,
        dish.prep_minutes, dish.spice_level, dish.rating]);
      const { rows: [cart] } = await client.query(`
        INSERT INTO carts (user_id, restaurant_id) VALUES ($1, 'R999'), ($2, 'R998') RETURNING revision
      `, [owner.user_id, otherUser.user_id]);
      expect(cart.revision).toBe(0);

      const cartItemSql = "INSERT INTO cart_items (user_id, restaurant_id, dish_id, quantity) VALUES ($1, 'R999', 'D9999', $2)";
      await expectRejection(client, cartItemSql, [owner.user_id, 0], "23514");
      await expectRejection(client, cartItemSql, [owner.user_id, 21], "23514");
      await expectRejection(client, cartItemSql, [otherUser.user_id, 1], "23503");
      await client.query(cartItemSql, [owner.user_id, 1]);

      const confirmationSql = `INSERT INTO confirmations (user_id, cart_revision, profile_revision, total_inr, expires_at)
        VALUES ($1, 0, 0, $2, $3) RETURNING confirmation_id`;
      const confirmationParams = [owner.user_id, dish.unit_price_inr, fixtures.Preview.expires_at];
      const { rows: [first] } = await client.query<{ confirmation_id: string }>(confirmationSql, confirmationParams);
      await expectRejection(client, confirmationSql, confirmationParams, "23505");
      await client.query("UPDATE confirmations SET invalidated_at = CURRENT_TIMESTAMP WHERE confirmation_id = $1",
        [first.confirmation_id]);
      const { rows: [confirmation] } = await client.query<{ confirmation_id: string }>(confirmationSql, confirmationParams);

      const orderSql = `INSERT INTO orders (user_id, confirmation_id, restaurant_id, total_inr, eta_minutes, placed_at)
        VALUES ($1, $2, 'R999', $3, $4, $5) RETURNING order_id`;
      const orderValues = [confirmation.confirmation_id, dish.unit_price_inr, dish.eta_minutes, fixtures.Order.placed_at];
      await expectRejection(client, orderSql, [otherUser.user_id, ...orderValues], "23503");
      const { rows: [order] } = await client.query<{ order_id: string }>(orderSql, [owner.user_id, ...orderValues]);
      await expectRejection(client, orderSql, [owner.user_id, ...orderValues], "23505");

      const orderItemSql = `INSERT INTO order_items (user_id, order_id, dish_id, name, quantity, unit_price_inr)
        VALUES ($1, $2, 'D9999', $3, $4, $5)`;
      const itemValues = [order.order_id, dish.name, 1, dish.unit_price_inr];
      await expectRejection(client, orderItemSql, [otherUser.user_id, ...itemValues], "23503");
      await client.query(orderItemSql, [owner.user_id, ...itemValues]);
      await client.query("UPDATE dishes SET unit_price_inr = unit_price_inr + 1 WHERE dish_id = 'D9999'");
      const snapshot = await client.query("SELECT unit_price_inr FROM order_items WHERE order_id = $1", [order.order_id]);
      expect(snapshot.rows).toEqual([{ unit_price_inr: dish.unit_price_inr }]);

      await expectRejection(client, `INSERT INTO chats (user_id, pending_confirmation_id, pending_stage)
        VALUES ($1, $2, 'first')`, [otherUser.user_id, confirmation.confirmation_id], "23503");
      const { rows: [chat] } = await client.query<{ chat_id: string }>(
        "INSERT INTO chats (user_id) VALUES ($1) RETURNING chat_id", [owner.user_id],
      );
      await expectRejection(client, "INSERT INTO chat_turns (user_id, turn_id, chat_id, request_hash) VALUES ($1, $2, $3, $4)",
        [otherUser.user_id, fixtures.ChatTurn.turn_id, chat.chat_id, Buffer.alloc(32)], "23503");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  } finally {
    await pool.end();
  }
});

it("adds nullable active request state without changing existing chat rows", async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("Set TEST_DATABASE_URL.");
  const pool = createDatabase(process.env.TEST_DATABASE_URL);
  const schema = `chat_migration_${randomUUID().replaceAll("-", "")}`;
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(await readFile(join(__dirname, "../migrations/001_initial.sql"), "utf8"));
      await client.query(await readFile(join(__dirname, "../migrations/002_allow_eggetarian.sql"), "utf8"));
      const { rows: [{ user_id }] } = await client.query("INSERT INTO users DEFAULT VALUES RETURNING user_id");
      await client.query("INSERT INTO carts (user_id) VALUES ($1)", [user_id]);
      const { rows: [{ confirmation_id }] } = await client.query(`INSERT INTO confirmations
        (user_id, cart_revision, profile_revision, total_inr, expires_at)
        VALUES ($1, 0, 0, 343, '2027-01-01T12:05:00Z') RETURNING confirmation_id`, [user_id]);
      const lease = randomUUID();
      const { rows: [before] } = await client.query(`INSERT INTO chats
        (user_id, last_response, lease_id, lease_expires_at, pending_confirmation_id, pending_stage)
        VALUES ($1, $2, $3, $4, $5, 'first') RETURNING *`,
      [user_id, fixtures.ChatResult, lease, "2027-01-01T12:00:25Z", confirmation_id]);
      await client.query(await readFile(join(__dirname, "../migrations/003_chat_active_request.sql"), "utf8"));
      const { rows: [after] } = await client.query("SELECT * FROM chats WHERE chat_id = $1", [before.chat_id]);
      expect(after).toEqual({ ...before, active_request: null });
      const { rows: [fresh] } = await client.query("INSERT INTO chats (user_id) VALUES ($1) RETURNING active_request", [user_id]);
      expect(fresh.active_request).toBeNull();
      await expectRejection(client, "UPDATE chats SET active_request = '[]'::jsonb WHERE chat_id = $1", [before.chat_id], "23514");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  } finally {
    await pool.end();
  }
}, 15_000);
