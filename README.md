<div align="center">

# Twiggy Genie

Find dishes, build a cart, and place simulated orders in chat or through a compatible Model Context Protocol (MCP) client.

[**Try Twiggy Genie**](https://twiggy-genie-ldmy.onrender.com/) · [**MCP integration**](#connect-an-ai-assistant) · [**Architecture**](ARCHITECTURE.md)

![React](https://img.shields.io/badge/React-20232A?style=flat-square&logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white)

</div>

## Overview

Twiggy Genie uses your saved diet, allergen exclusions, and budget to search a catalogue of 120 restaurants and 3,000 dishes across six Indian cities. The same commerce rules apply in the web app and through MCP.

## Features

| Feature | Experience |
| --- | --- |
| **Conversational ordering** | Describe a meal, select a dish, change its quantity and review the cart in chat. |
| **Smart food discovery** | Find dishes by price, cuisine, dietary preference, spice level, rating and estimated delivery time. |
| **Personalized meal suggestions** | Explore breakfast, lunch, snack, dinner and late-night recommendations based on the time of day and saved preferences. |
| **Profile-based safeguards** | Exclude incompatible dishes, enforce spending limits and prevent orders from closed restaurants. |
| **Review before ordering** | Check the items, quantities, price and estimated arrival. Every Genie order requires explicit confirmation. |
| **Live order tracking** | Receive automatic status updates in chat as the simulated order progresses. |
| **AI assistant integration** | Connect external MCP clients to the same authenticated catalogue, cart and order operations. |

Twiggy Genie uses simulated fulfillment. It does not charge users, contact real restaurants or dispatch deliveries.

## Get started

1. Open the [live application](https://twiggy-genie-ldmy.onrender.com/).
2. Select **Create an account** to register a test account.
3. Open **Profile** and save your city, dietary preference, allergens and budget.
4. Open **Genie chat**, or browse the catalogue directly.
5. Select a dish, review the order preview and confirm only when ready.

Try these requests during restaurant opening hours:

- “Show me spicy vegetarian dishes under ₹300 without peanuts.”
- “Add one Veg Hakka Noodles (Large) from Dosa Junction 51 at INR 286 to my cart and show me the order preview.” Use the Delhi profile and verify the current menu first.
- “Add one more of the same dish.”
- “Show the order preview.”
- “Track my order.”

For precise selection, include the dish name, restaurant and price from the current results. Use separate turns for a change to the budget and a change to the quantity.

The live service can take time to start after inactivity. If necessary, wait for the [readiness endpoint](https://twiggy-genie-ldmy.onrender.com/readyz) and reload the application.

## Technology stack

| Layer | Technologies |
| --- | --- |
| Web interface | React, Vite, CSS Modules |
| Application | TypeScript, Node.js 24, Express |
| Data | PostgreSQL on Neon |
| AI and integration | Groq GPT-OSS 20B, TypeScript MCP SDK, Streamable HTTP |
| Deployment | Render, Docker Compose for local PostgreSQL |

## Connect an AI assistant

[MCP endpoint](https://twiggy-genie-ldmy.onrender.com/mcp) for Streamable HTTP clients.

Use an MCP client that supports Streamable HTTP. Sign in to Twiggy Genie and select **MCP connection** to obtain a per-user bearer token. Configure the client with the endpoint and the header `Authorization: Bearer <token>`.

The public MCP interface exposes eight typed tools:

| Tool | Function |
| --- | --- |
| `search_restaurants` | Find eligible restaurants and dishes. |
| `get_menu` | Retrieve the current menu for a restaurant. |
| `add_to_cart` | Set the quantity of a dish in the cart. |
| `view_cart` | Retrieve the current cart and total. |
| `preview_order` | Validate the cart and obtain a confirmation ID. |
| `place_order` | Place an order with the valid confirmation ID. |
| `track_order` | Retrieve the current order status. |
| `cancel_order` | Cancel an eligible order. |

Call `preview_order` before `place_order`. Show the preview to the user and obtain explicit approval. For totals above ₹2,000, obtain the additional acknowledgment required by the tool schema. See [the interface contracts](contracts/README.md).

### Test access

The evaluation route creates an isolated account with the supplied profile and returns an MCP bearer token. It does not require a shared password or an evaluation-key header.

```bash
curl -X POST https://twiggy-genie-ldmy.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}'
```

A successful request returns HTTP 201 and `{"token":"<bearer-token>"}`. Use the returned value in your MCP client's authorization header. Evaluation tokens expire after 30 minutes. When issuance is enabled, it accepts up to 60 attempts per 15 minutes per process. Keep all tokens private.

## Local development

Requirements: Node.js 24, npm, Docker with Compose, and the authorized catalogue archive. Obtain the archive from its authorized source; see [dataset setup](datasets/README.md).

Clone the repository and run these commands from its root (PowerShell):

```powershell
git clone https://github.com/anand-das19/twiggy-genie.git
cd twiggy-genie
Copy-Item .env.example .env
npm ci
docker compose -f infrastructure/compose.yml up -d
```

Use the local database defaults from [`.env.example`](.env.example). In your copied `.env`, set `DATA_ARCHIVE` to the authorized ZIP path. Then initialize and start the application:

```powershell
npm run db:migrate
npm run db:seed
npm run build
npm run dev
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080/). Use fixture mode for local development without a model credential. For live inference, set `AI_MODE=live` and configure `GROQ_API_KEY` in the ignored `.env` file. Never commit secrets or the authorized dataset.

For frontend hot reload, set `PUBLIC_ORIGIN=http://127.0.0.1:5173`, restart the API, and run `npm run dev --workspace @twiggy-genie/frontend`. Open port 5173; Vite proxies API requests to the local backend.

## Testing and evaluation

```bash
npm run check:contracts
npm test
npm run test:eval
npm run build
```

Use an isolated PostgreSQL database and the authorized archive for database-backed and browser tests. The [evaluation runner](infrastructure/eval/run.ts) executes the sample intents with the configured application. See the [deployment guide](infrastructure/deploy.md) for runner configuration and [evaluation reports](infrastructure/reports/) for the measured results.

| Measured run | Task success | Reported violations | Mean tool calls | Median latency | Listed-price equivalent |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial full evaluation | 19/25 (76%) | 6 | 1.84 | 2.08 s | $0.003934 |
| First focused evaluation | 1/4 (25%) | 3 | 3.75 | 2.79 s | $0.000823 |
| Second focused evaluation | 3/4 (75%) | 1 | 7.00 | 24.48 s | $0.001160 |
| Later full evaluation | 19/25 (76%) | 6 | 1.88 | 20.34 s | $0.004311 |

The [later full evaluation report](infrastructure/reports/final-candidate-20261227.md) records zero safety violations and six task-expectation failures. No case in that run reached order placement; separate integration and production checks verified ordering and duplicate protection. Latency includes rate-limit pacing. Listed-price equivalents are estimates, not billed amounts. These are separate runs from earlier releases, not a new evaluation score for the deployed version.

## Limitations

- Natural-language search can return irrelevant results or require clarification. Exact dish selection is more reliable.
- The chat returns a complete response per turn. Order tracking updates arrive separately through server-sent events.
- Voice input and playback are unavailable.
- Recommendations use the current catalogue search window and refresh when the panel mounts or the profile changes.
- Delivery estimates and order progression are simulations, not live restaurant or courier data.
- Free-tier hosting can sleep or reach resource limits. See [deployment and operation](infrastructure/deploy.md).

## AI use

AI assistants, including Codex and Antigravity, helped design, implement, debug, test, and document the application. At runtime, Groq-hosted GPT-OSS 20B interprets natural-language requests. Application code validates and executes commerce operations.
