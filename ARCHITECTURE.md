# Architecture

```mermaid
flowchart LR
    Browser -->|Chat SSE| Genie
    Genie -->|Streamable HTTP| MCP
    Genie -->|Context and eligible tools| Router[Provider router]
    Router -->|1| Google[Google Gemini]
    Router -->|2| Custom[OpenAI-compatible endpoint]
    Router -->|3| NVIDIA[NVIDIA NIM]
    Genie -.->|Optional metadata| LangSmith
    External[External MCP client] -->|Bearer token| MCP
    MCP --> Commerce
    REST[Twiggy REST API] --> Commerce
    Commerce --> Catalogue[Dataset JSON]
    Commerce --> SQLite[(SQLite)]
    Genie -->|Conversation state| SQLite
    Browser -->|Order status SSE| REST
```

## Commerce boundaries

The HTTP entry points resolve an account from an opaque bearer token. SQLite stores a digest of each token and its expiry. Account passwords use salted scrypt. The optional Google path verifies the ID token with Google's server library and maps its subject to a Twiggy account through the `google_identities` table. Both paths issue the same Twiggy session. Carts, commerce confirmations and orders belong to an account. Genie conversation state belongs to the authenticated login session.

The restaurant and dish JSON files preserve the dataset IDs. Search projects structured catalogue fields and leaves descriptions outside all tool and REST responses. Restaurant availability follows the dataset's `is_open` flag. Search excludes closed restaurants and restaurants outside the user's city. A client can read a closed restaurant's menu, but a cart write or checkout cannot order from it. Search and menus apply the selected cuisine, minimum restaurant rating, diet, allergens, price, spice and ETA filters. ETA adds preparation time to an estimated road distance derived from the restaurant and delivery coordinates. A cart uses its slowest dish ETA and has one restaurant.

A cart mutation validates the entire resulting cart, including previously added items. Additional cart restrictions can tighten diet, allergens, total or ETA. The profile and catalogue are checked again on preview and placement. For allergy checks, commerce combines the dataset's tags with allergen terms in dish names. It declines cart writes when an allergen falls outside the dataset's supported vocabulary. The dataset models listed ingredients and does not provide cross-contact information.

Genie combines profile, cart and request restrictions before suggesting additions or replacements. It uses the strictest diet, all exclusions, and the lowest stated budget and ETA caps. The profile budget is the default until the user states a cap. Browse prices account for dishes already in the cart, and a swap frees the cost of the line it replaces. Commerce uses the same restrictions to check the resulting cart inside the write transaction.

### Tool identifiers and menu filters

The [shared contracts](src/contracts.mjs) define the MCP discovery schemas and validate typed REST arguments. The HTTP boundary converts legacy camelCase identifiers to the public snake_case names before validation. A supplied canonical ID takes precedence. Missing or blank mandatory IDs fail validation before commerce runs.

| Tool | Identifier contract |
| --- | --- |
| `get_menu` | Requires `restaurant_id`. |
| `place_order` | Requires `confirmation_id` from a valid preview. |
| `cancel_order` | Requires `order_id`. |
| `track_order` | Omitting `order_id` selects the signed-in user's most recent order. |
| `add_to_cart` | A single add or set needs `dish_id`. A replacement also needs `replace_dish_id`. A batch needs `dish_id` and `quantity` on each line. Clear needs no dish identifier. |

`GET /api/restaurants/:restaurant_id/menu` takes the restaurant ID from the path. The handler decodes the query string, then validates the result through the same `get_menu` contract as MCP. It accepts `query`, `dish_query`, `cuisine`, `diet`, `veg_only`, `allergens`, `exclude_allergens`, `min_rating`, `max_price`, `max_total`, `max_eta_minutes`, `min_spice_level`, `max_spice_level` and `limit`. Only the allergen lists can repeat or contain comma-separated values. Boolean values accept `true`, `false`, `1` and `0`. Malformed filters, repeated scalar keys and unknown keys return HTTP 400 with `INVALID_INPUT`. Profile constraints still apply.

## Confirmation and orders

Each preview creates an opaque ID tied to the user and cart revision for five minutes. When Genie previews an observed cart revision, commerce checks that revision inside the preview transaction before issuing or revoking IDs. A replacement preview, cart mutation or profile edit revokes outstanding IDs. Above ₹2,000, the first ID can only acknowledge the high total and produce a fresh preview. An order can consume only the fresh ID.

