import { parseArgs } from "node:util";
import { loadEnvConfig } from "@next/env";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { listCoverTombstones, listRetirableCoverIds, markCoverDeleted, tombstoneUnreferencedCover } from "../src/server/monthly-read/cover-repository";
import { coverStorageConfig, getCoverStore } from "../src/server/monthly-read/cover-store";

const day = 86_400_000;
const limit = 100;

async function main() {
  const { values } = parseArgs({ options: {
    apply: { type: "boolean" }, "db-host": { type: "string" }, "db-name": { type: "string" },
    "r2-origin": { type: "string" }, bucket: { type: "string" },
  } });
  loadEnvConfig(process.cwd());
  if (!process.env.DATABASE_URL) throw new Error("Database configuration required");
  const target = new URL(process.env.DATABASE_URL);
  const before = new Date(Date.now() - 7 * day);
  if (values.apply) {
    const storage = coverStorageConfig();
    if (target.host !== values["db-host"] || decodeURIComponent(target.pathname.slice(1)) !== values["db-name"]
      || storage.endpoint !== values["r2-origin"] || storage.bucket !== values.bucket) throw new Error("Cleanup target mismatch");
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 3000, query_timeout: 10000 });
  const store = values.apply ? getCoverStore() : undefined;
  try {
    if (values.apply) {
      const { rows } = await pool.query<{ name: string }>("SELECT current_database() AS name");
      if (rows[0]?.name !== values["db-name"]) throw new Error("Database target mismatch");
    }
    const db = drizzle(pool);
    let candidates = 0;
    let removed = 0;
    let tombstones = 0;
    let failures = 0;
    let afterId: string | undefined;
    for (;;) {
      const ids = await listRetirableCoverIds(db, { before, limit, afterId });
      candidates += ids.length;
      if (store) for (const coverId of ids) await tombstoneUnreferencedCover(db, { coverId, before });
      if (ids.length < limit) break;
      afterId = ids.at(-1);
    }
    afterId = undefined;
    for (;;) {
      const rows = await listCoverTombstones(db, { limit, afterId });
      tombstones += rows.length;
      if (store) for (const { coverId, status } of rows) {
        try {
          if (status === "deleting" || await store.hasCover(coverId)) {
            await store.deleteCover(coverId);
            if (status === "deleting") await markCoverDeleted(db, { coverId });
            removed++;
          }
        } catch { failures++; }
      }
      if (rows.length < limit) break;
      afterId = rows.at(-1)?.coverId;
    }
    console.log(JSON.stringify({ mode: values.apply ? "apply" : "dry-run", candidates, tombstones, completedDeletes: removed, failures }));
    if (failures) process.exitCode = 1;
  } finally { store?.close(); await pool.end(); }
}

main().catch(() => {
  console.error("Kapak bakımı tamamlanamadı. Hedef veritabanını, bucket ayarlarını ve erişimi doğrulayın.");
  process.exitCode = 1;
});
