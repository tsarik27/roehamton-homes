import { describe, expect, it } from "vitest";
// The dashboard's own module (plain browser ES module) - tested directly.
// @ts-expect-error - JavaScript module without type declarations
import { PRESETS, buildPreset, deriveEmail, firstName, randomIdentity } from "../public/presets.js";
import { makeApp, inbound } from "./helpers.js";

describe("Customer simulator identity (bug: Demo 1 kept the name 'Jordan')", () => {
  it("every template uses the currently selected identity, never a hard-coded name", () => {
    const id = { name: "Sam Taylor (fictional)", email: "sam.taylor@example.com" };
    for (let i = 0; i < PRESETS.length; i++) {
      const p = buildPreset(i, id);
      expect(p.body).not.toMatch(/Jordan/);
    }
    expect(buildPreset(0, id).body.trim().endsWith("Sam")).toBe(true);
  });

  it("derives a consistent email and first name from the chosen name", () => {
    expect(deriveEmail("Priya Shah (fictional)")).toBe("priya.shah@example.com");
    expect(deriveEmail("Zoë O'Neil")).toBe("zoe.o.neil@example.com");
    expect(firstName("Priya Shah (fictional)")).toBe("Priya");
    const r = randomIdentity(() => 0.1);
    expect(r.email).toBe(deriveEmail(r.name));
    expect(r.name).toMatch(/\(fictional\)$/);
  });

  it("name, email, signature, CRM contact and conversation stay consistent end to end", async () => {
    const app = makeApp();
    const id = { name: "Sam Taylor (fictional)", email: deriveEmail("Sam Taylor") };
    const p = buildPreset(0, id);
    const r = await inbound(app, id.email, p.body, { fromName: id.name, subject: p.subject });
    const contact = app.services.crm.findContactByEmail(id.email)!;
    expect(contact.name).toBe(id.name);
    const outboundMsg = app.services.email.list({ workflowId: r.workflowId! }).find((m) => m.direction === "outbound")!;
    expect(outboundMsg.to_addr).toBe(id.email);
    expect(outboundMsg.body).toMatch(/^Dear Sam Taylor \(fictional\),/);
    expect(outboundMsg.body).not.toMatch(/Jordan/);
  });
});
