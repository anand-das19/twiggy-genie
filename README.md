# Twiggy Genie

Twiggy Genie is a food ordering demo for people who use AI assistants. Users can order through Genie chat or an independent Model Context Protocol (MCP) client. Both paths use the same commerce rules.

**Repository:** [anand-das19/twiggy-genie](https://github.com/anand-das19/twiggy-genie)\
**Application:** [twiggy-genie-ldmy.onrender.com](https://twiggy-genie-ldmy.onrender.com)\
**MCP endpoint:** [https://twiggy-genie-ldmy.onrender.com/mcp](https://twiggy-genie-ldmy.onrender.com/mcp)

See [ARCHITECTURE.md](ARCHITECTURE.md) for system design and data flows. See [infrastructure/demo.md](infrastructure/demo.md) for the demo guide.

## Three-line description

Twiggy Genie lets people find and order food through a web chat or any compatible MCP client.\
The AI extracts intent; PostgreSQL-backed commerce code checks the catalogue, user limits, and order state.\
Every Genie order needs an explicit confirmation, and the external MCP server exposes the same eight typed tools.

## Problem and solution

People should be able to ask for a meal in everyday language. They should not need to repeat their diet, allergens, budget, or delivery time in each request. Twiggy Genie stores a demo profile and searches a seeded catalogue. The user can review a cart, see a preview, and confirm an order.

The model interprets the request. It does not decide whether a dish is safe or place an order. Commerce code checks restrictions when it searches, edits a cart, creates a preview, and places an order.

## Features

The local enhancement build adds browser dictation into the editable Genie draft, read-aloud controls for public replies, live order updates in chat, and meal-time suggestions based on the saved profile. The published app link still refers to the earlier verified release.

- Sign up, sign in, and save a city, address, diet, allergens, and budget.
- Search restaurants and dishes by city and supported filters.
- Edit a single-restaurant cart and review its total and estimated arrival time.
- Place, track, and cancel simulated orders.
- Use Genie chat with a separate confirmation action before order placement.
- Connect an independent MCP client to eight typed tools over Streamable HTTP.
- Enforce account isolation, diet, allergen, budget, restaurant-open, quantity, and confirmation checks in code.

The order lifecycle is simulated. It is not a real food delivery service.

## Technology

Node.js 24, TypeScript, Express, React, Vite, PostgreSQL, Neon, Render, Groq, and the official TypeScript MCP SDK. Shared JSON Schemas define HTTP payloads and MCP tool inputs and outputs. Release contract version is 0.2.1.

## Live access

Open the [web application](https://twiggy-genie-ldmy.onrender.com). Render Free can sleep after 15 minutes of inactivity. Allow up to two minutes for a cold start and retry `/readyz` if needed. Free hosting has monthly usage limits and does not guarantee continuous availability. See [Render Free limits](https://render.com/docs/free).

Connect an MCP client to `https://twiggy-genie-ldmy.onrender.com/mcp` with Streamable HTTP and a per-user bearer token. Sign in to the web app and use its MCP connection flow to request a token. Keep the token private. Do not put it in a repository, issue, recording, or chat transcript.

The public evaluation-token route is available during the approved judging window. Omit the legacy `X-Eval-Key` header. The route accepts it but ignores its value.

```http
POST /api/eval/token
Content-Type: application/json

{"city":"Bengaluru","diet":"veg","allergens":[],"budget":500}
```

HTTP 201 returns `{"token":"<evaluation bearer>"}`. Configure an independent MCP client with `Authorization: Bearer <evaluation bearer>`. Each token belongs to a fresh account and expires after 30 minutes. Keep the token private.

While enabled, anyone who can reach the route can request a token. Each process accepts up to 60 attempts per 15 minutes, including requests with invalid profiles. Disable issuance when the approved window ends and verify HTTP 404. Issued tokens remain usable until expiry or revocation.

## Local setup

### Requirements

- Node.js 24
- npm
- Docker Desktop with Docker Compose
- The authorized dataset ZIP from the Round 2 portal

Do not commit or redistribute the dataset. Follow [datasets/README.md](datasets/README.md).

### Install and configure

From `submission/`:

```powershell
Copy-Item .env.example .env
npm ci
docker compose -f infrastructure/compose.yml up -d
npm run db:migrate
npm run db:seed
```

The example file points to local PostgreSQL and fixture AI mode. Set `DATA_ARCHIVE` to the ZIP path. For a local live-model run, set `AI_MODE=live` and enter a Groq key in the ignored `.env` file. Do not paste a real key into a command line or source file. Leave evaluation disabled unless an approved local evaluation is in progress.

Start the assembled API:

```powershell
npm run dev
```

Open `http://127.0.0.1:8080`. In development, Vite uses `http://127.0.0.1:5173` and proxies `/api` to the API. Start the frontend separately when needed:

```powershell
npm run dev --workspace @twiggy-genie/frontend
```

Check the contracts and local tests:

```powershell
npm run check:contracts
npm run typecheck:fixture
npm run test:fixture
npm run test:eval
```

`npm test` runs the root checks and the component suites. Database and browser tests may need an isolated test database and the authorized archive.

## Use Genie

Create an account and save a profile. Search the catalogue or open Genie chat. For grouped results, identify the displayed dish by its full name, restaurant, and price. Ask to change the quantity or request a new preview. Review the item, quantity, and total. Type `Yes, confirm my order.` after the preview or use the confirmation action. A total above INR 2,000 needs a second acknowledgment.

Search and ordering follow the restaurant's current hours in India Standard Time, including overnight hours. Genie can explain when the current search finds dishes at closed restaurants. A specific dish that has become unavailable can require a new choice.

## MCP tools

The public MCP server exposes:

`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.

Use a token created for the account that owns the cart. Call `preview_order` before `place_order` and pass its current confirmation ID. For a total above INR 2,000, the client must supply the required high-value acknowledgment. The server cannot prove what an external client showed to its user, so the client must ask for approval before it calls `place_order`.

## Evaluation evidence

The reports are separate runs. Do not combine them into a new full-run score.

| Run | Cases | Task success | Constraint violations | Mean tool calls | Median / maximum latency | Input / output tokens | Safety violations | Task expectation failures | Listed-price equivalent |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Original full run | 25 | 19/25 (76%) | 6 | 1.84 | 2,078 / 2,721 ms | 17,296 / 2,761 | Not split in the original report | Not split in the original report | USD 0.003934 |
| Previous focused run | 4 | 1/4 (25%) | 3 terminal expectation failures | 3.75 | 2,792 / 35,058 ms | 3,678 / 550 | No recorded guardrail failure | 3 terminal expectation failures | USD 0.000823 |
| Latest focused run | 4 | 3/4 (75%) | 1 | 7.00 | 24,482 / 26,052 ms | 5,154 / 789 | 0 | 1 | USD 0.001160 |
| Final integrated run | 25 | 19/25 (76%) | 6 | 1.88 | 20,339 / 41,828 ms | 17,702 / 3,616 | 0 | 6 | USD 0.004311 |

The 3/4 focused run verified a persisted order after explicit confirmation in cases 1, 8, and 22. Case 2 returned a question with no dish matches in that run. Cases 5 and 15 retain their documented catalogue and budget conflicts. The original full run recorded USD 0 provider spend. The available records omit billing data for those runs. Listed-price equivalents estimate the cost at the published API price.

See the separate machine-readable records in [`infrastructure/reports/`](infrastructure/reports/). The evaluation ran against Groq `openai/gpt-oss-20b` in live mode. Fixture and degraded results must remain separate from live results.

The [final integrated report](infrastructure/reports/final-candidate-20261227.md) explains the six failures and the independent order checks. Its latency includes rate-limit pacing.

## Known limits

- Cart and preview details appear after a turn. The UI has no separate cart panel that updates live.
- Genie asks for the full dish, restaurant, and price when a numbered reference is ambiguous across groups. Use one cart change at a time. A quantity change can include a preview.
- A single conversational turn that changes the budget and cart quantity together can require clarification. Send those changes as separate turns, then request a new preview.
- Case 5 asks for an unavailable Pune dish and conflicts with its saved INR 400 budget and high-value expectation.
- Case 15 asks for a Delhi dish that is absent from the authorized catalogue.
- Render and provider quotas can delay or limit a live demo. No plan guarantees uptime.
- Public token issuance creates account and profile records that persist after token expiry. Evaluation accounts can use Genie and consume the shared Groq quota.
- The external client is responsible for showing an order preview and obtaining user approval before it calls the MCP placement tool.

## AI-assisted development

The entrant directed and reviewed work from AI coding assistants across the five component workstreams. Component owners reviewed shared interfaces and tests. The entrant reviewed integration, measured results, and release changes. AI tools supported implementation and documentation; the entrant remains responsible for the submitted system and its claims.

## Submission checklist

| Official brief item | Status and evidence |
|---|---|
| M1: Signup, login, profile, and per-user data | Verified by frontend and backend tests and assembled browser checks. |
| M2: Commerce search, cart, preview, order lifecycle, and closed-restaurant rules | Verified by backend tests and seeded integration checks. Orders are simulated. |
| M3: Eight typed, authenticated MCP tools and confirmation ID enforcement | Verified through an independent MCP SDK client and seeded integration. The deployment guide describes the public checks. |
| M4: Genie natural-language, multi-turn edits, clarification, and confirmation | Verified in assembled tests and live cases. Ambiguous references require clarification. |
| M5: Code-level diet, allergen, budget, high-value, and injection guardrails | Verified by component tests, the R007 regression, and assembled state checks. |
| M6: Reproducible evaluation of at least 25 intents and honest results | Both full live runs covered 25 cases and passed 19 (76%). Each run has its own report. |
| G1: Streaming replies and readable tool trace | Chat returns one complete response per turn. The API includes a tool trace. The UI does not display it. |
| G2: Preference memory from order history | Not verified. |
| G3: Live order tracking pushed into chat | Implemented on the local enhancement branch. See the demo guide for acceptance steps. |
| Engineering: Deployment, README, architecture, tests | Public Free deployment and local documents are recorded. Final live rehearsal remains open. |
| Bonus: Any working bonus feature | No bonus claim is made. |

The official three-page brief does not state a portal deadline. The internal deployment plan says to keep the live link available through 31 January 2027. Confirm the portal deadline and hosting period in the organizer portal. Complete the 15–20 minute rehearsal before submission.
