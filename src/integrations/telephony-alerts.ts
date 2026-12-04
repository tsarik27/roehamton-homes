import crypto from "node:crypto";
import type { AppConfig } from "../config/env.js";
import { AppError } from "../shared/errors.js";
import { http, type HttpContext } from "./http.js";
import type { AlertProvider, EmailProvider, HealthResult, ProviderStatus, SmsProvider } from "./types.js";

const now = () => new Date().toISOString();
async function timed(fn: () => Promise<string>): Promise<HealthResult> {
  const t0 = Date.now();
  try { return { ok: true, checkedAt: now(), message: await fn(), latencyMs: Date.now() - t0 }; }
  catch (e) { return { ok: false, checkedAt: now(), message: (e as Error).message, latencyMs: Date.now() - t0 }; }
}

/** Twilio request validation: base64(HMAC-SHA1(authToken, url + sorted key/value pairs)). */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return crypto.createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

export class TwilioProvider implements SmsProvider {
  constructor(private ctx: HttpContext, private c: AppConfig) {}
  missing() { return [["TWILIO_ACCOUNT_SID", this.c.TWILIO_ACCOUNT_SID], ["TWILIO_AUTH_TOKEN", this.c.TWILIO_AUTH_TOKEN], ["TWILIO_FROM_NUMBER", this.c.TWILIO_FROM_NUMBER]].filter(([, v]) => !v).map(([k]) => k as string); }
  status(): ProviderStatus {
    const m = this.missing();
    return { id: "twilio", kind: "telephony", label: "Twilio (SMS + voice)", mode: m.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live", missing: m, verification: "tested_with_fake_server",
      notes: "Outbound SMS via the Messages API. Inbound SMS and calls arrive at /webhooks/twilio/sms and /webhooks/twilio/voice; every webhook is checked against X-Twilio-Signature. Calls use speech capture (disclosed to the caller), not recording.",
      docs: ["https://www.twilio.com/docs/messaging/api/message-resource#create-a-message-resource", "https://www.twilio.com/docs/usage/webhooks/webhooks-security", "https://www.twilio.com/docs/voice/twiml/gather"] };
  }
  private auth() { return "Basic " + Buffer.from(`${this.c.TWILIO_ACCOUNT_SID}:${this.c.TWILIO_AUTH_TOKEN}`).toString("base64"); }
  health() { return timed(async () => { if (this.missing().length) throw new AppError("NOT_CONFIGURED", `missing ${this.missing().join(", ")}`);
    await http(this.ctx, { provider: "twilio", operation: "health", method: "GET", readOnly: true, url: `${this.c.TWILIO_API_BASE_URL}/2010-04-01/Accounts/${this.c.TWILIO_ACCOUNT_SID}.json`, headers: { authorization: this.auth() } });
    return "Twilio account reachable"; }); }
  async send(to: string, body: string) {
    if (this.missing().length) throw new AppError("NOT_CONFIGURED", `Twilio not configured: missing ${this.missing().join(", ")}`);
    const r = await http(this.ctx, { provider: "twilio", operation: "send_sms", method: "POST", url: `${this.c.TWILIO_API_BASE_URL}/2010-04-01/Accounts/${this.c.TWILIO_ACCOUNT_SID}/Messages.json`,
      headers: { authorization: this.auth() }, form: { To: to, From: this.c.TWILIO_FROM_NUMBER!, Body: body.slice(0, 1500) } });
    return { sid: r.data?.sid ?? null };
  }
  validateSignature(url: string, params: Record<string, string>, signature: string | undefined) {
    if (!this.c.TWILIO_AUTH_TOKEN || !signature) return false;
    const expected = Buffer.from(twilioSignature(this.c.TWILIO_AUTH_TOKEN, url, params));
    const got = Buffer.from(signature);
    return expected.length === got.length && crypto.timingSafeEqual(expected, got);
  }
}

export class NoSms implements SmsProvider {
  status(): ProviderStatus {
    return { id: "no_telephony", kind: "telephony", label: "Telephony not enabled", mode: "disabled", missing: [], verification: "local_only",
      notes: "SMS and phone calls are off. Set TELEPHONY_PROVIDER=twilio and the Twilio variables to enable them.", docs: [] };
  }
  async health() { return { ok: true, checkedAt: now(), message: "Disabled" }; }
  async send(): Promise<{ sid: string | null }> { throw new AppError("NOT_CONFIGURED", "SMS is not enabled (TELEPHONY_PROVIDER=none)"); }
  validateSignature() { return false; }
}

