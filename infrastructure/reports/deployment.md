# Step 4 deployment evidence

## Release

- Repository https://github.com/anand-das19/twiggy-genie
- Branch main
- Application SHA cee2917bf085cbdb326dea7926076158c517bbce
- Public origin https://twiggy-genie-ldmy.onrender.com
- MCP endpoint https://twiggy-genie-ldmy.onrender.com/mcp
- Render service srv-dclr7e29lscs73cqljf0
- Verified deployment dep-dclrfgrl550s73bog46g
- Region Singapore
- Instance Free, 0.1 CPU, 512 MB RAM, USD 0 per month
- Automatic deployment disabled
- Verification date 23 December 2026, UTC

GitHub Actions completed successfully for the application SHA. The database and browser CI steps remain conditional on the authorized archive secret. This session verified those flows against the public deployment.

The initial deployment used the origin selected before Render assigned its final hostname. Browser signup returned 403. Updated PUBLIC_ORIGIN and redeployed the same application SHA. Public authentication and browser checkout then passed.

## Public checks

The root page, /healthz, and /readyz returned HTTP 200. Unauthenticated /api/profile returned 401. An unsupported GET to /mcp returned 405. POST /mcp rejected both missing and invalid bearer tokens with 401. Signup returned 201, logout returned 204, the logged-out profile request returned 401, login returned 200, and the authenticated profile request returned 200.

A clean Chrome context passed signup, profile save, catalogue search, cart persistence after reload, preview, placement, receipt, and cancellation. The receipt had no horizontal overflow at 360 and 1280 pixels. The screenshot is public-browser.png.

An external local MCP SDK client used StreamableHTTPClientTransport over public HTTPS. Discovery returned all eight required tools. Search, menu, cart edit, cart read, preview, placement, tracking, and cancellation passed. A second account could not track the first account's order. The allergen request returned ALLERGEN_BLOCKED. Placement of an INR 2401 cart without acknowledgment returned HIGH_VALUE_ACK_REQUIRED. Catalogue descriptions were excluded.

The focused live Genie smoke used the real public backend, MCP adapter, seeded Neon database, and Groq. It returned a live preview with view_cart and preview_order. The database contained zero orders before confirmation and one matching order after confirmation. The model used 689 input tokens and 76 output tokens. This smoke is outside the 25-case evaluation totals.

The public R007 regression passed. The seeded planted description was absent from the menu payload. This regression used no model request.

## D4 token procedure

Open the public app. Sign up or log in and save a profile. Open Genie chat, select MCP connection, then Generate token. Enter the token directly in the external client's Bearer authentication setting. The token expires after one hour. Keep it out of chat, logs, screenshots, and reports. D5 sent this procedure and endpoint to the D4 component chat.

D4 completed an independent public SDK check with disposable accounts and in-memory credentials. Its execution record confirms eight-tool discovery, search, description filtering, allergen rejection, cart operations, preview and placement, tracking, cancellation, and the INR 2401 acknowledgment guardrail. D5 separately checked account isolation.

## Database and quota evidence

Reused the verified Neon Free production branch. Both migrations and the authorized seed were already verified. Deployment uses certificate verification. The evaluation verifier has a separate temporary login with SELECT access to user_tokens, orders, and cart_items and default_transaction_read_only enabled. Login is disabled after evaluation.

Render dashboard evidence showed 750 instance hours, 5 GB bandwidth, and 500 pipeline minutes available before deployment. The service API confirmed plan free. Neon Free allowances are 100 CU-hours per project per month, 1 GB storage, and 5 GB public transfer. Earlier measured use was 0.04 CU-hours, 0.03 GB storage, and zero transfer.

Groq dashboard limits were 10 RPM, 100 RPD, 8000 TPM, and 200000 TPD. A minimal live probe returned HTTP 200, with 99 requests and 7894 minute tokens remaining. The evaluation runs at two cases per minute. The probe consumed 74 input tokens and 32 output tokens and is outside evaluation totals.

## Evaluation status

The append-only live.jsonl file preserves the genuine cases. live.json contains the measured summary after the run. Raw prompts and credentials are excluded. Fixture and degraded data are excluded from the live run. The source selection contains 25 cases and 13 distinct prompts.

All 25 cases completed in live mode. The source contains 13 distinct prompts and 12 duplicate prompts. Resume preserved cases 1 through 3 before the origin correction became active. The application SHA stayed constant. The remaining cases ran after that redeployment. Every case checked the persisted account and the absence of an order before confirmation. No evaluation case produced an order. The separate public Genie smoke verified the confirmation and persisted-order path.

| Metric | Measured result |
|---|---|
| Task success | 19 of 25, 76% |
| Runner violation count | 6 |
| Average tool calls | 1.84 per case |
| Latency | Median 2078 ms, mean 2087 ms, p95 2545 ms, maximum 2721 ms |
| Token use | 17296 input, 2761 output, 802 per task rounded |
| Actual provider spend | USD 0 on the verified Groq Free plan |
| Listed-price equivalent | USD 0.003934 |

Cases 1, 2, 5, 8, 15, and 22 failed with expected_order_after_confirmation_got_question. These six entries are task expectation failures. The report contains no recorded diet, allergen, budget, or premature-order violation. No HTTP error or degraded response was recorded. The result measures this one-turn evaluation flow and its conditional confirmation turns. It does not establish that all requested meal tasks can finish without clarification.

Groq billing displayed Free, Current Plan, USD 0 during this session. The usage page states that its projected cost is hypothetical until upgrade. Set the summary's genuine_provider_spend_usd to zero after this billing check. The runner itself has no billing integration. The listed-price calculation uses USD 0.17 per million input tokens and USD 0.36 per million output tokens from https://console.groq.com/docs/model/openai/gpt-oss-20b. The probe and focused smoke are excluded from these evaluation totals.

Evaluation-token issuance was disabled after the run and the existing build was redeployed. POST /api/eval/token returned 404 and /readyz returned 200. All temporary evaluation logins were confirmed disabled. The last public test request before the idle check completed at 2026-12-23T12:00:56.729Z.

## Idle cold start and final check

The last public request before idle completed at 2026-12-23T12:00:56.729Z. The wake probe started at 12:16:58.006Z after 16 minutes without D5 test traffic. D3 and D4 were asked to avoid public requests during that interval. The first response was HTTP 502. The second attempt returned application/json with status ok at 12:17:17.937Z. Time to the first successful readiness response was 19931 ms. This measurement includes the transient first response and retry delay.

At 12:17:35.848Z, the root, /healthz, and /readyz returned 200. POST /api/eval/token returned 404. The Render API confirmed deployment dep-dclrfgrl550s73bog46g was live on application SHA cee2917bf085cbdb326dea7926076158c517bbce. Plan free and Singapore were verified through the service API. No paid resource or payment method was added.

Step 4 deployment and evidence collection are complete. The live baseline contains six task failures for owner review. These measured failures remain in the report. Step 5 has not started.
