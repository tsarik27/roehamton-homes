import type { DB } from "./database.js";
import { addDays, addMinutes, dayOfWeek, toLocal, type Clock } from "../shared/clock.js";

/**
 * DEMO DATA ONLY.
 * Every listing below is fictional. Building and street names are invented and
 * marked "(DEMO)". Area names (Roehampton Village, Roehampton Lane, Alton Estate,
 * Dover House Estate, Roehampton Vale) are real localities in Roehampton, London SW15,
 * used for geographic realism only. Prices are informed by public market context
 * (see docs/RESEARCH_AND_SKILLS.md) but are NOT live listings.
 */

type Window = { days: number[]; from: string; to: string };
const WEEKDAY_EVE: Window = { days: [1, 2, 3, 4, 5], from: "17:00", to: "19:30" };
const WEEKDAY_DAY: Window = { days: [1, 2, 3, 4, 5], from: "10:00", to: "16:00" };
const SAT_AM: Window = { days: [6], from: "09:30", to: "13:00" };
const SAT_ALL: Window = { days: [6], from: "09:30", to: "16:00" };

export const DEMO_PROPERTIES = [
  {
    id: "RH-001", type: "flat", title: "2 bed flat with balcony near Richmond Park",
    address: "Flat 3, Heathview Court (DEMO), Roehampton, London SW15", area: "Roehampton Village",
    price: 375_000, bedrooms: 2, bathrooms: 1,
    description: "Second-floor two-bedroom flat with a south-facing balcony, a short walk from Roehampton Village High Street and the Roehampton Gate of Richmond Park.",
    features: ["Balcony", "Allocated parking", "Gas central heating", "Near Richmond Park"],
    tenure: "Leasehold (112 years remaining, service charge £1,450 p.a.) - DEMO", epc: "C", council_tax_band: "C",
    status: "available", viewing_windows: [WEEKDAY_EVE, SAT_AM],
  },
  {
    id: "RH-002", type: "flat", title: "2 bed flat with lift and communal garden",
    address: "Flat 12, Larchwood House (DEMO), Roehampton Lane, London SW15", area: "Roehampton Lane",
    price: 395_000, bedrooms: 2, bathrooms: 1,
    description: "Bright fourth-floor apartment in a portered block with lift access, communal gardens and good bus links along Roehampton Lane towards Putney and Barnes.",
    features: ["Lift", "Communal garden", "Bike store", "Close to University of Roehampton"],
    tenure: "Leasehold (99 years remaining, service charge £1,900 p.a.) - DEMO", epc: "C", council_tax_band: "C",
    status: "available", viewing_windows: [WEEKDAY_DAY, WEEKDAY_EVE, SAT_ALL],
  },
  {
    id: "RH-003", type: "maisonette", title: "2 bed maisonette with private entrance",
    address: "22 Ellerby Walk (DEMO), Alton Estate, Roehampton, London SW15", area: "Alton Estate (West)",
    price: 350_000, bedrooms: 2, bathrooms: 1,
    description: "Split-level maisonette with its own front door and views over landscaped parkland. The Alton Estate is within Wandsworth Council's Alton Renewal Plan area - buyers should review the regeneration plans.",
    features: ["Private entrance", "Parkland views", "Two levels", "Regeneration area - see notes"],
    tenure: "Leasehold (95 years remaining, service charge £1,100 p.a.) - DEMO", epc: "D", council_tax_band: "B",
    status: "available", viewing_windows: [WEEKDAY_EVE, SAT_AM],
  },
  {
    id: "RH-004", type: "flat", title: "2 bed, 2 bath mansion-style flat",
    address: "Flat 7, Kestrel Mansions (DEMO), Dover House Road area, Roehampton, London SW15", area: "Dover House Estate",
    price: 410_000, bedrooms: 2, bathrooms: 2,
    description: "Spacious two-bedroom, two-bathroom flat on the edge of the Dover House Estate conservation area, with an en-suite to the principal bedroom.",
    features: ["Two bathrooms", "En-suite", "Period-style block", "Conservation area nearby"],
    tenure: "Share of freehold - DEMO", epc: "C", council_tax_band: "D",
    status: "available", viewing_windows: [SAT_ALL, WEEKDAY_EVE],
  },
  {
    id: "RH-005", type: "flat", title: "2 bed flat, recently refurbished",
    address: "Flat 2, Danebury Court (DEMO), Roehampton, London SW15", area: "Alton Estate (East)",
    price: 385_000, bedrooms: 2, bathrooms: 1,
    description: "Refurbished two-bedroom flat with a new kitchen and bathroom.",
    features: ["New kitchen", "New bathroom"],
    tenure: "Leasehold (105 years remaining) - DEMO", epc: "C", council_tax_band: "C",
    status: "under_offer", viewing_windows: [WEEKDAY_EVE],
  },
  {
    id: "RH-006", type: "house", title: "2 bed cottage-style terraced house",
    address: "14 Fernleigh Row (DEMO), Dover House Estate, Roehampton, London SW15", area: "Dover House Estate",
    price: 675_000, bedrooms: 2, bathrooms: 1,
    description: "Charming early-20th-century terraced cottage with a rear garden on the Dover House Estate.",
    features: ["Rear garden", "Period features", "Conservation area"],
    tenure: "Freehold - DEMO", epc: "D", council_tax_band: "E",
    status: "available", viewing_windows: [SAT_ALL],
  },
  {
    id: "RH-007", type: "flat", title: "1 bed flat near Roehampton Lane",
    address: "Flat 9, Birchfield Court (DEMO), Roehampton, London SW15", area: "Roehampton Lane",
    price: 285_000, bedrooms: 1, bathrooms: 1,
    description: "Well-presented one-bedroom flat, ideal first purchase.",
    features: ["Double bedroom", "Communal garden"],
    tenure: "Leasehold (120 years remaining) - DEMO", epc: "C", council_tax_band: "B",
    status: "available", viewing_windows: [WEEKDAY_EVE, SAT_AM],
  },
  {
    id: "RH-008", type: "flat", title: "1 bed top-floor flat with views",
    address: "Flat 18, Highcombe House (DEMO), Roehampton, London SW15", area: "Alton Estate (West)",
    price: 310_000, bedrooms: 1, bathrooms: 1,
    description: "Top-floor one-bedroom flat with far-reaching views over Richmond Park.",
    features: ["Views", "Lift"],
    tenure: "Leasehold (98 years remaining) - DEMO", epc: "C", council_tax_band: "B",
    status: "available", viewing_windows: [WEEKDAY_DAY, SAT_AM],
  },
  {
    id: "RH-009", type: "flat", title: "3 bed flat with two balconies",
    address: "Flat 5, Holybourne Point (DEMO), Roehampton, London SW15", area: "Alton Estate (East)",
    price: 495_000, bedrooms: 3, bathrooms: 2,
    description: "Large three-bedroom flat with two balconies and an open-plan reception.",
    features: ["Two balconies", "Open-plan reception", "Two bathrooms"],
    tenure: "Leasehold (110 years remaining) - DEMO", epc: "C", council_tax_band: "D",
    status: "available", viewing_windows: [SAT_ALL],
  },
  {
    id: "RH-010", type: "house", title: "3 bed semi-detached family house",
    address: "31 Medfield Gardens (DEMO), Roehampton, London SW15", area: "Roehampton Village",
    price: 825_000, bedrooms: 3, bathrooms: 2,
    description: "Semi-detached family house with a 60ft garden and off-street parking.",
    features: ["60ft garden", "Off-street parking", "Loft potential (STPP)"],
    tenure: "Freehold - DEMO", epc: "D", council_tax_band: "F",
    status: "available", viewing_windows: [SAT_ALL, WEEKDAY_EVE],
  },
  {
    id: "RH-011", type: "house", title: "4 bed detached house backing onto parkland",
    address: "8 Clarence Lane Mews (DEMO), Roehampton, London SW15", area: "Roehampton Village",
    price: 1_250_000, bedrooms: 4, bathrooms: 3,
    description: "Detached four-bedroom house with landscaped garden and garage.",
    features: ["Garage", "Landscaped garden", "Home office"],
    tenure: "Freehold - DEMO", epc: "C", council_tax_band: "G",
    status: "available", viewing_windows: [SAT_ALL],
  },
  {
    id: "RH-012", type: "flat", title: "2 bed new-build flat with parking",
    address: "Flat 21, Vale Gate (DEMO), Roehampton Vale, London SW15", area: "Roehampton Vale",
    price: 425_000, bedrooms: 2, bathrooms: 2,
    description: "Modern two-bedroom apartment with underground parking near the A3.",
    features: ["Underground parking", "Two bathrooms", "Gym"],
    tenure: "Leasehold (999 years) - DEMO", epc: "B", council_tax_band: "D",
    status: "available", viewing_windows: [WEEKDAY_DAY, SAT_ALL],
  },
  {
    id: "RH-013", type: "flat", title: "Studio flat near the university",
    address: "Flat 1, Minstead House (DEMO), Roehampton, London SW15", area: "Roehampton Lane",
    price: 235_000, bedrooms: 0, bathrooms: 1,
    description: "Compact studio flat close to the University of Roehampton.",
    features: ["Studio", "Investment potential"],
    tenure: "Leasehold (90 years remaining) - DEMO", epc: "D", council_tax_band: "A",
    status: "available", viewing_windows: [WEEKDAY_DAY],
  },
  {
    id: "RH-014", type: "flat", title: "2 bed flat close to Roehampton Village",
    address: "Flat 6, Bessborough Court (DEMO), Roehampton, London SW15", area: "Roehampton Village",
    price: 360_000, bedrooms: 2, bathrooms: 1,
    description: "Two-bedroom flat close to local shops.",
    features: ["Close to shops"],
    tenure: "Leasehold (101 years remaining) - DEMO", epc: "C", council_tax_band: "C",
    status: "sold_stc", viewing_windows: [],
  },
  {
    id: "RH-015", type: "house", title: "3 bed end-of-terrace house",
    address: "47 Tunworth Crescent (DEMO), Roehampton, London SW15", area: "Dover House Estate",
    price: 720_000, bedrooms: 3, bathrooms: 1,
    description: "End-of-terrace house with side return and south-west garden.",
    features: ["South-west garden", "Side return"],
    tenure: "Freehold - DEMO", epc: "D", council_tax_band: "E",
    status: "available", viewing_windows: [SAT_ALL],
  },
  {
    id: "RH-016", type: "flat", title: "3 bed flat with parkland outlook",
    address: "Flat 10, Charcot House (DEMO), Alton Estate, Roehampton, London SW15", area: "Alton Estate (West)",
    price: 450_000, bedrooms: 3, bathrooms: 1,
    description: "Three-bedroom flat in a landmark post-war block with parkland outlook.",
    features: ["Parkland outlook", "Lift", "Regeneration area - see notes"],
    tenure: "Leasehold (95 years remaining) - DEMO", epc: "D", council_tax_band: "C",
    status: "available", viewing_windows: [WEEKDAY_EVE, SAT_AM],
  },
] as const;

