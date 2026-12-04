/*
 * Customer simulator message templates.
 * Every template is built from the CURRENTLY SELECTED identity, so the name in
 * the signature, the sender name and the sender email always agree.
 * (Bug fixed: "Demo 1" used to hard-code the signature "Jordan".)
 * Pure functions - imported by the dashboard and by the automated tests.
 */
export function firstName(fullName) {
  const clean = String(fullName ?? "").replace(/\(.*?\)/g, "").trim();
  return clean.split(/\s+/)[0] || "there";
}

/** Fictional, clearly non-real address derived from the name: "Sam Taylor" -> sam.taylor@example.com */
export function deriveEmail(fullName) {
  const local = String(fullName ?? "").replace(/\(.*?\)/g, "").trim().toLowerCase()
    .normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "");
  return `${local || "buyer"}@example.com`;
}

const FIRST = ["Sam", "Priya", "Chris", "Alex", "Morgan", "Jamie", "Ola", "Robin", "Kai", "Nadia"];
const LAST = ["Taylor", "Shah", "Okafor", "Novak", "Reid", "Hughes", "Adeyemi", "Clarke", "Silva", "Byrne"];
/** A new fictional identity (labelled fictional so it is never mistaken for a real customer). */
export function randomIdentity(rand = Math.random) {
  const name = `${FIRST[Math.floor(rand() * FIRST.length)]} ${LAST[Math.floor(rand() * LAST.length)]}`;
  return { name: `${name} (fictional)`, email: deriveEmail(name) };
}

export const PRESETS = [
  { label: "Demo 1: first enquiry", subject: "Looking to buy in Roehampton",
    body: (id) => `Hello,\n\nI'm looking to buy a two-bedroom property in Roehampton. My maximum budget is £400,000. Could you let me know what you have?\n\nThanks,\n${firstName(id.name)}` },
  { label: "Demo 2: answer the questions", subject: "Re: A few quick questions",
    body: (id) => `Either a flat or a house is fine, ideally near Roehampton Village or Richmond Park. We'd like to buy within 3 months and we have a mortgage agreement in principle. Weekday evenings or Saturday mornings are best for viewings. A balcony would be nice.\n\n${firstName(id.name)}` },
  { label: "Demo 3: choose option 1", subject: "Re: Properties matching your search", body: (id) => `Option 1 please - thank you!\n\n${firstName(id.name)}` },
  { label: "Allow stretch options", subject: "Re: Properties matching your search", body: (id) => `Yes please, show me the stretch options - happy to go slightly over budget.\n\n${firstName(id.name)}` },
  { label: "Correct the budget", subject: "Update", body: (id) => `Actually, my budget is now £450,000 and I'd like 3 bedrooms.\n\n${firstName(id.name)}` },
  { label: "Make an offer", subject: "Offer", body: (id) => `We loved it - I'd like to make an offer of £365,000.\n\n${firstName(id.name)}` },
  { label: "Ask for mortgage advice", subject: "Mortgage question", body: (id) => `Which mortgage would you recommend for us?\n\n${firstName(id.name)}` },
  { label: "Ask for a person", subject: "Call me", body: (id) => `Could someone call me please? I'd rather speak to a real person.\n\n${firstName(id.name)}` },
  { label: "Opt out", subject: "Stop", body: () => "Please stop emailing me, I'm no longer looking. Unsubscribe." },
  { label: "No-match search", subject: "4 bed house", body: (id) => `Looking for a 4 bedroom house in Roehampton, budget up to £600,000. Cash buyer, within 6 months. Saturdays.\n\n${firstName(id.name)}` },
  { label: "Vague enquiry", subject: "Hello", body: () => "Hi, I want to buy somewhere in Roehampton." },
  { label: "Implausible budget", subject: "Flat", body: (id) => `2 bed flat, budget £40, cash buyer, within 2 months.\n\n${firstName(id.name)}` },
];

export function buildPreset(index, identity) {
  const p = PRESETS[index];
  if (!p) throw new Error(`Unknown preset ${index}`);
  return { subject: p.subject, body: p.body(identity) };
}
