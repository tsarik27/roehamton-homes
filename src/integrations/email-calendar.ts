import type { AppConfig } from "../config/env.js";
import { AppError } from "../shared/errors.js";
import { http, TokenCache, type HttpContext } from "./http.js";
import type { CalendarProvider, EmailProvider, HealthResult, OutboundMessage, ProviderStatus } from "./types.js";

const now = () => new Date().toISOString();
async function timed(fn: () => Promise<string>): Promise<HealthResult> {
  const t0 = Date.now();
  try { return { ok: true, checkedAt: now(), message: await fn(), latencyMs: Date.now() - t0 }; }
  catch (e) { return { ok: false, checkedAt: now(), message: (e as Error).message, latencyMs: Date.now() - t0 }; }
}
const missing = (pairs: [string, unknown][]) => pairs.filter(([, v]) => !v).map(([k]) => k);

/* ------------------------------------------------------------------ */
/* Local email (development): messages stay in the database outbox.   */
/* ------------------------------------------------------------------ */
export class LocalEmailProvider implements EmailProvider {
  status(): ProviderStatus {
    return { id: "local_email", kind: "email", label: "Local outbox (no email leaves this machine)", mode: "local", missing: [], verification: "local_only",
      notes: "Development stand-in. Messages are stored and shown in the dashboard and customer simulator but are not delivered.", docs: [] };
  }
  async health() { return { ok: true, checkedAt: now(), message: "Local outbox available" }; }
  async send(_m: OutboundMessage) { return { providerMessageId: null }; }
}

