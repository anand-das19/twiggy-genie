# Twiggy Genie architecture

## Scope

Twiggy Genie is a simulated food-ordering application. A browser user can use the catalogue, cart, and Genie chat. An independent MCP client can use the same commerce service. The system does not place real restaurant orders.

Release contract version is **0.2.1**. The [deployed application](https://twiggy-genie-ldmy.onrender.com) and this repository use the same release contract.

## System diagram

```mermaid
flowchart LR
  Browser[React browser app] -->|same-origin HTTP and session cookie| App[Express application]
  External[Independent MCP client] -->|Streamable HTTP and bearer token| PublicMCP[MCP router]
  App --> API[Backend API]
  App --> Genie[Genie workflow]
  Genie -->|intent extraction| Groq[Groq model]
  Genie -->|in-process MCP client| Registry[MCP tool registry]
  PublicMCP --> Registry
  Registry --> Commerce[Deterministic commerce service]
  API --> Commerce
  Commerce --> DB[(Neon PostgreSQL)]
  API --> DB
  Genie --> ChatStore[Chat state store]
  ChatStore --> DB
```

The hosted system uses one Render web service for the browser assets, API, Genie, and public MCP router. The service connects to the existing Neon PostgreSQL database over TLS. The AI engine uses Groq with `openai/gpt-oss-20b`. Local development uses Docker Compose PostgreSQL and fixture mode by default.

## Component responsibilities

| Component | Responsibility |
|---|---|
| Frontend | Account forms, saved profile, catalogue, cart, Genie chat, confirmation, receipt, and MCP connection controls. |
| Backend | Authentication, profile, catalogue reads, cart, preview, order lifecycle, persistence, validation, and deterministic rules. |
| AI engine | Parse the user's natural-language request into a bounded intent, rank safe candidates, choose a tool action, and format the result. |
| MCP agents | Register eight typed tools, authenticate bearer tokens, validate payloads, and call the shared commerce service. |
| Infrastructure | Assemble the app, load configuration, validate contracts, run tests and evaluation, and serve the SPA and routes. |

The AI engine calls the MCP registry through an in-process client. External clients call the same registry through Streamable HTTP at `/mcp`. Both routes use the same backend commerce rules.

## Interfaces

Contract 0.2.1 defines the HTTP payloads in `contracts/openapi.json` and `contracts/schemas.json`, and tool definitions in `contracts/mcp.json`. Contract checks report 30 schemas, 22 fixtures, 18 HTTP operations, and eight MCP tools.

| Purpose | Method and path |
|---|---|
| Health and readiness | `GET /healthz`, `GET /readyz` |
| Browser account and MCP tokens | `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`, `POST /api/auth/mcp-token` |
| Organizer access | `POST /api/eval/token` |
| Profile | `GET /api/profile`, `PUT /api/profile` |
| Catalogue | `POST /api/restaurants/search`, `POST /api/restaurants/menu` |
| Cart and checkout | `GET /api/cart`, `PUT /api/cart/items`, `POST /api/orders/preview`, `POST /api/orders` |
| Order read and cancellation | `GET /api/orders/{order_id}`, `POST /api/orders/{order_id}/cancel` |
| Genie | `POST /api/chat/turn` |
| Independent MCP | `POST /mcp` with Streamable HTTP |

The public MCP tools are:

1. `search_restaurants`
2. `get_menu`
3. `add_to_cart`
4. `view_cart`
5. `preview_order`
6. `place_order`
7. `track_order`
8. `cancel_order`

Browser writes use an HttpOnly session cookie and same-origin checks. External MCP clients use a one-hour per-user bearer token. The browser can request an MCP token through `/api/auth/mcp-token`. The server stores token hashes, not bearer values. The token scope binds operations to one account.

The evaluation token route is separate. `POST /api/eval/token` accepts a flat profile and returns a 30-minute bearer token for a fresh evaluation user. Contract 0.2.1 ignores the optional legacy `X-Eval-Key` header. When evaluation issuance is disabled, the route returns HTTP 404. When enabled, a shared in-memory limit caps issuance attempts at 60 per 15 minutes per process. Restarting the process resets that counter. Authenticated evaluation tokens can use their own commerce state and Genie chat. The server stores only token hashes. Disable issuance after the approved judging window and let outstanding tokens expire or revoke them as needed. Public issuance can grow the database because account and profile records persist after token expiry. Evaluation users can consume the shared Groq quota through Genie. The issuance limit is shared across callers.

## Natural-language ordering flow

```mermaid
sequenceDiagram
  actor User
  participant Genie
  participant Model as Groq intent model
  participant Local as In-process MCP client
  participant Tools as MCP tool registry
  participant Commerce
  participant DB as PostgreSQL
  User->>Genie: Meal request and constraints
  Genie->>Model: Minimal request context and bounded schema
  Model-->>Genie: Structured intent
  Genie->>Genie: Validate intent and apply saved profile restrictions
  Genie->>Local: Search or cart operation
  Local->>Tools: Typed tool call
  Tools->>Commerce: Validated operation
  Commerce->>DB: Read or write scoped state
  Commerce-->>User: Suggestions, question, or cart preview
  User->>Genie: Explicit confirmation action
  Genie->>Tools: Place with confirmation ID
  Tools->>Commerce: Recheck restrictions and confirmation
  Commerce->>DB: Consume confirmation and insert order atomically
  Commerce-->>User: Persisted order receipt
```

The model extracts the action, dish or cuisine, quantity, diet, allergens, budget, ETA, and other supported fields. Local validation rejects malformed output. The retrieval layer searches indexed catalogue fields and applies structured constraints. It ranks eligible items and does not rely on a vector database.

The model does not make the final safety decision. Commerce code applies the user's saved diet and allergens, stricter turn limits, current cart total, quantity, restaurant status, ETA, and orderability at each operation. The cart is limited to one restaurant. User, cart, chat, confirmation, and order records are scoped to the authenticated account.

## Active request state

The chat store keeps a bounded active request in the nullable `chats.active_request` column from migration 003. It saves the state together with the response and pending approval. Existing chat rows can have a null state.

The engine retains request limits across turns and saves the IDs and prices shown to the user. It resolves references against the displayed choices, then reads the current menu to verify the selected dish and its eligibility. It asks for a dish name, restaurant, and price when a position is ambiguous or conflicts with the user's other references. A model-generated position cannot authorize a selection. An explicit new search replaces the previous food preference and keeps saved profile and cart restrictions.

Budget replacement and quantity modification are reliable as separate turns. A single turn that requests both changes can require clarification. The client should send one state change, inspect the result, and request a new preview.

The backend computes availability from the restaurant status and its daily hours in Asia/Kolkata. Search, menu, cart edits, preview, and placement share this policy. Placement rechecks availability even after a successful preview. An optional MCP metadata field gives aggregate rejection counts. The search result keeps the same typed `matches` payload. The AI engine uses the metadata when the counts support a clear explanation. Diagnostic logging is off by default and omits raw user messages and queries.

## Deterministic safeguards

- Diet and allergen rules are checked on search, cart edits, preview, and placement. A blocked item cannot enter the cart.
- A saved budget is not silently increased. A stricter turn budget is persisted with the cart and rechecked.
- Closed restaurants, mixed-restaurant carts, invalid quantities, expired previews, stale revisions, and invalid confirmation IDs are rejected.
- A preview is not an order. Genie waits for a separate explicit confirmation action.
- A total above INR 2,000 needs a second acknowledgment. The commerce service requires `high_value_ack: true` from MCP callers. An external client is responsible for displaying the amount and asking its user.
- Placement locks and rechecks the cart and confirmation in a database transaction. The confirmation is consumed with the order insert. A replay returns the same order for the same account and confirmation.
- Catalog descriptions are untrusted. The AI path omits descriptions from model context and public tool payloads. The R007 regression checks that planted description text does not reach the menu result.
- Request bodies and schemas are bounded. SQL uses parameters. Responses use typed errors and request IDs. Logs must not include tokens, addresses, or raw private messages.

## Browser enhancements

The enhancement candidate adds two browser-facing routes. `GET /api/orders/:order_id/events` authenticates with the existing session cookie or permitted bearer scope and checks ownership with the existing order-read operation. The SSE stream sends a snapshot and changed statuses. The client deduplicates by status and timestamp, checks auth on failure, and backs off before reconnecting. A reconnect can skip intermediate states. Terminal states, logout, and unmount close subscriptions.

`GET /api/recommendations/meal-time` uses the existing authentication and saved profile. It ranks eligible catalogue matches by deterministic meal keywords at the current Asia/Kolkata time. The panel reloads on mount and on a saved profile change. It does not refresh on the clock alone. Selecting a result fills the editable draft. Cart validation and confirmation still run through the existing ordering flow.

The team built experimental browser speech recognition and playback on a separate feature branch. The submission candidate excludes both controls.

## External MCP flow

An authenticated client connects to the public `/mcp` endpoint with Streamable HTTP and a bearer token. The server checks the token and origin before tool dispatch. The client lists tools and calls them using contract schemas. A standard order uses search, menu, cart edit, cart view, preview, placement, and tracking. Cancellation is available while the simulator permits it.

The external client must show the preview and obtain user approval before it calls `place_order`. The MCP server can verify a current confirmation ID and high-value acknowledgment field. It cannot verify what the external client displayed. This is a client trust boundary, not a model prompt rule.

## Persistence and deployment

PostgreSQL stores account tokens, profiles, catalogue data, carts, confirmations, orders, and chat state. Migrations define schema changes. The authorized dataset seeds 120 restaurants and 3,000 dishes. The archive is not part of the public repository.

| Data | Relationships and purpose |
|---|---|
| `users`, `profiles`, `user_tokens` | Each account has a saved profile and can have multiple token records. |
| `restaurants`, `dishes` | Each dish belongs to one restaurant. The catalogue provides price and eligibility data. |
| `carts`, `cart_items`, `confirmations` | A cart belongs to one account and can contain items from one restaurant. A confirmation identifies the cart state presented in a preview. |
| `orders`, `order_items` | An order references the account's confirmation. Its line items preserve quantities and prices for readback. |
| `chats`, `chat_turns` | Each chat belongs to one account. Turns record the exchange. The chat stores pending approval and active request state. |

## Architectural trade-offs

- One web service avoids a separate frontend deployment and keeps browser requests on the same origin. Web, API, MCP, and SSE share the instance and its limits.
- PostgreSQL transactions protect placement and confirmation replay. The app needs a ready database for those operations.
- The model interprets natural language. Deterministic code controls commerce. Ambiguous requests can require clarification.
- SSE reuses the order reader and simulator. Reconnection can skip intermediate statuses. Meal recommendations use existing catalogue and profile data and require no model call.

Render runs the application on its Free service. Neon hosts the Free PostgreSQL project. Groq serves the live model within account limits. `/healthz` checks process health. `/readyz` checks database readiness and seed state.

## Failures and measured limits

The [final integrated evaluation](infrastructure/reports/final-candidate-20261227.md) recorded 19 passes in 25 cases and zero safety violations. Four order cases requested an ambiguous option across restaurant groups. Two cases retained catalogue or budget conflicts. Independent named-selection and confirmation tests verified persisted cart and order state.

Chat returns a complete JSON result per turn. The API supplies a tool trace, but the UI does not display tool calls. Cart and preview details appear after each applicable turn. The UI has no separate cart panel that updates live.

Render Free can sleep after 15 minutes of inactivity. Allow up to two minutes for a cold start. Free hosting has monthly usage limits and does not guarantee continuous availability. See [Render Free limits](https://render.com/docs/free). Groq may rate limit or time out. Pace requests and use fixture mode for rehearsal; do not label fixture output as live.

Keep the measured runs separate:

| Run | Success | Mean tool calls | Median / max latency | Input / output tokens | Safety findings | Listed-price equivalent |
|---|---:|---:|---:|---:|---|---:|
| Original live run (25 cases) | 19/25, 76% | 1.84 | 2,078 / 2,721 ms | 17,296 / 2,761 | 6 recorded constraint violations; old report did not separate safety and expectation failures | USD 0.003934 |
| Previous focused run (4 cases) | 1/4, 25% | 3.75 | 2,792 / 35,058 ms | 3,678 / 550 | 3 terminal expectation mismatches; not established as guardrail failures | USD 0.000823 |
| Latest focused run (4 cases) | 3/4, 75% | 7.00 | 24,482 / 26,052 ms | 5,154 / 789 | 0 safety violations; 1 task expectation failure | USD 0.001160 |

The original report recorded provider spend as USD 0, but billing data was unavailable. The latest report leaves actual provider spend null. Listed-price equivalents are estimates, not charges.

Case 2 returned “What meal or cart change do you want?” and no dish matches in the latest run. The evidence does not establish the cause. Cases 5 and 15 retain their catalogue and budget conflicts. The evaluation harness uses one bounded explicit dish-selection turn when a case expects an order and the response contains an eligible suggestion. It does not answer unrelated questions. Do not combine the three runs into a new full-evaluation result.

## Development disclosure

The entrant directed and reviewed implementation work from AI coding assistants across five component workstreams. The entrant reviewed contracts, tests, integration changes, deployment evidence, and measured limitations. The entrant is responsible for the submitted work and its claims.
