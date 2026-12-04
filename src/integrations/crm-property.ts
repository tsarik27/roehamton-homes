import crypto from "node:crypto";
import type { AppConfig } from "../config/env.js";
import { AppError } from "../shared/errors.js";
import { PropertyInput } from "../core/systems.js";
import { http, TokenCache, type HttpContext } from "./http.js";
import type { CrmSyncProvider, HealthResult, PropertyFeedProvider, ProviderStatus } from "./types.js";

const now = () => new Date().toISOString();
async function timed(fn: () => Promise<string>): Promise<HealthResult> {
  const t0 = Date.now();
  try { return { ok: true, checkedAt: now(), message: await fn(), latencyMs: Date.now() - t0 }; }
  catch (e) { return { ok: false, checkedAt: now(), message: (e as Error).message, latencyMs: Date.now() - t0 }; }
}
const missingOf = (pairs: [string, unknown][]) => pairs.filter(([, v]) => !v).map(([k]) => k);

/* ======================= CRM sync providers ======================= */
export class NoCrmSync implements CrmSyncProvider {
  status(): ProviderStatus {
    return { id: "builtin_crm", kind: "crm", label: "Built-in CRM only", mode: "local", missing: [], verification: "local_only",
      notes: "Leads live in the platform's own CRM (dashboard, CSV export). No external CRM is updated.", docs: [] };
  }
  async health() { return { ok: true, checkedAt: now(), message: "Built-in CRM available" }; }
  async pushLead() { return { externalRef: null }; }
}

