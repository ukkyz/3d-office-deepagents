import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./lib/server/db/schema.ts",
  out: "./lib/server/db/migrations",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "file:./data/office.db",
  },
});
