import assert from "node:assert/strict";
import { after, test } from "node:test";
import { authenticate, createUser, db, loginUser, registerUser, updateProfile } from "../server/db.js";
import {
  addGroupItem, addToCart, cancelOrder, createOrderGroup, dishes, getMenu, joinOrderGroup,
  placeOrder, placeOrderGroup, previewOrder, previewOrderGroup, restaurants, viewCart,
  viewOrderGroup
} from "../server/commerce.js";
import { processGenieMessage, processGenieRequest } from "../server/genie.js";

const createdUsers = [];
const profile = (overrides = {}) => ({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500, ...overrides });
function newUser(overrides) {
  const created = createUser(profile(overrides));
  createdUsers.push(created.user.id);
  return created.user;
}

after(() => {
  const remove = db.prepare("DELETE FROM users WHERE id = ?");
  for (const id of createdUsers) remove.run(id);
  db.close();
});

test("carts are isolated by user and unsafe dishes are blocked", () => {
  const first = newUser();
  const second = newUser();
  addToCart(first.id, "D0001");
  assert.equal(viewCart(first.id).count, 1);
  assert.equal(viewCart(second.id).count, 0);
  assert.throws(() => addToCart(first.id, "D0002"), /diet or allergen/);
});

test("registration, login, and bearer authentication return the saved user", () => {
  const session = registerUser({
    name: "Genie Tester",
    email: `tester-${Date.now()}@example.test`,
    password: "correct-horse-42",
    profile: profile({ city: "Mumbai", diet: "jain", allergens: ["peanut"] })
  });
  createdUsers.push(session.user.id);
  assert.equal(authenticate(session.token).id, session.user.id);
  const loggedIn = loginUser(session.user.email.toUpperCase(), "correct-horse-42");
  assert.equal(loggedIn.user.diet, "jain");
  assert.equal(authenticate(loggedIn.token).city, "Mumbai");
  assert.throws(() => loginUser(session.user.email, "incorrect-password"), /incorrect/);
});

test("allergen restrictions are enforced when adding a dish", () => {
  const user = newUser({ allergens: ["peanut"] });
  const unsafe = dishes.find((dish) => dish.allergens.includes("peanut") &&
    restaurants.find((restaurant) => restaurant.id === dish.restaurant_id)?.city === user.city);
  assert.ok(unsafe);
  assert.throws(() => addToCart(user.id, unsafe.id), /diet or allergen/);
});

test("order placement requires a single-use preview confirmation for the same user", () => {
  const user = newUser();
  const other = newUser();
  addToCart(user.id, "D0001");
  addToCart(other.id, "D0001");
  const preview = previewOrder(user.id);
  assert.throws(() => placeOrder(user.id, "not-a-confirmation"), /valid, unexpired confirmation/);
  assert.throws(() => placeOrder(other.id, preview.confirmation_id), /valid, unexpired confirmation/);
  const order = placeOrder(user.id, preview.confirmation_id);
  assert.equal(order.status, "PLACED");
  assert.equal(viewCart(user.id).count, 0);
  addToCart(user.id, "D0001");
  assert.throws(() => placeOrder(user.id, preview.confirmation_id), /valid, unexpired confirmation/);
});

test("expired confirmations cannot place an order", () => {
  const user = newUser();
  addToCart(user.id, "D0001");
  const preview = previewOrder(user.id);
  db.prepare("UPDATE confirmations SET expires_at = ? WHERE id = ?").run(Date.now() - 1, preview.confirmation_id);
  assert.throws(() => placeOrder(user.id, preview.confirmation_id), /valid, unexpired confirmation/);
});

test("orders over ₹2,000 require explicit extra confirmation", () => {
  const user = newUser();
  const expensive = dishes.find((dish) => dish.price >= 250 && dish.veg_type === "veg" &&
    restaurants.find((restaurant) => restaurant.id === dish.restaurant_id)?.city === user.city &&
    restaurants.find((restaurant) => restaurant.id === dish.restaurant_id)?.is_open);
  assert.ok(expensive);
  const quantity = Math.floor(2000 / expensive.price) + 1;
  addToCart(user.id, expensive.id, quantity);
  const preview = previewOrder(user.id);
  assert.ok(preview.total > 2000);
  assert.throws(() => placeOrder(user.id, preview.confirmation_id), /explicit confirmation/);
  assert.equal(placeOrder(user.id, preview.confirmation_id, true).status, "PLACED");
});

test("closed restaurants cannot receive cart additions", () => {
  const closed = restaurants.find((restaurant) => !restaurant.is_open);
  assert.ok(closed);
  const user = newUser({ city: closed.city });
  const dish = dishes.find((item) => item.restaurant_id === closed.id && item.veg_type === "veg");
  assert.ok(dish);
  assert.throws(() => addToCart(user.id, dish.id), /closed/);
});

