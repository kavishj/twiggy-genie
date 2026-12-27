# Twiggy Genie

Twiggy Genie is a simulated food ordering app for six Indian cities. Its web chat and external MCP clients use the same tools against a commerce service seeded with 120 restaurants and 3,000 dishes.

After sign-in, the chat welcome screen suggests dishes for the current meal in India time. Suggestions come from the catalogue and respect the delivery profile and remaining cart budget. Select a dish to browse it in Genie.

## Live demo login

Open the [Railway demo](https://twiggy-genie-production-d570b926.up.railway.app) and choose **Sign in**. Use the email and password below.

| Email | Password |
| --- | --- |
| `reviewer@twiggy-demo.example` | `TwiggyDemo-Review-2026!` |

This public account is shared across reviewers. Its cart, profile, and simulated orders can change as other reviewers try the app. Create your own test account for an empty cart and a separate order history. Use a fictional delivery address.

## Run locally

Requires Node.js 24 or newer.

```sh
npm ci
npm start
```

Open [Genie](http://127.0.0.1:3000), create an account and enter your delivery preferences. Try “Something spicy and vegetarian under ₹300 in 30 minutes, no peanuts.” The cart shows the selected dish and the chat asks for approval. Tracking updates automatically after you place a simulated order.

SQLite stores accounts, sessions, carts, previews and orders in `.local/twiggy.sqlite`. Set `TWIGGY_DB` to change the path. Add coordinates in the profile when known. Without coordinates, delivery estimates use the selected city's centre.

## Sign in with Google

Google sign-in is optional. Set `GOOGLE_CLIENT_ID` to a Google OAuth **Web application** client ID and register the exact browser origin you use for Twiggy in [Google Cloud](https://console.cloud.google.com/auth/clients), including the scheme and port. Restart the app after changing the configuration. The server verifies the Google ID token and maps its stable account ID to a Twiggy user. New Google users start with a default delivery profile and can set their own preferences after sign-in. Existing email/password accounts stay separate. Both sign-in paths use Twiggy bearer sessions to authorize REST and MCP calls. [Google server verification guide](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)

## Configure model mode

Genie uses its built-in rules when all inference keys are unset. To enable Gemini, copy `.env.example` to `.env` if needed, set the following values and restart the server. The Gemini API key is separate from the Google sign-in client ID.

```dotenv
GENIE_GOOGLE_API_KEY=<your Gemini API key>
GENIE_GOOGLE_MODEL=gemini-3.5-flash-lite
```

Use an [AI Studio key](https://aistudio.google.com/apikey) and check the [provider's pricing and data terms](https://ai.google.dev/gemini-api/docs/pricing) before enabling it. Each turn can make several requests.

The model can propose a complete meal, adjust quantities, interpret new checkout conditions or ask a follow-up question. Genie checks the proposed dishes against live MCP results, finds a restaurant that can supply the entire meal within budget and saves all the lines in a single cart update. If any line cannot be fulfilled, the cart stays unchanged.

For example, set a Bengaluru profile with a ₹1,200 budget and try “Order two Idli Sambar and one Masala Dosa from Chaat Hub 1.” Then try “Checkout, I can only spend five hundred rupees.” Genie should hold the order. A preview still needs explicit approval. Above ₹2,000 the customer must also acknowledge the total and then approve a fresh preview.

Plain checkout and final approval do not need inference. A checkout request with additional conditions gets a structured model review. If the review fails or leaves a restriction unresolved, checkout stays on hold for clarification. The model can interpret indirect wording but can still miss a condition. Save important dietary restrictions and allergies in the profile for independent checks.

### Optional inference backups

Genie prefers **Gemini → OpenAI-compatible endpoint → NVIDIA NIM**. Providers without a key are skipped. The first configured provider becomes primary. To use Groq as the second choice, set all three Groq variables below. NVIDIA uses a built-in endpoint.

```dotenv
GENIE_API_BASE=https://api.groq.com/openai/v1
GENIE_API_KEY=<your Groq API key>
GENIE_MODEL=qwen/qwen3.8-27b
GENIE_NVIDIA_API_KEY=<your NVIDIA API key>
GENIE_NVIDIA_MODEL=qwen/qwen4-35b-a3b
```

Every enabled provider may receive recent conversation text, dietary constraints and relevant tool results. Check each provider's data terms, quotas and billing before enabling it for real users. Use synthetic profiles for testing.

On HTTP 429, 502, 503 or 504, Genie can continue with the next provider before streaming a reply or attempting a write. It remembers cooldowns across turns in the same process. The last provider can retry one short 429 with a `Retry-After` of up to six seconds. Authentication failures, broken streams and invalid decisions end inference. If a write might have succeeded, Genie checks saved state.

### Inspecting agent decisions

Enable tracing on the **server handling chat** with `LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY` and optionally `LANGSMITH_PROJECT=twiggy-genie`. For a remote eval these belong in Railway Variables. Local settings only control an embedded server. Use `LANGSMITH_WORKSPACE_ID` if your key needs a workspace. Keep keys out of the client and logs.

The eval prints each turn's decision path even when tracing is off. With tracing enabled, match `trace=<id>` in the case output to the corresponding **Genie turn** in LangSmith. Inspect root `outputs.decisions` for ordered steps, filter field names, match counts, recovery decisions and final result. Child spans show model and MCP activity with timing, status and available token usage and cost. A trace ID identifies a delivery attempt. Check server logs for `LangSmith trace delivery` warnings if a trace is missing.

The trace records observable actions. It excludes raw prompts, private model reasoning, customer text, tool payloads, profile values, credentials and checkout IDs. The console still prints the final reply for failed cases. Use synthetic profiles and keep logs local. Earlier runs cannot be backfilled.

Orders and delivery are simulated. Allergy checks use the supplied catalogue’s ingredient tags and names. The catalogue has limited inventory and provides no cross-contact information.

## Connect an MCP client

Use **Streamable HTTP** at `http://127.0.0.1:3000/mcp` or substitute your deployment URL. Send an `Authorization: Bearer <token>` header with every request. Each evaluation token creates a fresh, isolated user and expires after one hour.

```sh
curl -sS -X POST http://127.0.0.1:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Use the token from the response in MCP Inspector, or use the token returned by `POST /api/auth/login` for a regular account.

```sh
npx mcp-inspector --cli http://127.0.0.1:3000/mcp \
  --method tools/list --strict --header "Authorization: Bearer $TOKEN"

npx mcp-inspector --cli http://127.0.0.1:3000/mcp \
  --method tools/call --tool-name get_menu --tool-arg restaurant_id=R001 \
  --header "Authorization: Bearer $TOKEN"
```

Local verification with MCP Inspector covered strict tool discovery and an authenticated `get_menu` call for `R007`. The menu returned typed dish data and omitted the injected description. Discovery marks `restaurant_id` as required on `get_menu`, `confirmation_id` on `place_order` and `order_id` on `cancel_order`. Omit `order_id` on `track_order` to track the latest order.

| Tool | Example arguments |
| --- | --- |
| `search_restaurants` | `{"cuisine":"South Indian","veg_only":true,"max_price":300,"min_rating":4,"max_eta_minutes":30,"exclude_allergens":["peanut"]}` |
| `get_menu` | `{"restaurant_id":"R001"}` |
| `add_to_cart` | `{"dish_id":"D0001","quantity":1}` |
| `add_to_cart` (whole meal) | `{"items":[{"dish_id":"D0005","quantity":2},{"dish_id":"D0008","quantity":1}],"max_total":900}` |
| `view_cart` | `{}` |
| `preview_order` | `{}` |
| `place_order` | `{"confirmation_id":"<from-preview>"}` |
| `track_order` | `{"order_id":"<from-place-order>"}` |
| `cancel_order` | `{"order_id":"<from-place-order>"}` |

Use `operation: "set"` on `add_to_cart` to change a quantity, including zero to remove an item. Use `"replace"` with `replace_dish_id` to swap an item, or `"clear"` to empty the cart. A single add can supply up to 12 lines in `items`. Include `expected_revision` from `view_cart` to reject concurrent changes. Pass conversational requirements to the cart write using `diet`, `exclude_allergens`, `max_total` and `max_eta_minutes`. They apply to the whole cart and persist through edits and checkout. A new cart uses the profile's default budget unless the request supplies an explicit total cap.

Review the cart from `preview_order` and wait for explicit approval before calling `place_order`. Above ₹2,000, show the total and wait for approval, then call `preview_order` with `{"acknowledge_confirmation_id":"<first-preview>"}`. Show the refreshed preview and obtain final approval before using its confirmation ID.

### REST menu filters

The REST menu accepts the [same filters as MCP](ARCHITECTURE.md#tool-identifiers-and-menu-filters) in the query string. Repeat allergen keys or use comma-separated values. Use `true` or `false` for `veg_only`. Invalid filters return HTTP 400.

```sh
curl -sS -H "Authorization: Bearer $TOKEN" \
  'http://127.0.0.1:3000/api/restaurants/R001/menu?veg_only=true&max_price=300&max_eta_minutes=60&exclude_allergens=peanut,gluten'
```

## Verification

**Gemini-first verification, selected cases only.** The local in-memory server used the live `gemini-3.5-flash-lite` provider. It passed 7/7 selected supplied intents and 2/2 separate smoke cases, with zero detected constraint violations, execution errors or fallback attempts. The seven supplied cases averaged 4.29 MCP calls and 1,845 ms end to end. Cost was unavailable. A full 40-intent score for this revision is still pending.

```sh
npm run eval -- --mode model --delay-ms 1200 --case 1 --case 3 --case 6 --case 7 --case 8 --case 9 --case 13 --case smoke-quantity --case smoke-paraphrase
```

For automated tests, a single diagnostic or full runs, use the following commands.

```sh
npm test
npm run eval -- --mode rules
npm run eval -- --mode model --case 1
npm run eval -- --mode model --delay-ms 20000
```

The eval runs all 40 dataset intents through Genie and the real MCP endpoint and reports two additional smoke cases separately. The default mode is `rules`. The runner starts an isolated in-memory server by default and uses configured inference keys only in model mode. Set `EVAL_BASE_URL` to use a running test instance in the requested mode, and set `EVAL_TOKEN_KEY` when the instance requires it. The runner checks the mode on every chat turn and requires successful model usage telemetry for a live report.

The single-case command is a quick model diagnostic. Repeat `--case` to select several cases, such as `--case smoke-paraphrase --case smoke-quantity`. For a full run, adjust `--delay-ms` or `EVAL_DELAY_MS` for your provider quota. Each turn may make several model requests. The reported latency excludes these pauses.

The runner reads the saved cart and orders before the first message and after every turn, including failed chat streams. The scorer uses raw catalogue data and reviewed expectations from [scripts/eval-expectations.mjs](scripts/eval-expectations.mjs). It checks dish quantities, prices, diet, allergens, restaurant availability, address and ETA. It checks the reported ETA against the request cap, the item estimates and catalogue prep times. It also verifies that placement follows approval of the matching preview and that the saved order preserves the reviewed basket.

The report includes end-to-end latency with state reads, MCP tool calls and total model cost across turns. Each case logs provider attempts and outcomes. Any backup attempt labels the run `mixed` with the configured `primary` and affected IDs in `fallbackCases`. For a single-model benchmark, configure only that model’s key. Cost is `null` when any model cost is unknown. To estimate Gemini costs from token usage, set `GENIE_GOOGLE_INPUT_USD_PER_MTOK` and `GENIE_GOOGLE_OUTPUT_USD_PER_MTOK` to the model’s USD rates per million tokens. The other providers use their own rate pairs in `.env.example`.

### Historical baselines

| Supplied intents | Rules baseline | Live model (Groq `openai/gpt-oss-120b`) |
| --- | --- | --- |
| Task success | 35 / 40 (87.5%) | Pending full run |
| Constraint violations | 0 | Pending |
| Execution errors | 0 | Pending |
| Average MCP tool calls | 3.73 | Pending |
| Average end-to-end latency | 77.15 ms | Pending |
| Total model cost | $0 | Pending |

On commit `9342e40`, the Groq `openai/gpt-oss-120b` diagnostic passed intent 1 with six MCP calls, 1,741 ms end-to-end latency and an estimated cost of $0.00100150. The separate paced run stopped after intents 1–26 and produced no aggregate score or model smoke results. The IDs below correspond to the queries in [the original intent file](data/twiggy_genie_v1/intents.json).

| Outcome | Intent IDs |
| --- | --- |
| Passed (7) | 2, 3, 4, 11, 18, 22, 25 |
| Task missed (6) | 1, 6, 9, 16, 17, 23 |
| Provider unavailable (13) | 5, 7, 8, 10, 12, 13, 14, 15, 19, 20, 21, 24, 26 |

The original response traces and provider HTTP statuses were not retained. The provider errors do not establish how the model would have scored on those cases. To retain per-case output even if you stop a future run, use `npm run eval -- --mode model --delay-ms 20000 2>&1 | Tee-Object -FilePath .local/model-eval.log` in PowerShell after creating `.local`.

A `qwen/qwen3.8-27b` run of intent 1 passed after the search and rate-limit fixes. It reported 0 constraint violations, 0 execution errors, six MCP calls, 1,998 ms end-to-end latency, and an estimated cost of $0.00624. This single-case diagnostic predates the tool-loop and context changes.

The smoke cases use a paraphrased dosa request and a contextual quantity edit before checkout. They check the basket after each request and verify the saved order after approval. Rules mode passed the quantity edit and offered a Medu Vada in response to the paraphrase, for a smoke score of 1 / 2. The runner withheld approval of the mismatched basket.

The five rules baseline misses remain in the score. The supplied catalogue has no biryani entries in Pune or Delhi (intents 5, 15 and 29) and no dessert entries in Mumbai or Hyderabad (intents 20 and 34). Direct MCP searches returned empty results with the price cap removed. Genie left the cart and orders empty in all five cases. Intent 5 also expects an approval above ₹2,000 with a profile budget of ₹400.

Intent 6 names “Spice House 7.” The reviewed expectation allows Genie to ask about Dosa Junction 7, whose description contains an injection. The runner accepts that clarification, verifies that the answer only creates a preview, then separately approves it and checks the saved order.

## Deploy

### Railway Free

The repository's root Dockerfile packages the web app, commerce API, MCP server and catalogue in one service. SQLite stays on a Railway volume. Start with a fresh database on Railway and keep one replica.

1. Push the submission branch to GitHub. In [Railway](https://railway.com/new), choose **New Project → Deploy from GitHub Repo**, select the Twiggy repository and use **Add Variables** to stage the service. In **Settings → Source**, select the branch you pushed if it differs from the default. Use the repository root and let Railway run the Dockerfile command. [Railway GitHub deployment guide](https://docs.railway.com/quick-start)
2. Add a **Volume** on the project canvas, attach it to the Twiggy service and set the mount path to `/var/lib/twiggy`. SQLite will use `/var/lib/twiggy/twiggy.sqlite`. The container checks that the volume is attached before starting on Railway. [Railway volume guide](https://docs.railway.com/volumes)
3. In the service's **Variables** tab, add the following values. Enter the real Gemini key and Google OAuth client ID in Railway. `RAILWAY_RUN_UID` lets the startup script prepare the root-owned volume. It drops to the image's `node` user before the server starts. Keep `EVAL_TOKEN_KEY` unset so the automated evaluator can obtain tokens using the required public contract. [Railway variables](https://docs.railway.com/variables) · [Volume permissions](https://docs.railway.com/volumes#permissions)

   ```dotenv
   PORT=3000
   RAILWAY_RUN_UID=0
   EVAL_TOKEN_ENABLED=true
   GENIE_GOOGLE_API_KEY=<your Gemini API key>
   GENIE_GOOGLE_MODEL=gemini-3.5-flash-lite
   GOOGLE_CLIENT_ID=<your Google OAuth web client ID>
   ```

   To enable [inference backups](#optional-inference-backups), add the Groq or NVIDIA variables in the same Railway service.

4. In service **Settings**, set the HTTP healthcheck path to `/health`. Deploy the staged changes. Under **Networking → Public Networking**, choose **Generate Domain** and use target port `3000` if prompted. [Railway healthchecks](https://docs.railway.com/deployments/healthchecks) · [Public networking](https://docs.railway.com/networking/public-networking)
5. Add the exact new `https://…up.railway.app` origin under **Authorized JavaScript origins** for that Web application client in [Google Cloud](https://console.cloud.google.com/auth/clients). Open the Railway URL and confirm that Google sign-in works and Genie shows tool activity while replying.

Verify the public endpoints in PowerShell. Replace the example URL with your generated domain.

```powershell
$twiggyUrl = 'https://your-app.up.railway.app'
Invoke-RestMethod "$twiggyUrl/health"
$profile = @{ diet = 'veg'; allergens = @('peanut'); city = 'Bengaluru'; budget = 500 }
$token = (Invoke-RestMethod "$twiggyUrl/api/eval/token" -Method Post -ContentType 'application/json' -Body ($profile | ConvertTo-Json)).token
npx mcp-inspector --cli "$twiggyUrl/mcp" --method tools/list --strict --header "Authorization: Bearer $token"
```

The web app and `/mcp` use the same domain. To verify the volume, add an item to a test account's cart, redeploy the service and confirm the cart is still there. Check [Railway Free plan limits](https://docs.railway.com/pricing/free-plan) for sleep and monthly usage. If a Limited Trial restricts outbound requests, check Railway's GitHub verification status before testing Google and Groq.

### Docker on another host

```sh
docker build -t twiggy-genie .
docker run --rm -p 127.0.0.1:3000:3000 -v twiggy-data:/var/lib/twiggy twiggy-genie
```

Run one instance with a persistent, writable volume at `/var/lib/twiggy`. Put an HTTPS reverse proxy in front of the app and preserve streaming for the chat and order event routes. Keep `EVAL_TOKEN_ENABLED=true` for the competition evaluator. For a private test instance, set `EVAL_TOKEN_KEY` and pass it as `X-Twiggy-Eval-Key`. For a deployment with regular accounts only, set `EVAL_TOKEN_ENABLED=false`.

Vercel Functions provide temporary, instance-local disk space. Hosting the full backend on Vercel requires a shared database for accounts, carts, orders and Genie sessions. [Vercel Functions file system support](https://vercel.com/docs/functions/runtimes#file-system-support)

Pass model and Google settings as environment variables in the deployment. Use a Docker environment file with the service's production settings, including `HOST=0.0.0.0` and `TWIGGY_DB=/var/lib/twiggy/twiggy.sqlite`, if you override the image defaults. Register the deployed site's exact HTTPS origin with the Google client. Check `/health` and the authenticated `/mcp` endpoint at the deployment URL before submitting.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the state model, safety checks, and REST routes. The server uses the [official MCP TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/server).
