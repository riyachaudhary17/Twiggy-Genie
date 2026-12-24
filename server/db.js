import Database from "better-sqlite3";
import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDirectory = path.join(root, "data");
const databasePath = process.env.TWIGGY_DB_PATH
  ?? (process.env.VERCEL ? path.join(os.tmpdir(), "twiggy.sqlite") : path.join(dataDirectory, "twiggy.sqlite"));
mkdirSync(path.dirname(databasePath), { recursive: true });

export const db = new Database(databasePath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    diet TEXT NOT NULL CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
    allergens TEXT NOT NULL DEFAULT '[]',
    city TEXT NOT NULL,
    budget INTEGER NOT NULL DEFAULT 500,
    address TEXT NOT NULL DEFAULT '',
    lat REAL,
    lng REAL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS carts (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    items TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS confirmations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cart_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    items TEXT NOT NULL,
    total INTEGER NOT NULL,
    eta_minutes INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS order_groups (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PLACED', 'CANCELLED')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL REFERENCES order_groups(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS group_items (
    group_id TEXT NOT NULL REFERENCES order_groups(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    dish_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id, dish_id)
  );
`);
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_email_casefold ON users(lower(email))");

const insertUser = db.prepare(`
  INSERT INTO users (id, name, email, password_hash, diet, allergens, city, budget, address, lat, lng)
  VALUES (@id, @name, @email, @password_hash, @diet, @allergens, @city, @budget, @address, @lat, @lng)
`);
const getByEmail = db.prepare("SELECT * FROM users WHERE lower(email) = lower(?)");
const getById = db.prepare("SELECT * FROM users WHERE id = ?");
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

export function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    diet: user.diet,
    allergens: JSON.parse(user.allergens),
    city: user.city,
    budget: user.budget,
    address: user.address,
    lat: user.lat,
    lng: user.lng
  };
}

function issueSession(userId) {
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(hashToken(token), userId, Date.now() + 30 * 24 * 60 * 60 * 1000);
  return token;
}

export function createUser(profile, { name = "Twiggy Genie User", email, password } = {}) {
  const id = `U_${randomBytes(12).toString("hex")}`;
  const user = {
    id, name, email: email ?? `${id.toLowerCase()}@eval.twiggy.local`,
    password_hash: password ? passwordSalt(password) : null,
    diet: profile.diet, allergens: JSON.stringify(profile.allergens ?? []),
    city: profile.city, budget: profile.budget ?? 500,
    address: profile.address ?? `${profile.city}`, lat: profile.lat ?? null, lng: profile.lng ?? null
  };
  insertUser.run(user);
  return { user: sanitizeUser(user), token: issueSession(id) };
}

function passwordSalt(password) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export function registerUser({ name, email, password, profile }) {
  if (getByEmail.get(email)) throw new Error("An account with this email already exists.");
  return createUser(profile, { name, email: email.toLowerCase(), password });
}

export function loginUser(email, password) {
  const user = getByEmail.get(email);
  if (!user?.password_hash) throw new Error("Email or password is incorrect.");
  const [salt, saved] = user.password_hash.split(":");
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(saved, "hex");
  if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
    throw new Error("Email or password is incorrect.");
  }
  return { user: sanitizeUser(user), token: issueSession(user.id) };
}

export function getUser(userId) {
  return sanitizeUser(getById.get(userId));
}

export function authenticate(token) {
  if (!token) return null;
  const session = db.prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
    .get(hashToken(token));
  if (!session || session.expires_at <= Date.now()) return null;
  return getUser(session.user_id);
}

export function updateProfile(userId, profile) {
  const existing = getById.get(userId);
  if (!existing) throw new Error("User not found.");
  const merged = {
    diet: profile.diet ?? existing.diet,
    allergens: profile.allergens ?? JSON.parse(existing.allergens),
    city: profile.city ?? existing.city,
    budget: profile.budget ?? existing.budget,
    address: profile.address ?? existing.address,
    lat: profile.lat ?? existing.lat,
    lng: profile.lng ?? existing.lng,
    name: profile.name ?? existing.name
  };
  db.prepare(`UPDATE users SET name = ?, diet = ?, allergens = ?, city = ?, budget = ?, address = ?, lat = ?, lng = ? WHERE id = ?`)
    .run(merged.name, merged.diet, JSON.stringify(merged.allergens), merged.city, merged.budget,
      merged.address, merged.lat, merged.lng, userId);
  return getUser(userId);
}

export function getCart(userId) {
  const row = db.prepare("SELECT items FROM carts WHERE user_id = ?").get(userId);
  return row ? JSON.parse(row.items) : [];
}

export function saveCart(userId, items) {
  db.prepare(`INSERT INTO carts (user_id, items, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at`)
    .run(userId, JSON.stringify(items), Date.now());
}

export function createConfirmation(userId, cartHash) {
  const id = `cfm_${randomBytes(18).toString("hex")}`;
  db.prepare("INSERT INTO confirmations (id, user_id, cart_hash, expires_at) VALUES (?, ?, ?, ?)")
    .run(id, userId, cartHash, Date.now() + 5 * 60 * 1000);
  return id;
}

export function consumeConfirmation(id, userId, cartHash) {
  const row = db.prepare("SELECT * FROM confirmations WHERE id = ? AND user_id = ?").get(id, userId);
  if (!row || row.consumed_at || row.expires_at <= Date.now() || row.cart_hash !== cartHash) return false;
  const result = db.prepare("UPDATE confirmations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
    .run(Date.now(), id);
  return result.changes === 1;
}

export function createOrder(order) {
  db.prepare(`INSERT INTO orders (id, user_id, status, items, total, eta_minutes, created_at, updated_at)
    VALUES (@id, @user_id, @status, @items, @total, @eta_minutes, @created_at, @updated_at)`).run({
    ...order, items: JSON.stringify(order.items)
  });
  return getOrder(order.id, order.user_id);
}

export function getOrder(orderId, userId) {
  const row = db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(orderId, userId);
  return row ? { ...row, items: JSON.parse(row.items) } : null;
}

export function listOrders(userId) {
  return db.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId).map((row) => ({ ...row, items: JSON.parse(row.items) }));
}

export function setOrderStatus(orderId, userId, status) {
  db.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(status, Date.now(), orderId, userId);
  return getOrder(orderId, userId);
}