Placement checks the confirmation, inserts the order snapshot, empties the cart and invalidates the ID in one SQLite transaction. Concurrent requests against the same ID can create at most one order. The snapshot retains the reviewed address, ETA, dish quantities and costs.

The simulator maps elapsed time since placement to `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` in 15-second stages. Cancellation is available before preparation and is stored as a terminal state. The browser subscribes to authenticated SSE events for its active order.

## Genie decisions

Genie keeps the latest preview and clarification context for each login session. The browser sends the ID from the preview shown in its tab with approval. Model-mode clients must supply the current preview ID. Rules mode also supports approval by text within the same login session. The commerce transaction checks the confirmation ID and cart revision.

When Genie needs an item, quantity or replacement before editing a cart, it keeps the requested edit and asks for the missing detail. It checks the original cart revision before resuming and again inside the write transaction. Negated commands discard the pending edit without changing the cart or an order.

Genie resolves stated allergies before searching or changing the cart. It asks one question when the allergen is missing or the catalogue cannot verify it. Recognized allergens apply for the chat session and are included in cart writes. Checkout evaluates them alongside saved cart and profile restrictions, including when the user mentions an allergy after an item has already been added.

[Request interpretation](src/ordering-request.mjs) resolves pending selections, browsing, checkout, and whether the customer delegated a meal choice. A vague request uses one text-only clarification with a validated question or a server fallback. The request goal travels with the model context. For an explicitly delegated choice, the model gets read-only tools and Genie can build a preview from the verified search results without another model request.

[Catalogue lookup](src/model-catalogue.mjs) computes the per-item budget from the retained cart, reconciles filters and keeps the verified candidates. A preference-only query can drop model-suggested text filters once after no matches. Structured constraints remain in force. Unknown exclusions still block the request. Named dishes and restaurants stay bound to the request. The terminal decision offers choices when customer selection is needed and previews only a saved cart.

In model mode, [the model loop](src/model-turn.mjs) accepts one typed decision per step, up to seven steps. It rejects parallel tool calls before executing them. Browse results, a definitive inventory miss or an identical repeated lookup can end the loop immediately. The model can include a follow-up question with a search. The existing eight external MCP tools remain available. Three internal decisions translate conversational requests into calls to those tools.

- `prepare_cart` supplies the dishes, portions and excerpts from the customer’s request. [Meal planning](src/meal-plan.mjs) checks those excerpts, explicit counts and named dishes. It intersects live results across the requested lines and reserves the minimum cost of later lines when choosing among variants. A single revision-checked `add_to_cart` transaction validates the resulting quantities, restaurant and combined restrictions before saving. The cart remains unchanged when the full meal cannot be added.
- `adjust_quantity` expresses an absolute count or a relative change. Genie computes the resulting count from a verified cart line. Ambiguous targets require clarification.
- `review_cart` interprets additional checkout conditions. Genie merges them with profile, cart and conversation restrictions, checks the basket and passes the limits to `preview_order`. An unresolved condition or interrupted review blocks a plain checkout retry until the customer clarifies. A plain review request and approval of a specific preview need no model decision. Only the server can place an order.

The model receives the catalogue's distinct dish names and cuisines for relevant decisions. These names help it map descriptions to search terms. They carry no availability or pricing authority. Free-text interpretation can still miss a restriction, while the commerce engine enforces all recorded profile and cart constraints independently.

[The context module](src/model-context.mjs) keeps up to four recent user and server reply pairs for the login session, including checkout turns. It masks the saved delivery address in chat text and keeps the latest request and contextual facts outside the system instructions. Each model request carries at most three recent tool exchanges, kept as complete call and result pairs. Pending clarifications, offer selections, and cart restrictions remain server state. They continue to apply even when older tool exchanges leave the model transcript.

Output checks run before rendering. Genie constructs options from tool results that fit the remaining basket budget and restaurant. The model can phrase a short clarification in its own words. The server builds price, ETA, preview, order and tracking messages from commerce data. Tool results leave out catalogue descriptions, and the browser inserts chat text as text nodes. During text-only clarification, a complete validated question can reach the browser while the provider stream is open. The browser reveals validated text word by word.

