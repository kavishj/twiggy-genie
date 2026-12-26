# Architecture

```mermaid
flowchart LR
    Browser -->|Chat SSE| Genie
    Genie -->|Streamable HTTP| MCP
    Genie -->|Conversation context and tools| Provider[Model provider]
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

## Confirmation and orders

Each preview creates an opaque ID tied to the user and cart revision for five minutes. When Genie previews an observed cart revision, commerce checks that revision inside the preview transaction before issuing or revoking IDs. A replacement preview, cart mutation or profile edit revokes outstanding IDs. Above ₹2,000, the first ID can only acknowledge the high total and produce a fresh preview. An order can consume only the fresh ID.

Placement checks the confirmation, inserts the order snapshot, empties the cart and invalidates the ID in one SQLite transaction. Concurrent requests against the same ID can create at most one order. The snapshot retains the reviewed address, ETA, dish quantities and costs.

The simulator maps elapsed time since placement to `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` in 15-second stages. Cancellation is available before preparation and is stored as a terminal state. The browser subscribes to authenticated SSE events for its active order.

## Genie decisions

Genie keeps the latest preview and clarification context for each login session. The browser sends the ID from the preview shown in its tab with approval. Model-mode clients must supply the current preview ID. Rules mode also supports approval by text within the same login session. The commerce transaction checks the confirmation ID and cart revision.

When Genie needs an item, quantity or replacement before editing a cart, it keeps the requested edit and asks for the missing detail. It checks the original cart revision before resuming and again inside the write transaction. Negated commands discard the pending edit without changing the cart or an order.

Genie resolves stated allergies before searching or changing the cart. It asks one question when the allergen is missing or the catalogue cannot verify it. Recognized allergens apply for the chat session and are included in cart writes. Checkout evaluates them alongside saved cart and profile restrictions, including when the user mentions an allergy after an item has already been added.

Genie uses the rules interpreter in a keyless setup. In model mode, [the model loop](src/model-turn.mjs) offers only the tools eligible for the request and accepts one typed tool decision per step, up to seven steps. It rejects a batch or an invalid decision before executing any call from that response. [Genie’s MCP orchestration](src/model-genie.mjs) checks the requested action, dish, restaurant and cart revision. The server resolves quantities from the request, with one portion as the default for adds. New adds need a live catalogue match or an explicit selection of a previously displayed option. Proposed writes use the same commerce validation as direct MCP writes. Checkout tools belong to the server.

[The context module](src/model-context.mjs) keeps up to four recent user and server reply pairs for the login session, including checkout turns. It masks the saved delivery address in chat text and keeps the latest request and contextual facts outside the system instructions. Each model request carries at most three recent tool exchanges, kept as complete call and result pairs. Pending clarifications, offer selections, and cart restrictions remain server state. They continue to apply even when older tool exchanges leave the model transcript.

Output checks run before rendering. Genie constructs options from tool results that fit the remaining basket budget and restaurant. The model contributes only a validated food preference question, and questions that refer to options require an actual list. The server builds price, ETA, preview, order and tracking messages from commerce data. Tool results leave out catalogue descriptions, and the browser inserts chat text as text nodes. During text-only clarification, a complete validated question can reach the browser while the provider stream is open. The browser reveals validated text word by word. This rendering does not expose unchecked model text as it arrives.

Genie creates a checkout preview on request or after a cart edit. It renders the actual basket and waits for explicit approval. The server owns preview IDs, high-total acknowledgement and placement. It binds approval to the current review and can place a confirmed order without a model call. The browser receives tool activity, cart updates and authoritative checkout results over SSE.

The provider adapter retries a request rejected with HTTP 429 once when the provider gives a short `Retry-After` and the turn is still active. The retry happens before any output or tool call is received. If provider recovery fails, Genie ends the turn. If a write response is lost, Genie reads persisted state before reporting the outcome. If the cart save succeeded and preview creation fails, Genie shows the saved cart and asks the user to start a fresh checkout. The eval checks the `mode` event for every turn and aggregates `usage` events across the conversation. A deterministic approval turn can have a model-mode label with no model usage.

LangSmith tracing is an optional, best-effort export of a turn span and its model and MCP child spans. It records allowlisted identifiers, timing, outcome categories and available usage. Chat text, profile fields, tool payloads, addresses, allergens, bearer tokens and confirmation IDs are excluded.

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
```
