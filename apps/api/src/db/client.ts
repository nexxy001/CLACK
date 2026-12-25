import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema.ts";

/** Any Postgres driver: node-postgres in production, PGlite in tests. */
export type Database = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Same relative location from src/db and dist/db. */
export const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function connectDatabase(url: string) {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  // An idle connection dropping must not crash the process.
  pool.on("error", (error) => console.error("postgres:", error.message));
  const db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder });
  return { db: db as unknown as Database, close: () => pool.end() };
}