/** TwiML builders (XML-escaped). */
export const xmlEscape = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]!));
export function twimlVoiceWelcome(agency: string, gatherUrl: string) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="en-GB">Thank you for calling ${xmlEscape(agency)}. This automated line transcribes what you say so we can help with your property search. After the tone, please tell us your name, what kind of home you are looking for in Roehampton, and your budget. You can ask for a person at any time.</Say><Gather input="speech" language="en-GB" speechTimeout="auto" action="${xmlEscape(gatherUrl)}" method="POST"/><Say language="en-GB">Sorry, we did not catch that. A member of our team will call you back.</Say></Response>`;
}
export function twimlSay(text: string) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="en-GB">${xmlEscape(text)}</Say></Response>`;
}

/* =========================== Staff alerts =========================== */
export class SlackAlerts implements AlertProvider {
  constructor(private ctx: HttpContext, private c: AppConfig) {}
  status(): ProviderStatus {
    return { id: "slack", kind: "alerts", label: "Slack incoming webhook", mode: this.c.SLACK_WEBHOOK_URL ? (this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live") : "not_configured",
      missing: this.c.SLACK_WEBHOOK_URL ? [] : ["SLACK_WEBHOOK_URL"], verification: "tested_with_fake_server", notes: "Posts escalations, approvals and new viewings to a Slack channel.",
      docs: ["https://api.slack.com/messaging/webhooks"] };
  }
  async health() { return { ok: Boolean(this.c.SLACK_WEBHOOK_URL), checkedAt: now(), message: this.c.SLACK_WEBHOOK_URL ? "Configured. Use 'Send test alert' to verify delivery." : "SLACK_WEBHOOK_URL not set" }; }
  async send(title: string, body: string, link: string) {
    if (!this.c.SLACK_WEBHOOK_URL) throw new AppError("NOT_CONFIGURED", "SLACK_WEBHOOK_URL not set");
    await http(this.ctx, { provider: "slack", operation: "alert", method: "POST", url: this.c.SLACK_WEBHOOK_URL, json: { text: `*${title}*\n${body}\n<${link}|Open in dashboard>` } });
  }
}

/** Microsoft Teams "Workflows" incoming webhook (Adaptive Card payload). */
export class TeamsAlerts implements AlertProvider {
  constructor(private ctx: HttpContext, private c: AppConfig) {}
  status(): ProviderStatus {
    return { id: "teams", kind: "alerts", label: "Microsoft Teams (Workflows webhook)", mode: this.c.TEAMS_WEBHOOK_URL ? (this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live") : "not_configured",
      missing: this.c.TEAMS_WEBHOOK_URL ? [] : ["TEAMS_WEBHOOK_URL"], verification: "tested_with_fake_server", notes: "Posts an Adaptive Card to a Teams channel via a Workflows 'post to channel when a webhook request is received' flow.",
      docs: ["https://support.microsoft.com/en-us/office/create-incoming-webhooks-with-workflows-for-microsoft-teams-8ae491c7-0394-4861-ba59-055e33f75498"] };
  }
  async health() { return { ok: Boolean(this.c.TEAMS_WEBHOOK_URL), checkedAt: now(), message: this.c.TEAMS_WEBHOOK_URL ? "Configured. Use 'Send test alert' to verify delivery." : "TEAMS_WEBHOOK_URL not set" }; }
  async send(title: string, body: string, link: string) {
    if (!this.c.TEAMS_WEBHOOK_URL) throw new AppError("NOT_CONFIGURED", "TEAMS_WEBHOOK_URL not set");
    await http(this.ctx, { provider: "teams", operation: "alert", method: "POST", url: this.c.TEAMS_WEBHOOK_URL, json: {
      type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4",
        body: [{ type: "TextBlock", text: title, weight: "Bolder", wrap: true }, { type: "TextBlock", text: body, wrap: true }],
        actions: [{ type: "Action.OpenUrl", title: "Open in dashboard", url: link }],
      } }],
    } });
  }
}

export class EmailAlerts implements AlertProvider {
  constructor(private email: EmailProvider, private c: AppConfig) {}
  status(): ProviderStatus {
    return { id: "email_alerts", kind: "alerts", label: "Staff alert emails", mode: this.c.STAFF_ALERT_EMAIL ? "live" : "not_configured", missing: this.c.STAFF_ALERT_EMAIL ? [] : ["STAFF_ALERT_EMAIL"],
      verification: "tested_with_fake_server", notes: "Sends alerts through the configured email provider.", docs: [] };
  }
  async health() { return { ok: Boolean(this.c.STAFF_ALERT_EMAIL), checkedAt: now(), message: this.c.STAFF_ALERT_EMAIL ? `Alerts go to ${this.c.STAFF_ALERT_EMAIL}` : "STAFF_ALERT_EMAIL not set" }; }
  async send(title: string, body: string, link: string) {
    if (!this.c.STAFF_ALERT_EMAIL) throw new AppError("NOT_CONFIGURED", "STAFF_ALERT_EMAIL not set");
    await this.email.send({ to: this.c.STAFF_ALERT_EMAIL, subject: `[Alert] ${title}`, body: `${body}\n\n${link}`, messageId: `<alert-${Date.now()}@platform>` });
  }
}
