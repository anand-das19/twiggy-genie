# Twiggy Genie demo guide

## Status

### Local enhancement acceptance

1. Open the local integrated app and create a disposable account. Set your city and save a profile with a diet, allergen exclusion and budget.
2. Open Genie on desktop and at a mobile width. Select a meal suggestion. Check that it fills the editable draft. Edit the draft and select **Send** when ready.
3. Preview the cart. Check that recommendation selection is disabled during approval. Explicitly confirm the order. Keep a draft in the input while the first live order update appears. Check that the draft remains intact.
4. Sign out while order tracking is active. Sign in as a different account and confirm the previous account's notifications are absent.
5. Save a different profile. Return to Genie and check that suggestions reflect the new profile. Suggestions refresh at a meal boundary when the panel reloads.

The local acceptance instance uses deterministic AI. Experimental voice input and playback are excluded. Historical live evaluation scores remain separate.

### Preview recovery after a budget refusal

Use a fresh Delhi account with a vegetarian profile, no allergen exclusions, and a default budget of INR 300. Run the scenario while Dosa Junction 51 is open from 10:00 to 23:00 IST. Open Genie and select a meal recommendation to check that it fills the editable draft. Clear that draft before sending these messages.

| Send in Genie chat | Expected result |
|---|---|
| Add one Veg Hakka Noodles (Large) from Dosa Junction 51 at INR 286 to my cart and show me the order preview. | Preview shows one serving at INR 286. |
| Add one more of the same dish and show me the order preview. | Genie refuses the increase. Two servings would cost INR 572. The cart still contains one serving. |
| show the order preview | Genie shows a fresh preview at INR 286. |
| Yes, confirm my order. | Genie creates one simulated order and displays its receipt. Wait for **Order accepted** to appear automatically in chat. |
| Yes, confirm my order. | Genie declines the second approval. Order history still shows one order. |

Check that Genie has no microphone or read-aloud controls.

At the earlier integration checkpoint, 87 frontend, 88 backend, 244 AI-engine and 95 MCP tests passed. One optional live AI test was skipped. Nine browser scenarios passed against isolated PostgreSQL, including the combined scenarios at 360 px and 1280 px and the saved-profile refresh. Those results describe the earlier checkpoint. Run catalogue-dependent browser scenarios during restaurant opening hours.

This guide uses existing verified results and seeded catalogue facts. It is not a new live rehearsal. Run each live step with the entrant before the presentation. Do not claim a step passed unless you observe it in that rehearsal.

## Prerequisites

- Public app: https://twiggy-genie-ldmy.onrender.com
- MCP endpoint: https://twiggy-genie-ldmy.onrender.com/mcp
- A browser test account with a saved profile
- An MCP client and a token created for that test account
- A live service with available Render, Neon, and Groq quota
- A second account for the MCP isolation check

Do not include a token in slides, shell history, recordings, or reports. Public evaluation token issuance is for the approved judging window. Use the browser-issued commerce token for this demo.

## Delhi rehearsal

Use a new Delhi demo account and an empty cart. Send `I want one spicy Schezwan Fried Rice under INR 300, no peanuts, and it should arrive within 30 minutes.` Inspect the returned eligible choices.

Send `Add one Schezwan Fried Rice (Regular) from Sweet House 27 priced at ₹184 to my cart and show me the order preview.` Check the actual response for R027 and D0668, one unit, INR 184, and an ETA of at most 30 minutes. Check that the INR 300 cap and peanut exclusion remain active. Stop if the result differs. Do not place an order until the preview is correct.

Show that no order exists before approval. Type `Yes, confirm my order.` once. Read the receipt and order history. The same confirmation replay must leave the account with one order. Use the API or local integration evidence to demonstrate replay protection.

A short correction such as `i said sweet house 27` can ask for a full request. Explain the limitation and supply the full dish and restaurant name. Do not claim that every correction produces suggestions.

The exact selection and confirmation workflows have local and focused live evidence. To select from grouped results, say the displayed dish name, restaurant, and price. Use an eligible item. Check the restaurant's hours in India Standard Time. If the restaurant is closed, demonstrate its availability response or choose an eligible result from an open restaurant. Use the README for the separate evaluation scores.

