import { describe, expect, it } from "vitest";
import { makeApp } from "./helpers.js";
import { AppError } from "../src/shared/errors.js";

const code = (fn: () => unknown) => { try { fn(); return "OK"; } catch (e) { return (e as AppError).code; } };

describe("Mock CRM", () => {
  it("creates, finds (case-insensitive), updates and rejects duplicates", () => {
    const { services: s } = makeApp();
    const c = s.crm.createContact({ email: "A.Buyer@Example.com", name: "A Buyer", source: "email" });
    expect(s.crm.findContactByEmail("a.buyer@example.com")?.id).toBe(c.id);
    expect(code(() => s.crm.createContact({ email: "a.buyer@example.com", source: "email" }))).toBe("DUPLICATE");
    expect(s.crm.updateContact(c.id, { phone: "07700 900000" }).phone).toBe("07700 900000");
    expect(s.crm.searchContacts("buyer")).toHaveLength(1);
  });

  it("validates input, lead statuses and prevents duplicate open leads", () => {
    const { services: s } = makeApp();
    expect(code(() => s.crm.createContact({ email: "not-an-email", source: "email" }))).toBe("VALIDATION_ERROR");
    const c = s.crm.createContact({ email: "x@example.com", source: "email" });
    const lead = s.crm.createLead(c.id, "email");
    expect(code(() => s.crm.createLead(c.id, "email"))).toBe("DUPLICATE");
    expect(code(() => s.crm.updateLead(lead.id, { status: "FLYING" as any }))).toBe("VALIDATION_ERROR");
    expect(code(() => s.crm.getLead("LEAD-nope"))).toBe("NOT_FOUND");
  });
});

describe("Mock property database (Roehampton DEMO data)", () => {
  it("only contains SW15 demo listings", () => {
    const all = makeApp().services.properties.list();
    expect(all.length).toBe(16);
    expect(all.every((p) => p.postcode_district === "SW15" && p.is_demo === 1 && p.address.includes("(DEMO)"))).toBe(true);
  });

  it("searches by price, bedrooms, type and excludes unavailable listings", () => {
    const { services: s } = makeApp();
    const res = s.properties.search({ maxPrice: 420_000, minBedrooms: 2, types: ["flat", "maisonette"] });
    expect(res.map((p) => p.id)).toEqual(["RH-003", "RH-001", "RH-002", "RH-004"]); // sorted by price; RH-005 under offer, RH-014 sold
    expect(s.properties.search({ maxPrice: 420_000, minBedrooms: 2, includeUnavailable: true }).length).toBe(6);
  });

  it("rejects invalid search criteria", () => {
    expect(code(() => makeApp().services.properties.search({ maxPrice: -5 } as any))).toBe("VALIDATION_ERROR");
  });
});

describe("Mock calendar", () => {
  it("prevents double-booking a negotiator", () => {
    const { services: s } = makeApp();
    s.calendar.createEvent({ negotiatorId: "NEG-01", start: "2026-12-10T12:00", end: "2026-12-10T12:30", title: "A", kind: "viewing" });
    expect(code(() => s.calendar.createEvent({ negotiatorId: "NEG-01", start: "2026-12-10T12:15", end: "2026-12-10T12:45", title: "B", kind: "viewing" }))).toBe("CONFLICT");
    // a different negotiator is free
    expect(code(() => s.calendar.createEvent({ negotiatorId: "NEG-02", start: "2026-12-10T12:15", end: "2026-12-10T12:45", title: "C", kind: "viewing" }))).toBe("OK");
  });

  it("validates times and frees cancelled slots", () => {
    const { services: s } = makeApp();
    expect(code(() => s.calendar.createEvent({ negotiatorId: "NEG-01", start: "tomorrow", end: "later", title: "x", kind: "viewing" }))).toBe("VALIDATION_ERROR");
    expect(code(() => s.calendar.createEvent({ negotiatorId: "NEG-01", start: "2026-12-10T13:00", end: "2026-12-10T12:00", title: "x", kind: "viewing" }))).toBe("VALIDATION_ERROR");
    const ev = s.calendar.createEvent({ negotiatorId: "NEG-01", start: "2026-12-10T14:00", end: "2026-12-10T14:30", title: "x", kind: "viewing" });
    expect(s.calendar.isFree("NEG-01", "2026-12-10T14:00", "2026-12-10T14:30")).toBe(false);
    s.calendar.cancelEvent(ev.id);
    expect(s.calendar.isFree("NEG-01", "2026-12-10T14:00", "2026-12-10T14:30")).toBe(true);
  });

  it("seeds realistic existing commitments relative to the clock", () => {
    const { services: s } = makeApp();
    // Tuesday 8 Dec: Amelia has a valuation 17:00-18:00
    expect(s.calendar.isFree("NEG-01", "2026-12-08T17:00", "2026-12-08T17:30")).toBe(false);
  });
});

describe("Mock email, documents and fault injection", () => {
  it("de-duplicates inbound by Message-ID and validates outbound", () => {
    const { services: s } = makeApp();
    s.email.recordInbound({ messageId: "<m1>", from: "a@example.com", subject: "s", body: "b" });
    expect(code(() => s.email.recordInbound({ messageId: "<m1>", from: "a@example.com", subject: "s", body: "b" }))).toBe("DUPLICATE");
    expect(code(() => s.email.send({ to: "bad", subject: "s", body: "b" }))).toBe("VALIDATION_ERROR");
  });

  it("injected faults make the next N calls fail with SERVICE_UNAVAILABLE", () => {
    const app = makeApp();
    app.faults.set("properties", 2);
    expect(code(() => app.services.properties.get("RH-001"))).toBe("SERVICE_UNAVAILABLE");
    expect(code(() => app.services.properties.get("RH-001"))).toBe("SERVICE_UNAVAILABLE");
    expect(code(() => app.services.properties.get("RH-001"))).toBe("OK");
  });

  it("documents require content", () => {
    expect(code(() => makeApp().services.documents.create({ kind: "property_shortlist", title: "t", content: " " }))).toBe("VALIDATION_ERROR");
  });
});
