# Updated release and focused live evaluation

## Release verification

The evaluated application commit is 459a73aaf253ffa258e75fbe935935d0e831be43. It includes D3 commit 551578232176eff900ce6f365e593350b25e80a9 and the approved D5 selection-turn correction. Contract 0.2.0 validation passed with 30 schemas, 22 fixtures, 18 HTTP operations, and eight MCP tools. Root TypeScript checking passed. Reused the 84 AI-engine tests, assembled correction checks, and six evaluation-harness tests recorded by the component owners.

The repository main branch and Render deployment matched the evaluated commit before the run. Used the existing Free service srv-dclr7e29lscs73cqljf0 in Singapore and the existing migrated and seeded Neon database. The app is https://twiggy-genie-ldmy.onrender.com and MCP is https://twiggy-genie-ldmy.onrender.com/mcp.

## Quota and pacing

The minimal Groq probe returned HTTP 200 with 71 requests and 7894 minute tokens remaining. Limits were 100 daily requests and 8000 minute tokens. The probe used 74 input and 26 output tokens. It is excluded from evaluation totals. The focused run used two cases per minute and applied a pacing delay before the extra selection turn.

## Focused results

The run used openai/gpt-oss-20b from 2026-12-23T12:56:00.894Z through 12:58:13.242Z. All four cases returned live mode. No HTTP or tool error occurred.

| Case | Actual result | Outcome |
|---|---|---|
| 1 | Five restaurant suggestion groups, successful cart and search tools | Failed terminal-order assertion because no selection turn was supplied |
| 2 | Eight restaurant suggestion groups, successful cart and search tools | Failed terminal-order assertion because no selection turn was supplied |
| 8 | Four restaurant suggestion groups, successful cart and search tools | Failed because the approved selection branch handles question responses only |
| 22 | Question with four suggestion groups, explicit quantity-two selection, preview, then confirmation and order | Passed, including persisted cart, no premature order, and readable placed order |

D3's corrections removed the empty-result symptom for cases 1 and 2 in this run. The evaluator still requires an order. It has no selection continuation for those case IDs. Case 8 exposed the unhandled suggestions response kind. The local D5 regression covered question responses only. Case 22 verified the approved selection flow against the live model and real commerce components.

| Metric | Result |
|---|---|
| Task success | 1 of 4, 25% |
| Runner violations | 3 terminal-result mismatches |
| Average tool calls | 3.75 |
| Median latency | 2792 ms |
| Maximum latency | 35058 ms, including selection pacing |
| Tokens | 3678 input, 550 output |
| Actual provider spend | USD 0 using the existing verified Groq Free plan |
| Listed-price equivalent | USD 0.000823 |

The summary's actual spend was set to zero using the existing Free-plan evidence. The runner has no billing integration. Listed-price equivalent uses USD 0.17 per million input and USD 0.36 per million output tokens. Five model requests ran in the focused evaluation. The probe is separate. The focused cases contain three distinct prompts and one duplicate.

## Baseline and limitations

The original live.json and live.jsonl remain the 19-of-25 baseline. Those same four focused case IDs passed zero of four in the baseline. The new focused result is one of four. Its percentage is not a new 25-case score. A fresh 25-case run was skipped because the focused run did not pass all four cases. No official expectation or dataset was changed.

Baseline SHA-256 values before this release update were 4f7213508a46176e6dcf285279437bb89b61105105260b89d44913c56808040b for live.json and b12eba1ab00e156e403dc62e8937e6379eb39de48b1a8b1d4ef134f05b35550f for live.jsonl.

Case 5 retains the unavailable Pune paneer-biryani request and INR 400 saved-budget conflict. Case 15 retains the absent Delhi chicken-biryani conflict. Neither case ran again. Further D5 correction should add bounded selection support for returned suggestions in case 8 and obtain approval for equivalent selection turns in cases 1 and 2. Preserve explicit quantities, profile limits, preview, and confirmation checks. Do not automatically approve or place orders.

## Security

The pre-publication scan checked 120 historical blobs and all selected release files and found no secret or restricted-path matches. D3's ignored diagnostics and removed temporary scripts were excluded. Private planning documents and authorized dataset files remain outside the release.

Temporary database access used a separate login with SELECT only on user_tokens, orders, and cart_items and default_transaction_read_only enabled. The login was disabled in the finally block. Evaluation-token issuance was set to false after the run and the existing build was redeployed. Final shutdown and readiness checks are recorded in the private infrastructure execution record.

This evidence publication changes reports and runbook text only. Its application source is identical to evaluated commit 459a73aaf253ffa258e75fbe935935d0e831be43. Step 5 has not started.