/** Signature scheme shared with every outbound webhook: HMAC-SHA256 over "<timestamp>.<body>". */
export function signPayload(secret: string, timestamp: string, body: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/**
 * Generic CRM adapter: POSTs a signed JSON lead to any HTTPS endpoint (the
 * agency's own CRM, HubSpot / Salesforce via middleware, Zapier, Make, n8n...).
 */
export class WebhookCrmSync implements CrmSyncProvider {
  constructor(private ctx: HttpContext, private c: AppConfig) {}
  private miss() { return missingOf([["CRM_WEBHOOK_URL", this.c.CRM_WEBHOOK_URL], ["CRM_WEBHOOK_SECRET", this.c.CRM_WEBHOOK_SECRET]]); }
  status(): ProviderStatus {
    const m = this.miss();
    return { id: "crm_webhook", kind: "crm", label: "Generic CRM webhook (signed JSON)", mode: m.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live",
      missing: m, verification: "tested_with_fake_server",
      notes: "POSTs {event, lead} with headers x-rh-timestamp and x-rh-signature = sha256 HMAC of \"timestamp.body\". Receiver must verify the signature and reject timestamps older than 5 minutes.", docs: [] };
  }
  health() {
    return timed(async () => { await this.post({ event: "ping", sentAt: now() }, "health"); return "Endpoint accepted a signed ping"; });
  }
  private async post(payload: unknown, operation: string, ref?: string) {
    if (this.miss().length) throw new AppError("NOT_CONFIGURED", `CRM webhook not configured: missing ${this.miss().join(", ")}`);
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    return http(this.ctx, { provider: "crm_webhook", operation, method: "POST", url: this.c.CRM_WEBHOOK_URL!, rawBody: body, ref,
      headers: { "content-type": "application/json", "x-rh-timestamp": ts, "x-rh-signature": signPayload(this.c.CRM_WEBHOOK_SECRET!, ts, body) } });
  }
  async pushLead(profile: any) {
    const r = await this.post({ event: "lead.updated", sentAt: now(), lead: profile }, "push_lead", profile?.lead?.id);
    return { externalRef: (r.data && typeof r.data === "object" && (r.data.id ?? r.data.externalRef)) || null };
  }
}

/**
 * Reapit Foundations (Platform API). Requires a Reapit developer account, an
 * app approved for the agency's customer id, and the agency installing it.
 * Field mapping follows the published Platform API docs but MUST be validated
 * in the Reapit sandbox before go-live.
 */
export class ReapitClient {
  readonly tokens: TokenCache;
  constructor(private ctx: HttpContext, private c: AppConfig) {
    this.tokens = new TokenCache(async () => (await http(this.ctx, {
      provider: "reapit", operation: "token", method: "POST", readOnly: true, url: c.REAPIT_TOKEN_URL, form: { grant_type: "client_credentials" },
      headers: { authorization: "Basic " + Buffer.from(`${c.REAPIT_CLIENT_ID}:${c.REAPIT_CLIENT_SECRET}`).toString("base64") },
    })).data);
  }
  missing() { return missingOf([["REAPIT_CLIENT_ID", this.c.REAPIT_CLIENT_ID], ["REAPIT_CLIENT_SECRET", this.c.REAPIT_CLIENT_SECRET], ["REAPIT_CUSTOMER_ID", this.c.REAPIT_CUSTOMER_ID]]); }
  async call<T = any>(operation: string, method: "GET" | "POST" | "PATCH", path: string, json?: unknown, readOnly = false) {
    if (this.missing().length) throw new AppError("NOT_CONFIGURED", `Reapit not configured: missing ${this.missing().join(", ")}`);
    // Dry-run never contacts the provider for writes, not even for a token.
    const token = this.ctx.dryRun && !readOnly ? "dry-run" : await this.tokens.get();
    return http<T>(this.ctx, { provider: "reapit", operation, method, url: `${this.c.REAPIT_API_BASE_URL}${path}`, json, readOnly,
      headers: { authorization: `Bearer ${token}`, "api-version": this.c.REAPIT_API_VERSION, "reapit-customer": this.c.REAPIT_CUSTOMER_ID! } });
  }
}

export class ReapitCrmSync implements CrmSyncProvider {
  constructor(private r: ReapitClient, private c: AppConfig) {}
  status(): ProviderStatus {
    const m = [...this.r.missing(), ...missingOf([["REAPIT_OFFICE_ID", this.c.REAPIT_OFFICE_ID], ["REAPIT_NEGOTIATOR_ID", this.c.REAPIT_NEGOTIATOR_ID]])];
    return { id: "reapit_crm", kind: "crm", label: "Reapit Foundations (contacts + applicants)", mode: m.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live",
      missing: m, verification: "unverified_mapping",
      notes: "Creates a Reapit contact and a buying applicant for each new qualified lead. Requires Reapit developer registration, app approval and installation by the agency.",
      docs: ["https://foundations-documentation.reapit.cloud/", "https://foundations-documentation.reapit.cloud/api/api-documentation"] };
  }
  health() { return timed(async () => { await this.r.call("health", "GET", "/negotiators?pageSize=1", undefined, true); return "Reapit Platform API reachable"; }); }
  async pushLead(p: any) {
    const [forename, ...rest] = String(p.profile.fullName ?? "Unknown").split(" ");
    const contact = await this.r.call("create_contact", "POST", "/contacts", {
      forename, surname: rest.join(" ") || "-", email: p.profile.email, mobilePhone: p.profile.phone ?? undefined,
      officeIds: [this.c.REAPIT_OFFICE_ID], negotiatorIds: [this.c.REAPIT_NEGOTIATOR_ID], marketingConsent: p.profile.marketingConsent ? "grant" : "notAsked",
      source: { id: "", type: "source" },
    });
    const contactId = contact.headers.get("location")?.split("/").pop() ?? null;
    const applicant = await this.r.call("create_applicant", "POST", "/applicants", {
      marketingMode: "buying", currency: "GBP", active: true, notes: `Imported from Roehampton Homes platform lead ${p.lead.id}. Score ${p.lead.score}.`,
      buying: { priceTo: p.profile.maxBudget ?? undefined }, bedroomsMin: p.profile.minBedrooms ?? undefined,
      type: p.profile.propertyType === "house" ? ["house"] : p.profile.propertyType === "flat" ? ["flatApartment"] : undefined,
      negotiatorIds: [this.c.REAPIT_NEGOTIATOR_ID], officeIds: [this.c.REAPIT_OFFICE_ID],
      related: contactId ? [{ associatedId: contactId, associatedType: "contact" }] : [],
    });
    return { externalRef: applicant.headers.get("location")?.split("/").pop() ?? contactId };
  }
}

/**
 * Alto (Zoopla) partner APIs. Access is granted only through Zoopla's partner
 * programme; the public documentation does not expose a buyer-lead schema we
 * could verify. This adapter therefore posts the platform's lead JSON to a
 * configurable partner endpoint and is clearly marked UNVERIFIED.
 */
export class AltoCrmSync implements CrmSyncProvider {
  constructor(private ctx: HttpContext, private c: AppConfig) {}
  private miss() { return missingOf([["ALTO_API_BASE_URL", this.c.ALTO_API_BASE_URL], ["ALTO_API_KEY", this.c.ALTO_API_KEY]]); }
  status(): ProviderStatus {
    const m = this.miss();
    return { id: "alto_crm", kind: "crm", label: "Alto (Zoopla) partner API", mode: m.length ? "not_configured" : this.c.INTEGRATIONS_DRY_RUN ? "dry_run" : "live",
      missing: m, verification: "unverified_mapping",
      notes: "Requires acceptance into the Zoopla/Alto partner programme. Endpoint path and field mapping must be set from the partner documentation before use.",
      docs: ["https://developers.zoopla.co.uk/docs/alto-apis-zoopla-apis"] };
  }
  health() { return timed(async () => { if (this.miss().length) throw new AppError("NOT_CONFIGURED", `missing ${this.miss().join(", ")}`); return "Configured (no read-only health endpoint is documented publicly)"; }); }
  async pushLead(p: any) {
    if (this.miss().length) throw new AppError("NOT_CONFIGURED", `Alto not configured: missing ${this.miss().join(", ")}`);
    const r = await http(this.ctx, { provider: "alto", operation: "push_lead", method: "POST", url: `${this.c.ALTO_API_BASE_URL}${this.c.ALTO_LEAD_PATH}`,
      headers: { authorization: `Bearer ${this.c.ALTO_API_KEY}` }, json: { source: "roehampton-homes-platform", lead: p }, ref: p?.lead?.id });
    return { externalRef: r.data?.id ?? null };
  }
}

/* ======================= Property inventory ======================= */
export class DemoPropertyFeed implements PropertyFeedProvider {
  readonly source = "demo";
  readonly verified = false;
  status(): ProviderStatus {
    return { id: "demo_properties", kind: "properties", label: "DEMO listings (fictional)", mode: "local", missing: [], verification: "local_only",
      notes: "16 fictional Roehampton listings, each marked DEMO DATA. They must never be presented as live properties.", docs: [] };
  }
  async health() { return { ok: true, checkedAt: now(), message: "Demo data loaded at start-up" }; }
  async fetchAll() { return { items: [], rejected: [] }; }
}

/**
 * Agency-owned inventory API / authorised feed. Expects JSON
 * `{ "properties": [PropertyInput, ...] }` (or a bare array) over HTTPS,
 * optionally with a bearer token. Invalid items are rejected, not guessed.
 */
export class JsonPropertyFeed implements PropertyFeedProvider {
  readonly source = "agency_feed";
  readonly verified = true;
  constructor(private ctx: HttpContext, private c: AppConfig) {}
  status(): ProviderStatus {
    const m = missingOf([["PROPERTY_FEED_URL", this.c.PROPERTY_FEED_URL]]);
    return { id: "json_property_feed", kind: "properties", label: "Agency inventory feed (JSON over HTTPS)", mode: m.length ? "not_configured" : "live",
      missing: m, verification: "tested_with_fake_server",
      notes: `Synchronised every ${this.c.PROPERTY_SYNC_MINUTES} minutes. Listings that disappear from the feed are withdrawn automatically. Only use a feed the agency is authorised to publish.`, docs: [] };
  }
  health() { return timed(async () => { const r = await this.fetchAll(); return `${r.items.length} valid listing(s), ${r.rejected.length} rejected`; }); }
  async fetchAll() {
    if (!this.c.PROPERTY_FEED_URL) throw new AppError("NOT_CONFIGURED", "PROPERTY_FEED_URL is not set");
    const r = await http(this.ctx, { provider: "property_feed", operation: "fetch", method: "GET", url: this.c.PROPERTY_FEED_URL, readOnly: true,
      headers: this.c.PROPERTY_FEED_TOKEN ? { authorization: `Bearer ${this.c.PROPERTY_FEED_TOKEN}` } : {} });
    const list: unknown[] = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.properties) ? r.data.properties : [];
    const items: PropertyInput[] = []; const rejected: { ref: string; reason: string }[] = [];
    for (const raw of list) {
      const p = PropertyInput.safeParse(raw);
      if (p.success) items.push(p.data);
      else rejected.push({ ref: String((raw as any)?.id ?? "?"), reason: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 200) });
    }
    return { items, rejected };
  }
}

