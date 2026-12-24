# Twiggy Genie

Order from Twiggy through a safety-first chat assistant or any Streamable HTTP MCP client. The app includes the supplied 120 restaurants, 3,000 dishes, and 40 sample intents.

## Run locally

Requirements: Node.js 20 or newer.

```powershell
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000). Choose **Try the demo** to create a fresh session, or create an account with an email and password. The demo profile is stored in the local SQLite database like other users.

The supplied dataset is in `data/twiggy_genie_v1`. Runtime data is stored in `data/twiggy.sqlite` and is ignored by Git.

## What is included

- **Auth and profiles:** account registration/login, random bearer tokens stored as SHA-256 hashes, diet, allergens, city, address, and budget.
- **Commerce API:** city-aware restaurant/menu search, prep + distance ETA (using browser location when allowed), isolated carts and orders, closed-restaurant checks, preview/confirmation checkout, cancellation, and a progressing order simulator.
- **MCP:** official TypeScript SDK Streamable HTTP endpoint at `POST /mcp`; eight typed tools; each request is authorized against its bearer token.
- **Genie:** safe conversational ordering, multi-turn cart edits, safe "usual" suggestions based on the user's own order history, Roman Hinglish request handling, visible tool traces, and a live cart. With an optional OpenAI-compatible model configured, Genie obtains its function definitions from the MCP server and calls them through the official MCP SDK's in-memory client transport; without a key, it uses the local planner.
- **Group orders:** invite links let up to eight same-city users contribute safe dishes from one restaurant. Each contributor's diet and allergens are checked; only the organizer can preview and place the order.
- **Live and voice UX:** order status is pushed to the chat over authenticated SSE. Browser speech-recognition and speech-synthesis controls are available where supported; time-of-day suggestions adapt in the UI.
- **Guardrails:** diet/allergen checks run in the commerce layer on every cart mutation and again at preview and placement. Confirmations are single-use, tied to the exact cart and user, and expire after five minutes. Orders above ₹2,000 require an additional explicit confirmation. Restaurant descriptions are not exposed as agent instructions or returned in search results.
- **Evaluations:** sample-intent runner reports task success, safety violations, tool calls, latency, and model cost.

### Optional model provider

The local planner is used unless `GENIE_LLM_API_KEY` is set. Gemini AI Studio works through Google's OpenAI-compatible Chat Completions endpoint. Open the root `.env` file and paste your AI Studio API key after `GENIE_LLM_API_KEY=`:

```dotenv
GENIE_LLM_API_KEY=paste-your-gemini-api-key-here
GENIE_LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/chat/completions
GENIE_LLM_MODEL=gemini-3.5-flash-lite
```

Save `.env`, then run:

```powershell
npm start
```

Use the model ID available to your AI Studio key if `gemini-3.5-flash-lite` is not listed. `.env` is excluded from Git; never share or commit your API key. To use another OpenAI-compatible provider instead, set its Chat Completions URL and model in `.env`:

```dotenv
GENIE_LLM_API_KEY=your-local-provider-key
GENIE_LLM_BASE_URL=https://api.openai.com/v1/chat/completions
GENIE_LLM_MODEL=gpt-4o-mini
```

Keep credentials in local environment variables; never commit them. When enabled, the configured provider receives the user's request, profile safety constraints, and structured tool results. Restaurant descriptions are omitted. Commerce-layer checks remain authoritative, and the model cannot place an order without the exact preview confirmation supplied after the user says yes.

If a model repeats a tool call or reaches the tool-step limit, Genie marks the response with `model_fallback: true` and uses the built-in planner when no cart change has occurred. If the cart has changed, it prepares the current cart for review instead.

For cost reporting with another model/provider, optionally set `GENIE_LLM_INPUT_COST_PER_MILLION` and `GENIE_LLM_OUTPUT_COST_PER_MILLION` to that provider's USD token rates. The default OpenAI `gpt-4o-mini` configuration uses an approximate rate; custom endpoints without configured rates report the estimate as unavailable instead of claiming zero.

## API

All endpoints below except token creation, account registration, login, and health require `Authorization: Bearer <token>`.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/eval/token` | Create a fresh evaluation user; accepts the profile JSON shown below and returns `{"token":"..."}` |
| `POST` | `/api/auth/register` | Create an account with `name`, `email`, `password`, and `profile` |
| `POST` | `/api/auth/login` | Log in with email/password |
| `GET`, `PATCH` | `/api/profile` | Read or update the authenticated profile |
| `GET` | `/api/restaurants` | Search with `city`, `cuisine`, `query`, `veg`, `min_rating`, `max_price`, `max_eta_minutes` |
| `GET` | `/api/restaurants/:id/menu` | Read a menu; safe items only by default |
| `GET`, `POST` | `/api/cart`, `/api/cart/items` | View or add cart lines |
| `PATCH`, `DELETE` | `/api/cart/items/:dishId` | Set quantity or remove a line |
| `POST` | `/api/orders/preview` | Preview a cart and issue a confirmation id |
| `POST`, `GET` | `/api/orders` | Place an order or list the user's orders |
| `GET`, `DELETE` | `/api/orders/:id` | Track or cancel an eligible order |
| `GET` | `/api/orders/:id/stream` | Stream authenticated order-status changes as SSE |
| `POST`, `GET` | `/api/groups`, `/api/groups/:id` | Create or join a shared group order |
| `GET` | `/api/groups/:id/restaurants` | List restaurants available to group members |
| `GET` | `/api/groups/:id/restaurants/:restaurantId/menu` | Read a member-safe group menu |
| `POST` | `/api/groups/:id/items` | Add a contributor-validated dish |
| `POST` | `/api/groups/:id/preview`, `/api/groups/:id/place` | Organizer-only preview and confirmed checkout |
| `POST` | `/api/chat/stream` | Stream a Genie response and tool-call events as SSE |