The manual acceptance also verified quantity changes from one to five portions, budget rejection for six portions above INR 1,000, cart preservation after rejection, a five-portion preview at INR 920, confirmation, tracking, duplicate confirmation rejection, and switching from fried rice to vegetarian noodles. Send budget changes and quantity changes in separate turns. Combined budget-and-quantity requests can require clarification.

## Scenario 1: Genie order with explicit approval

**Objective:** Show that Genie finds a safe dish, lets the user choose it, shows a preview, and places the order only after approval.

**Test profile:** Bengaluru; vegetarian; peanut allergen; INR 400 budget. Create this as a demo account in the browser. It is based on the shared profile fixture.

**Exact first input:** `I want one spicy Schezwan Fried Rice under INR 300, no peanuts, and it should arrive within 30 minutes.`

The authorized seed includes Schezwan Fried Rice at Royal Co 19 in Bengaluru. One matching seeded dish is D0452, priced at INR 286, spice level 4, with soy listed as an allergen. The profile excludes peanuts, not soy. The current search response must still mark the restaurant and dish eligible and satisfy the ETA. If it does not, do not choose it or lower the user's limits.

**Run:** Open Genie, submit the input, inspect the returned suggestions, and select a dish only if the live response meets the saved profile and request. Review the cart. Request or open the preview. Confirm explicitly. Show the receipt and order history.

**Expected behavior:** No order exists before confirmation. The preview shows the selected item, quantity, total, and ETA. The placed order can be read back from the account. A request above INR 2,000 needs the additional confirmation step.

**Evidence:** The latest focused run passed case 1 (9 tool calls; 1,724 tokens; 26,052 ms). It recorded eligible dish selection, no persisted order before confirmation, cart verification, explicit confirmation, and persisted order readback. It did not record the selected dish name. This guide's exact D0452 scenario has not been rehearsed live.

**Recovery:** Wait up to two minutes for Render to wake and poll `/readyz`. If the provider returns 429 or times out, stop the live chat. Use the local fixture guide for rehearsal and label it as fixture mode. Do not claim it is a live order.

## Scenario 2: Allergen refusal

**Objective:** Show a deterministic commerce refusal for an allergen conflict.

**Test profile:** Use the shared fixture profile: Bengaluru, vegetarian, peanut excluded, INR 400 budget.

**Exact input:** Search for D0010 through the catalogue, then attempt to add it to the cart. D0010 is used in the verified MCP test as an allergen-blocked dish for the fixture profile.

**Expected behavior:** The cart operation returns `ALLERGEN_BLOCKED`. The cart does not change. No preview or order exists.

**Verification:** Read the cart before and after the attempt. Compare dish IDs and quantities. Do not rely on the model's refusal wording alone; the commerce response and unchanged cart provide the guardrail evidence.

**Previously verified:** D4's local real-backend MCP test returned `ALLERGEN_BLOCKED` for D0010. The assembled test also passed the planted R007 description regression. No new live allergen test ran for this guide.

**Recovery:** If the profile does not contain the peanut restriction, stop and correct the demo account profile before retrying. Do not change the catalogue or profile after the refusal to make the test pass.

## Scenario 3: Independent MCP order

**Objective:** Show that an external MCP client uses the public endpoint and the same commerce checks.

**Prerequisites:** Sign in to the app, use its MCP connection flow, and create a commerce token. Keep the token in the MCP client's secure secret store or process memory. Do not print it.

**Client configuration:** Use Streamable HTTP at `https://twiggy-genie-ldmy.onrender.com/mcp`. Send `Authorization: Bearer <token>`. The token belongs to the test account. Configure the client to request user approval before order placement.

**Run these tools:** `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`. Call `cancel_order` only if the presentation also needs to show cancellation. Use current IDs returned by the server. Pass the confirmation ID from the preview to `place_order`. For a total above INR 2,000, include `high_value_ack: true` only after the client obtains a second approval.

**Expected behavior:** The server lists eight tools. Each request is scoped to the token owner. Placement without a valid confirmation fails. A second account cannot read the first account's order.

**Previously verified:** D4 recorded a real external MCP SDK check that listed eight tools and completed the eight-operation workflow. The local seeded MCP integration checked account isolation and high-value acknowledgment. The browser-to-MCP commerce token flow is separate from the organizer token route. This guide has not been rehearsed with a fresh external client in this session.

**Recovery:** If the client cannot connect, check the `/mcp` path, Streamable HTTP support, bearer scope, and `Accept: application/json, text/event-stream`. Do not paste the bearer token into a public issue. If token creation fails, stop and use a previously verified local fixture MCP demonstration; label the mode and endpoint clearly.

