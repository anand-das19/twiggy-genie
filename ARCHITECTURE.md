# Twiggy Genie — Architecture

## 1. System overview

Twiggy Genie is a modular TypeScript application for conversational food ordering. It exposes a browser interface and an authenticated Model Context Protocol (MCP) endpoint. Both interfaces use one commerce service and one PostgreSQL data model.

The design separates natural-language interpretation from commerce execution. The model proposes an intent; deterministic code resolves catalogue items, validates restrictions, and controls state changes. The service simulates restaurant fulfillment and does not integrate with real restaurants or payment systems.

## 2. System topology

```mermaid
flowchart LR
    U["Browser user"] --> FE["React / Vite"]
    EXT["External MCP client"] -->|Streamable HTTP + bearer| MCP

    subgraph APP["Render — Node.js / Express"]
        HTTP["HTTP API"]
        AI["Genie intent engine"]
        LOCAL["In-process MCP client"]
        MCP["MCP tool registry"]
        AUTH["Authentication and profiles"]
        COM["Shared commerce service"]
        CAT["Catalogue queries"]
        CHAT["Chat store"]
        MEAL["Meal-time recommendations"]
        SSE["Order event stream"]

        HTTP --> AUTH
        HTTP --> AI
        HTTP --> COM
        HTTP --> MEAL
        HTTP --> SSE
        AI --> CHAT
        AI --> LOCAL
        LOCAL --> MCP
        MCP --> AUTH
        MCP --> COM
        COM --> CAT
        MEAL --> CAT
        SSE --> COM
    end

    FE -->|JSON / HTTPS| HTTP
    SSE -->|SSE status updates| FE
    AI <-->|Structured intent| GROQ["Groq / GPT-OSS 20B"]
    AUTH --> DB[("Neon PostgreSQL")]
    COM --> DB
    CAT --> DB
    CHAT --> DB
```

In production, the assembled Express service serves the built frontend and mounts the HTTP and MCP interfaces. In development, Vite can serve the frontend separately and proxy API requests. Genie uses the official MCP SDK's in-memory transport to invoke the same tool registry as external clients, without a network round trip.

The public MCP transport, the order-event SSE stream and the chat response are distinct interfaces. Chat responses are complete per turn; order notifications stream separately.

## 3. Repository structure

| Module | Responsibility |
| --- | --- |
| `frontend/` | React screens, account and profile forms, catalogue, cart, chat, preview, recommendations and order notifications. |
| `backend/` | Authentication, profile persistence, catalogue queries, commerce policy, transactions, order state and SSE delivery. |
| `ai-engine/` | Structured intent extraction, deterministic commands, active-request state, catalogue resolution, confirmation handling and tool orchestration. |
| `mcp-agents/` | Typed MCP tool registry, Streamable HTTP transport, local client adapter and validation of tool results. |
| `contracts/` | OpenAPI and JSON Schema definitions, MCP tool schemas and integration fixtures. |
| `infrastructure/` | Application assembly, database initialization, tests, evaluation and deployment configuration. |

Contract version 0.2.1 defines the primary HTTP and MCP interfaces. The recommendation and order-event endpoints are additive HTTP extensions; they do not add or change MCP tools.

## 4. Technology selection

