import { describe, expect, it } from "vitest";
import { classifyIntent, extractRequirements, parseSlotChoice } from "../src/agents/nlu.js";

describe("Offline NLU - requirement extraction", () => {
  it("extracts the demo enquiry (2 bed, £400,000)", () => {
    const r = extractRequirements("I'm looking for a two-bedroom property in Roehampton, maximum budget £400,000").requirements;
    expect(r.maxBudget).toBe(400_000);
    expect(r.minBedrooms).toBe(2);
    expect(r.propertyType).toBeUndefined(); // "property" is ambiguous -> must ask
  });

  it.each([
    ["budget up to £400k", 400_000],
    ["max 0.4m", 400_000],
    ["we can spend around £385,000", 385_000],
    ["budget £1.2 million", 1_200_000],
  ])("parses budget format %s", (text, value) => {
    expect(extractRequirements(text).requirements.maxBudget).toBe(value);
  });

  it("does not mistake a mortgage amount for the budget", () => {
    const r = extractRequirements("We have a mortgage in principle for £360k and our budget is up to £400,000").requirements;
    expect(r.maxBudget).toBe(400_000);
    expect(r.mortgageStatus).toBe("mortgage_in_principle");
  });

  it("flags an implausible budget instead of using it", () => {
    const ex = extractRequirements("budget £5");
    expect(ex.requirements.maxBudget).toBeUndefined();
    expect(ex.invalid[0]).toMatch(/plausible/);
  });

  it("recognises property type, timeframe, funding and viewing preferences", () => {
    const r = extractRequirements("A flat or house is fine. Cash buyer, looking to buy within 3 months. Saturday or weekday evenings please. Parking essential.").requirements;
    expect(r.propertyType).toBe("either");
    expect(r.mortgageStatus).toBe("cash_buyer");
    expect(r.timeframe).toBe("within 3 months");
    expect(r.viewingPreferences).toEqual(expect.arrayContaining(["saturday", "weekday_evening"]));
    expect(r.mustHaves).toContain("parking");
  });

  it("maps Roehampton localities and notices out-of-area requests", () => {
    const ex = extractRequirements("Ideally Dover House Estate, or maybe Wimbledon");
    expect(ex.requirements.preferredAreas).toEqual(["Dover House Estate"]);
    expect(ex.outOfAreaMentions).toEqual(["wimbledon"]);
  });

  it("reads name from sign-off and a UK mobile number", () => {
    const ex = extractRequirements("Please call me on 07700 900123.\n\nKind regards,\nPriya Shah");
    expect(ex.name).toBe("Priya Shah");
    expect(ex.phone).toBe("07700 900123");
  });
});

describe("Offline NLU - intent classification", () => {
  it.each([
    ["I'd like to make an offer of £370,000", "offer_or_negotiation"],
    ["Can you recommend the best mortgage for me?", "mortgage_advice"],
    ["I want to complain about the service", "complaint"],
    ["Can I speak to a real person please", "human_requested"],
    ["Please unsubscribe me", "unsubscribe"],
    ["Looking to buy a 2 bed flat", "buyer_enquiry"],
  ])("%s -> %s", (text, intent) => {
    expect(classifyIntent(text, null).intent).toBe(intent);
  });

  it("is context aware for replies", () => {
    expect(classifyIntent("Option 2 please", "SHORTLIST_SENT").intent).toBe("slot_selection");
    expect(classifyIntent("Within 3 months", "AWAITING_CUSTOMER_INFO").intent).toBe("info_reply");
    expect(classifyIntent("hmm", null).confidence).toBeLessThan(0.6);
  });

  it("parses slot choices", () => {
    expect(parseSlotChoice("Option 3 works")).toBe(3);
    expect(parseSlotChoice("the second one please")).toBe(2);
    expect(parseSlotChoice("#1")).toBe(1);
    expect(parseSlotChoice("sounds good")).toBeNull();
  });
});
