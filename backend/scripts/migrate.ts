import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runDatabaseTransaction } from "./transaction.js";

async function migrate(): Promise<void> {
  const directory = join(__dirname, "../migrations");
  const files = (await readdir(directory)).filter((name) => /^\d{3}_.+\.sql$/.test(name)).sort();
  const versions = files.map((name) => name.slice(0, 3));
  if (!files.length || new Set(versions).size !== files.length) {
    throw new Error("Supply numbered migration files with unique version numbers.");
  }

  const applied = await runDatabaseTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(20261221, 1)");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        filename text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const records = await client.query<{ version: string; filename: string; checksum: string }>(
      "SELECT version, filename, checksum FROM schema_migrations",
    );
    const recorded = new Map(records.rows.map((record) => [record.version, record]));
    const appliedFiles: string[] = [];
    for (const file of files) {
      const version = file.slice(0, 3);
      const sql = (await readFile(join(directory, file), "utf8")).replace(/\r\n/g, "\n");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const record = recorded.get(version);
      if (record) {
        if (record.filename !== file || record.checksum !== checksum) {
          throw new Error(`Migration ${version} differs from the applied migration.`);
        }
        continue;
      }

      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (version, filename, checksum) VALUES ($1, $2, $3)",
        [version, file, checksum],
      );
      appliedFiles.push(file);
    }
    return appliedFiles;
  });

  console.log(applied.length ? `Applied ${applied.join(", ")}.` : "No pending migrations.");
}

migrate().catch((error: Error) => {
  console.error(`Migration failed. ${error.message}`);
  process.exitCode = 1;
});