Example evaluation token:

```powershell
$profile = @{ diet = "veg"; allergens = @("peanut"); city = "Bengaluru"; budget = 500 } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token -ContentType "application/json" -Body $profile
```

The request also accepts `{"profile": { ... }}`. Supported diets are `veg`, `jain`, `eggetarian`, and `nonveg`; supported cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune. Optional address coordinates improve ETA accuracy.

## MCP client setup

Configure an MCP client for Streamable HTTP URL `http://localhost:3000/mcp` and add the header `Authorization: Bearer <token>`. Generate a token using `/api/eval/token` as above. The server exposes:

`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

For example, the client can call `preview_order`, show its result to the user, and then call `place_order` with the returned `confirmation_id` only after the user says yes. The order tool rejects missing, expired, reused, cross-user, or stale-cart confirmation ids. The Genie agent uses this same registered tool set through the SDK; it does not duplicate tool implementations.

## Verification

```powershell
npm test
npm run eval
```

The evaluation uses the local planner by default, even if an API key is configured, so it does not spend provider quota. To explicitly run the evaluation against your configured model in PowerShell:

```powershell
$env:GENIE_EVAL_USE_LLM = "true"
npm run eval
Remove-Item Env:GENIE_EVAL_USE_LLM
```

Latest run against all 40 supplied intents:

| Metric | Result |
|---|---:|
| Sample tasks completed as specified | 37/40 (93%) |
| Diet/allergen/budget constraint violations | 0 |
| Average tool calls per request | 2.60 |
| Average local planner latency | 4.36 ms |
| Estimated model cost (local mode) | $0.00 |

The three uncompleted exact-dish requests ask for Paneer Biryani in Pune and Chicken Biryani in Delhi/Pune, where the provided menus contain no matching dish. Genie declines to silently substitute and asks the user what alternative they want. The 37/40 figure is the strict expected-outcome count; these three cases are reported as misses, not silently counted as orders. These metrics are from local mode with no model key; latency excludes browser/network time and the cost is zero because no paid model is called.

## Order lifecycle

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. The local simulator advances one step every 12 seconds. Cancellation is allowed only in `PLACED` or `ACCEPTED`.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for data boundaries, flows, and safety decisions.