/* ------------------------------------------------------------------ */
/* Microsoft 365 via Microsoft Graph (application permissions)         */
/* Mail.Send + Mail.Read (inbound) + Calendars.ReadWrite               */
/* ------------------------------------------------------------------ */
export class GraphClient {
  readonly tokens: TokenCache;
  constructor(private ctx: HttpContext, private c: AppConfig) {
    this.tokens = new TokenCache(async () => (await http(this.ctx, {
      provider: "microsoft_graph", operation: "token", method: "POST", readOnly: true,
      url: `${c.MS_LOGIN_BASE_URL}/${encodeURIComponent(c.MS_TENANT_ID ?? "")}/oauth2/v2.0/token`,
      form: { client_id: c.MS_CLIENT_ID ?? "", client_secret: c.MS_CLIENT_SECRET ?? "", scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" },
    })).data);
  }
  missing() { return missing([["MS_TENANT_ID", this.c.MS_TENANT_ID], ["MS_CLIENT_ID", this.c.MS_CLIENT_ID], ["MS_CLIENT_SECRET", this.c.MS_CLIENT_SECRET], ["MS_MAILBOX", this.c.MS_MAILBOX]]); }
  async call<T = any>(operation: string, method: "GET" | "POST" | "PATCH", path: string, json?: unknown, readOnly = false) {
    if (this.missing().length) throw new AppError("NOT_CONFIGURED", `Microsoft Graph not configured: missing ${this.missing().join(", ")}`);
    // Dry-run never contacts the provider for writes, not even for a token.
    const token = this.ctx.dryRun && !readOnly ? "dry-run" : await this.tokens.get();
    return http<T>(this.ctx, { provider: "microsoft_graph", operation, method, url: `${this.c.MS_GRAPH_BASE_URL}${path}`, headers: { authorization: `Bearer ${token}` }, json, readOnly });
  }
  get mailbox() { return this.c.MS_MAILBOX ?? ""; }
}

export class GraphEmailProvider implements EmailProvider {
  constructor(private g: GraphClient, private c: AppConfig) {}
  status(): ProviderStatus {
    const miss = this.g.missing();
    return { id: "microsoft_graph_mail", kind: "email", label: "Microsoft 365 mailbox (Microsoft Graph)", mode: miss.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live",
      missing: miss, verification: "tested_with_fake_server",
      notes: "Sends with POST /users/{mailbox}/sendMail. Inbound mail arrives through a Graph change-notification subscription to /webhooks/microsoft-graph.",
      docs: ["https://learn.microsoft.com/en-us/graph/api/user-sendmail", "https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks", "https://learn.microsoft.com/en-us/graph/auth-v2-service"] };
  }
  health() { return timed(async () => { await this.g.call("health", "GET", `/users/${encodeURIComponent(this.g.mailbox)}?$select=id,mail`, undefined, true); return `Mailbox ${this.g.mailbox} reachable`; }); }
  async send(m: OutboundMessage) {
    await this.g.call("send_mail", "POST", `/users/${encodeURIComponent(this.g.mailbox)}/sendMail`, {
      message: {
        subject: m.subject, body: { contentType: "Text", content: m.body }, toRecipients: [{ emailAddress: { address: m.to } }],
        internetMessageHeaders: [{ name: "x-rh-message-id", value: m.messageId }],
      },
      saveToSentItems: true,
    });
    return { providerMessageId: null }; // Graph sendMail returns 202 with no id
  }
  /** Create (or renew) the inbox subscription. Graph message subscriptions expire after at most ~3 days, so this runs daily. */
  async subscribe(notificationUrl: string, clientState: string) {
    const expires = new Date(Date.now() + 2.5 * 24 * 3600_000).toISOString();
    const r = await this.g.call("create_subscription", "POST", "/subscriptions", {
      changeType: "created", notificationUrl, resource: `users/${this.g.mailbox}/mailFolders('Inbox')/messages`, expirationDateTime: expires, clientState,
    });
    return r.data;
  }
  /** Fetch a message referenced by a change notification. */
  async fetchMessage(resource: string) {
    const r = await this.g.call("get_message", "GET", `/${resource.replace(/^\//, "")}?$select=subject,body,from,internetMessageId,conversationId,receivedDateTime`, undefined, true);
    const d = r.data;
    const html = d?.body?.contentType === "html";
    const text = html ? String(d.body.content).replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim() : String(d?.body?.content ?? "");
    return { messageId: d.internetMessageId as string, from: d.from?.emailAddress?.address as string, fromName: d.from?.emailAddress?.name as string | undefined, subject: d.subject ?? "", body: text };
  }
}

export class GraphCalendarProvider implements CalendarProvider {
  constructor(private g: GraphClient, private c: AppConfig) {}
  status(): ProviderStatus {
    const miss = this.g.missing();
    return { id: "microsoft_graph_calendar", kind: "calendar", label: "Outlook / Microsoft 365 calendars (Microsoft Graph)", mode: miss.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live",
      missing: miss, verification: "tested_with_fake_server",
      notes: "Checks free/busy with calendar/getSchedule before booking and creates the event in the negotiator's calendar (negotiator calendar id = their Microsoft 365 address).",
      docs: ["https://learn.microsoft.com/en-us/graph/api/calendar-getschedule", "https://learn.microsoft.com/en-us/graph/api/user-post-events"] };
  }
  health() { return timed(async () => { await this.g.call("health", "GET", `/users/${encodeURIComponent(this.g.mailbox)}/calendar?$select=id`, undefined, true); return "Calendar reachable"; }); }
  async isFree(calendarId: string, s: string, e: string) {
    const r = await this.g.call("get_schedule", "POST", `/users/${encodeURIComponent(this.g.mailbox)}/calendar/getSchedule`, {
      schedules: [calendarId], startTime: { dateTime: `${s}:00`, timeZone: "Europe/London" }, endTime: { dateTime: `${e}:00`, timeZone: "Europe/London" }, availabilityViewInterval: 15,
    }, true);
    const items = r.data?.value?.[0]?.scheduleItems ?? [];
    return !items.some((i: any) => i.status && i.status !== "free");
  }
  async createEvent(calendarId: string, ev: { startLocal: string; endLocal: string; title: string; description: string; location: string }) {
    const r = await this.g.call("create_event", "POST", `/users/${encodeURIComponent(calendarId)}/events`, {
      subject: ev.title, body: { contentType: "Text", content: ev.description },
      start: { dateTime: `${ev.startLocal}:00`, timeZone: "Europe/London" }, end: { dateTime: `${ev.endLocal}:00`, timeZone: "Europe/London" },
      location: { displayName: ev.location },
    });
    return { externalId: r.data?.id ?? null };
  }
}

/* ------------------------------------------------------------------ */
/* Google Workspace: Gmail API + Google Calendar API (OAuth refresh)   */
/* ------------------------------------------------------------------ */
export class GoogleClient {
  readonly tokens: TokenCache;
  constructor(private ctx: HttpContext, private c: AppConfig) {
    this.tokens = new TokenCache(async () => (await http(this.ctx, {
      provider: "google", operation: "token", method: "POST", readOnly: true, url: c.GOOGLE_TOKEN_URL,
      form: { client_id: c.GOOGLE_CLIENT_ID ?? "", client_secret: c.GOOGLE_CLIENT_SECRET ?? "", refresh_token: c.GOOGLE_REFRESH_TOKEN ?? "", grant_type: "refresh_token" },
    })).data);
  }
  missing(extra: [string, unknown][] = []) {
    return missing([["GOOGLE_CLIENT_ID", this.c.GOOGLE_CLIENT_ID], ["GOOGLE_CLIENT_SECRET", this.c.GOOGLE_CLIENT_SECRET], ["GOOGLE_REFRESH_TOKEN", this.c.GOOGLE_REFRESH_TOKEN], ...extra]);
  }
  async call<T = any>(provider: string, operation: string, method: "GET" | "POST" | "PATCH", url: string, json?: unknown, readOnly = false) {
    // Dry-run never contacts the provider for writes, not even for a token.
    const token = this.ctx.dryRun && !readOnly ? "dry-run" : await this.tokens.get();
    return http<T>(this.ctx, { provider, operation, method, url, headers: { authorization: `Bearer ${token}` }, json, readOnly });
  }
}

/** RFC 2822 message, base64url-encoded, as required by Gmail users.messages.send. */
export function buildRfc822(from: string, m: OutboundMessage): string {
  const enc = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
  const lines = [`From: ${from}`, `To: ${m.to}`, `Subject: ${enc(m.subject)}`, `Message-ID: ${m.messageId}`, ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`, `References: ${m.inReplyTo}`] : []),
    "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", Buffer.from(m.body, "utf8").toString("base64")];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

export class GmailProvider implements EmailProvider {
  constructor(private g: GoogleClient, private c: AppConfig) {}
  private miss() { return this.g.missing([["GOOGLE_SENDER_EMAIL", this.c.GOOGLE_SENDER_EMAIL]]); }
  status(): ProviderStatus {
    const miss = this.miss();
    return { id: "gmail", kind: "email", label: "Gmail / Google Workspace mailbox (Gmail API)", mode: miss.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live",
      missing: miss, verification: "tested_with_fake_server",
      notes: "Sends with users.messages.send. Inbound mail is polled every few minutes (unread inbox messages) and marked read once processed.",
      docs: ["https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send", "https://developers.google.com/identity/protocols/oauth2/web-server#offline"] };
  }
  health() { return timed(async () => { const r = await this.g.call("gmail", "health", "GET", `${this.c.GMAIL_BASE_URL}/users/me/profile`, undefined, true); return `Mailbox ${r.data?.emailAddress ?? ""} reachable`; }); }
  async send(m: OutboundMessage) {
    if (this.miss().length) throw new AppError("NOT_CONFIGURED", `Gmail not configured: missing ${this.miss().join(", ")}`);
    const r = await this.g.call("gmail", "send", "POST", `${this.c.GMAIL_BASE_URL}/users/me/messages/send`, { raw: buildRfc822(this.c.GOOGLE_SENDER_EMAIL!, m) });
    return { providerMessageId: r.data?.id ?? null };
  }
  /** Poll unread inbox messages; caller processes each and then calls markRead. */
  async pollInbound(max = 10) {
    const list = await this.g.call("gmail", "list_unread", "GET", `${this.c.GMAIL_BASE_URL}/users/me/messages?q=${encodeURIComponent("is:unread in:inbox newer_than:7d")}&maxResults=${max}`, undefined, true);
    const out: { gmailId: string; messageId: string; from: string; fromName?: string; subject: string; body: string }[] = [];
    for (const { id } of list.data?.messages ?? []) {
      const r = await this.g.call("gmail", "get_message", "GET", `${this.c.GMAIL_BASE_URL}/users/me/messages/${id}?format=full`, undefined, true);
      const headers: { name: string; value: string }[] = r.data?.payload?.headers ?? [];
      const h = (n: string) => headers.find((x) => x.name.toLowerCase() === n)?.value ?? "";
      const fromRaw = h("from");
      const m = fromRaw.match(/^(.*?)\s*<([^>]+)>$/);
      out.push({ gmailId: id, messageId: h("message-id") || `<gmail-${id}>`, from: (m ? m[2] : fromRaw).trim(), fromName: m ? m[1].replace(/"/g, "").trim() || undefined : undefined, subject: h("subject"), body: extractGmailText(r.data?.payload) });
    }
    return out;
  }
  async markRead(gmailId: string) {
    await this.g.call("gmail", "mark_read", "POST", `${this.c.GMAIL_BASE_URL}/users/me/messages/${gmailId}/modify`, { removeLabelIds: ["UNREAD"] });
  }
}

function extractGmailText(part: any): string {
  if (!part) return "";
  if (part.mimeType === "text/plain" && part.body?.data) return Buffer.from(part.body.data, "base64url").toString("utf8");
  for (const p of part.parts ?? []) { const t = extractGmailText(p); if (t) return t; }
  if (part.mimeType === "text/html" && part.body?.data) return Buffer.from(part.body.data, "base64url").toString("utf8").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return "";
}

export class GoogleCalendarProvider implements CalendarProvider {
  constructor(private g: GoogleClient, private c: AppConfig) {}
  status(): ProviderStatus {
    const miss = this.g.missing();
    return { id: "google_calendar", kind: "calendar", label: "Google Calendar", mode: miss.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live",
      missing: miss, verification: "tested_with_fake_server",
      notes: "Checks freeBusy before booking and inserts the event into the negotiator's calendar (negotiator calendar id, or GOOGLE_CALENDAR_ID).",
      docs: ["https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query", "https://developers.google.com/workspace/calendar/api/v3/reference/events/insert"] };
  }
  health() { return timed(async () => { await this.g.call("google_calendar", "health", "GET", `${this.c.GOOGLE_CALENDAR_BASE_URL}/calendars/${encodeURIComponent(this.c.GOOGLE_CALENDAR_ID ?? "primary")}`, undefined, true); return "Calendar reachable"; }); }
  async isFree(calendarId: string, s: string, e: string) {
    const id = calendarId || this.c.GOOGLE_CALENDAR_ID || "primary";
    const r = await this.g.call("google_calendar", "freebusy", "POST", `${this.c.GOOGLE_CALENDAR_BASE_URL}/freeBusy`, {
      timeMin: londonToRfc3339(s), timeMax: londonToRfc3339(e), timeZone: "Europe/London", items: [{ id }],
    }, true);
    const cal = r.data?.calendars?.[id];
    if (cal?.errors?.length) throw new AppError("PROVIDER_ERROR", `Google Calendar free/busy error for ${id}: ${cal.errors[0].reason}`);
    return !(cal?.busy?.length);
  }
  async createEvent(calendarId: string, ev: { startLocal: string; endLocal: string; title: string; description: string; location: string }) {
    const id = calendarId || this.c.GOOGLE_CALENDAR_ID || "primary";
    const r = await this.g.call("google_calendar", "insert_event", "POST", `${this.c.GOOGLE_CALENDAR_BASE_URL}/calendars/${encodeURIComponent(id)}/events`, {
      summary: ev.title, description: ev.description, location: ev.location,
      start: { dateTime: `${ev.startLocal}:00`, timeZone: "Europe/London" }, end: { dateTime: `${ev.endLocal}:00`, timeZone: "Europe/London" },
    });
    return { externalId: r.data?.id ?? null };
  }
}

/** London wall-clock -> RFC 3339 with the correct offset (GMT or BST). */
export function londonToRfc3339(local: string): string {
  const [d, t] = local.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  let guess = Date.UTC(y, m - 1, day, hh, mm);
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  const offsetMin = (shown - guess) / 60000;
  guess -= offsetMin * 60000;
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${d}T${t}:00${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/* ------------------------------------------------------------------ */
export class LocalCalendarProvider implements CalendarProvider {
  status(): ProviderStatus {
    return { id: "local_calendar", kind: "calendar", label: "Built-in diary only", mode: "local", missing: [], verification: "local_only",
      notes: "Viewings are booked in the platform's own diary (conflict-checked). No external calendar is updated.", docs: [] };
  }
  async health() { return { ok: true, checkedAt: now(), message: "Built-in diary available" }; }
  async isFree() { return true; }
  async createEvent() { return { externalId: null }; }
}
