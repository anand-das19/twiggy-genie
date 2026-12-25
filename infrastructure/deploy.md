# Free deployment runbook

## Release gate

The previous focused live evaluation used application release 459a73aaf253ffa258e75fbe935935d0e831be43. The contract 0.2.1 submission release is on main at https://github.com/anand-das19/twiggy-genie. Render service srv-dclr7e29lscs73cqljf0 serves https://twiggy-genie-ldmy.onrender.com and https://twiggy-genie-ldmy.onrender.com/mcp. Automatic deployment is off. See reports/release-focused.md for the updated evaluation and reports/deployment.md for historical baseline deployment evidence. A later evidence-only commit can contain these reports with unchanged application source.

Confirm the D1 and D3 handoffs. Check that the public GitHub branch contains their verified changes, D2 and D4, the D5 assembly, and the root lockfile. Record the exact release SHA. Use the repository created after the Round 2 brief unlock. Keep the private brief, dataset archive, and credentials outside the repository.

## Account checks

| Provider | Published Free limits | Account evidence to record |
|---|---|---|
| Render | 750 Free instance hours per workspace per calendar month | Workspace plan and remaining instance hours, outbound bandwidth, and build minutes. [Render limits](https://render.com/docs/free) |
| Neon | 100 compute-unit hours and 5 GB public transfer per project per month. 1 GB storage per project. | Project and branch, organization plan, and remaining compute, transfer, and storage. [Neon limits](https://neon.com/docs/introduction/plans) |
| Groq | GPT-OSS 20B lists 10 requests per minute, 100 requests per day, 8,000 tokens per minute, and 200,000 tokens per day. | Organization plan and applicable model limits. Coordinate the daily request and token reserve with D3. [Groq limits](https://console.groq.com/docs/rate-limits) |

## Publication account evidence

The entrant supplied dashboard screenshots dated 23 December 2026. Render shows Hobby, no payment card, zero of 750 instance hours used, zero of 5 GB bandwidth used, zero of 500 pipeline minutes used, and three of 25 service slots used. Select the Free instance when creating the web service.

Neon shows the twiggy-genie project in Singapore with one branch. Reported use is 0.04 CU-hours, 0.03 GB storage, and zero network transfer. The current published Free allowances are 100 CU-hours per project per month, 1 GB storage per project, and 5 GB public transfer per project. The later dashboard check confirmed Free and the default production branch, br-fragrant-union-bi00iq20, in project muddy-sea-63495978. The database migrations and authorized seed passed in the prior session.

Groq shows openai/gpt-oss-20b limits of 10 RPM, 100 RPD, 8,000 TPM, and 200,000 TPD. No custom project limit is configured. Check current daily use before evaluation. These screenshots show limits and historical use at capture time.

The approved public repository is https://github.com/anand-das19/twiggy-genie on main. The GitHub API confirms creation on 23 December 2026 at 11:00:27 UTC. The private execution record confirms brief access on 22 December. Record the release SHA after publication.

## Release candidate publication and recovery

Keep automatic deployment off. Review the D2 and D3 source and test paths and the three release documents. Exclude private planning records, local diagnostics, environment files, and the dataset archive. Obtain owner approval before committing or publishing.

1. Commit the approved D2 paths, then the D3 paths, then the three D5 documents. Push the reviewed series once. Verify the remote main SHA and record it.
2. Confirm the production Neon branch and available recovery point. Keep the current app live. Set the migration shell to the approved TLS database connection. Run `npm run db:migrate` from the reviewed checkout. Verify migration 003 in the migration ledger and check the prior app readiness. Do not reseed existing production data.
3. Deploy the exact published SHA to the existing Render Free service. Keep organizer access enabled for the approved judging window. Verify health, readiness, token issuance, MCP access, and a disposable confirmation flow. Record the deployed SHA.
4. If migration fails, keep the prior release live and inspect the migration transaction. If deployment fails after migration, redeploy the prior verified SHA with migration 003 in place. The nullable column is compatible with the prior release. Verify readiness and account access. Do not drop the column or restore data without an approved recovery plan.

The prior verified release recorded in the execution record is `2eb8b75bc995fe9decaa85fdf220ba1b67cac077`. Confirm the actual current deployment SHA before any rollback.

## Neon migration

Confirm the existing Free project and target branch before writing. Use a migration credential with certificate verification. Run the commands from the repository root with the authorized local ZIP. Set `DATABASE_URL` in the migration shell to the intended Neon target and check the target before you run the commands.

```sh
npm run db:migrate
npm run db:seed
```

Record the applied migration names, 120 restaurants, 3,000 dishes, and zero missing restaurant references. Configure the app with its runtime database credential. Use a separate read-only database credential for evaluation.

## Render

Create one Node web service from the verified public GitHub repository. Select the Free instance. Set the root directory to the repository root that contains `package.json`. Use the intended release branch. Choose a region near Neon.

| Setting | Value |
|---|---|
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm start` |
| Health check | `/readyz` |
| Node version | `24.18.0` |
| `NODE_ENV` | `production` |
| `PUBLIC_ORIGIN` | `https://twiggy-genie-ldmy.onrender.com` |
| `DATABASE_URL` | Neon runtime connection string with certificate verification |
| `AI_MODE` | `live` |
| `GROQ_MODEL` | `openai/gpt-oss-20b` |
| `GROQ_API_KEY` | Approved Groq secret |
| `AI_RPM`, `AI_DAILY_LIMIT`, `AI_EVAL_RESERVE` | At most `3`, `85`, and `45`. Reduce values to fit the confirmed account limits. |
| `EVAL_ENABLED` | `false` outside an approved judging window. `true` during the owner-approved judging window. |

Use the port assigned by Render. Keep the evaluation database URL in the runner process. Keep the ZIP on the local machine.

Changing an environment variable through the API requires deployment before the running process uses it. After Render assigns a suffixed hostname, set PUBLIC_ORIGIN to that assigned origin and deploy before browser verification. The verified service uses Singapore and the Free instance. No disk or paid pre-deploy command is configured. Database setup ran from the local authorized archive.

## Verification

Measure time to the first successful `/readyz` response after idle. Record the date, public origin, MCP URL, and release SHA. Complete a checkout from a clean browser.

Give D4 the public origin and `<origin>/mcp`. In the web app, sign up with a test account, save a profile, open Genie chat, and use MCP connection to generate a bearer token. Enter the token in a real external MCP client. Verify discovery, preview, placement, tracking, and isolation. Record the client, tool results, and status without recording the token.

After D3 confirms the available quota, set the runner's `EVAL_BASE_URL` and `EVAL_DATABASE_URL` for the approved evaluation target. Run at least 25 live cases. Keep the same report path when resuming. Record the deployed SHA with `GITHUB_SHA`.

```sh
npm run eval -- --ids 1-25 --mode live --out infrastructure/reports/live.json
npm run eval -- --ids 1-25 --mode live --out infrastructure/reports/live.json --resume
```

Check mode and persisted outcomes before reporting the results. Record success rate, constraint violations, average tool calls, latency, and token use and cost. Use billing evidence for actual provider spend. Keep fixture and degraded results separate. Disable evaluation token issue after the approved window.

## Organizer access on contract 0.2.1

Deploy the reviewed release with `EVAL_ENABLED=false`. Verify readiness and confirm that a token request returns HTTP 404. For the approved judging window, set `EVAL_ENABLED=true` and apply the change on the same Render service. Remove the obsolete issuance key when the new release is active. Keep the runner database URL outside Render.

Send a flat profile without an issuance header. Verify HTTP 201 and pass the returned token to an independent MCP client. Check discovery, profile ownership, preview, placement after confirmation, and order readback on a disposable account. Record results without recording the bearer token. At the end of judging, set `EVAL_ENABLED=false` on Render and apply the change to the current release. Verify readiness and HTTP 404 for a valid flat profile. Allow issued tokens to expire within 30 minutes or revoke them through the approved database procedure. The public issuance limit is shared per process and resets on restart.

## Rollback

Use Render to redeploy the last verified release SHA if one exists. Check database compatibility before rollback. Verify `/readyz`, the browser, and the MCP endpoint again. Record the cause and the restored release SHA.
