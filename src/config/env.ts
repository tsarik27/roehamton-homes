import { z } from "zod";

/**
 * Central, validated configuration. Every external credential is read ONLY
 * from environment variables (never from the database or source code) and is
 * never returned by any API: `describeConfig()` reports presence, not values.
 */
const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DB_FILE: z.string().default("data/roehampton-demo.db"),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  TRUST_PROXY: bool.default(false),
  ENABLE_DEV_TOOLS: bool.optional(),
  /** Assessment/demo convenience: documented demo accounts. Ignored (never created) in production. */
  DEMO_ACCOUNTS: bool.default(true),
  DEMO_PASSWORD: z.string().min(12).default("RoehamptonDemo2026"),
  JOBS_ENABLED: bool.default(true),
  JOBS_POLL_MS: z.coerce.number().int().min(250).default(5000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  BACKUP_DIR: z.string().default("backups"),

  // Security
  SESSION_TTL_HOURS: z.coerce.number().min(1).max(168).default(12),
  ADMIN_EMAIL: z.string().email().optional(),
  ADMIN_PASSWORD: z.string().min(12).optional(),
  WEBHOOK_SIGNING_SECRET: z.string().min(16).optional(),
  UNSUBSCRIBE_SECRET: z.string().min(16).optional(),

  // AI
  LLM_MODE: z.enum(["auto", "offline", "claude"]).default("auto"),
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_MODEL: z.string().default("claude-opus-5-5"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high"]).default("low"),
  CLAUDE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60_000),
  CLAUDE_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(3),

  // Provider selection (mock = local, never leaves the machine)
  EMAIL_PROVIDER: z.enum(["mock", "microsoft_graph", "gmail"]).default("mock"),
  CALENDAR_PROVIDER: z.enum(["mock", "google", "microsoft_graph"]).default("mock"),
  CRM_PROVIDER: z.enum(["none", "reapit", "alto", "webhook"]).default("none"),
  PROPERTY_PROVIDER: z.enum(["demo", "json_feed", "reapit"]).default("demo"),
  TELEPHONY_PROVIDER: z.enum(["none", "twilio"]).default("none"),
  STAFF_ALERTS: z.string().default("dashboard"), // comma list: dashboard,slack,teams,email
  INTEGRATIONS_DRY_RUN: bool.default(false),

  // Microsoft 365 / Graph (email + calendar)
  MS_TENANT_ID: z.string().optional(),
  MS_CLIENT_ID: z.string().optional(),
  MS_CLIENT_SECRET: z.string().optional(),
  MS_MAILBOX: z.string().optional(),
  MS_GRAPH_BASE_URL: z.string().url().default("https://graph.microsoft.com/v1.0"),
  MS_LOGIN_BASE_URL: z.string().url().default("https://login.microsoftonline.com"),
  MS_WEBHOOK_CLIENT_STATE: z.string().optional(),

  // Google (Gmail + Calendar)
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),
  GOOGLE_SENDER_EMAIL: z.string().optional(),
  GOOGLE_CALENDAR_ID: z.string().optional(),
  GOOGLE_TOKEN_URL: z.string().url().default("https://oauth2.googleapis.com/token"),
  GMAIL_BASE_URL: z.string().url().default("https://gmail.googleapis.com/gmail/v1"),
  GOOGLE_CALENDAR_BASE_URL: z.string().url().default("https://www.googleapis.com/calendar/v3"),

  // CRM
  REAPIT_CLIENT_ID: z.string().optional(),
  REAPIT_CLIENT_SECRET: z.string().optional(),
  REAPIT_CUSTOMER_ID: z.string().optional(),
  REAPIT_TOKEN_URL: z.string().url().default("https://connect.reapit.cloud/token"),
  REAPIT_API_BASE_URL: z.string().url().default("https://platform.reapit.cloud"),
  REAPIT_API_VERSION: z.string().default("2020-01-31"),
  REAPIT_OFFICE_ID: z.string().optional(),
  REAPIT_NEGOTIATOR_ID: z.string().optional(),
  ALTO_API_BASE_URL: z.string().url().optional(),
  ALTO_API_KEY: z.string().optional(),
  ALTO_LEAD_PATH: z.string().startsWith("/").default("/leads"),
  CRM_WEBHOOK_URL: z.string().url().optional(),
  CRM_WEBHOOK_SECRET: z.string().min(16).optional(),

  // Property inventory
  PROPERTY_FEED_URL: z.string().url().optional(),
  PROPERTY_FEED_TOKEN: z.string().optional(),
  PROPERTY_SYNC_MINUTES: z.coerce.number().int().min(5).default(60),

  // Telephony
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM_NUMBER: z.string().optional(),
  TWILIO_API_BASE_URL: z.string().url().default("https://api.twilio.com"),

  // Staff alerts
  SLACK_WEBHOOK_URL: z.string().url().optional(),
  TEAMS_WEBHOOK_URL: z.string().url().optional(),
  STAFF_ALERT_EMAIL: z.string().email().optional(),
});

