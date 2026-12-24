import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { app } from "../server/index.js";
import { createUser, db } from "../server/db.js";

const first = createUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
const second = createUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
const users = [first.user.id, second.user.id];
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve, reject) => {
  server.once("listening", resolve);
  server.once("error", reject);
});
const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
const clients = [];

function connect(token) {
  const client = new Client({ name: "twiggy-mcp-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  clients.push(client);
  return client.connect(transport).then(() => client);
}

after(async () => {
  for (const client of clients) await client.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  const remove = db.prepare("DELETE FROM users WHERE id = ?");
  for (const id of users) remove.run(id);
  db.close();
});

test("official MCP client sees typed tools and remains isolated by bearer user", async () => {
  const client = await connect(first.token);
  const listed = await client.listTools();
  assert.deepEqual(
    listed.tools.map((tool) => tool.name).sort(),
    ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"].sort()
  );

  const apiRestaurants = await fetch(`${endpoint.origin}/api/restaurants?veg=true`, {
    headers: { Authorization: `Bearer ${first.token}` }
  });
  assert.equal(apiRestaurants.status, 200);
  const restaurantResults = await apiRestaurants.json();
  assert.ok(restaurantResults.length > 0);
  const mcpRestaurants = await client.callTool({ name: "search_restaurants", arguments: { veg: true } });
  assert.ok(mcpRestaurants.structuredContent.result.length > 0);
  const invalidFilter = await fetch(`${endpoint.origin}/api/restaurants?veg=maybe`, {
    headers: { Authorization: `Bearer ${first.token}` }
  });
  assert.equal(invalidFilter.status, 400);

  const safeMenu = await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R001" } });
  assert.ok(safeMenu.structuredContent.result.length > 0);
  assert.ok(safeMenu.structuredContent.result.every((dish) => !dish.allergens.includes("peanut")));
  await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001" } });
  const preview = await client.callTool({ name: "preview_order", arguments: {} });
  const order = await client.callTool({
    name: "place_order",
    arguments: { confirmation_id: preview.structuredContent.result.confirmation_id }
  });
  assert.equal(order.structuredContent.result.status, "PLACED");
  const streamController = new AbortController();
  const statusStream = await fetch(`${endpoint.origin}/api/orders/${order.structuredContent.result.id}/stream`, {
    headers: { Authorization: `Bearer ${first.token}` }, signal: streamController.signal
  });
  assert.equal(statusStream.status, 200);
  const streamReader = statusStream.body.getReader();
  const statusEvent = await streamReader.read();
  assert.match(new TextDecoder().decode(statusEvent.value), /event: status/);
  await streamReader.cancel();

  const otherClient = await connect(second.token);
  const otherCart = await otherClient.callTool({ name: "view_cart", arguments: {} });
  assert.equal(otherCart.structuredContent.result.count, 0);
  const unauthenticated = await fetch(endpoint);
  assert.equal(unauthenticated.status, 401);
});

test("shared group links join contributors and restrict preview/place to the organizer", async () => {
  const api = `${endpoint.origin}/api`;
  const ownerHeaders = { Authorization: `Bearer ${first.token}`, "Content-Type": "application/json" };
  const memberHeaders = { Authorization: `Bearer ${second.token}`, "Content-Type": "application/json" };
  const created = await fetch(`${api}/groups`, { method: "POST", headers: ownerHeaders, body: "{}" });
  assert.equal(created.status, 201);
  const group = await created.json();

  const joined = await fetch(`${api}/groups/${group.id}`, { headers: memberHeaders });
  assert.equal(joined.status, 200);
  assert.equal((await joined.json()).member_count, 2);
  for (const [headers, expectedCount] of [[ownerHeaders, 1], [memberHeaders, 2]]) {
    const added = await fetch(`${api}/groups/${group.id}/items`, {
      method: "POST", headers, body: JSON.stringify({ dishId: "D0001" })
    });
    assert.equal(added.status, 201);
    assert.equal((await added.json()).count, expectedCount);
  }

  const deniedPreview = await fetch(`${api}/groups/${group.id}/preview`, {
    method: "POST", headers: memberHeaders, body: "{}"
  });
  assert.equal(deniedPreview.status, 403);
  const previewResponse = await fetch(`${api}/groups/${group.id}/preview`, {
    method: "POST", headers: ownerHeaders, body: "{}"
  });
  const preview = await previewResponse.json();
  const placed = await fetch(`${api}/groups/${group.id}/place`, {
    method: "POST", headers: ownerHeaders,
    body: JSON.stringify({ confirmationId: preview.confirmation_id })
  });
  assert.equal(placed.status, 201);
  assert.equal((await placed.json()).status, "PLACED");
});
