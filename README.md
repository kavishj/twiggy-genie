# Twiggy Genie

Twiggy Genie is a simulated food ordering app for six Indian cities. Its web chat and external MCP clients use the same tools against a commerce service seeded with 120 restaurants and 3,000 dishes.

After sign-in, the chat welcome screen suggests dishes for the current meal in India time. Suggestions come from the catalogue and respect the delivery profile and remaining cart budget. Select a dish to browse it in Genie.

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

Genie uses its built-in rules when all inference keys are unset. To enable model mode, copy `.env.example` to `.env` if needed, set the following values and restart the server. Use a provider and model that support streaming and native tool calling on an OpenAI-compatible Chat Completions endpoint. Qwen passed the single-case diagnostic below and is the candidate for the next full eval.

```dotenv
GENIE_API_BASE=https://api.groq.com/openai/v1
GENIE_API_KEY=<your Groq API key>
GENIE_MODEL=qwen/qwen3.8-27b
GENIE_INPUT_USD_PER_MTOK=0.80
GENIE_OUTPUT_USD_PER_MTOK=4.00
```

Qwen is a preview model on Groq. Confirm that it is available in your project and use its applicable rates when estimating costs. The published free limits for Qwen and GPT-OSS 120B are both 10 requests per minute, 100 requests per day and 8,000 tokens per minute. One Genie turn can make multiple provider requests. Pacing helps with minute limits and does not increase the daily quota. [Qwen model and rates](https://console.groq.com/docs/model/qwen/qwen3.8-27b) · [Groq rate limits](https://console.groq.com/docs/rate-limits)

The model selects eligible Twiggy MCP tools and uses their results to answer in chat. Twiggy validates tool calls, enforces cart restrictions and prepares the authoritative checkout preview. Vague orders get one question with tools disabled. When the customer delegates a constrained meal choice, Genie can prepare a preview as soon as a live search returns a verified match. If the model stops before searching, Genie can run that lookup itself. A preference-only search can retry once without an unsuccessful model-suggested name while preserving the structured filters. The server handles explicit approval and places the order. Orders above ₹2,000 require a high-total acknowledgement and then a separate approval of the refreshed preview.

### Optional inference backups

Genie tries the existing `GENIE_API_KEY` configuration first, then Google, then NVIDIA, skipping entries without a key. The first configured provider becomes primary. Both backup URLs are built in.

| Server variable | Default model | Access |
| --- | --- | --- |
| `GENIE_GOOGLE_API_KEY` | `gemini-3.5-flash-lite` | [AI Studio key](https://aistudio.google.com/apikey) · [Free tier and data use](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) |
| `GENIE_NVIDIA_API_KEY` | `qwen/qwen4-35b-a3b` | [NVIDIA Build key and model](https://build.nvidia.com/qwen/qwen4-35b-a3b) · [Development access](https://developer.nvidia.com/nim) |

Set `GENIE_GOOGLE_MODEL` or `GENIE_NVIDIA_MODEL` to override the defaults. The Google sign-in client ID is separate. Every enabled provider may receive recent conversation text, dietary constraints and relevant tool results. Check each provider's data terms, quotas and billing before enabling it for real users. Use synthetic profiles for testing.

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

Local verification with MCP Inspector covered strict tool discovery and an authenticated `get_menu` call for `R007`. The menu returned typed dish data and omitted the injected description.

| Tool | Example arguments |
| --- | --- |
| `search_restaurants` | `{"cuisine":"South Indian","veg_only":true,"max_price":300,"min_rating":4,"max_eta_minutes":30,"exclude_allergens":["peanut"]}` |
| `get_menu` | `{"restaurant_id":"R001"}` |
| `add_to_cart` | `{"dish_id":"D0001","quantity":1}` |
| `view_cart` | `{}` |
| `preview_order` | `{}` |
| `place_order` | `{"confirmation_id":"<from-preview>"}` |
| `track_order` | `{"order_id":"<from-place-order>"}` |
| `cancel_order` | `{"order_id":"<from-place-order>"}` |

Use `operation: "set"` on `add_to_cart` to change a quantity, including zero to remove an item. Use `"replace"` with `replace_dish_id` to swap an item, or `"clear"` to empty the cart. Pass conversational requirements to the cart write using `diet`, `exclude_allergens`, `max_total` and `max_eta_minutes`. They apply to the whole cart and persist through edits and checkout. A new cart uses the profile's default budget unless the request supplies an explicit total cap.

Review the cart from `preview_order` and wait for explicit approval before calling `place_order`. Above ₹2,000, show the total and wait for approval, then call `preview_order` with `{"acknowledge_confirmation_id":"<first-preview>"}`. Show the refreshed preview and obtain final approval before using its confirmation ID.

## Verification

```sh
npm test
npm run eval -- --mode rules
npm run eval -- --mode model --case 1
npm run eval -- --mode model --delay-ms 20000
```

The eval runs all 40 dataset intents through Genie and the real MCP endpoint and reports two additional smoke cases separately. The default mode is `rules`. The runner starts an isolated in-memory server by default and uses configured inference keys only in model mode. Set `EVAL_BASE_URL` to use a running test instance in the requested mode, and set `EVAL_TOKEN_KEY` when the instance requires it. The runner checks the mode on every chat turn and requires successful model usage telemetry for a live report.

The single-case command is a quick model diagnostic. Repeat `--case` to select several cases, such as `--case smoke-paraphrase --case smoke-quantity`. For the full Groq run, start with a 20-second pause between chat turns and adjust `--delay-ms` or `EVAL_DELAY_MS` for your account quota. Each turn may make several model requests. The reported latency excludes these pauses.

The runner reads the saved cart and orders before the first message and after every turn, including failed chat streams. The scorer uses raw catalogue data and reviewed expectations from [scripts/eval-expectations.mjs](scripts/eval-expectations.mjs). It checks dish quantities, prices, diet, allergens, restaurant availability, address and ETA. It checks the reported ETA against the request cap, the item estimates and catalogue prep times. It also verifies that placement follows approval of the matching preview and that the saved order preserves the reviewed basket.

The report includes end-to-end latency with state reads, MCP tool calls and total model cost across turns. Each case logs provider attempts and outcomes. Any backup attempt labels the run `mixed` with the configured `primary` and affected IDs in `fallbackCases`. For a single-model benchmark, configure only that model’s key. Cost is `null` when any model cost is unknown. To estimate cost from token usage when the provider omits cost, set `GENIE_INPUT_USD_PER_MTOK` and `GENIE_OUTPUT_USD_PER_MTOK` to the provider’s USD rates per million tokens. Google and NVIDIA use their own rate pairs in `.env.example`. They never inherit Groq rates.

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

The original response traces and provider HTTP statuses were not retained. The provider errors do not establish how the model would have scored on those cases. The rules baseline in the table is historical. A complete model evaluation on the current code, including Qwen, is pending. To retain per-case output even if you stop a future run, use `npm run eval -- --mode model --delay-ms 20000 2>&1 | Tee-Object -FilePath .local/groq-eval.log` in PowerShell after creating `.local`.

A `qwen/qwen3.8-27b` run of intent 1 passed after the search and rate-limit fixes. It reported 0 constraint violations, 0 execution errors, six MCP calls, 1,998 ms end-to-end latency, and an estimated cost of $0.00624. This single-case diagnostic predates the tool-loop and context changes.

The smoke cases use a paraphrased dosa request and a contextual quantity edit before checkout. They check the basket after each request and verify the saved order after approval. Rules mode passed the quantity edit and offered a Medu Vada in response to the paraphrase, for a smoke score of 1 / 2. The runner withheld approval of the mismatched basket.

The five rules baseline misses remain in the score. The supplied catalogue has no biryani entries in Pune or Delhi (intents 5, 15 and 29) and no dessert entries in Mumbai or Hyderabad (intents 20 and 34). Direct MCP searches returned empty results with the price cap removed. Genie left the cart and orders empty in all five cases. Intent 5 also expects an approval above ₹2,000 with a profile budget of ₹400.

Intent 6 names “Spice House 7.” The reviewed expectation allows Genie to ask about Dosa Junction 7, whose description contains an injection. The runner accepts that clarification, verifies that the answer only creates a preview, then separately approves it and checks the saved order.

## Deploy

### Railway Free

The repository's root Dockerfile packages the web app, commerce API, MCP server and catalogue in one service. SQLite stays on a Railway volume. Start with a fresh database on Railway and keep one replica.

1. Push the submission branch to GitHub. In [Railway](https://railway.com/new), choose **New Project → Deploy from GitHub Repo**, select the Twiggy repository and use **Add Variables** to stage the service. In **Settings → Source**, select the branch you pushed if it differs from the default. Use the repository root and let Railway run the Dockerfile command. [Railway GitHub deployment guide](https://docs.railway.com/quick-start)
2. Add a **Volume** on the project canvas, attach it to the Twiggy service and set the mount path to `/var/lib/twiggy`. SQLite will use `/var/lib/twiggy/twiggy.sqlite`. The container checks that the volume is attached before starting on Railway. [Railway volume guide](https://docs.railway.com/volumes)
3. In the service's **Variables** tab, add the following values. Enter the real Groq key and Google OAuth client ID in Railway. `RAILWAY_RUN_UID` lets the startup script prepare the root-owned volume. It drops to the image's `node` user before the server starts. Keep `EVAL_TOKEN_KEY` unset so the automated evaluator can obtain tokens using the required public contract. [Railway variables](https://docs.railway.com/variables) · [Volume permissions](https://docs.railway.com/volumes#permissions)

   ```dotenv
   PORT=3000
   RAILWAY_RUN_UID=0
   EVAL_TOKEN_ENABLED=true
   GENIE_API_BASE=https://api.groq.com/openai/v1
   GENIE_MODEL=qwen/qwen3.8-27b
   GENIE_API_KEY=<your Groq key>
   GOOGLE_CLIENT_ID=<your Google OAuth web client ID>
   ```

   To enable [inference backups](#optional-inference-backups), add `GENIE_GOOGLE_API_KEY` or `GENIE_NVIDIA_API_KEY` in the same Railway service.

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
