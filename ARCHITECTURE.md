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

The HTTP entry points resolve an account from an opaque bearer token. SQLite stores a digest of each token and its expiry. Account passwords use salted scrypt. Carts, commerce confirmations and orders belong to an account. Genie conversation state belongs to the authenticated login session.

The restaurant and dish JSON files preserve the dataset IDs. Search projects structured catalogue fields and leaves descriptions outside all tool and REST responses. Restaurant availability follows the dataset's `is_open` flag. Search filters use dish matches for price, spice, diet, allergens and ETA, and restaurant records for cuisine and rating. ETA adds preparation time to an estimated road distance derived from the restaurant and delivery coordinates. A cart uses its slowest dish ETA and has one restaurant.

A cart mutation validates the entire resulting cart, including previously added items. Additional cart restrictions can tighten diet, allergens, total or ETA. The profile and catalogue are checked again on preview and placement. For allergy checks, commerce combines the dataset's tags with allergen terms in dish names. It declines cart writes when an allergen falls outside the dataset's supported vocabulary. The dataset models listed ingredients and does not provide cross-contact information.

Genie combines profile, cart and request restrictions before suggesting additions or replacements. It uses the strictest diet, all exclusions, and the lowest stated budget and ETA caps. The profile budget is the default until the user states a cap. Browse prices account for dishes already in the cart, and a swap frees the cost of the line it replaces. Commerce uses the same restrictions to check the resulting cart inside the write transaction.

## Confirmation and orders

Each preview creates an opaque ID tied to the user and cart revision for five minutes. A replacement preview, cart mutation or profile edit revokes outstanding IDs. Above ₹2,000, the first ID can only acknowledge the high total and produce a fresh preview. An order can consume only the fresh ID.

Placement checks the confirmation, inserts the order snapshot, empties the cart and invalidates the ID in one SQLite transaction. Concurrent requests against the same ID can create at most one order. The snapshot retains the reviewed address, ETA, dish quantities and costs.

The simulator maps elapsed time since placement to `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` in 15-second stages. Cancellation is available before preparation and is stored as a terminal state. The browser subscribes to authenticated SSE events for its active order.

## Genie decisions

Genie keeps the latest preview and clarification context for each login session. The browser sends the ID from the preview shown in its tab with approval. Model-mode clients must supply the current preview ID. Rules mode also supports approval by text within the same login session. The commerce transaction checks the confirmation ID and cart revision.

When Genie needs an item, quantity or replacement before editing a cart, it keeps the requested edit and asks for the missing detail. It checks the original cart revision before resuming and again inside the write transaction. Negated commands discard the pending edit without changing the cart or an order.

Genie resolves stated allergies before searching or changing the cart. It asks one question when the allergen is missing or the catalogue cannot verify it. Recognized allergens apply for the chat session and are included in cart writes. Checkout evaluates them alongside saved cart and profile restrictions, including when the user mentions an allergy after an item has already been added.

Genie uses the rules interpreter in a keyless setup. In model mode, it sends bounded conversation context, eligible tool contracts and relevant tool results to a configurable OpenAI-compatible provider. Genie validates tool arguments and executes calls sequentially within turn limits. During text-only clarification, it can emit a complete, validated question while the provider stream is still open. Tool results and checkout text are rendered from authoritative server data. Catalogue descriptions are excluded from tool results. Cart writes pass through the same restriction checks and commerce transactions as external MCP writes.

Genie creates a checkout preview on request or after a cart edit. It renders the actual basket and waits for explicit approval. The server owns preview IDs, high-total acknowledgement and placement. It binds approval to the current review and can place a confirmed order without a model call. The browser receives tool activity, cart updates and authoritative checkout results over SSE.

When a provider call fails, Genie ends the turn. If a write may have succeeded, it reads persisted state to report what is known. The next user message starts a new turn. The eval checks the `mode` event for every turn and aggregates `usage` events across the conversation. A deterministic approval turn can have a model-mode label with no model usage.

LangSmith tracing is an optional, best-effort export of a turn span and its model and MCP child spans. It records allowlisted identifiers, timing, outcome categories and available usage. Chat text, profile fields, tool payloads, addresses, allergens, bearer tokens and confirmation IDs are excluded.

## REST surface

| Route | Purpose |
| --- | --- |
| `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout` | Account sessions |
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