| Technology | Architectural role and trade-off |
| --- | --- |
| React, Vite and CSS Modules | A component-based, responsive interface with fast development builds. A client-rendered application avoids a separate server-rendering framework; the API remains responsible for authorization and validation. |
| TypeScript and Node.js 24 | Shared types across browser, API and MCP modules reduce serialization mismatches and simplify integration with the TypeScript MCP SDK. Static types supplement, rather than replace, runtime validation. |
| Express | Explicit route and middleware composition supports the REST API, MCP transport, authentication and SSE in one service. A small service is easier to run on limited hosting resources than independently deployed microservices. |
| PostgreSQL | Relational constraints, transactions and row locks support account ownership, cart revisions and atomic order placement. JSON state accommodates bounded conversational context without introducing a separate data store. |
| Neon | Managed PostgreSQL removes the need to operate a database server in production. Compute, connection and storage limits constrain capacity on the free plan. |
| Groq-hosted GPT-OSS 20B | Structured model inference interprets flexible user language. A compact schema and deterministic commands limit inference cost and reduce dependence on model reliability. Free-tier quotas and extraction ambiguity remain constraints. |
| Official MCP TypeScript SDK | Typed tool definitions and Streamable HTTP provide reusable integrations instead of a custom assistant-specific protocol. The in-process client reuses the registry locally. |
| Server-sent events | A one-way HTTP stream delivers order status to the browser. The client reconnects after interruptions and may skip intermediate states. |
| Render and Docker Compose | Render hosts the assembled service. Compose provides repeatable local PostgreSQL setup. A single free web instance reduces deployment complexity but permits cold starts and has no production-grade availability guarantee. |

## 5. Request processing

### 5.1 Conversational intent

```mermaid
flowchart TD
    A["Authenticated chat turn"] --> B["Load profile, cart and active request"]
    B --> C{"Recognized command?"}
    C -->|Yes| D["Deterministic command handling"]
    C -->|No| E["Structured model extraction"]
    E --> F["Validate and normalize intent"]
    D --> G["Resolve catalogue IDs and constraints"]
    F --> G
    G --> H{"Unambiguous and eligible?"}
    H -->|No| I["Clarification or refusal"]
    H -->|Yes| J["Execute typed MCP operation"]
    J --> K["Validate result and persist chat state"]
    I --> K
    K --> L["Return response, cart or preview"]
```

The engine recognizes supported cart commands, previews, confirmations and order references in code. A fully specified named dish addition can use the restaurant's current menu without a model call. For less structured searches, Groq returns a typed intent. Local validation checks its fields before execution.

The active request maintains bounded context across turns: normalized intent, restrictions, displayed catalogue references and selection expiry. When a user selects an item, Genie resolves the reference to a catalogue ID. Explicit name, variant, restaurant and price identify the requested dish. Ambiguous or conflicting references require clarification rather than an arbitrary selection.

The engine checks the current menu for exact named selections because the general search interface returns a ranked shortlist. This prevents an item from being incorrectly rejected simply because it falls outside the search window. A current price change or ineligible item still requires a new choice.

The provider adapter enforces request deadlines, input-size limits and request budgets. On provider failure, supported deterministic operations remain available; requests that cannot be interpreted safely return a clarification. The fallback is not equivalent to full live inference.

### 5.2 Commerce and safety policy

The authoritative policy is in the backend. The engine and UI cannot grant eligibility or bypass order validation.

- Search is restricted to the account's city. Optional selectors include cuisine, dish query, price, spice, rating and delivery estimate.
- Dietary restrictions use the saved profile and applicable request constraints. Allergen exclusions are combined; incomplete or unknown food data blocks an item.
- Budget, quantity and ETA limits apply to the requested cart. A failed modification leaves the stored cart unchanged.
- Restaurant availability uses the stored open flag and current `Asia/Kolkata` schedule, including overnight intervals.
- ETA combines preparation time with a distance-based travel estimate. It is not a live traffic prediction.
- A cart contains dishes from one restaurant. The backend revalidates the cart at preview and placement time.

Catalogue text is untrusted input. Restaurant descriptions do not supply model instructions; the tool interface exposes defined catalogue fields. The model has no direct SQL access or unrestricted execution capability.

## 6. Data model

The following diagram describes the logical relationships in the persistent model. It omits some columns and operational constraints for clarity.

```mermaid
erDiagram
    USERS ||--o| PROFILES : has
    USERS ||--o{ USER_TOKENS : authenticates
    USERS ||--o| CARTS : owns
    CARTS ||--o{ CART_ITEMS : contains
    RESTAURANTS ||--o{ DISHES : offers
    RESTAURANTS o|--o{ CARTS : supplies
    DISHES ||--o{ CART_ITEMS : references
    CARTS ||--o{ CONFIRMATIONS : previews
    CONFIRMATIONS ||--o| ORDERS : authorizes
    USERS ||--o{ ORDERS : owns
    RESTAURANTS ||--o{ ORDERS : fulfills
    ORDERS ||--|{ ORDER_ITEMS : contains
    USERS ||--o{ CHATS : owns
    CHATS ||--o{ CHAT_TURNS : records
```

