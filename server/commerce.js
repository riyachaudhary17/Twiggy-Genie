import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConfirmation, createOrder, db, getCart, getOrder, getUser, listOrders,
  saveCart, setOrderStatus, consumeConfirmation
} from "./db.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataset = path.join(root, "data", "twiggy_genie_v1");
export const restaurants = JSON.parse(readFileSync(path.join(dataset, "restaurants.json"), "utf8"));
export const dishes = JSON.parse(readFileSync(path.join(dataset, "dishes.json"), "utf8"));
export const intents = JSON.parse(readFileSync(path.join(dataset, "intents.json"), "utf8"));
const restaurantById = new Map(restaurants.map((item) => [item.id, item]));
const dishById = new Map(dishes.map((item) => [item.id, item]));
const cityCoordinates = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567]
};

const norm = (value) => String(value ?? "").toLowerCase().replace(/[_-]+/g, " ").trim();
const distanceKm = (aLat, aLng, bLat, bLng) => {
  const radians = (value) => value * Math.PI / 180;
  const dLat = radians(bLat - aLat);
  const dLng = radians(bLng - aLng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(radians(aLat)) * Math.cos(radians(bLat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
};

export function etaFor(restaurant, dish, user) {
  const [lat, lng] = cityCoordinates[user.city] ?? cityCoordinates.Bengaluru;
  const userLat = user.lat ?? lat;
  const userLng = user.lng ?? lng;
  const distance = distanceKm(userLat, userLng, restaurant.lat, restaurant.lng);
  return dish.prep_minutes + Math.ceil(distance * 2.5 + 8);
}

export function dishAllowed(dish, user) {
  if (!dish || !user) return false;
  if (user.diet === "veg" && dish.veg_type !== "veg") return false;
  if (user.diet === "eggetarian" && dish.veg_type === "nonveg") return false;
  if (user.diet === "jain" && (dish.veg_type !== "veg" || !dish.jain_friendly)) return false;
  const blocked = new Set(user.allergens.map(norm));
  return !dish.allergens.some((allergen) => blocked.has(norm(allergen)));
}

export function searchRestaurants(userId, filters = {}) {
  const user = getUser(userId);
  if (!user) throw new Error("User not found.");
  const city = filters.city ?? user.city;
  const maxPrice = filters.max_price ?? filters.maxPrice;
  const minRating = filters.min_rating ?? filters.minRating ?? 0;
  const maxEta = filters.max_eta_minutes ?? filters.maxEta;
  const query = norm(filters.query);
  return restaurants.filter((restaurant) => {
    if (restaurant.city.toLowerCase() !== String(city).toLowerCase()) return false;
    if (filters.cuisine && norm(restaurant.cuisine) !== norm(filters.cuisine)) return false;
    if (filters.open_only !== false && !restaurant.is_open) return false;
    if (restaurant.rating < minRating) return false;
    if (query && !norm(`${restaurant.name} ${restaurant.cuisine}`).includes(query)) return false;
    const menu = dishes.filter((dish) => dish.restaurant_id === restaurant.id);
    const eligible = menu.filter((dish) => dishAllowed(dish, user) && (!maxPrice || dish.price <= maxPrice));
    if (filters.veg === true && !eligible.some((dish) => dish.veg_type === "veg")) return false;
    if (filters.veg === false && !eligible.some((dish) => dish.veg_type !== "veg")) return false;
    if (maxPrice && !eligible.length) return false;
    if (maxEta && !eligible.some((dish) => etaFor(restaurant, dish, user) <= maxEta)) return false;
    return true;
  }).map((restaurant) => ({
    id: restaurant.id, name: restaurant.name, city: restaurant.city, cuisine: restaurant.cuisine,
    rating: restaurant.rating, is_open: restaurant.is_open, price_band: restaurant.price_band
  })).sort((a, b) => b.rating - a.rating);
}

export function getMenu(userId, restaurantId, filters = {}) {
  const user = getUser(userId);
  const restaurant = restaurantById.get(restaurantId);
  if (!restaurant) throw new Error("Restaurant not found.");
  if (restaurant.city.toLowerCase() !== user.city.toLowerCase()) {
    throw new Error("This restaurant does not serve your selected city.");
  }
  return dishes.filter((dish) => dish.restaurant_id === restaurantId)
    .filter((dish) => filters.safe_only === false || dishAllowed(dish, user))
    .map((dish) => ({ ...dish, eta_minutes: etaFor(restaurant, dish, user) }));
}

function cartDetails(userId) {
  const user = getUser(userId);
  const items = getCart(userId).map((line) => {
    const dish = dishById.get(line.dishId);
    const restaurant = restaurantById.get(dish.restaurant_id);
    return {
      dish_id: dish.id, name: dish.name, restaurant_id: restaurant.id,
      restaurant: restaurant.name, quantity: line.quantity, unit_price: dish.price,
      line_total: dish.price * line.quantity, allergens: dish.allergens,
      veg_type: dish.veg_type, jain_friendly: dish.jain_friendly,
      eta_minutes: etaFor(restaurant, dish, user)
    };
  });
  return {
    items, total: items.reduce((sum, item) => sum + item.line_total, 0),
    eta_minutes: items.length ? Math.max(...items.map((item) => item.eta_minutes)) : 0,
    count: items.reduce((sum, item) => sum + item.quantity, 0)
  };
}

export function viewCart(userId) {
  return cartDetails(userId);
}

export function addToCart(userId, dishId, quantity = 1, constraints = {}) {
  const user = getUser(userId);
  const dish = dishById.get(dishId);
  if (!dish) throw new Error("Dish not found.");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new Error("Quantity must be between 1 and 20.");
  if (!dishAllowed(dish, user)) {
    throw new Error("That dish conflicts with your saved diet or allergen profile, so it was not added.");
  }
  const extraAllergens = (constraints.allergens ?? []).map(norm);
  if (dish.allergens.some((allergen) => extraAllergens.includes(norm(allergen)))) {
    throw new Error("That dish conflicts with an allergen you mentioned in this conversation, so it was not added.");
  }
  if (constraints.vegOnly && dish.veg_type !== "veg") {
    throw new Error("That dish does not meet the vegetarian constraint in this request.");
  }
  if (constraints.jainOnly && (dish.veg_type !== "veg" || !dish.jain_friendly)) {
    throw new Error("That dish does not meet the Jain constraint in this request.");
  }
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (!restaurant.is_open) throw new Error("This restaurant is closed and cannot accept orders.");
  if (restaurant.city.toLowerCase() !== user.city.toLowerCase()) throw new Error("This restaurant does not serve your selected city.");
  if (constraints.etaLimitMinutes && etaFor(restaurant, dish, user) > constraints.etaLimitMinutes) {
    throw new Error(`That dish cannot meet your ${constraints.etaLimitMinutes} minute delivery limit.`);
  }
  const existing = getCart(userId);
  if (existing.length && existing.some((line) => dishById.get(line.dishId).restaurant_id !== restaurant.id)) {
    throw new Error("A cart can contain dishes from one restaurant. Clear the cart before switching restaurants.");
  }
  if (constraints.replaceDishId) {
    const replaceIndex = existing.findIndex((item) => item.dishId === constraints.replaceDishId);
    if (replaceIndex < 0) throw new Error("The dish to replace is no longer in your cart.");
    existing.splice(replaceIndex, 1);
  }
  const line = existing.find((item) => item.dishId === dishId);
  if (line && constraints.setQuantity) line.quantity = quantity;
  else if (line) line.quantity += quantity;
  else existing.push({ dishId, quantity });
  if (existing.some((item) => item.quantity > 20)) throw new Error("A maximum of 20 of each dish can be ordered.");
  if (constraints.budgetLimit !== undefined &&
      existing.reduce((total, item) => total + dishById.get(item.dishId).price * item.quantity, 0) > constraints.budgetLimit) {
    throw new Error(`That addition would put the cart over your requested ₹${constraints.budgetLimit} budget.`);
  }
  saveCart(userId, existing);
  return cartDetails(userId);
}

export function updateCart(userId, dishId, quantity) {
  const lines = getCart(userId);
  const line = lines.find((item) => item.dishId === dishId);
  if (!line) throw new Error("That dish is not in your cart.");
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 20) throw new Error("Quantity must be between 0 and 20.");
  if (quantity === 0) saveCart(userId, lines.filter((item) => item.dishId !== dishId));
  else {
    line.quantity = quantity;
    saveCart(userId, lines);
  }
  return cartDetails(userId);
}

export function clearCart(userId) {
  saveCart(userId, []);
  return cartDetails(userId);
}

export function previewOrder(userId) {
  const cart = cartDetails(userId);
  if (!cart.items.length) throw new Error("Your cart is empty.");
  for (const item of cart.items) {
    const restaurant = restaurantById.get(item.restaurant_id);
    if (!restaurant.is_open) throw new Error(`${restaurant.name} is closed and cannot accept orders.`);
    if (restaurant.city.toLowerCase() !== getUser(userId).city.toLowerCase()) {
      throw new Error("This restaurant does not serve your selected city.");
    }
    if (!dishAllowed(dishById.get(item.dish_id), getUser(userId))) throw new Error("Your cart no longer matches your dietary profile.");
  }
  const cartHash = createHash("sha256").update(JSON.stringify(getCart(userId))).digest("hex");
  const confirmationId = createConfirmation(userId, cartHash);
  return {
    confirmation_id: confirmationId, expires_in_seconds: 300, ...cart,
    requires_extra_confirmation: cart.total > 2000,
    message: cart.total > 2000 ? "This order is over ₹2,000. Ask the user to confirm this amount explicitly." : "Review this cart and confirm before placing the order."
  };
}

export function placeOrder(userId, confirmationId, confirmOver2000 = false) {
  const cart = cartDetails(userId);
  if (!cart.items.length) throw new Error("Your cart is empty.");
  const user = getUser(userId);
  for (const item of cart.items) {
    const restaurant = restaurantById.get(item.restaurant_id);
    if (!restaurant.is_open) throw new Error(`${restaurant.name} is closed and cannot accept orders.`);
    if (restaurant.city.toLowerCase() !== user.city.toLowerCase()) {
      throw new Error("This restaurant does not serve your selected city.");
    }
    if (!dishAllowed(dishById.get(item.dish_id), user)) {
      throw new Error("Your cart no longer matches your dietary profile.");
    }
  }
  if (cart.total > 2000 && confirmOver2000 !== true) {
    throw new Error("This total is over ₹2,000. Ask the user for explicit confirmation before placing it.");
  }
  const id = `TW${randomBytes(6).toString("hex").toUpperCase()}`;
  const cartHash = createHash("sha256").update(JSON.stringify(getCart(userId))).digest("hex");
  return db.transaction(() => {
    if (!confirmationId || !consumeConfirmation(confirmationId, userId, cartHash)) {
      throw new Error("A valid, unexpired confirmation for this exact cart is required.");
    }
    const order = createOrder({
      id, user_id: userId, status: "PLACED", items: cart.items, total: cart.total,
      eta_minutes: cart.eta_minutes, created_at: Date.now(), updated_at: Date.now()
    });
    saveCart(userId, []);
    return order;
  })();
}

export function trackOrder(userId, orderId) {
  const order = getOrder(orderId, userId);
  if (!order) throw new Error("Order not found.");
  return order;
}

export function cancelOrder(userId, orderId) {
  const order = getOrder(orderId, userId);
  if (!order) throw new Error("Order not found.");
  if (!["PLACED", "ACCEPTED"].includes(order.status)) throw new Error(`An order in ${order.status} cannot be cancelled.`);
  return setOrderStatus(orderId, userId, "CANCELLED");
}

export function getOrders(userId) {
  return listOrders(userId);
}

export function createOrderGroup(ownerId, name = "Friends' table") {
  const owner = getUser(ownerId);
  const id = `grp_${randomBytes(24).toString("base64url")}`;
  const now = Date.now();
  db.prepare(`INSERT INTO order_groups (id, owner_id, name, city, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'OPEN', ?, ?)`).run(id, ownerId, name, owner.city, now, now + 24 * 60 * 60 * 1000);
  db.prepare("INSERT INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)")
    .run(id, ownerId, now);
  return getOrderGroup(id);
}

function getOrderGroup(groupId) {
  return db.prepare("SELECT * FROM order_groups WHERE id = ?").get(groupId) ?? null;
}

export function joinOrderGroup(groupId, userId) {
  const group = getOrderGroup(groupId);
  if (!group) throw new Error("Group order not found.");
  const member = db.prepare("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?").get(groupId, userId);
  if (member) return group;
  if (group.status !== "OPEN" || group.expires_at <= Date.now()) throw new Error("This group order is no longer open.");
  const user = getUser(userId);
  if (user.city.toLowerCase() !== group.city.toLowerCase()) {
    throw new Error(`This group is for ${group.city}; update your city to join.`);
  }
  const count = db.prepare("SELECT COUNT(*) AS count FROM group_members WHERE group_id = ?").get(groupId).count;
  if (count >= 8) throw new Error("This group has reached its limit of 8 people.");
  db.prepare("INSERT INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)")
    .run(groupId, userId, Date.now());
  return group;
}

function getGroupLines(groupId) {
  return db.prepare("SELECT user_id, dish_id, quantity FROM group_items WHERE group_id = ? ORDER BY user_id, dish_id")
    .all(groupId);
}

function groupCartDetails(groupId) {
  const group = getOrderGroup(groupId);
  if (!group) throw new Error("Group order not found.");
  const user = getUser(group.owner_id);
  const grouped = new Map();
  for (const line of getGroupLines(groupId)) {
    const current = grouped.get(line.dish_id) ?? { dishId: line.dish_id, quantity: 0 };
    current.quantity += line.quantity;
    grouped.set(line.dish_id, current);
  }
  const items = [...grouped.values()].map(({ dishId, quantity }) => {
    const dish = dishById.get(dishId);
    const restaurant = restaurantById.get(dish.restaurant_id);
    return {
      dish_id: dish.id, name: dish.name, restaurant_id: restaurant.id,
      restaurant: restaurant.name, quantity, unit_price: dish.price,
      line_total: dish.price * quantity, allergens: dish.allergens,
      veg_type: dish.veg_type, jain_friendly: dish.jain_friendly,
      eta_minutes: etaFor(restaurant, dish, user)
    };
  });
  return {
    items, total: items.reduce((sum, item) => sum + item.line_total, 0),
    eta_minutes: items.length ? Math.max(...items.map((item) => item.eta_minutes)) : 0,
    count: items.reduce((sum, item) => sum + item.quantity, 0)
  };
}

export function viewOrderGroup(groupId, userId) {
  const group = getOrderGroup(groupId);
  if (!group) throw new Error("Group order not found.");
  const memberCount = db.prepare("SELECT COUNT(*) AS count FROM group_members WHERE group_id = ?")
    .get(groupId).count;
  const isMember = db.prepare("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?")
    .get(groupId, userId);
  if (!isMember) throw new Error("Join this group before viewing its cart.");
  return {
    id: group.id, name: group.name, city: group.city, status: group.status,
    owner_id: group.owner_id, member_count: memberCount, expires_at: group.expires_at,
    ...groupCartDetails(groupId)
  };
}

export function addGroupItem(groupId, userId, dishId, quantity = 1) {
  const group = getOrderGroup(groupId);
  if (!group || group.status !== "OPEN" || group.expires_at <= Date.now()) {
    throw new Error("This group order is no longer open.");
  }
  const member = db.prepare("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?")
    .get(groupId, userId);
  if (!member) throw new Error("Join this group before adding dishes.");
  const user = getUser(userId);
  const dish = dishById.get(dishId);
  if (!dish) throw new Error("Dish not found.");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new Error("Quantity must be between 1 and 20.");
  if (!dishAllowed(dish, user)) throw new Error("That dish conflicts with your saved diet or allergen profile, so it was not added.");
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (!restaurant.is_open) throw new Error("This restaurant is closed and cannot accept orders.");
  if (restaurant.city.toLowerCase() !== group.city.toLowerCase()) throw new Error("That restaurant does not serve this group city.");
  const firstItem = getGroupLines(groupId)[0];
  const currentRestaurant = firstItem && dishById.get(firstItem.dish_id).restaurant_id;
  if (currentRestaurant && currentRestaurant !== restaurant.id) {
    throw new Error("A group cart can contain dishes from one restaurant.");
  }
  const existing = db.prepare("SELECT quantity FROM group_items WHERE group_id = ? AND user_id = ? AND dish_id = ?")
    .get(groupId, userId, dishId);
  if ((existing?.quantity ?? 0) + quantity > 20) throw new Error("A maximum of 20 of each dish can be ordered.");
  db.prepare(`INSERT INTO group_items (group_id, user_id, dish_id, quantity, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(group_id, user_id, dish_id) DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = excluded.updated_at`)
    .run(groupId, userId, dishId, quantity, Date.now());
  return viewOrderGroup(groupId, userId);
}

function validateGroupOrder(groupId) {
  const group = getOrderGroup(groupId);
  if (!group || group.status !== "OPEN" || group.expires_at <= Date.now()) {
    throw new Error("This group order is no longer open.");
  }
  const lines = getGroupLines(groupId);
  if (!lines.length) throw new Error("The group cart is empty.");
  for (const line of lines) {
    const dish = dishById.get(line.dish_id);
    const restaurant = restaurantById.get(dish.restaurant_id);
    const contributor = getUser(line.user_id);
    if (!contributor || !dishAllowed(dish, contributor)) {
      throw new Error("A group item no longer matches its contributor's dietary profile.");
    }
    if (!restaurant.is_open) throw new Error(`${restaurant.name} is closed and cannot accept orders.`);
    if (restaurant.city.toLowerCase() !== group.city.toLowerCase()) {
      throw new Error("A group item no longer serves the selected city.");
    }
  }
  return { group, lines, cart: groupCartDetails(groupId) };
}

function groupCartHash(groupId, lines) {
  return createHash("sha256").update(JSON.stringify({ groupId, lines })).digest("hex");
}

export function previewOrderGroup(groupId, userId) {
  const { group, lines, cart } = validateGroupOrder(groupId);
  if (group.owner_id !== userId) throw new Error("Only the group organizer can preview checkout.");
  return {
    confirmation_id: createConfirmation(userId, groupCartHash(groupId, lines)),
    expires_in_seconds: 300, ...cart, requires_extra_confirmation: cart.total > 2000
  };
}

export function placeOrderGroup(groupId, userId, confirmationId, confirmOver2000 = false) {
  const { group, lines, cart } = validateGroupOrder(groupId);
  if (group.owner_id !== userId) throw new Error("Only the group organizer can place this order.");
  if (cart.total > 2000 && confirmOver2000 !== true) {
    throw new Error("This total is over ₹2,000. Ask the organizer for explicit confirmation before placing it.");
  }
  const now = Date.now();
  const orderId = `TW${randomBytes(6).toString("hex").toUpperCase()}`;
  const hash = groupCartHash(groupId, lines);
  return db.transaction(() => {
    if (!confirmationId || !consumeConfirmation(confirmationId, userId, hash)) {
      throw new Error("A valid, unexpired confirmation for this exact group cart is required.");
    }
    const order = createOrder({
      id: orderId, user_id: userId, status: "PLACED", items: cart.items,
      total: cart.total, eta_minutes: cart.eta_minutes, created_at: now, updated_at: now
    });
    db.prepare("UPDATE order_groups SET status = 'PLACED' WHERE id = ?").run(groupId);
    return order;
  })();
}

export function advanceOrders() {
  const now = Date.now();
  const orders = db.prepare("SELECT id, user_id, status, created_at FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')").all();
  const stages = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
  for (const order of orders) {
    const elapsed = now - order.created_at;
    const next = stages[Math.min(Math.floor(elapsed / 12000), stages.length - 1)];
    if (stages.indexOf(next) > stages.indexOf(order.status)) setOrderStatus(order.id, order.user_id, next);
  }
}

export function allRestaurants() {
  return restaurants.map(({ id, name, city, cuisine, rating, is_open }) => ({ id, name, city, cuisine, rating, is_open }));
}

