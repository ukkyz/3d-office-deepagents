// CLI: npm run db:migrate — applies committed migrations to DATABASE_URL.
import { closeDb, databaseUrl, displayDatabaseUrl, migrate } from "./client";

await migrate();
console.log(`[db] migrations applied: ${displayDatabaseUrl(databaseUrl())}`);
await closeDb();