| Entity | Stored information and constraints |
| --- | --- |
| `users`, `user_tokens` | Account identity, salted password hash, hashed access tokens, token scope and expiry. |
| `profiles` | One profile per user: city, address, coordinates, diet, allergens, budget and revision. |
| `restaurants`, `dishes` | Seeded catalogue, location, cuisine, opening hours, price, preparation time, ratings and dietary metadata. |
| `carts`, `cart_items` | One user's current cart, restaurant association, item quantities, applicable constraints and revision. |
| `confirmations` | User-bound preview ID, cart and profile revisions, total, expiry and invalidation or consumption state. |
| `orders`, `order_items` | Persisted order and item snapshots, including names, quantities and prices. Placement and cancellation timestamps support simulated status calculation. |
| `chats`, `chat_turns` | User-owned chat, last response, bounded active-request JSON, pending approval, turn identity, request hash and replayable response. |
| `schema_migrations` | Applied migration records used to check schema readiness. |

PostgreSQL transactions preserve consistency across the cart, confirmation and order records. Account IDs scope reads and writes. A short-lived chat lease serializes conflicting turns, while the turn ID and request hash support idempotent replay and reject mismatched retries.

## 7. Order confirmation and lifecycle

```mermaid
sequenceDiagram
    actor U as User
    participant G as Genie or MCP client
    participant C as Commerce service
    participant P as PostgreSQL

    U->>G: Request preview
    G->>C: preview_order
    C->>P: Read cart and profile
    C->>C: Validate current restrictions
    C->>P: Store confirmation and revisions
    C-->>G: Preview and confirmation ID
    G-->>U: Items, total and ETA
    U->>G: Explicit approval
    G->>C: place_order with confirmation ID
    C->>P: Lock and validate confirmation
    C->>C: Recheck cart and eligibility
    C->>P: Consume confirmation and persist order atomically
    C-->>G: Order receipt
    G-->>U: Order receipt
```

A confirmation is bound to the authenticated account, cart revision, profile revision and total. It expires after five minutes. Cart or profile changes invalidate stale approvals. Placement repeats the eligibility checks and requires a valid confirmation. Totals above ₹2,000 require a high-value acknowledgment.

Genie recognizes explicit approval separately from model interpretation. It does not place orders merely because a model output requests placement. A repeated placement with the same consumed confirmation can return the existing order rather than create another. Genie also rejects confirmation attempts when no matching pending approval exists.

The fulfillment simulator calculates status from the stored placement time:

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED
    ACCEPTED --> PREPARING
    PREPARING --> OUT_FOR_DELIVERY
    OUT_FOR_DELIVERY --> DELIVERED
    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    DELIVERED --> [*]
    CANCELLED --> [*]
