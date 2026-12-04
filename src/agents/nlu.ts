import type { BuyerRequirements, IntentClassification, WorkflowState } from "../shared/types.js";
import { getMarket, type Market } from "../config/markets.js";

/**
 * Deterministic natural-language understanding used when no LLM is configured
 * (offline mode) and as a safety fallback if the LLM call fails. It is
 * deliberately conservative: when unsure it leaves a field null so the
 * Qualification Agent asks the customer instead of guessing.
 */

const WORD_NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, single: 1, double: 2 };

/** Localities of the default market; extraction can be given another market. */
export const ROEHAMPTON_AREAS = getMarket("roehampton").localities;

function parseMoney(num: string, unit?: string): number {
  const n = parseFloat(num.replace(/,/g, ""));
  const u = (unit ?? "").toLowerCase();
  if (u === "k" || u === "thousand") return Math.round(n * 1_000);
  if (u === "m" || u === "million" || u === "mil") return Math.round(n * 1_000_000);
  return Math.round(n);
}

export interface Extraction {
  requirements: Partial<BuyerRequirements>;
  name?: string;
  phone?: string;
  outOfAreaMentions: string[];
  invalid: string[];
}

export function extractRequirements(text: string, fromName?: string, market: Market = getMarket("roehampton")): Extraction {
  const t = text.replace(/\r/g, "");
  const lower = t.toLowerCase();
  const req: Partial<BuyerRequirements> = {};
  const invalid: string[] = [];

  // ---- Budget: pick the amount closest to a budget keyword, skip mortgage/deposit amounts
  const moneyRe = /£\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(k|m|million|thousand|mil)?\b|\b(\d+(?:\.\d+)?)\s*(k|m)\b/gi;
  let best: { value: number; score: number } | null = null;
  for (const m of t.matchAll(moneyRe)) {
    const value = m[1] ? parseMoney(m[1], m[2]) : parseMoney(m[3], m[4]);
    const before = lower.slice(Math.max(0, (m.index ?? 0) - 45), m.index).toString();
    const after = lower.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 25);
    if (/mortgage|deposit|aip|agreement in principle|decision in principle|borrow|loan|salary|income/.test(before)) continue;
    if (/^\s*(cash\s+)?(deposit|mortgage|loan|salary|income|a year|per year|p\.?a\.?)/.test(after)) continue;
    // "instead of £400k" / "rather than £400k" names the OLD value in a correction.
    if (/(instead of|rather than|not|no longer|was)\s*$/.test(before)) continue;
    let score = 1;
    if (/budget|max|maximum|up to|upto|under|no more than|below|around|about|spend|afford|limit/.test(before)) score += 5;
    if (/actually|now|increase|increased|changed|new budget|correction|stretch to|raise/.test(before)) score += 3;
    if (!best || score >= best.score) best = { value, score };
  }
  if (best) {
    if (best.value < 50_000 || best.value > 20_000_000) invalid.push(`budget £${best.value.toLocaleString("en-GB")} is outside a plausible range`);
    else req.maxBudget = best.value;
  }

  // ---- Bedrooms
  if (/\bstudio\b/.test(lower)) req.minBedrooms = 0;
  const bed = lower.match(/\b(\d{1,2}|one|two|three|four|five|six)[\s-]*(?:bed|bedroom|bedrooms|br)\b/);
  if (bed) {
    const n = WORD_NUM[bed[1]] ?? parseInt(bed[1], 10);
    if (n > 10) invalid.push(`${n} bedrooms is not plausible`);
    else req.minBedrooms = n;
  }

  // ---- Property type
  const wantsFlat = /\b(flat|apartment|maisonette|condo)s?\b/.test(lower);
  const wantsHouse = /\b(house|terrace|terraced|semi|semi-detached|detached|cottage|bungalow)s?\b/.test(lower);
  const either = /\b(either|any type|open to both|don'?t mind|doesn'?t matter|flat or house|house or flat|both)\b/.test(lower);
  if (either || (wantsFlat && wantsHouse)) req.propertyType = "either";
  else if (wantsFlat) req.propertyType = "flat";
  else if (wantsHouse) req.propertyType = "house";

  // ---- Areas
  const areas = new Set<string>();
  for (const a of market.localities) if (lower.includes(a.key)) areas.add(a.label);
  if (areas.size) req.preferredAreas = [...areas];
  else if (/anywhere in roehampton|anywhere in sw15|anywhere is fine/.test(lower)) req.preferredAreas = ["Anywhere in Roehampton"];
  const outOfAreaMentions = market.outsideHints.filter((a) => new RegExp(`\\b${a}\\b`).test(lower));

  // ---- Timeframe
  const tf =
    lower.match(/\b(?:within|in the next|next|in)\s+(?:the\s+)?(\d+|one|two|three|four|six|few|couple of)\s+(weeks?|months?)\b/) ??
    lower.match(/\b(asap|as soon as possible|immediately|urgently|this month|this year|next year|no rush|just browsing)\b/);
  if (tf) req.timeframe = tf[0].trim();

  // ---- Mortgage / funding position (fact-finding only, never advice)
  if (/cash buyer|buying (?:in|with) cash|no mortgage (?:needed|required)|chain[- ]free cash/.test(lower)) req.mortgageStatus = "cash_buyer";
  else if (/mortgage in principle|agreement in principle|decision in principle|\baip\b|\bmip\b|\bdip\b|mortgage (?:is )?(?:approved|offer)|pre-?approved/.test(lower)) req.mortgageStatus = "mortgage_in_principle";
  else if (/need (?:a )?mortgage|will need (?:a )?(?:mortgage|finance)|not (?:yet )?(?:got|have) a mortgage|haven'?t (?:got|arranged) (?:a )?mortgage|looking for a mortgage|need finance/.test(lower)) req.mortgageStatus = "needs_mortgage";

  // ---- Viewing preferences
  const prefs = new Set<BuyerRequirements["viewingPreferences"][number]>();
  if (/(weekday|week day|week-day|mon(day)?|tue|wed|thu|fri)\w*\s*(evening|after work|after [4-7])|\bevenings?\b|after work/.test(lower)) prefs.add("weekday_evening");
  if (/(weekday|week day)s?\s*(morning|daytime|afternoon|during the day)|during the (working )?day/.test(lower)) prefs.add("weekday_daytime");
  if (/saturday|weekend/.test(lower)) prefs.add("saturday");
  if (/sunday/.test(lower)) prefs.add("sunday");
  if (/any ?time|flexible|whenever/.test(lower)) prefs.add("any");
  if (prefs.size) req.viewingPreferences = [...prefs];

  // ---- Soft must-haves (used for ranking only)
  const must = ["parking", "garden", "balcony", "lift", "two bathrooms"].filter((k) => lower.includes(k));
  if (must.length) req.mustHaves = must;

  // ---- Deposit: recorded ONLY when volunteered; the system never asks for it.
  const dep = t.match(/(\d{1,2}\s?%|£\s?\d[\d,]*(?:\.\d+)?\s?k?)\s+(?:cash\s+)?deposit\b/i) ?? t.match(/\bdeposit (?:of|is)\s+(\d{1,2}\s?%|£\s?\d[\d,]*\s?k?)/i);
  if (dep) req.depositInfo = `${dep[1].replace(/\s/g, "")} deposit (volunteered by buyer)`;

  // ---- Explicit permission to see homes slightly above budget (never inferred)
  if (STRETCH_CONSENT.test(lower)) req.stretchConsent = true;

  // ---- Identity hints
  let name = fromName?.trim() || undefined;
  const sign = t.match(/(?:regards|thanks|thank you|cheers|best|sincerely),?\s*\n+\s*([A-Z][a-zA-Z'-]+(?:\s[A-Z][a-zA-Z'-]+)?)\s*$/m);
  if (!name && sign) name = sign[1];
  const phone = t.match(/(?:\+44\s?7\d{3}|\b07\d{3})\s?\d{3}\s?\d{3}\b/)?.[0];

  return { requirements: req, name, phone, outOfAreaMentions, invalid };
}