export const DEMO_NEGOTIATORS = [
  { id: "NEG-01", name: "Amelia Hart (fictional)", email: "amelia.hart@roehampton-homes.demo", phone: "020 0000 0001 (demo)" },
  { id: "NEG-02", name: "Daniel Mensah (fictional)", email: "daniel.mensah@roehampton-homes.demo", phone: "020 0000 0002 (demo)" },
];

/**
 * Seeds properties, negotiators and a realistic pattern of existing calendar
 * commitments for the next 21 days, relative to the injected clock so that
 * calendar conflicts are reproducible.
 */
export function seed(db: DB, clock: Clock): void {
  const now = toLocal(clock.now());
  const insP = db.prepare(`INSERT OR REPLACE INTO properties
    (id,type,title,address,area,postcode_district,price,bedrooms,bathrooms,description,features,tenure,epc,council_tax_band,status,viewing_windows,is_demo)
    VALUES (?,?,?,?,?,'SW15',?,?,?,?,?,?,?,?,?,?,1)`);
  for (const p of DEMO_PROPERTIES) {
    insP.run(p.id, p.type, p.title, p.address, p.area, p.price, p.bedrooms, p.bathrooms, p.description,
      JSON.stringify(p.features), p.tenure, p.epc, p.council_tax_band, p.status, JSON.stringify(p.viewing_windows));
  }
  const insN = db.prepare("INSERT OR REPLACE INTO negotiators (id,name,email,phone) VALUES (?,?,?,?)");
  for (const n of DEMO_NEGOTIATORS) insN.run(n.id, n.name, n.email, n.phone);

  const insE = db.prepare(`INSERT INTO calendar_events (id,negotiator_id,start,end,title,kind,status,created_at)
    VALUES (?,?,?,?,?,?,'confirmed',?)`);
  const today = now.slice(0, 10);
  for (let i = 1; i <= 21; i++) {
    const d = addDays(today, i);
    const dow = dayOfWeek(d);
    if (dow === 0) continue;
    // Amelia: team meeting Mon 09:00, valuations Tue/Thu evenings, busy Sat 09:30-11:00
    if (dow === 1) insE.run(`EV-SEED-${i}-a`, "NEG-01", `${d}T09:00`, `${d}T10:00`, "Team meeting", "internal", now);
    if (dow === 2 || dow === 4) insE.run(`EV-SEED-${i}-b`, "NEG-01", `${d}T17:00`, `${d}T18:00`, "Valuation - SW15 (existing)", "valuation", now);
    if (dow === 6) insE.run(`EV-SEED-${i}-c`, "NEG-01", `${d}T09:30`, `${d}T11:00`, "Accompanied viewings (existing)", "viewing", now);
    // Daniel: busy Wed evenings and Sat late morning
    if (dow === 3) insE.run(`EV-SEED-${i}-d`, "NEG-02", `${d}T17:00`, `${d}T19:30`, "Sales progression calls", "internal", now);
    if (dow === 6) insE.run(`EV-SEED-${i}-e`, "NEG-02", `${d}T11:00`, `${d}T12:30`, "Valuation (existing)", "valuation", now);
  }
  void addMinutes;
}
