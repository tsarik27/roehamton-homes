# Research, Skills and Resources

This file records every external resource that was considered: why it was useful, where it comes from, its maintenance and license status, and whether it was installed. Package metadata was checked with `npm view` on 4 December 2026. GitHub repositories were checked through their published documentation; the `gh` CLI was not installed in this environment, so no GitHub API calls were made.

## 1. Installed dependencies

| Package (version) | Why it is needed | Source / maintainer | Maintenance (last publish) | License | Notes |
|---|---|---|---|---|---|
| `@anthropic-ai/sdk` 1.17.0 | Official Claude API client for the agent tool-use loop | github.com/anthropics/anthropic-sdk-typescript (Anthropic) | 2026-12-03 | Apache-2.0 | Used only if credentials are present |
| `zod` 4.6.7 | Schemas for all shared data, tool inputs, agent outputs and API bodies; `z.toJSONSchema` generates the LLM tool schemas | github.com/colinhacks/zod | 2026-10-12 | MIT | Upgraded from 4.1.12 after `npm audit` reported a high-severity advisory (memory exhaustion validating oversized collections) |
| `express` 5.3.0 | REST API and static dashboard hosting; v5 forwards async errors to the error handler | github.com/expressjs/express | 2026-11-07 | MIT | |
| `vitest` 5.1.2 (dev) | Test runner with native TypeScript support | github.com/vitest-dev/vitest | 2026-11-30 | MIT | |
| `supertest` 7.3.2 (dev) | HTTP-level API tests without opening a port | github.com/ladjs/supertest | 2026-11-16 | MIT | |
| `typescript` 7.0.2 (dev) | Type checking (`npm run typecheck`) | github.com/microsoft/TypeScript | 2026-12-02 | Apache-2.0 | |
| `tsx` 4.23.15 (dev) | Runs TypeScript directly (`npm start`) | github.com/privatenumber/tsx | 2026-09-20 | MIT | |
| `mermaid` 12.4.1 (dev) | Renders the architecture diagrams inside the PDF report (loaded locally from `node_modules`, no CDN) | github.com/mermaid-js/mermaid | 2026-12-01 | MIT | Report build only |
| `@types/express`, `@types/node`, `@types/supertest` (dev) | Type definitions | DefinitelyTyped | current | MIT | |

**Built-in, not installed:** `node:sqlite` (Node.js 24) for the database. It avoids a native module build on Windows, which `better-sqlite3` would need. Microsoft Edge (already installed) was used headless for screenshots and to print the PDF.

`npm audit --omit=dev` result after the upgrade: **0 vulnerabilities**.

## 2. Official documentation and guidance used

| Resource | Why useful | How it was used |
|---|---|---|
| Anthropic, "Building effective agents" - https://www.anthropic.com/engineering/building-effective-agents | Distinguishes predefined *workflows* from autonomous *agents*; describes routing and orchestrator-worker patterns | Chose a deterministic orchestrator with routing by intent, and LLM agents only for language-heavy steps |
| Claude API skill (Claude Code bundled `claude-api` skill) and the Anthropic TypeScript SDK docs | Current model IDs and request shapes (adaptive thinking, `output_config.effort`, refusal stop reason, server-side fallbacks, tool_result `is_error`) | `src/llm/claude.ts` and `src/agents/runner.ts`. Default model `claude-opus-5-5` |
| Zod 4 documentation (`z.toJSONSchema`) | One schema source for validation and LLM tool definitions | `ToolGateway.anthropicToolsFor` |
| Node.js `node:sqlite` documentation | Zero-dependency persistent database | `src/db/database.ts` |

## 3. Claude Code skills used during development

| Skill | Source | Why | Effect on the project |
|---|---|---|---|
| `claude-api` | Bundled with Claude Code (Anthropic) | Avoid outdated SDK usage | Correct current model ID and parameters, refusal handling, fallbacks |
| `frontend-design` | Claude Code plugin | Design direction for the dashboard | Park-green and amber palette (amber only where a person must act), Schibsted Grotesk type, Tube-style journey line as the one distinctive element |

## 4. GitHub resources evaluated but not installed

| Repository | What it is | Maintenance / license (from published docs) | Decision |
|---|---|---|---|
| github.com/anthropics/skills | Example Agent Skills | Example skills Apache-2.0; document skills (docx, pdf, pptx, xlsx) are source-available, not open source | Not installed. The PDF is produced from HTML with Edge, which avoids depending on source-available skill code |
| github.com/modelcontextprotocol/servers | Reference MCP servers (filesystem, fetch and others) | MIT; maintained by the MCP steering group; several servers (including GitHub) archived | Not installed. The mock systems are in-process ports with REST APIs. Exposing the same ports as an MCP server is listed as a future improvement |
| github.com/anthropics/anthropic-sdk-typescript | Official SDK source | Apache-2.0, active | Installed through npm (above) |
| Reapit Foundations - https://reapit.com/foundations ; Alto partner APIs - https://developers.zoopla.co.uk/docs/alto-apis-zoopla-apis | Real UK estate-agency CRM APIs | Commercial partner programmes; sandbox requires registration | Not used (no credentials). They shaped the `CrmPort` and `PropertyPort` interfaces. Documented as replacement targets |

No GitHub repository was cloned or executed.

## 5. Business and regulatory research

| Topic | Source | Used for |
|---|---|---|
| Roehampton prices | Rightmove (https://www.rightmove.co.uk/house-prices/Roehampton.html), Foxtons (https://www.foxtons.co.uk/sold-house-prices/roehampton) | Realistic DEMO price ranges |
| Alton Estate regeneration | Wandsworth Council (https://www.wandsworth.gov.uk/alton) | "Regeneration area" notes on demo listings |
| Material information in listings | National Trading Standards (https://www.nationaltradingstandards.uk/news/full-material-information-guidance-published/) | Listing facts only from the database, plus a human approval gate |
| AML supervision of estate agents | HMRC (https://www.gov.uk/government/publications/money-laundering-regulations-2007-supervision-of-estate-agency-businesses/estate-agency-guidance-for-money-laundering-supervision) | AML kept with people, out of scope |
| Automated decision-making | ICO (https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/automated-decision-making-and-profiling) | Why recruitment was rejected; human review of significant decisions |
| Lead response speed | HBR "The Short Life of Online Sales Leads" (2011), via secondary summaries | Business case direction only; no numbers relied on |

## 6. Key technical decisions

Summarised here; reasoning in [DECISIONS_AND_LIMITATIONS.md](DECISIONS_AND_LIMITATIONS.md).

1. TypeScript, Node 24, Express 5 and a static dashboard, rather than Next.js: no build step and fewer moving parts for a 48-hour scope.
2. SQLite through `node:sqlite`: persistent, reproducible, no native build.
3. A deterministic orchestrator plus LLM agents, with deterministic fallback so the demo works without credentials.
4. Ports-and-adapters for every external system.
5. Customer email from templates only; LLM output never reaches a customer without validation and, for listings, human approval.
