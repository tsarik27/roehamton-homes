/**
 * AI evaluation run.
 *   npm run eval                      -> offline deterministic agents
 *   ANTHROPIC_API_KEY=... npm run eval -> live Claude (costs tokens; usage is printed)
 * Writes reports/eval-<mode>-<date>.json. Results are whatever the run produces - never edited.
 */
import fs from "node:fs";
import { loadCases, runEvals } from "../src/evals/evaluate.js";
import { createLlm } from "../src/llm/claude.js";
import { loadConfig } from "../src/config/env.js";

const cfg = loadConfig();
const { client, status } = createLlm(cfg);
console.log(`Mode: ${status.mode === "live" ? `LIVE (${cfg.CLAUDE_MODEL})` : "OFFLINE DETERMINISTIC"} - ${status.notes}`);
const out = await runEvals(loadCases(), client);
for (const r of out.results) {
  console.log(`${r.passed ? "PASS" : "FAIL"}  ${r.id}${r.error ? `  error: ${r.error}` : ""}`);
  for (const c of r.checks.filter((x) => !x.ok)) console.log(`        ${c.field}: expected ${JSON.stringify(c.expected)}, got ${JSON.stringify(c.actual)}`);
}
console.log(`\n${out.passed}/${out.total} cases passed; field accuracy ${(out.fieldAccuracy * 100).toFixed(1)}% (mode ${out.mode})`);
fs.mkdirSync("reports", { recursive: true });
const file = `reports/eval-${out.mode.replace(/[^a-z0-9-]/gi, "_")}-${new Date().toISOString().slice(0, 10)}.json`;
fs.writeFileSync(file, JSON.stringify({ ranAt: new Date().toISOString(), ...out }, null, 2));
console.log(`Saved ${file}`);