const STRETCH_CONSENT = /\b(happy|ok|okay|fine|open|willing)\s+to\s+(go|stretch|look|consider)\s+(slightly |a bit |a little )?(over|above|higher)|show (me )?(the )?(stretch|slightly (more|higher)|above[- ]budget)|(slightly|a bit) over (my |the )?budget is (ok|okay|fine)|yes,? (please )?show (me )?(the )?(other|stretch)/;

export function classifyIntent(text: string, state: WorkflowState | null): IntentClassification {
  const l = text.toLowerCase();
  const r = (intent: IntentClassification["intent"], reason: string, confidence = 0.9): IntentClassification => ({ intent, confidence, reason });
  if (/\b(make|put in|submit|place)\s+(an?\s+)?offer\b|\boffer of £|\bnegotiat|\bwould (they|the seller|the vendor) accept\b/.test(l))
    return r("offer_or_negotiation", "Customer wants to make an offer or negotiate price - financial decision for a human negotiator");
  if (/\bcomplain|complaint|unhappy with|disappointed|terrible service|rude\b/.test(l)) return r("complaint", "Message expresses a complaint");
  if (/(advice|advise|recommend)\w*.{0,40}mortgage|which mortgage|best mortgage|how much (can|could) (i|we) borrow|mortgage advi[cs]e/.test(l))
    return r("mortgage_advice", "Customer requests mortgage advice - regulated advice must come from a qualified adviser");
  if (/speak to (a|an|someone|somebody|a real|a human|a person)|talk to (a|someone) (person|human)|call me|phone me|real person/.test(l))
    return r("human_requested", "Customer asked to speak to a person");
  if (/unsubscribe|no longer looking|stop (emailing|contacting)|remove me/.test(l)) return r("unsubscribe", "Customer opted out");
  if (state === "SHORTLIST_SENT" && parseSlotChoice(text) !== null) return r("slot_selection", "Customer chose a proposed viewing slot");
  if (state === "SHORTLIST_SENT" && STRETCH_CONSENT.test(l)) return r("stretch_consent", "Customer agreed to see homes slightly above budget");
  if (state === "AWAITING_CUSTOMER_INFO") return r("info_reply", "Reply to our request for more information", 0.8);
  if (/\b(buy|buying|purchase|purchasing|looking for|flat|house|apartment|bed|bedroom|budget|property|view|viewing)\b/.test(l))
    return r("buyer_enquiry", "Mentions buying / property requirements", 0.85);
  return r("other", "No recognised intent", 0.4);
}

/** Returns a 1-based option number, or null. Accepts "option 2", "slot 2", "#2", "the second one". */
export function parseSlotChoice(text: string): number | null {
  const l = text.toLowerCase();
  const m = l.match(/\b(?:option|slot|choice|number|no\.?)\s*#?\s*(\d)\b/) ?? l.match(/#(\d)\b/);
  if (m) return parseInt(m[1], 10);
  const ord = l.match(/\b(first|second|third|fourth|fifth|sixth)\s+(?:one|option|slot)\b/);
  if (ord) return ["first", "second", "third", "fourth", "fifth", "sixth"].indexOf(ord[1]) + 1;
  return null;
}