export type AppConfig = z.infer<typeof EnvSchema> & { devTools: boolean; isProduction: boolean; demoAccounts: boolean };

export function loadConfig(env: Record<string, string | undefined> = process.env, overrides: Partial<AppConfig> = {}): AppConfig {
  // Treat empty strings as "not set" so a blank line in .env never counts as a credential.
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = EnvSchema.safeParse(clean);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const c = parsed.data;
  const isProduction = c.NODE_ENV === "production";
  const cfg: AppConfig = { ...c, isProduction, devTools: c.ENABLE_DEV_TOOLS ?? !isProduction, demoAccounts: c.DEMO_ACCOUNTS && !isProduction, ...overrides };
  if (cfg.isProduction) {
    const problems: string[] = [];
    if (!cfg.PUBLIC_BASE_URL.startsWith("https://")) problems.push("PUBLIC_BASE_URL must use https in production");
    if (!cfg.WEBHOOK_SIGNING_SECRET) problems.push("WEBHOOK_SIGNING_SECRET is required in production");
    if (!cfg.UNSUBSCRIBE_SECRET) problems.push("UNSUBSCRIBE_SECRET is required in production");
    if (cfg.devTools) problems.push("ENABLE_DEV_TOOLS must not be true in production");
    if (problems.length) throw new Error(`Unsafe production configuration: ${problems.join("; ")}`);
  }
  return cfg;
}

/** Safe summary for the dashboard: which settings are present, never their values. */
export function describeConfig(c: AppConfig) {
  const has = (v: unknown) => Boolean(v);
  return {
    environment: c.NODE_ENV,
    publicBaseUrl: c.PUBLIC_BASE_URL,
    devTools: c.devTools,
    jobsEnabled: c.JOBS_ENABLED,
    llm: { mode: c.LLM_MODE, model: c.CLAUDE_MODEL, apiKeyPresent: has(c.ANTHROPIC_API_KEY) },
    providers: {
      email: c.EMAIL_PROVIDER, calendar: c.CALENDAR_PROVIDER, crm: c.CRM_PROVIDER, properties: c.PROPERTY_PROVIDER,
      telephony: c.TELEPHONY_PROVIDER, staffAlerts: c.STAFF_ALERTS, dryRun: c.INTEGRATIONS_DRY_RUN,
    },
    secretsPresent: {
      webhookSigningSecret: has(c.WEBHOOK_SIGNING_SECRET), unsubscribeSecret: has(c.UNSUBSCRIBE_SECRET),
      microsoft: has(c.MS_CLIENT_SECRET), google: has(c.GOOGLE_REFRESH_TOKEN), reapit: has(c.REAPIT_CLIENT_SECRET),
      alto: has(c.ALTO_API_KEY), crmWebhook: has(c.CRM_WEBHOOK_SECRET), twilio: has(c.TWILIO_AUTH_TOKEN),
      slack: has(c.SLACK_WEBHOOK_URL), teams: has(c.TEAMS_WEBHOOK_URL), propertyFeed: has(c.PROPERTY_FEED_URL),
    },
  };
}
