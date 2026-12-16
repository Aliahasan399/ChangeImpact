import { defineConfig } from "prisma/config";

// CLI/migrate datasource (ADR-035 A9): the runtime pool is configured
// separately by the injected pg.Pool in PostgresServerStore.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? "",
  },
});
