import type { AppDependencies } from "./index.js";
import type { Payloads } from "./payloads.js";

export interface Profile {
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: string;
  allergens: string[];
  budget_inr: number | null;
}

export const profileColumns = "city, address, lat, lng, diet, allergens, budget_inr";

export function profileValues({ city, address, lat, lng, diet, allergens, budget_inr }: Profile) {
  return [city, address, lat, lng, diet, allergens, budget_inr];
}

export function createProfiles(database: AppDependencies["database"]) {
  return {
    async get(userId: string): Promise<Payloads["Profile"] | null> {
      const { rows } = await database.query<Payloads["Profile"]>(
        `SELECT ${profileColumns} FROM profiles WHERE user_id = $1`, [userId],
      );
      return rows[0] ?? null;
    },

    async put(userId: string, profile: Profile): Promise<Profile> {
      const { rows: [saved] } = await database.query<Profile>(`
        INSERT INTO profiles (user_id, ${profileColumns})
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (user_id) DO UPDATE SET
          (${profileColumns}) = (EXCLUDED.city, EXCLUDED.address, EXCLUDED.lat, EXCLUDED.lng,
                                 EXCLUDED.diet, EXCLUDED.allergens, EXCLUDED.budget_inr),
          revision = profiles.revision + 1
        RETURNING ${profileColumns}
      `, [userId, ...profileValues(profile)]);
      return saved;
    },
  };
}