test("Genie clarifies underspecified requests and does not add allergens", () => {
  const user = newUser();
  const clarification = processGenieMessage(user.id, { message: "something nice" });
  assert.equal(clarification.needs_clarification, true);
  const allergenDish = dishes.find((dish) => dish.allergens.includes("peanut") &&
    restaurants.find((restaurant) => restaurant.id === dish.restaurant_id)?.city === user.city);
  const result = processGenieMessage(user.id, { message: `something like ${allergenDish.name}, but no peanut` });
  assert.ok(result.cart.items.every((item) => !item.allergens.includes("peanut")));
});

test("Genie remembers a safe usual dish and understands a Hinglish request", () => {
  const user = newUser();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    addToCart(user.id, "D0001");
    placeOrder(user.id, previewOrder(user.id).confirmation_id);
  }
  const usual = processGenieMessage(user.id, { message: "your usual" });
  assert.equal(usual.cart.items[0].dish_id, "D0001");
  assert.match(usual.reply, /Here's your cart/);

  const hinglishUser = newUser({ allergens: ["peanut"] });
  const hinglish = processGenieMessage(hinglishUser.id, { message: "Mujhe paneer chahiye, bina peanut, 500 ke andar" });
  assert.match(hinglish.reply, /Aapka cart|Mujhe yeh exact dish/);
  assert.ok(hinglish.cart.items.every((item) => !item.allergens.includes("peanut")));
});

test("opt-in model tools use commerce guardrails and always preview cart mutations", async () => {
  const user = newUser();
  const previousKey = process.env.GENIE_LLM_API_KEY;
  const previousBaseUrl = process.env.GENIE_LLM_BASE_URL;
  const previousModel = process.env.GENIE_LLM_MODEL;
  const originalFetch = globalThis.fetch;
  process.env.GENIE_LLM_API_KEY = "test-key";
  process.env.GENIE_LLM_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
  process.env.GENIE_LLM_MODEL = "gemini-3.5-flash-lite";
  let responseIndex = 0;
  let exposedMcpTools = [];
  let requestUrl;
  let requestHeaders;
  let requestedModel;
  globalThis.fetch = async (url, options) => {
    responseIndex += 1;
    requestUrl = url;
    requestHeaders = options.headers;
    const requestBody = JSON.parse(options.body);
    requestedModel = requestBody.model;
    exposedMcpTools = requestBody.tools.map((tool) => tool.function.name);
    const message = responseIndex === 1
      ? { tool_calls: [{ id: "call_add", function: { name: "add_to_cart", arguments: '{"dish_id":"D0001"}' } }] }
      : { content: "I added that to your cart." };
    return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
  };
  try {
    const result = await processGenieRequest(user.id, { message: "Add something vegetarian" });
    assert.equal(result.needs_confirmation, true);
    assert.equal(result.cart.count, 1);
    assert.equal(requestUrl, process.env.GENIE_LLM_BASE_URL);
    assert.equal(requestHeaders.Authorization, "Bearer test-key");
    assert.equal(requestedModel, "gemini-3.5-flash-lite");
    assert.deepEqual(exposedMcpTools.sort(), [
      "add_to_cart", "cancel_order", "get_menu", "place_order",
      "preview_order", "search_restaurants", "track_order", "view_cart"
    ]);
    assert.ok(result.trace.some((event) => event.name === "preview_order"));

    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: {
      tool_calls: [{ id: "call_unsafe", function: { name: "add_to_cart", arguments: '{"dish_id":"D0002"}' } }]
    } }] }), { status: 200 });
    await assert.rejects(processGenieRequest(user.id, { message: "Add it" }), /diet or allergen/);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.GENIE_LLM_API_KEY;
    else process.env.GENIE_LLM_API_KEY = previousKey;
    if (previousBaseUrl === undefined) delete process.env.GENIE_LLM_BASE_URL;
    else process.env.GENIE_LLM_BASE_URL = previousBaseUrl;
    if (previousModel === undefined) delete process.env.GENIE_LLM_MODEL;
    else process.env.GENIE_LLM_MODEL = previousModel;
  }
});

