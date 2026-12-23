import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { unzipSync } from "fflate";
import { type PoolClient } from "pg";
import schemas from "../../contracts/schemas.json";
import { runDatabaseTransaction } from "./transaction.js";

interface RestaurantRecord {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface DishRecord {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  allergens: string[];
  price: number;
  prep_minutes: number;
  spice_level: number;
  rating: number;
}

const restaurantCount = 120;
const dishCount = 3000;
const restaurantFile = "twiggy_genie_v1/restaurants.json";
const dishFile = "twiggy_genie_v1/dishes.json";
const archiveLimit = 10 * 1024 * 1024;
const entryLimit = 5 * 1024 * 1024;

const ajv = new Ajv2020({ strict: true });
const restaurantFields = schemas.$defs.Restaurant.properties;
const dishFields = schemas.$defs.Dish.properties;
const restaurantProperties = {
  id: restaurantFields.restaurant_id,
  name: restaurantFields.name,
  city: restaurantFields.city,
  cuisine: restaurantFields.cuisine,
  description: { type: "string" },
  lat: schemas.$defs.Profile.properties.lat,
  lng: schemas.$defs.Profile.properties.lng,
  rating: restaurantFields.rating,
  open_hours: restaurantFields.open_hours,
  is_open: restaurantFields.is_open,
  price_band: { type: "integer", minimum: 1, maximum: 4 },
};
const dishProperties = {
  id: dishFields.dish_id,
  restaurant_id: restaurantFields.restaurant_id,
  name: dishFields.name,
  veg_type: dishFields.veg_type,
  jain_friendly: dishFields.jain_friendly,
  allergens: schemas.$defs.Profile.properties.allergens,
  price: dishFields.unit_price_inr,
  prep_minutes: dishFields.prep_minutes,
  // The archive uses 0 for some dishes. The insert maps it to the contract minimum.
  spice_level: { ...dishFields.spice_level, minimum: 0 },
  rating: dishFields.rating,
};

function catalogSchema(properties: object, size: number) {
  return {
    $defs: { City: schemas.$defs.City, Allergen: schemas.$defs.Allergen },
    type: "array",
    minItems: size,
    maxItems: size,
    items: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  };
}

const validateRestaurants = ajv.compile<RestaurantRecord[]>(catalogSchema(restaurantProperties, restaurantCount));
const validateDishes = ajv.compile<DishRecord[]>(catalogSchema(dishProperties, dishCount));

function readJson(files: Record<string, Uint8Array>, filename: string): unknown {
  const content = files[filename];
  if (!content) {
    throw new Error(`The archive is missing ${filename}.`);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
  } catch {
    throw new Error(`${filename} must contain valid UTF-8 JSON.`);
  }
}

async function readCatalog(archivePath: string) {
  const archive = await readFile(resolve(__dirname, "../..", archivePath));
  if (archive.byteLength > archiveLimit) {
    throw new Error("The catalog ZIP exceeds 10 MiB.");
  }

  const paths = new Set<string>();
  const files = unzipSync(archive, { filter: ({ name, originalSize }) => {
    if (name !== restaurantFile && name !== dishFile) return false;
    if (paths.has(name) || originalSize > entryLimit) {
      throw new Error(`Invalid or oversized ZIP entry: ${name}.`);
    }
    paths.add(name);
    return true;
  } });

  const restaurants = readJson(files, restaurantFile);
  const dishes = readJson(files, dishFile);
  if (!validateRestaurants(restaurants)) {
    throw new Error(`Invalid restaurant data. ${ajv.errorsText(validateRestaurants.errors)}`);
  }
  if (!validateDishes(dishes)) {
    throw new Error(`Invalid dish data. ${ajv.errorsText(validateDishes.errors)}`);
  }

  const restaurantIds = new Set(restaurants.map(({ id }) => id));
  if (restaurantIds.size !== restaurants.length || new Set(dishes.map(({ id }) => id)).size !== dishes.length) {
    throw new Error("The archive contains duplicate catalog IDs.");
  }
  const menuSizes = new Map<string, number>();
  for (const dish of dishes) {
    if (!restaurantIds.has(dish.restaurant_id)) {
      throw new Error("The archive contains a dish without a matching restaurant.");
    }
    const menuSize = (menuSizes.get(dish.restaurant_id) ?? 0) + 1;
    if (menuSize > schemas.$defs.MenuResult.properties.dishes.maxItems) {
      throw new Error("The archive contains a menu above the shared size limit.");
    }
    menuSizes.set(dish.restaurant_id, menuSize);
  }

  return { restaurants, dishes };
}

async function upsertRestaurants(client: PoolClient, restaurants: RestaurantRecord[]) {
  return client.query(`
    INSERT INTO restaurants AS target
      (restaurant_id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band)
    SELECT id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band
    FROM jsonb_to_recordset($1::jsonb) AS source (
      id text, name text, city text, cuisine text, lat double precision, lng double precision,
      rating double precision, open_hours text, is_open boolean, price_band smallint
    )
    ON CONFLICT (restaurant_id) DO UPDATE SET
      (name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band) =
      (EXCLUDED.name, EXCLUDED.city, EXCLUDED.cuisine, EXCLUDED.lat, EXCLUDED.lng,
       EXCLUDED.rating, EXCLUDED.open_hours, EXCLUDED.is_open, EXCLUDED.price_band)
    WHERE (target.name, target.city, target.cuisine, target.lat, target.lng,
           target.rating, target.open_hours, target.is_open, target.price_band)
      IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.city, EXCLUDED.cuisine, EXCLUDED.lat, EXCLUDED.lng,
                        EXCLUDED.rating, EXCLUDED.open_hours, EXCLUDED.is_open, EXCLUDED.price_band)
  `, [JSON.stringify(restaurants)]);
}

async function upsertDishes(client: PoolClient, dishes: DishRecord[]) {
  return client.query(`
    INSERT INTO dishes AS target
      (dish_id, restaurant_id, name, veg_type, jain_friendly, allergens, unit_price_inr,
       prep_minutes, spice_level, rating)
    SELECT id, restaurant_id, name, veg_type, jain_friendly, allergens, price, prep_minutes,
           GREATEST(spice_level, 1), rating
    FROM jsonb_to_recordset($1::jsonb) AS source (
      id text, restaurant_id text, name text, veg_type text, jain_friendly boolean, allergens text[],
      price integer, prep_minutes integer, spice_level smallint, rating double precision
    )
    ON CONFLICT (dish_id) DO UPDATE SET
      (restaurant_id, name, veg_type, jain_friendly, allergens, unit_price_inr, prep_minutes, spice_level, rating) =
      (EXCLUDED.restaurant_id, EXCLUDED.name, EXCLUDED.veg_type, EXCLUDED.jain_friendly, EXCLUDED.allergens,
       EXCLUDED.unit_price_inr, EXCLUDED.prep_minutes, EXCLUDED.spice_level, EXCLUDED.rating)
    WHERE (target.restaurant_id, target.name, target.veg_type, target.jain_friendly, target.allergens,
           target.unit_price_inr, target.prep_minutes, target.spice_level, target.rating)
      IS DISTINCT FROM (EXCLUDED.restaurant_id, EXCLUDED.name, EXCLUDED.veg_type, EXCLUDED.jain_friendly,
                        EXCLUDED.allergens, EXCLUDED.unit_price_inr, EXCLUDED.prep_minutes,
                        EXCLUDED.spice_level, EXCLUDED.rating)
  `, [JSON.stringify(dishes)]);
}

async function seed(): Promise<void> {
  const archivePath = process.env.DATA_ARCHIVE;
  if (!archivePath) {
    throw new Error("Set DATA_ARCHIVE to the authorized catalog ZIP.");
  }
  const { restaurants, dishes } = await readCatalog(archivePath);

  const result = await runDatabaseTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(20261221, 2)");
    const writtenRestaurants = await upsertRestaurants(client, restaurants);
    const writtenDishes = await upsertDishes(client, dishes);
    const { rows: [counts] } = await client.query<{ restaurants: number; dishes: number; orphans: number }>(`
      SELECT (SELECT count(*)::int FROM restaurants) AS restaurants,
             (SELECT count(*)::int FROM dishes) AS dishes,
             (SELECT count(*)::int FROM dishes AS d LEFT JOIN restaurants AS r USING (restaurant_id)
              WHERE r.restaurant_id IS NULL) AS orphans
    `);
    if (counts.restaurants !== restaurantCount || counts.dishes !== dishCount || counts.orphans !== 0) {
      throw new Error("The database catalog counts or restaurant references do not match the archive.");
    }
    return { counts, restaurantsWritten: writtenRestaurants.rowCount, dishesWritten: writtenDishes.rowCount };
  });

  console.log(`Verified ${result.counts.restaurants} restaurants, ${result.counts.dishes} dishes, and ` +
    `${result.counts.orphans} missing restaurant references.`);
  console.log(`Wrote ${result.restaurantsWritten} restaurant rows and ${result.dishesWritten} dish rows.`);
}

seed().catch((error: Error) => {
  console.error(`Seed failed. ${error.message}`);
  process.exitCode = 1;
});
