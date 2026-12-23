# Architecture

```mermaid
flowchart LR
    Browser -->|Chat SSE| Genie
    Genie -->|Streamable HTTP| MCP
    External[External MCP client] -->|Bearer token| MCP
    MCP --> Commerce
    REST[Twiggy REST API] --> Commerce
    Commerce --> Catalogue[Dataset JSON]
    Commerce --> SQLite[(SQLite)]
    Genie -->|Conversation state| SQLite
    Browser -->|Order status SSE| REST
```

## Commerce boundaries

The HTTP entry points resolve an account from an opaque bearer token. SQLite stores a digest of each token and its expiry. Account passwords use salted scrypt. The authenticated account determines the scope of every cart, confirmation, conversation and order query.

The restaurant and dish JSON files preserve the dataset IDs. Search projects structured catalogue fields and leaves descriptions outside all tool and REST responses. Restaurant availability follows the dataset's `is_open` flag. Search filters use dish matches for price, spice, diet, allergens and ETA, and restaurant records for cuisine and rating. ETA adds preparation time to an estimated road distance derived from the restaurant and delivery coordinates. A cart uses its slowest dish ETA and has one restaurant.

A cart mutation validates the entire resulting cart, including previously added items. Additional cart restrictions can tighten diet, allergens, total or ETA. The profile and catalogue are checked again on preview and placement. For allergy checks, commerce combines the dataset's tags with allergen terms in dish names. It declines cart writes when an allergen falls outside the dataset's supported vocabulary. The dataset models listed ingredients and does not provide cross-contact information.

## Confirmation and orders

Each preview creates an opaque ID tied to the user and cart revision for five minutes. A replacement preview, cart mutation or profile edit revokes outstanding IDs. Above ₹2,000, the first ID can only acknowledge the high total and produce a fresh preview. An order can consume only the fresh ID.

Placement checks the confirmation, inserts the order snapshot, empties the cart and invalidates the ID in one SQLite transaction. Concurrent requests against the same ID can create at most one order. The snapshot retains the reviewed address, ETA, dish quantities and costs.

The simulator maps elapsed time since placement to `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` in 15-second stages. Cancellation is available before preparation and is stored as a terminal state. The browser subscribes to authenticated SSE events for its active order.

## Genie decisions

Genie keeps the most recent preview and clarification context per user. It asks one question when a request is vague or when a cart edit lacks a unique target. A food request with enough detail searches for eligible dishes. A cart edit uses the same MCP tool as an external client, then generates a fresh preview. Only an explicit approval on a turn with an active preview reaches the placement path.

The optional model converts otherwise unrecognized messages into a validated set of food terms. Genie sends the user's message to the configured provider when this fallback is needed. Dataset descriptions, profile data, confirmation IDs and tool outputs stay within Twiggy. The model has no access to checkout.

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
