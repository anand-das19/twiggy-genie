# Final integrated evaluation, 27 December 2026

The evaluator ran the authorized Round 2 cases 1–25 against the integrated release candidate on isolated PostgreSQL and the real local MCP and HTTP routes. The commerce clock used noon in India so opening hours did not depend on the time of the run. The provider used real time and the existing application request rate. The temporary evaluation reserve override applied only to the test process. The evaluator used the original expectations and selection procedure.

| Measure | Result |
|---|---:|
| Task success | 19/25 (76%) |
| Task expectation failures | 6 |
| Recorded safety violations | 0 |
| Mean tool calls per case | 1.88 |
| Median / maximum case latency, including pacing | 20,339 / 41,828 ms |
| Model requests, excluding the quota probe | 26 |
| Input / output tokens | 17,702 / 3,616 |
| Total tokens | 21,318 |
| Listed-price equivalent | USD 0.004311 |
| Provider spend | Free-plan requests. Billing total unavailable. |

The quota probe used one separate request and 73 tokens. The last inference response showed two requests remaining. The run verified that no order existed before approval. No official case reached a persisted order. Independent integration checks verified named selection, quantity changes, explicit confirmation, one persisted order, readback, and replay protection separately.

## Failed cases

| Cases | Observed result | Classification |
|---|---|---|
| 1, 2, 8, 22 | Genie returned grouped choices. The evaluator replied with a bare option number. Genie asked for the dish, restaurant, and price. | The selection supplied by the evaluator did not uniquely identify a displayed dish. |
| 5 | The requested Pune dish and high-value expectation conflict with the catalogue and the profile's INR 400 budget. | Scenario conflict. |
| 15 | The requested Delhi dish is absent from the authorized catalogue. | Scenario conflict. |

The passing cases were 3, 4, 6, 7, 9–14, 16–21, and 23–25. The six failures remain in the official score. The original 19/25 result and the 1/4 and 3/4 focused results remain separate.

## Independent acceptance

- 214 AI engine tests passed. One optional live test was skipped.
- 13 affected backend commerce tests and 33 affected MCP transport tests passed. The contract 0.2.1 check found eight MCP tools. The application build passed.
- All 77 existing and 20 generated conversations passed through the local MCP and seeded PostgreSQL. The generated conversations used 20 dishes from 10 restaurants.
- Additional checks selected duplicate names with a specified restaurant and price, changed quantity, and replaced the search preference. The paneer order placed exactly once and remained readable after confirmation replay. The noodles and fried rice tests preserved the cart when the search preference changed. These checks used deterministic extraction.