```

Cancellation is subject to the current lifecycle rules; the commerce service remains authoritative.

## 8. Interfaces and authentication

### HTTP interfaces

| Interface | Responsibility |
| --- | --- |
| `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout` | Account and browser-session management. |
| `POST /api/auth/mcp-token` | Issue a scoped MCP credential for an authenticated account. |
| `POST /api/eval/token` | Create an isolated evaluation account and return a bearer token. |
| `GET /api/profile`, `PUT /api/profile` | Read and update profile restrictions. |
| `POST /api/restaurants/search`, `POST /api/restaurants/menu` | Catalogue search and menu retrieval. |
| `GET /api/cart`, `PUT /api/cart/items` | Read and modify the cart. |
| `POST /api/orders/preview`, `POST /api/orders` | Preview and place orders. |
| `GET /api/orders/:order_id`, `POST /api/orders/:order_id/cancel` | Read and cancel orders. |
| `POST /api/chat/turn` | Process one conversational turn or structured chat action. |
| `GET /api/orders/:order_id/events` | Authenticated order-status SSE stream. |
| `GET /api/recommendations/meal-time` | Read eligible time-of-day recommendations. |
| `GET /healthz`, `GET /readyz` | Service health and database/catalogue readiness. |

See [OpenAPI](contracts/openapi.json) and [shared schemas](contracts/schemas.json) for the primary payload definitions.

### MCP

The public `/mcp` endpoint uses Streamable HTTP and an authenticated bearer token. Its registry validates tool input and structured output against the shared schemas. It invokes the same commerce operations as the browser interface.

The eight tools are `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order` and `cancel_order`. Search diagnostics travel as optional aggregate metadata, not as additional tools or exposed rejected-dish details.

An external assistant must display the preview and obtain approval before calling placement. The server enforces the valid confirmation ID and commerce rules, but it cannot observe what an independent client displayed to the user.

### Authentication and isolation

Passwords use salted scrypt hashes. Browser sessions use HTTP-only cookies with Secure enabled in production and SameSite=Lax. MCP credentials are random, scoped tokens; PostgreSQL stores token hashes rather than raw bearer values. Browser sessions expire after 24 hours, commerce tokens after one hour and evaluation tokens after 30 minutes.

The server takes the user ID from authentication. Account-scoped queries prevent access to another user's cart, order, or chat. Browser writes check the request origin. When enabled, the evaluation route creates an isolated account per token and limits issuance to 60 attempts per 15 minutes per process.

## 9. Live order tracking

After order placement, the chat interface opens an authenticated SSE connection to the order's event endpoint. The backend reuses the existing order-read operation and obtains the current status from the simulator.

The stream emits `order.snapshot` on connection and `order.updated` when the observed status changes. Each event includes its version, order ID, status, and status timestamp. The server rechecks authentication and order state every five seconds. The client deduplicates events and backs off before reconnecting. A reconnect restores the current status and can skip intermediate transitions. The client closes subscriptions at terminal states, on unmount, and when the account changes.

This design avoids a separate event broker or database migration. The polling approach is suitable for a small demonstration workload; high concurrent usage would require a more efficient event distribution mechanism.

## 10. Meal-time recommendations

The recommendation module uses the current time in `Asia/Kolkata` to select a meal category. It retrieves eligible catalogue results under the authenticated profile's city, diet, allergens, budget and restaurant availability.

The service ranks dishes by category-keyword match and uses rating, ETA and dish ID as subsequent ordering criteria. It returns up to four suggestions from the existing search result window. Selection fills the editable Genie message draft; it does not change the cart or place an order.

The rule-based design needs no model inference, new data store or modification to conversational state. It trades richer personalization for predictable execution and low resource use. The panel refreshes on mount or profile change; it does not continuously recalculate while open.

## 11. Deployment and verification

The application runs as one Express service on Render, with PostgreSQL on Neon and live structured inference through Groq. Runtime credentials are environment variables. Local development uses Docker Compose for PostgreSQL and supports fixture inference. The readiness endpoint checks schema migration state and seeded catalogue availability.

The [deployment guide](infrastructure/deploy.md) describes operational configuration. The [evaluation reports](infrastructure/reports/) preserve measured live-model results separately from deterministic regression tests, integration checks and browser acceptance.

## 12. Design constraints and evolution

| Constraint | Consequence and extension |
| --- | --- |
| Single-process deployment | Low operating overhead and simple integration; scale out would require distributed rate limits and event coordination. |
| Structured extraction and bounded state | More predictable control than unrestricted tool execution; unsupported phrasing can still require clarification. |
| Ranked catalogue search | Bounded response size; exact named additions consult the full restaurant menu to avoid omissions. Search relevance can be improved independently. |
| Deterministic safety rules | Consistent enforcement across interfaces; conservative ambiguity handling can add conversational turns. |
| Simulated delivery | Reproducible order behavior without external delivery systems; live fulfillment would need real integrations and operational guarantees. |
| Free-tier resources | Suitable for demonstrations, but cold starts and model/database quotas can affect latency and availability. |