Genie creates a checkout preview on request or after a cart edit. It renders the actual basket and waits for explicit approval. The server owns preview IDs, high-total acknowledgement and placement. It binds approval to the current review and can place a confirmed order without a model call. The browser receives tool activity, cart updates and authoritative checkout results over SSE.

### Provider routing

[Provider configuration](src/model-routing.mjs) builds one ordered list at startup. Blank or missing keys remove a provider from the list. The first configured entry is the primary shown in the chat and evaluation metadata. The application uses the keyless interpreter when the list is empty.

| Priority | Provider | Key | Model selection |
| --- | --- | --- | --- |
| 1 | Google Gemini | `GENIE_GOOGLE_API_KEY` | `GENIE_GOOGLE_MODEL` defaults to `gemini-3.5-flash-lite` |
| 2 | OpenAI-compatible endpoint | `GENIE_API_KEY` | `GENIE_API_BASE` and `GENIE_MODEL` select the endpoint and model. The project example uses Groq with `qwen/qwen3.8-27b`. |
| 3 | NVIDIA NIM | `GENIE_NVIDIA_API_KEY` | `GENIE_NVIDIA_MODEL` defaults to `qwen/qwen4-35b-a3b` |

Each turn starts with the highest-priority configured provider outside its cooldown. A switch moves forward for the rest of that turn. Later turns can use Gemini again when its cooldown expires. This is ordered failover. The router never races providers.

Gemini may omit the streaming index for a single tool call. The adapter assigns index zero only to a lone initial call carrying an ID and function name. It still validates the arguments, rejects ambiguous batches and keeps the provider signature scoped to that provider.

Only HTTP 429, 502, 503 and 504 qualify for fallback. Cooldowns are shared across turns in the server process and honor `Retry-After`. Without a retry hint they last 30 seconds for a quota error and five seconds for temporary gateway or availability errors. The last configured provider may retry a 429 once when the hint is at most six seconds. All attempts for one decision share a 12-second deadline. Aborts, malformed replies, interrupted streams and authentication errors stop inference.

`model-provider.mjs` adapts streaming Chat Completions. `model-context.mjs` pairs calls with results and returns [Gemini tool signatures](https://ai.google.dev/gemini-api/docs/openai) only to the issuing provider within that turn. On a switch the next model receives bounded prior tool results as data. Foreign tool IDs and signatures stay out of its context. The router never replays an MCP operation. The server locks routing before a cart write, preview, placement or cancellation, even when MCP rejects the attempt. A streamed clarification also prevents fallback.

If a write response is lost, Genie reads persisted state before reporting the outcome. If the cart save succeeded and preview creation fails, Genie shows the saved cart and asks the user to start a fresh checkout. The eval checks the `mode` event for every turn and aggregates `usage` events across the conversation. A deterministic approval turn can have a model-mode label with no model usage. The mode event identifies the configured primary. Usage events include provider and model names and attempt outcomes. The eval marks cases with backup attempts and labels the run mixed.

LangSmith tracing is an optional, best-effort export of a turn span and its model and MCP child spans. It records allowlisted identifiers, timing, outcome categories and available usage. Chat text, profile fields, tool payloads, addresses, allergens, bearer tokens and confirmation IDs are excluded. The chat mode event carries the LangSmith root ID when enabled. The final decisions event shares the same allowlisted steps as the root output, so the eval associates turns with traces and retains the observable path even with tracing disabled. Filter names and result counts help distinguish empty searches from an early stop. Delivery failures log a generic warning with HTTP status when available.

## REST surface

| Route | Purpose |
| --- | --- |
| `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout` | Account sessions |
| `POST /api/auth/google` | Verify a Google ID token and create a Twiggy session |
| `GET /api/profile`, `PUT /api/profile` | Delivery preferences |
| `POST /api/eval/token` | Fresh evaluation identity |
| `POST /api/restaurants/search`, `GET /api/restaurants/:restaurant_id/menu` | Catalogue |
| `GET /api/cart`, `POST /api/cart/items` | Cart |
| `POST /api/orders/preview`, `POST /api/orders` | Checkout |
| `GET /api/orders`, `GET /api/orders/:order_id` | Order history and status |
| `POST /api/orders/:order_id/cancel` | Cancellation |
| `GET /api/orders/:order_id/events`, `POST /api/genie/chat` | SSE |
| `/mcp` | Authenticated stateless Streamable HTTP |
