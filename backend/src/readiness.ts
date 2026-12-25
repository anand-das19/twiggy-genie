import type { Pool } from "pg";

export function createReadinessCheck(database: Pick<Pool, "query">, catalogMode: "full" | "fixture" = "full") {
  return async function isReady(): Promise<boolean> {
    try {
      const { rows: [result] } = await database.query<{ ready: boolean }>(`
        SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = '001' AND filename = '001_initial.sql')
          AND EXISTS(SELECT 1 FROM schema_migrations WHERE version = '002' AND filename = '002_allow_eggetarian.sql')
          AND EXISTS(SELECT 1 FROM schema_migrations WHERE version = '003' AND filename = '003_chat_active_request.sql')
          AND (SELECT count(*) FROM restaurants) >= $1
          AND (SELECT count(*) FROM dishes) >= $2 AS ready
      `, catalogMode === "fixture" ? [1, 1] : [120, 3000]);
      return result?.ready === true;
    } catch {
      return false;
    }
  };
}
