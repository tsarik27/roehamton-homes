import { z } from "zod";

/** Shared, validated data structures used by agents, orchestrator and mock systems. */

export const PropertyTypePref = z.enum(["flat", "house", "either"]);
export const MortgageStatus = z.enum([
  "cash_buyer",
  "mortgage_in_principle",
  "needs_mortgage",
  "unknown",
]);

export const BuyerRequirements = z.object({
  maxBudget: z.number().int().positive().max(20_000_000).nullable(),
  propertyType: PropertyTypePref.nullable(),
  minBedrooms: z.number().int().min(0).max(10).nullable(),
  preferredAreas: z.array(z.string()).default([]),
  timeframe: z.string().nullable(),
  mortgageStatus: MortgageStatus.default("unknown"),
  viewingPreferences: z.array(z.enum(["weekday_daytime", "weekday_evening", "saturday", "sunday", "any"])).default([]),
  mustHaves: z.array(z.string()).default([]),
  /** Only recorded if the buyer volunteers it; the system never asks for deposit amounts. */
  depositInfo: z.string().max(200).nullable().default(null),
  /** Buyer explicitly agreed to see homes slightly above budget. Never inferred. */
  stretchConsent: z.boolean().default(false),
});
export type BuyerRequirements = z.infer<typeof BuyerRequirements>;

/** Fields the business requires before a property search is run. */
export const REQUIRED_FIELDS = ["maxBudget", "propertyType", "minBedrooms", "timeframe", "mortgageStatus"] as const;
/** Fields we ask for but do not block on (sensible defaults exist). */
export const OPTIONAL_ASKED_FIELDS = ["preferredAreas", "viewingPreferences"] as const;

export const EMPTY_REQUIREMENTS: BuyerRequirements = {
  maxBudget: null,
  propertyType: null,
  minBedrooms: null,
  preferredAreas: [],
  timeframe: null,
  mortgageStatus: "unknown",
  viewingPreferences: [],
  mustHaves: [],
  depositInfo: null,
  stretchConsent: false,
};

export const WorkflowState = z.enum([
  "NEW",
  "AWAITING_CUSTOMER_INFO",
  "QUALIFIED",
  "AWAITING_APPROVAL",
  "SHORTLIST_SENT",
  "VIEWING_BOOKED",
  "FOLLOW_UP_SENT",
  "NO_MATCH",
  "ESCALATED",
  "FAILED",
  "CLOSED",
]);
export type WorkflowState = z.infer<typeof WorkflowState>;

export const InboundEmail = z.object({
  messageId: z.string().min(3).max(200),
  from: z.string().email(),
  fromName: z.string().max(120).optional(),
  subject: z.string().max(300).default(""),
  body: z.string().min(1, "Email body is empty").max(20_000),
  channel: z.enum(["email", "website_form", "web_chat", "sms", "voice"]).default("email"),
  inReplyTo: z.string().optional(),
  fromPhone: z.string().max(40).optional(),
  preferredContactMethod: z.enum(["email", "phone", "sms", "web_chat"]).optional(),
  marketingConsent: z.boolean().optional(),
});
export type InboundEmail = z.infer<typeof InboundEmail>;

export const ViewingSlot = z.object({
  slotId: z.string(),
  propertyId: z.string(),
  negotiatorId: z.string(),
  start: z.string(), // local Europe/London time, ISO without offset: YYYY-MM-DDTHH:mm
  end: z.string(),
});
export type ViewingSlot = z.infer<typeof ViewingSlot>;

export const IntentClassification = z.object({
  intent: z.enum(["buyer_enquiry", "info_reply", "slot_selection", "offer_or_negotiation", "mortgage_advice", "complaint", "human_requested", "unsubscribe", "stretch_consent", "other"]),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
});
export type IntentClassification = z.infer<typeof IntentClassification>;