test("repeated model tool calls fall back safely for allergen-constrained requests", async () => {
  const user = newUser({ diet: "nonveg", allergens: ["shellfish"], city: "Chennai" });
  const previousKey = process.env.GENIE_LLM_API_KEY;
  const previousBaseUrl = process.env.GENIE_LLM_BASE_URL;
  const previousModel = process.env.GENIE_LLM_MODEL;
  const originalFetch = globalThis.fetch;
  process.env.GENIE_LLM_API_KEY = "test-key";
  process.env.GENIE_LLM_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
  process.env.GENIE_LLM_MODEL = "gemini-3.5-flash-lite";
  let responseIndex = 0;
  globalThis.fetch = async () => {
    responseIndex += 1;
    return new Response(JSON.stringify({ choices: [{ message: {
      tool_calls: [{
        id: `call_search_${responseIndex}`,
        function: {
          name: "search_restaurants",
          arguments: '{"city":"Chennai","query":"prawn"}'
        }
      }]
    } }] }), { status: 200 });
  };
  try {
    const result = await processGenieRequest(user.id, { message: "I want prawn curry" });
    assert.equal(responseIndex, 2);
    assert.equal(result.model_fallback, true);
    assert.equal(result.no_safe_option, true);
    assert.match(result.reply, /built-in planner/i);
    assert.equal(result.cart.count, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.GENIE_LLM_API_KEY;
    else process.env.GENIE_LLM_API_KEY = previousKey;
    if (previousBaseUrl === undefined) delete process.env.GENIE_LLM_BASE_URL;
    else process.env.GENIE_LLM_BASE_URL = previousBaseUrl;
    if (previousModel === undefined) delete process.env.GENIE_LLM_MODEL;
    else process.env.GENIE_LLM_MODEL = previousModel;
  }
});

test("Jain users cannot add a non-Jain dish", () => {
  const user = newUser({ diet: "jain" });
  const nonJain = getMenu(user.id, "R001", { safe_only: false }).find((dish) => !dish.jain_friendly);
  assert.ok(nonJain);
  assert.throws(() => addToCart(user.id, nonJain.id), /diet or allergen/);
});

test("delivery ETA uses saved location coordinates when available", () => {
  const user = newUser();
  const restaurant = restaurants.find((item) => item.city === user.city && item.is_open &&
    getMenu(user.id, item.id).length > 0);
  assert.ok(restaurant);
  const before = getMenu(user.id, restaurant.id)[0].eta_minutes;
  updateProfile(user.id, { lat: restaurant.lat, lng: restaurant.lng });
  const after = getMenu(user.id, restaurant.id)[0].eta_minutes;
  assert.ok(after < before);
});

test("cancellation is limited to eligible order states", () => {
  const user = newUser();
  addToCart(user.id, "D0001");
  const order = placeOrder(user.id, previewOrder(user.id).confirmation_id);
  assert.equal(cancelOrder(user.id, order.id).status, "CANCELLED");
});

test("group order shares a safe restaurant cart and checkout is organizer-confirmed", () => {
  const owner = newUser();
  const member = newUser();
  const group = createOrderGroup(owner.id);
  joinOrderGroup(group.id, member.id);
  addGroupItem(group.id, owner.id, "D0001");
  addGroupItem(group.id, member.id, "D0001", 2);
  assert.equal(viewOrderGroup(group.id, owner.id).count, 3);
  assert.throws(() => previewOrderGroup(group.id, member.id), /organizer/);
  const preview = previewOrderGroup(group.id, owner.id);
  assert.throws(() => placeOrderGroup(group.id, owner.id, "invalid"), /valid, unexpired confirmation/);
  const order = placeOrderGroup(group.id, owner.id, preview.confirmation_id);
  assert.equal(order.status, "PLACED");
  assert.equal(viewOrderGroup(group.id, owner.id).status, "PLACED");
  assert.throws(() => addGroupItem(group.id, member.id, "D0001"), /no longer open/);
});

test("group orders enforce each contributor's diet and restaurant consistency", () => {
  const owner = newUser();
  const group = createOrderGroup(owner.id);
  addGroupItem(group.id, owner.id, "D0001");
  const baseRestaurant = dishes.find((dish) => dish.id === "D0001").restaurant_id;
  const nonVegDish = dishes.find((dish) => dish.restaurant_id === baseRestaurant && dish.veg_type !== "veg");
  if (nonVegDish) {
    const member = newUser({ diet: "veg" });
    joinOrderGroup(group.id, member.id);
    assert.throws(() => addGroupItem(group.id, member.id, nonVegDish.id), /diet or allergen/);
  }
  const differentRestaurantDish = dishes.find((dish) => dish.veg_type === "veg" &&
    dish.restaurant_id !== baseRestaurant &&
    restaurants.find((restaurant) => restaurant.id === dish.restaurant_id)?.city === owner.city &&
    restaurants.find((restaurant) => restaurant.id === dish.restaurant_id)?.is_open);
  if (differentRestaurantDish) {
    assert.throws(() => addGroupItem(group.id, owner.id, differentRestaurantDish.id), /one restaurant/);
  }
});
