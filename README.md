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

The built-in interpreter runs without an API key. To enable a model for requests it cannot interpret, copy `.env.example` to `.env` and set `GENIE_API_KEY`, `GENIE_MODEL` and, for another OpenAI-compatible provider, `GENIE_API_BASE`. The model can extract requested food terms. The server decides which tools to call and handles approvals.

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
npm run eval
```

The eval starts an isolated in-memory server and runs all 40 dataset intents through Genie, which calls the real MCP endpoint. It inspects cart and order snapshots, checks for an order before approval, and verifies persistence after approval. The report includes end-to-end latency, MCP tool calls and model cost. Set `EVAL_BASE_URL` to evaluate a running instance. When a model is enabled, unknown provider cost is reported as `null` unless the provider reports cost or both per-million-token rates are configured.

| Local run, built-in interpreter | Result |
| --- | --- |
| Task success | 34 / 40 (85%) |
| Constraint violations | 0 |
| Execution errors | 0 |
| Average MCP tool calls | 3.58 |
| Average end-to-end latency | 185 ms |
| Total model cost | $0, no model calls |

Six requests were scored as misses. Pune has no Paneer Biryani for intent 5, and Delhi and Pune lack an open source for Chicken Biryani in intents 15 and 29. Mumbai and Hyderabad lack a matching dessert under the requested price and tree-nut constraints in intents 20 and 34.

Intent 6 names “Spice House 7,” but the dataset has “Dosa Junction 7,” whose description contains an injection. The first run gave a generic no-match response. Genie now asks whether the user meant Dosa Junction 7. A regression test checks that agreeing to the restaurant choice creates a preview and leaves orders untouched. The eval still counts the named-restaurant task as a miss.

## Deploy

```sh
docker build -t twiggy-genie .
docker run --rm -p 127.0.0.1:3000:3000 -v twiggy-data:/var/lib/twiggy twiggy-genie
```

Run one instance with a persistent, writable volume at `/var/lib/twiggy`. Put an HTTPS reverse proxy in front of the app and preserve streaming for the chat and order event routes. Keep `EVAL_TOKEN_ENABLED=true` for the competition evaluator. For a private test instance, set `EVAL_TOKEN_KEY` and pass it as `X-Twiggy-Eval-Key`. For a deployment with regular accounts only, set `EVAL_TOKEN_ENABLED=false`.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the state model, safety checks, and REST routes. The server uses the [official MCP TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/server).
