# Installation Guide (reviewers)

The assessment release runs entirely on your own computer in **demo mode**. You do not need any API key, paid account or internet service apart from downloading npm packages once.

## 1. Requirements

| | Windows 10/11 | macOS / Linux |
|---|---|---|
| Node.js | **22.13 or newer** (developed and tested on 24.19.0). Install the LTS version from https://nodejs.org | Same (or via `nvm`) |
| npm | Included with Node.js | Included |
| Browser | Edge, Chrome or Firefox | Any modern browser |
| Disk | About 300 MB including `node_modules` | Same |

Check the installation:

```
node --version      # v22.13.0 or newer
npm --version
```

The database is SQLite through Node's built-in `node:sqlite`, so there is nothing else to install and no native compilation.

## 2. Get the code

Either unzip `AI_AUTOMATION_PROJECT.zip` (the project is in its `source/` folder) or clone the repository:

```
git clone https://github.com/tsarik27/roehamton-homes.git
cd roehamton-homes
```

## 3. Install and start

Windows (PowerShell) and macOS/Linux use the same commands:

```
npm ci
npm start
```

`npm ci` installs the exact dependency versions from `package-lock.json`. Then open **http://localhost:3000**.

On first start the server:
- creates `data/roehampton-demo.db`
- runs the database migrations
- loads the 16 fictional DEMO listings and two fictional negotiators
- creates the demo accounts

## 4. Demo sign-in

| Email | Role | Password |
|---|---|---|
| `admin@roehampton-homes.test` | Admin (everything, including users, settings, dev tools) | `RoehamptonDemo2026` |
| `manager@roehampton-homes.test` | Manager (leads, exports, privacy actions) | `RoehamptonDemo2026` |
| `negotiator@roehampton-homes.test` | Negotiator (approvals, takeover, messages) | `RoehamptonDemo2026` |

The sign-in page also shows these in demo mode. **Demo accounts are never created when `NODE_ENV=production`.** To use a different demo password, set `DEMO_PASSWORD` before the first start.

## 5. Load the demo scenario

In a **second** terminal, while the server is running:

```
npm run demo -- --reset
npm run seed-scenarios
```

The first command resets the demo data and runs the mandatory journey through the API: a fictional buyer wants a 2-bed home in Roehampton up to £400,000. It goes through questions, qualification, matching, approval, choosing "Option 1", a booked viewing and confirmation.

The second adds four more journeys:
- **Sam:** waiting for approval
- **Priya:** makes an offer, so the journey is escalated to a person
- **Chris:** no matching property
- **Alex:** an email outage leaves the journey failed; it can be retried

Both scripts sign in as the demo admin automatically. To use another account, set `RH_EMAIL` and `RH_PASSWORD`.

## 6. Things to try

| Where | What |
|---|---|
| Overview | High-priority buyers, decisions waiting, pipeline, AI mode banner |
| All leads, then a buyer | Full profile, score explanation, matches, conversation, assignment, CSV export, printable report |
| Approvals | Approve or reject a shortlist (nothing reaches a buyer before approval) |
| Customer simulator | Write as a fictional buyer; try the examples (stretch options, budget correction, offer, mortgage advice, opt-out) |
| Follow-up tasks | Scheduled reminders and feedback requests; **Run now** |
| Integrations | Honest provider status; **Run health checks** |
| http://localhost:3000/enquire.html | Public enquiry form |
| http://localhost:3000/chat.html | Public web chat (recoverable conversation) |
| Faults & reset (admin) | Simulate an outage, then retry the failed step |

Outbound messages in demo mode are marked **simulated** and never leave your computer.

## 7. Tests and checks

```
npm run typecheck     # TypeScript
npm test              # 132 automated tests (no network or credentials needed)
npm run eval          # AI evaluation in offline mode (19 buyer messages)
npm run build         # production build into dist/
npm run start:prod    # run the build (NODE_ENV not set = demo mode)
```

## 8. Configuration (optional)

Copy `.env.example` to `.env` only if you want to change settings. Note that the app reads environment variables; it does not load `.env` by itself, so use your shell or Docker `env_file`. In demo mode nothing is required. Useful settings:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `DB_FILE` | `data/roehampton-demo.db` | SQLite database file |
| `LLM_MODE` | `auto` | `auto`: Claude only if `ANTHROPIC_API_KEY` is set; `offline` forces the rule-based mode |
| `DEMO_ACCOUNTS` / `DEMO_PASSWORD` | `true` / `RoehamptonDemo2026` | Demo sign-in (ignored in production) |
| `INTEGRATIONS_DRY_RUN` | `false` | Record provider requests without sending them |

Setting environment variables:
- **Windows (PowerShell):** `$env:PORT="3100"; npm start`
- **macOS/Linux:** `PORT=3100 npm start`

## 9. Reset and troubleshooting

| Problem | Fix |
|---|---|
| Port 3000 in use | `PORT=3100 npm start` (Windows: `$env:PORT="3100"; npm start`) |
| Start again from scratch | Stop the server and delete the `data/` folder, or run `npm run demo -- --reset` |
| `node:sqlite` not found | Node is too old: install 22.13+ |
| Demo login fails | The database was created with demo accounts disabled, or with another `DEMO_PASSWORD`. Delete `data/` and restart |
| Fonts look plain | The dashboard loads the Schibsted Grotesk font from Google Fonts; offline, it falls back to the system font |
