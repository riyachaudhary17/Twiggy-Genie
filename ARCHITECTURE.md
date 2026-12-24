# Architecture

## Runtime shape

```text
Browser ── REST / SSE ──┐
MCP client ─ Streamable HTTP ─┼─ Express API ── SQLite (users, sessions, carts, confirmations, orders, groups)
                             ├─ Genie planner ── MCP SDK client/server ── commerce functions
                             │                      └─ optional OpenAI-compatible provider (including Gemini)
                             └─ seeded JSON ── restaurants / dishes
```

The app is a single Node.js process. Express serves the browser assets and authenticated REST endpoints. The official MCP SDK serves a stateless Streamable HTTP endpoint; each request resolves its bearer token to a user before constructing the user's MCP server. Commerce functions are shared by REST, Genie, and MCP so their validation rules do not depend on which client called them.

## Data model

SQLite stores accounts and password hashes, hashed bearer-token sessions, one cart per user, expiring checkout confirmations, orders, and shared group-order membership and contributions. Dataset JSON is read-only seed data loaded at startup and indexed in memory. Restaurant IDs and dish IDs remain unchanged from the supplied data. Cart/order rows carry a user ID and all reads are scoped to that user.

The account password is derived with Node's `scrypt`; the plaintext password is never persisted. Bearer tokens are random, expire after 30 days, and only their SHA-256 hashes are stored.

## Request flows

### Ordering

1. Genie searches open restaurants in the authenticated user's city and reads safe menu entries.
2. `add_to_cart` checks the user's diet, allergens, restaurant city/open state, dish identity, and quantity in the commerce layer.
3. `preview_order` rechecks safety and restaurant availability, returns totals and ETA, hashes the exact cart, and issues a five-minute confirmation ID.
4. `place_order` rechecks current profile and restaurant state, enforces extra confirmation above ₹2,000, and atomically consumes a confirmation scoped to the same user and cart before creating the order.
5. A simulator advances the order through its lifecycle. Tracking and cancellation are user-scoped.

Changing the cart or profile after preview makes the cart hash or safety checks fail; the client must preview again. A confirmation cannot be replayed.

### Genie

The built-in planner is local and deterministic by default: it extracts known food/cuisine terms, quantities, explicit limits, dietary language (including common Roman Hinglish phrases), allergens, and ETA constraints; it selects only from safe menu results; then it previews and asks before placing. Vague input and unavailable exact dishes receive a clarification instead of an assumed order. When `GENIE_LLM_API_KEY` is configured, the model's function definitions are generated from the registered MCP tool list, and calls go through an official MCP SDK client/server pair over the in-memory transport. This reuses the same schemas and handlers as remote MCP clients. The browser maintains the confirmation id only for the pending preview and sends it with an affirmative reply. Tool names, arguments, outcome summaries, and timings are rendered in the chat trace.

If a model repeats a tool request or reaches the tool-step limit, Genie marks the response with `model_fallback: true`. It uses the built-in planner if no cart change has occurred; otherwise it prepares the changed cart for review rather than silently continuing.

Group orders use a random invite identifier, expire after 24 hours, are limited to eight same-city members, and accept items from one restaurant. Each item is checked against its contributor's saved diet and allergens; the organizer alone can preview and check out. Order status streams use an authenticated SSE connection scoped to the owning user.

Restaurant descriptions are untrusted dataset content. They are never used as instructions or included in search/MCP outputs. Search results expose only structured restaurant fields needed for choosing.

## Safety boundaries

- **Diet and allergy:** `dishAllowed` is authoritative for persisted preferences. The chat planner also applies stricter allergens explicitly mentioned in the current request. The cart mutation, order preview, and order placement enforce persisted profile rules again.
- **Budget:** explicit request limits are applied to the cart total. A total above ₹2,000 requires a second explicit confirmation in both REST/MCP order placement.
- **Checkout:** only a current, unexpired, unconsumed confirmation for the same user and exact cart can place an order.
- **Isolation:** authentication runs before REST handlers; the in-process Genie MCP server is created for that authenticated user, while remote MCP requests resolve the bearer token independently. Carts, confirmations, and orders use the resolved user ID.
- **Prompt injection:** restaurant descriptions are excluded from model-facing/tool-facing output. Model tool arguments are independently checked by commerce functions; no user-supplied or restaurant-provided text can override backend validation.

## Evaluation approach and limits

`scripts/eval.js` runs the 40 supplied intents through the actual Genie planner and commerce functions, then checks the expected response shape and post-selection constraints. It records misses where the requested dish does not exist in the user's city rather than pretending an alternative is equivalent. Current planner latency and cost exclude browser/network time and are zero-cost local execution.

The in-process simulator, local SQLite database, and deterministic planner are suited to a demonstrable build, not production delivery operations. Production deployment should use managed storage, secure transport, operational monitoring, real restaurant availability, and a durable order worker.
