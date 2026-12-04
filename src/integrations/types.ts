import type { PropertyInput } from "../core/systems.js";

/**
 * Provider contracts. Each adapter reports honestly what it is:
 *  - "local":          built-in component, no external system involved (mock / demo)
 *  - "live":           configured to call a real external API
 *  - "dry_run":        configured, but requests are recorded instead of sent
 *  - "not_configured": selected but required settings are missing
 *  - "disabled":       not selected
 * `verification` says how far the adapter has been verified against the real provider.
 */
export type ProviderMode = "local" | "live" | "dry_run" | "not_configured" | "disabled";
export type Verification =
  | "local_only"                 // no external system
  | "tested_with_fake_server"    // request/response contract tested against a local stand-in built from official docs
  | "unverified_mapping"         // field mapping must be validated in the provider's sandbox
  | "tested_with_real_provider";

export interface ProviderStatus {
  id: string; kind: "ai" | "email" | "calendar" | "crm" | "properties" | "telephony" | "alerts";
  label: string; mode: ProviderMode; missing: string[]; verification: Verification; notes: string; docs: string[];
}
export interface HealthResult { ok: boolean; checkedAt: string; message: string; latencyMs?: number }

export interface Provider { status(): ProviderStatus; health(): Promise<HealthResult> }

export interface OutboundMessage { to: string; subject: string; body: string; messageId: string; inReplyTo?: string | null }
export interface EmailProvider extends Provider {
  send(m: OutboundMessage): Promise<{ providerMessageId: string | null }>;
}
export interface CalendarProvider extends Provider {
  isFree(calendarId: string, startLocal: string, endLocal: string): Promise<boolean>;
  createEvent(calendarId: string, ev: { startLocal: string; endLocal: string; title: string; description: string; location: string }): Promise<{ externalId: string | null }>;
}
export interface CrmSyncProvider extends Provider {
  pushLead(profile: any): Promise<{ externalRef: string | null }>;
}
export interface PropertyFeedProvider extends Provider {
  readonly source: string;
  readonly verified: boolean;
  fetchAll(): Promise<{ items: PropertyInput[]; rejected: { ref: string; reason: string }[] }>;
}
export interface SmsProvider extends Provider {
  send(to: string, body: string): Promise<{ sid: string | null }>;
  validateSignature(url: string, params: Record<string, string>, signature: string | undefined): boolean;
}
export interface AlertProvider extends Provider {
  send(title: string, body: string, link: string): Promise<void>;
}
