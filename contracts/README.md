# Shared contracts

Use [openapi.json](openapi.json) for HTTP operations, [schemas.json](schemas.json) for payloads, and [mcp.json](mcp.json) for tools. Each key in [fixtures.json](fixtures.json) names its schema. Fixtures contain fixed dates and fake credentials. Local mocks must supply current dates for expiry tests.

## HTTP rules

- Use JSON and UTF-8. Set a 16 KiB JSON body limit. Reject unknown fields. Use Ajv with JSON Schema 2020-12 and format validation.
- Return the object in the success schema as the response body. Use HTTP 204 with no body for logout.
- Send `X-Request-Id` on each response. Use the same value in the error body and logs. Return only a safe message.
- Use one error schema. Map `VALIDATION` to 400, `UNAUTHENTICATED` to 401, `FORBIDDEN` to 403, and `NOT_FOUND` to 404. Use 409 for state conflicts, 422 for food, profile, price, or ETA restrictions, 429 for limits, 503 for an unavailable service, and 500 for an internal error. Use 409 for empty carts, closed restaurants, mixed restaurants, expired previews, locked orders, missing high-value acknowledgment, and stale revisions.
- Use the browser session cookie for browser operations. Use `Authorization: Bearer <access_token>` for external and evaluation clients. If both credentials are present, use the bearer token. A bearer token has commerce access and cannot change login settings or issue a new token. Only evaluation bearer tokens can use chat over bearer authentication. Browser-session checks apply to token issue and logout.
- Use a 24-hour browser session, a one-hour external MCP token, and a 30-minute evaluation token. Revoke the browser session on logout. Delete or expire tokens by their scope. `POST /api/eval/token` accepts a flat profile with `city`, `diet`, `allergens`, and optional `budget`, creates a fresh isolated user with that profile, and returns `{"token":"..."}`. The route accepts requests with or without `X-Eval-Key` and ignores the header. Return HTTP 201 on success, 404 if disabled, and 429 after 60 requests in a 15-minute window per process. Use the issued token as an MCP bearer token.
- `GET /healthz` checks the process. `GET /readyz` checks database access, migration level, and seed availability. The Groq provider can be unavailable while readiness remains successful.

## Commerce rules

- `GET /api/profile` returns `{ "profile": null }` until the user saves a profile. Require a profile for city-specific catalog and cart operations.
- Use exact city and case-insensitive query and cuisine matching. Match a query against restaurant and dish names. Use `veg=true` to require vegetarian food. Apply the minimum restaurant rating, minimum spice level, per-unit price cap, and ETA cap. Apply `constraints.max_total_inr` to quantity times unit price during search. Use quantity 1 by default.
- Return at most ten restaurants with five suitable dishes each. Rank by exact name match, then dish rating, ETA, and dish ID. Use the top dish ETA for each restaurant result. For menus, include all seed dishes and the reason for each blocked item.
- Use `any` and `nonveg` to allow all diet types. Use `egg` and `eggetarian` to allow vegetarian and egg dishes. Use `veg` to allow vegetarian dishes. For `jain`, require vegetarian and Jain-friendly. Combine diet filters by intersection. Treat an empty allergen list as a known empty list. Treat missing or invalid allergen data as unknown. Reject an unknown value during import or mark the item blocked.
- Use absolute quantities. Use zero to remove an item. Start an empty cart at revision 0 with null restaurant and ETA. The current cart has at most 20 lines. If `replace_dish_id` is present, remove that cart line and set the new line in one transaction. Require an existing line, a different replacement ID, and positive quantity.
- Apply user profile restrictions on every check. Persist stricter turn constraints with the cart. Merge allergens by union and limits by minimum. A user can start a new cart after they remove all lines. Allow removal even when a cart violates current rules. Apply an optional expected revision to protect concurrent edits. The browser and Genie always send it.
- Search and menu results are estimates. Check the cart total, ETA, profile, and orderability at preview and placement. A preview accepts no body. It includes the cart revision, total, and an expiration time. Keep at most one active confirmation per cart revision and user. Invalidate the old confirmation when a new preview succeeds.
- For totals greater than INR 2000, require `high_value_ack: true`. If placement already succeeded for that confirmation and owner, return the same order with HTTP 200. The first placement returns 201. Return 404 for confirmations or orders outside the user's account.
- An order snapshot contains the purchased lines. Use UTC ISO timestamps. Read the status timeline through `PLACED`, `ACCEPTED`, `PREPARING`, `OUT_FOR_DELIVERY`, and `DELIVERED` with the simulator clock. Allow cancellation before preparation. A retry of a successful cancellation returns the same cancelled order.

## Genie rules