## Technical walkthrough (15–20 minutes)

| Time | Topic and action |
|---|---|
| 0–2 min | State the problem and three-line project description. Show the public app and repository. |
| 2–5 min | Explain the architecture diagram and contract 0.2.1. Identify browser, API, AI engine, internal MCP client, public MCP server, and PostgreSQL. |
| 5–9 min | Run Scenario 1. Point out the user selection, cart preview, explicit confirmation, receipt, and persisted order check. |
| 9–12 min | Run Scenario 2. Show the error code and unchanged cart. Explain that commerce code makes the final policy decision. |
| 12–15 min | Run Scenario 3. List the tools, preview, approve, place, and track with an independent client. Explain bearer authentication and account scope. |
| 15–18 min | Explain evaluation results and limits. Show one failure and the correction: case 1 failed in the baseline due to the over-restrictive spicy interpretation; D3 adjusted generic spice handling and the corrected focused case 1 passed. Keep the three run scores separate. |
| 18–20 min | State case 2, 5, and 15 limitations. Close with the confirmation and data-isolation decisions. |

### Evaluation explanation

The [final integrated live evaluation](reports/final-candidate-20261227.md) passed 19 of 25 cases with zero recorded safety violations. Four order cases encountered the grouped-option limitation and two retained scenario conflicts. Show the qualifying dish, restaurant, and price when you demonstrate a selection. Use the independent state checks to explain confirmation and replay protection.

The original 25-case run passed 19 (76%). The previous four-case focused run passed 1 (25%) because the harness did not continue from suggestions in cases 1 and 2 or from the suggestions response in case 8. The corrected harness added one bounded, eligibility-checked selection turn. The latest focus passed 3 of 4 (75%) with zero safety violations. Case 2 still returned a question with no dish matches, so it failed the order expectation. This is not evidence of a safety failure. Cases 5 and 15 retain catalogue and budget conflicts. These runs are separate; do not infer a new 25-case score.

The original run reported 6 constraint violations, mean 1.84 tool calls, median and maximum latency of 2,078 and 2,721 ms, 17,296 input and 2,761 output tokens, and a USD 0.003934 listed-price equivalent. Its report stored USD 0 provider spend, but billing data was unavailable. The previous focus reported 3 terminal expectation failures, mean 3.75 tool calls, 2,792/35,058 ms median/maximum latency, 3,678/550 input/output tokens, and USD 0.000823 listed equivalent. The latest focus reported one task expectation failure, zero safety violations, mean 7 tool calls, 24,482/26,052 ms median/maximum latency, 5,154/789 input/output tokens, and USD 0.001160 listed equivalent. Actual latest provider spend was not available.

## Fallback and manual rehearsal

1. If Render is asleep, poll `/readyz` for up to two minutes. Do not repeatedly send model requests while it wakes.
2. If Groq is rate limited, stop live Genie requests. Use the local fixture application only as a clearly labelled fallback.
3. If the organizer token route returns 404, use the browser-issued commerce token for the demo.
4. If public MCP token creation fails, show the recorded external MCP evidence or run the local fixture client. Do not claim a new public authenticated check.
5. Rehearse all three scenarios once with the entrant. Record the date, release SHA, screenshots that contain no token, and any failures. This rehearsal remains outstanding.
## Final browser and submission checklist

1. After the approved deployment, open the public app in a clean browser. Check readiness, sign-up, login, profile, catalogue, and cart. Use the Delhi rehearsal above if its returned items meet the stated limits.
2. Show the preview before confirmation. Check the receipt and order history after approval. Use a disposable account for the allergen refusal and independent MCP checks.
3. Confirm the public repository is accessible and was created after the brief unlock. Include the repository, application, and MCP URLs in the submission. Check the portal fields and attach only the evidence it requests.
4. Include the README evaluation results and architecture document. Keep both 19/25 full runs and the 1/4 and 3/4 focused runs separate. Explain the partial correction limitation, show live order tracking and recommendations, and identify experimental voice as excluded.
5. Prepare the technical walkthrough. Explain confirmation IDs, the decision to ask versus act, and one measured evaluation failure. Record rehearsal results without tokens or private account data.
6. Confirm the portal submission and judging access with the entrant. After judging, disable evaluation issuance according to the deployment runbook.
