// Local libsql database: one file, WAL, migrations applied once per process.
import { createClient, type Client } from "@libsql/client";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import { migrate as runMigrations } from "drizzle-orm/libsql/migrator";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "./schema";

export type Db = LibSQLDatabase;
export type DbStatus = { driver: "libsql"; url: string; migrated: boolean };

export const DEFAULT_DATABASE_URL = "file:./data/office.db";
const MIGRATIONS_FOLDER = process.env.DRIZZLE_MIGRATIONS_DIR || resolve(process.cwd(), "lib/server/db/migrations");

type OpenDb = {
  url: string;
  client: Client;
  db: Db;
  migrated: boolean;
  ready: Promise<void>;
};

let current: OpenDb | null = null;
let migration: { url: string; promise: Promise<void> } | null = null;

export function databaseUrl(): string {
  return process.env.DATABASE_URL?.trim() || DEFAULT_DATABASE_URL;
}

/** Filesystem path for a file: URL; null for remote libsql URLs. */
export function databasePath(url = databaseUrl()): string | null {
  if (!url.startsWith("file:")) return null;
  const rest = url.slice("file:".length).split("?")[0];
  if (!rest) return null;
  if (rest.startsWith("//")) {
    try {
      return fileURLToPath(url.split("?")[0]);
    } catch {
      return null;
    }
  }
  return rest;
}

/** URL for logs and the API: never includes credentials. */
export function displayDatabaseUrl(url = databaseUrl()): string {
  if (url.startsWith("file:")) {
    const path = databasePath(url);
    return path ? path.replace(/^\.\//, "") : url;
  }
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return url;
  }
}

function prepare(url: string): OpenDb {
  const path = databasePath(url);
  if (path && path !== ":memory:") mkdirSync(dirname(resolve(/* turbopackIgnore: true */ path)), { recursive: true });
  const client = createClient({ url });
  // rc.6 accepts `schema` at runtime; its config type only exposes `relations`,
  // and this module uses the query builder rather than relational queries.
  const db = drizzle({ client, schema } as unknown as { client: Client });
  const state: OpenDb = { url, client, db, migrated: false, ready: Promise.resolve() };
  state.ready = (async () => {
    await client.execute("PRAGMA journal_mode = WAL");
    await client.execute("PRAGMA busy_timeout = 5000");
    await runMigrations(db, { migrationsFolder: MIGRATIONS_FOLDER });
    state.migrated = true;
  })();
  return state;
}

/** Opens (once) and migrates the database, then returns the drizzle handle. */
export async function openDb(url = databaseUrl()): Promise<Db> {
  if (!current || current.url !== url) {
    if (current) {
      try {
        current.client.close();
      } catch {
        // already closed
      }
    }
    current = prepare(url);
  }
  const state = current;
  try {
    await state.ready;
  } catch (err) {
    if (current === state) current = null;
    throw err;
  }
  return state.db;
}

/** One-shot migration guard; safe to call from boot, the CLI and tests. */
export function migrate(url = databaseUrl()): Promise<void> {
  if (!migration || migration.url !== url) {
    const promise = openDb(url).then(() => undefined);
    migration = { url, promise };
    promise.catch(() => {
      if (migration?.promise === promise) migration = null;
    });
  }
  return migration.promise;
}

export async function dbStatus(): Promise<DbStatus> {
  try {
    await migrate();
  } catch {
    return { driver: "libsql", url: displayDatabaseUrl(), migrated: false };
  }
  return { driver: "libsql", url: displayDatabaseUrl(), migrated: current?.migrated ?? false };
}

export async function closeDb(): Promise<void> {
  const state = current;
  current = null;
  migration = null;
  if (!state) return;
  try {
    await state.ready;
  } catch {
    // a failed migration is closed below too
  }
  try {
    state.client.close();
  } catch {
    // already closed
  }
}