/** Reapit property inventory (selling, for sale). Field mapping UNVERIFIED until tested in the sandbox. */
export class ReapitPropertyFeed implements PropertyFeedProvider {
  readonly source = "reapit";
  readonly verified = true;
  constructor(private r: ReapitClient) {}
  status(): ProviderStatus {
    const m = this.r.missing();
    return { id: "reapit_properties", kind: "properties", label: "Reapit property inventory", mode: m.length ? "not_configured" : "live", missing: m, verification: "unverified_mapping",
      notes: "Reads properties marketed for sale. Postcode district, type and status mapping must be validated in the Reapit sandbox.", docs: ["https://foundations-documentation.reapit.cloud/api/api-documentation"] };
  }
  health() { return timed(async () => { await this.r.call("health", "GET", "/properties?pageSize=1", undefined, true); return "Reapit properties reachable"; }); }
  async fetchAll() {
    const r = await this.r.call("list_properties", "GET", "/properties?marketingMode=selling&sellingStatus=forSale&pageSize=100&embed=images", undefined, true);
    const items: PropertyInput[] = []; const rejected: { ref: string; reason: string }[] = [];
    for (const p of r.data?._embedded ?? []) {
      const postcode = String(p.address?.postcode ?? "").toUpperCase();
      const mapped = {
        id: `RP-${p.id}`.toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 40), source_ref: String(p.id),
        type: (p.type ?? []).includes("house") ? "house" : (p.type ?? []).includes("maisonette") ? "maisonette" : "flat",
        title: p.summary ?? `${p.bedrooms ?? "?"} bed property`, address: [p.address?.buildingName, p.address?.buildingNumber, p.address?.line1, p.address?.line2, postcode].filter(Boolean).join(", "),
        area: p.address?.line3 ?? p.address?.line2 ?? "Unknown", postcode_district: postcode.split(" ")[0] ?? "", price: p.selling?.price, bedrooms: p.bedrooms ?? 0, bathrooms: p.bathrooms ?? 0,
        description: p.description ?? "", features: [], tenure: p.selling?.tenure?.type ?? "Not stated", epc: p.epc?.eer ? String(p.epc.eer) : "Not stated", council_tax_band: p.councilTax ?? "Not stated",
        status: p.selling?.status === "forSale" ? "available" : p.selling?.status === "underOffer" ? "under_offer" : "withdrawn", viewing_windows: [],
      };
      const v = PropertyInput.safeParse(mapped);
      if (v.success) items.push(v.data); else rejected.push({ ref: String(p.id), reason: v.error.issues.map((i) => i.path.join(".")).join(",") });
    }
    return { items, rejected };
  }
}
