/**
 * Geographic markets. Roehampton (London SW15) is the mandatory first market.
 * Adding a market = adding an entry here (postcode districts + localities);
 * matching, extraction and the guardrails read from this table, so no code in
 * the agents is Roehampton-specific.
 */
export interface Market {
  id: string;
  name: string;
  postcodeDistricts: string[];
  localities: { key: string; label: string }[];
  /** Names that clearly refer to places outside the market (used to warn the buyer). */
  outsideHints: string[];
}

export const MARKETS: Record<string, Market> = {
  roehampton: {
    id: "roehampton",
    name: "Roehampton, London SW15",
    postcodeDistricts: ["SW15"],
    localities: [
      { key: "roehampton village", label: "Roehampton Village" },
      { key: "roehampton lane", label: "Roehampton Lane" },
      { key: "alton", label: "Alton Estate" },
      { key: "dover house", label: "Dover House Estate" },
      { key: "roehampton vale", label: "Roehampton Vale" },
      { key: "richmond park", label: "Roehampton Village" }, // nearest locality to Roehampton Gate
    ],
    outsideHints: ["wimbledon", "clapham", "battersea", "fulham", "richmond town", "kingston", "chelsea", "brixton", "croydon", "manchester", "birmingham"],
  },
};

export function getMarket(id: string): Market {
  return MARKETS[id] ?? MARKETS.roehampton;
}
