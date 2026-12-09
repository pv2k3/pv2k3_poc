import { z } from "zod";

const envSchema = z.object({
  // No default: a forgotten APP_ENV must stop the service, not silently disable the production guards.
  APP_ENV: z.enum(["development", "production"]),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  API_KEY_SECRET: z.string().min(32),
  API_KEY_SECRET_PREVIOUS: z.string().min(32).optional(),
  SCRAPER_CONTACT: z.string().trim().optional(),
  ENABLE_AMFI: z.enum(["true", "false"]).default("false"),
  ENABLE_DOCS: z.enum(["true", "false"]).default("false"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export function configuration(mode: "api" | "worker" | "admin") {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error("Invalid environment variables: " + parsed.error.issues.map(issue => issue.path.join(".")).join(", "));
  }
  const env = parsed.data;
  const url = new URL(env.DATABASE_URL);
  if (url.port === "6432" || url.searchParams.get("pgbouncer") === "true" || /pooler|pgbouncer/i.test(url.hostname)) {
    // Session advisory locks (job exclusivity) are unreliable behind a transaction-mode pooler.
    console.warn(JSON.stringify({ event: "database_pooler_suspected", detail: "Use a direct PostgreSQL connection for the API and worker" }));
  }
  if (env.APP_ENV === "production") {
    const db = new URL(env.DATABASE_URL);
    if (db.searchParams.get("sslmode") !== "require" || db.searchParams.get("sslaccept") !== "strict") {
      throw new Error("Production DATABASE_URL requires sslmode=require and sslaccept=strict");
    }
    if (env.API_KEY_SECRET.length < 43 || /development|change-me/i.test(env.API_KEY_SECRET)) {
      throw new Error("Production API_KEY_SECRET must be a generated secret");
    }
    if (mode === "worker" && !z.email().safeParse(env.SCRAPER_CONTACT).success) {
      throw new Error("Production SCRAPER_CONTACT must be a contact email");
    }
  }
  return env;
}
