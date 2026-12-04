import type { AppConfig } from "../config/env.js";
import type { HttpContext } from "./http.js";
import type { AlertProvider, CalendarProvider, CrmSyncProvider, EmailProvider, HealthResult, PropertyFeedProvider, ProviderStatus, SmsProvider } from "./types.js";
import { GmailProvider, GoogleCalendarProvider, GoogleClient, GraphCalendarProvider, GraphClient, GraphEmailProvider, LocalCalendarProvider, LocalEmailProvider } from "./email-calendar.js";
import { AltoCrmSync, DemoPropertyFeed, JsonPropertyFeed, NoCrmSync, ReapitClient, ReapitCrmSync, ReapitPropertyFeed, WebhookCrmSync } from "./crm-property.js";
import { EmailAlerts, NoSms, SlackAlerts, TeamsAlerts, TwilioProvider } from "./telephony-alerts.js";

/**
 * Builds the configured provider for each capability. Selection is explicit
 * (environment variables); nothing silently falls back from "live" to "mock".
 * If a live provider is selected but not configured, its status says so and
 * operations fail loudly with NOT_CONFIGURED (and are retried/visible in jobs).
 */
export interface Integrations {
  email: EmailProvider; calendar: CalendarProvider; crm: CrmSyncProvider; properties: PropertyFeedProvider; sms: SmsProvider;
  alerts: AlertProvider[]; graph: GraphClient; google: GoogleClient;
  aiStatus: () => ProviderStatus;
  statuses(): ProviderStatus[];
  healthAll(): Promise<(ProviderStatus & { health: HealthResult })[]>;
}

export function buildIntegrations(cfg: AppConfig, ctx: HttpContext, aiStatus: () => ProviderStatus): Integrations {
  const graph = new GraphClient(ctx, cfg);
  const google = new GoogleClient(ctx, cfg);
  const reapit = new ReapitClient(ctx, cfg);

  const email: EmailProvider = cfg.EMAIL_PROVIDER === "microsoft_graph" ? new GraphEmailProvider(graph, cfg) : cfg.EMAIL_PROVIDER === "gmail" ? new GmailProvider(google, cfg) : new LocalEmailProvider();
  const calendar: CalendarProvider = cfg.CALENDAR_PROVIDER === "google" ? new GoogleCalendarProvider(google, cfg) : cfg.CALENDAR_PROVIDER === "microsoft_graph" ? new GraphCalendarProvider(graph, cfg) : new LocalCalendarProvider();
  const crm: CrmSyncProvider = cfg.CRM_PROVIDER === "reapit" ? new ReapitCrmSync(reapit, cfg) : cfg.CRM_PROVIDER === "alto" ? new AltoCrmSync(ctx, cfg) : cfg.CRM_PROVIDER === "webhook" ? new WebhookCrmSync(ctx, cfg) : new NoCrmSync();
  const properties: PropertyFeedProvider = cfg.PROPERTY_PROVIDER === "json_feed" ? new JsonPropertyFeed(ctx, cfg) : cfg.PROPERTY_PROVIDER === "reapit" ? new ReapitPropertyFeed(reapit) : new DemoPropertyFeed();
  const sms: SmsProvider = cfg.TELEPHONY_PROVIDER === "twilio" ? new TwilioProvider(ctx, cfg) : new NoSms();
  const wanted = new Set(cfg.STAFF_ALERTS.split(",").map((s) => s.trim()));
  const alerts: AlertProvider[] = [];
  if (wanted.has("slack")) alerts.push(new SlackAlerts(ctx, cfg));
  if (wanted.has("teams")) alerts.push(new TeamsAlerts(ctx, cfg));
  if (wanted.has("email")) alerts.push(new EmailAlerts(email, cfg));

  const dashboardStatus: ProviderStatus = { id: "dashboard_alerts", kind: "alerts", label: "Dashboard notifications", mode: "local", missing: [], verification: "local_only", notes: "Always on: every alert is shown in the dashboard.", docs: [] };
  const all = () => [{ status: aiStatus, health: async () => ({ ok: aiStatus().mode === "live", checkedAt: new Date().toISOString(), message: aiStatus().notes }) },
    email, calendar, crm, properties, sms, ...alerts, { status: () => dashboardStatus, health: async () => ({ ok: true, checkedAt: new Date().toISOString(), message: "Available" }) }];
  return {
    email, calendar, crm, properties, sms, alerts, graph, google, aiStatus,
    statuses: () => all().map((p) => p.status()),
    async healthAll() {
      return Promise.all(all().map(async (p) => ({ ...p.status(), health: await p.health().catch((e) => ({ ok: false, checkedAt: new Date().toISOString(), message: (e as Error).message })) })));
    },
  };
}
