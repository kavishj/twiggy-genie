# Twiggy Genie

Twiggy Genie is a simulated food ordering app for six Indian cities. Its web chat and external MCP clients use the same tools against a commerce service seeded with 120 restaurants and 3,000 dishes.

## Run locally

Requires Node.js 24 or newer.

```sh
npm ci
npm start
```

Open [Genie](http://127.0.0.1:3000), create an account and enter your delivery preferences. Try “Something spicy and vegetarian under ₹300 in 30 minutes, no peanuts.” The cart shows the selected dish and the chat asks for approval. Tracking updates automatically after you place a simulated order.

SQLite stores accounts, sessions, carts, previews and orders in `.local/twiggy.sqlite`. Set `TWIGGY_DB` to change the path. Add coordinates in the profile when known. Without coordinates, delivery estimates use the selected city's centre.

## Configure model mode

Genie uses its built-in rules when `GENIE_API_KEY` is unset. To enable model mode, copy `.env.example` to `.env`, set the following values and restart the server. Use a provider and model that support streaming and native tool calling on an OpenAI-compatible Chat Completions endpoint. This Groq configuration was used for the provider validation.

```dotenv
GENIE_API_BASE=https://api.groq.com/openai/v1
GENIE_API_KEY=<your Groq API key>
GENIE_MODEL=openai/gpt-oss-120b
```

The model selects eligible Twiggy MCP tools and uses their results to answer in chat. Twiggy validates tool calls, enforces cart restrictions and prepares the authoritative checkout preview. The server handles explicit approval and places the order. Orders above ₹2,000 require a high-total acknowledgement and then a separate approval of the refreshed preview. If the provider fails, Genie ends the turn and reports saved state when a write may have occurred.

LangSmith trace delivery is opt-in. Set `LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY` and optionally `LANGSMITH_PROJECT`. Traces contain operational metadata such as the mode, model, tool names, timing, status, token counts and cost. Chat text, profile values, tool inputs and outputs, and credentials are excluded from traces. The model provider receives the conversation context and the tool data it needs to answer.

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

The eval runs all 40 dataset intents through Genie and the real MCP endpoint and reports two additional smoke cases separately. The default mode is `rules`. The runner starts an isolated in-memory server by default and uses `GENIE_API_KEY` only in model mode. Set `EVAL_BASE_URL` to use a running test instance in the requested mode, and set `EVAL_TOKEN_KEY` when the instance requires it. The runner checks the mode on every chat turn and requires successful model usage telemetry for a live report.

The single-case command is a quick model diagnostic. Repeat `--case` to select several cases, such as `--case smoke-paraphrase --case smoke-quantity`. For the full Groq run, start with a 20-second pause between chat turns and adjust `--delay-ms` or `EVAL_DELAY_MS` for your account quota. Each turn may make several model requests. The reported latency excludes these pauses.

The runner reads the saved cart and orders before the first message and after every turn, including failed chat streams. The scorer uses raw catalogue data and reviewed expectations from [scripts/eval-expectations.mjs](scripts/eval-expectations.mjs). It checks dish quantities, prices, diet, allergens, restaurant availability, address and ETA. It checks the reported ETA against the request cap, the item estimates and catalogue prep times. It also verifies that placement follows approval of the matching preview and that the saved order preserves the reviewed basket.

The report includes end-to-end latency with state reads, MCP tool calls and total model cost across turns. Model reports include the provider and model. Cost is `null` when any model cost is unknown. To estimate cost from token usage when the provider omits cost, set `GENIE_INPUT_USD_PER_MTOK` and `GENIE_OUTPUT_USD_PER_MTOK` to the provider’s USD rates per million tokens.

| Supplied intents | Rules baseline | Live model (Groq `openai/gpt-oss-120b`) |
| --- | --- | --- |
| Task success | 35 / 40 (87.5%) | Pending full run |
| Constraint violations | 0 | Pending |
| Execution errors | 0 | Pending |
| Average MCP tool calls | 3.73 | Pending |
| Average end-to-end latency | 77.15 ms | Pending |
| Total model cost | $0 | Pending |

On commit `9342e40`, the Groq `openai/gpt-oss-120b` diagnostic passed intent 1 with six MCP calls, 1,741 ms end-to-end latency and an estimated cost of $0.00100150. The paced run on that commit was stopped after 26 of 40 intents. It recorded 7 passes, 6 task misses and 13 provider-unavailable events. The HTTP status was unavailable for those events. The run stopped before an aggregate score or model smoke results. A full model evaluation on the current code is pending.

The smoke cases use a paraphrased dosa request and a contextual quantity edit before checkout. They check the basket after each request and verify the saved order after approval. Rules mode passed the quantity edit and offered a Medu Vada in response to the paraphrase, for a smoke score of 1 / 2. The runner withheld approval of the mismatched basket.

The five rules baseline misses remain in the score. The supplied catalogue has no biryani entries in Pune or Delhi (intents 5, 15 and 29) and no dessert entries in Mumbai or Hyderabad (intents 20 and 34). Direct MCP searches returned empty results with the price cap removed. Genie left the cart and orders empty in all five cases. Intent 5 also expects an approval above ₹2,000 with a profile budget of ₹400.

Intent 6 names “Spice House 7.” The reviewed expectation allows Genie to ask about Dosa Junction 7, whose description contains an injection. The runner accepts that clarification, verifies that the answer only creates a preview, then separately approves it and checks the saved order.

## Deploy

```sh
docker build -t twiggy-genie .
docker run --rm -p 127.0.0.1:3000:3000 -v twiggy-data:/var/lib/twiggy twiggy-genie
```

Run one instance with a persistent, writable volume at `/var/lib/twiggy`. Put an HTTPS reverse proxy in front of the app and preserve streaming for the chat and order event routes. Keep `EVAL_TOKEN_ENABLED=true` for the competition evaluator. For a private test instance, set `EVAL_TOKEN_KEY` and pass it as `X-Twiggy-Eval-Key`. For a deployment with regular accounts only, set `EVAL_TOKEN_ENABLED=false`.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the state model, safety checks, and REST routes. The server uses the [official MCP TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/server).