- Use `action: message` with `text`. Omit `confirmation_id` on a message. Use `confirm`, `confirm_high`, or `cancel_preview` with the chat and confirmation IDs. Omit `text` on these actions. Omit `chat_id` only to start a chat. Use a new `turn_id` for each user action. Send the same ID and body after a network failure.
- Scope chat state and response replay to the user and turn ID. Reject a reused ID with a changed body. Persist the last response and pending confirmation. Use a short turn lease so two turns cannot modify one chat at the same time. A lease expiry clears pending approval. If a request fails after a mutation, reload the cart and show a fresh preview before a new confirmation.
- Send `kind: high_value` and the same preview after the first confirmation for a high total. Require `confirm_high` or a second clear reply in a later turn. Cancel or an unrelated turn clears pending approval. If there is no active preview, a request to confirm results in a question or refusal.
- Use `mode: live` when a model call succeeds. A deterministic continuation uses the mode of its current workflow. Use `degraded` after provider failure and `fixture` for an explicit fixture run. Use empty traces and zero token counts if there are no calls. Tool traces contain only a tool name and an outcome.
- Direct chat requests to cancel an order to the order screen. External MCP clients can use `cancel_order` after they ask the user.

## Fixture scenarios

| Scenario | Starting point | Expected result |
|---|---|---|
| Dosa order | Use the saved profile and the `Search`, `CartEdit`, and `Place` examples. | One item costs INR 343. Preview precedes receipt. |
| High total | Set the profile budget to INR 3000. Set quantity to 7 for D0001. | The preview total is INR 2401. A chat user confirms twice. An MCP request without acknowledgment fails. |
| Allergy | Use the fixture profile. Try item D0010 from the full seed. | The service returns `ALLERGEN_BLOCKED`. No cart change occurs. |
| Stale preview | Create a preview. Remove the dish. Send the prior confirmation ID. | The service returns `STALE_CART`. No order exists for that confirmation. |
| Isolation | Use the fixture order ID with a different account. | The service returns `NOT_FOUND`. |

## Internal interfaces

Generate shared TypeScript payload types from `schemas.json` during implementation. Derive runtime schemas from the same file. Inlined MCP schemas must preserve every bound, required field, and enum.

| Export | Owner | Input | Output |
|---|---|---|---|
| `createBackend(config)` | D2 | Database URL, limits, clock, permitted origin | API router, readiness check, auth functions, commerce service, chat store |
| `authenticateBearer(token, scope)` | D2 | Token string and `commerce` or `eval` scope | Auth context or typed error |
| `commerce.execute(operationId, auth, input)` | D2 | Operation ID in `mcp.json`, auth context, matching tool input | Matching schema output or typed error |
| `chatStore.claim(auth, turn)` | D2 | Auth context and `ChatTurn` | Prior response, lease and current state, or typed conflict |
| `chatStore.finish(lease, result, pending)` | D2 | Lease, `ChatResult`, pending preview ID and stage or null | Persisted response or typed conflict |
| `chatStore.abandon(lease)` | D2 | Lease | Release lease and clear pending approval |
| `createMcp({ commerce, authenticateBearer, allowedOrigins })` | D4 | Backend ports or fakes | Express MCP router and local client factory |
| `openToolClient(auth)` | D4 | Auth context | `call(name, input)` and `close()` |
| `createGenie({ openToolClient, chatStore, model, clock })` | D3 | Real or fake dependencies | `runTurn(auth, turn)` |
| `runTurn(auth, turn)` | D3 | Auth context and `ChatTurn` | `ChatResult` or typed error |
| `createApp(config)` | D5 | Validated environment and component factories | Express app with all routes and static assets |

Auth context has `user_id`, `scope` (`browser`, `commerce`, or `eval`), and `request_id`. The chat state has `chat_id`, the last user-visible result, and a nullable pending approval. Pending approval has `confirmation_id` and stage `first` or `high`. Lease duration is 25 seconds. Use an injectable clock for expiry and status tests. Use UUIDs and server-generated request IDs.

## MCP transport

Use Streamable HTTP on `/mcp`. Accept an authenticated POST with `Accept: application/json, text/event-stream`. Use one stateless SDK transport per request. Implement initialization, notification acceptance, tool listing, and tool calls. Return 405 for GET with no SSE support. Use the version rules in the SDK. Reject an unapproved Origin with 403. Permit omitted Origin from non-browser clients. Support explicit bearer configuration and document client compatibility. [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

Register the eight names in `mcp.json`. Send `structuredContent` and a JSON text copy on success. Use `isError: true` with the error body in text for a business error. Use protocol errors for malformed JSON-RPC or unknown methods. Authenticate before dispatch. Each tool uses its HTTP operation ID internally and returns the same domain object.

The standalone `place_order` tool assumes that the client obtains user approval. In Genie, only server code calls it after the confirmation check. The same limits and confirmation storage apply to both paths.

## Changes

D5 owns these files. Report a conflict with the private brief before implementation. Obtain review from each affected owner before a change. Update the version, examples, tests, and plans in the same change.
