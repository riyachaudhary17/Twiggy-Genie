import "dotenv/config";
import express from "express";
import path from "node:path";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { authenticate, createUser, loginUser, registerUser, updateProfile } from "./db.js";
import {
  addGroupItem, addToCart, allRestaurants, cancelOrder, createOrderGroup, getMenu, getOrders,
  joinOrderGroup, placeOrder, placeOrderGroup, previewOrder, previewOrderGroup,
  searchRestaurants, trackOrder, updateCart, viewCart, viewOrderGroup, advanceOrders
} from "./commerce.js";
import { processGenieRequest } from "./genie.js";
import { handleMcpRequest } from "./mcp.js";

export const app = express();
const port = Number(process.env.PORT ?? 3000);
const publicDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const cities = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const profileSchema = z.object({
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
  allergens: z.array(z.string().trim().min(1)).max(32).default([]),
  city: z.enum(cities),
  budget: z.number().int().positive().max(100000).default(500),
  address: z.string().trim().max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional()
});
const registerSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  profile: profileSchema
});

app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

function requireUser(req, res, next) {
  const authorization = req.get("authorization") ?? "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  const user = authenticate(match?.[1]);
  if (!user) return res.status(401).json({ error: "A valid bearer token is required." });
  req.user = user;
  return next();
}

app.get("/api/health", (_req, res) => res.json({ ok: true, restaurants: allRestaurants().length }));

app.post("/api/eval/token", (req, res, next) => {
  const parsed = profileSchema.safeParse(req.body?.profile ?? req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid profile.", details: parsed.error.flatten() });
  try {
    const result = createUser(parsed.data);
    return res.status(201).json({ token: result.token });
  } catch (error) {
    return next(error);
  }
});

app.post("/api/auth/register", (req, res, next) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid registration.", details: parsed.error.flatten() });
  try {
    const { name, email, password, profile } = parsed.data;
    return res.status(201).json(registerUser({ name, email, password, profile }));
  } catch (error) {
    return next(error);
  }
});

app.post("/api/auth/login", (req, res, next) => {
  const parsed = z.object({ email: z.string().email(), password: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Enter a valid email and password." });
  try {
    return res.json(loginUser(parsed.data.email, parsed.data.password));
  } catch (error) {
    return res.status(401).json({ error: error.message });
  }
});

app.get("/api/restaurants", requireUser, (req, res) => {
  const minRating = req.query.min_rating === undefined ? undefined : Number(req.query.min_rating);
  const maxPrice = req.query.max_price === undefined ? undefined : Number(req.query.max_price);
  const maxEta = req.query.max_eta_minutes === undefined ? undefined : Number(req.query.max_eta_minutes);
  const veg = req.query.veg === undefined ? undefined : req.query.veg === "true"
    ? true : req.query.veg === "false" ? false : null;
  if ([minRating, maxPrice, maxEta].some((value) => value !== undefined && !Number.isFinite(value))) {
    return res.status(400).json({ error: "Search filter values must be numeric." });
  }
  if (veg === null) return res.status(400).json({ error: "The veg filter must be true or false." });
  return res.json(searchRestaurants(req.user.id, {
    city: req.query.city, cuisine: req.query.cuisine, query: req.query.query,
    min_rating: minRating, max_price: maxPrice, max_eta_minutes: maxEta,
    veg,
    open_only: req.query.open_only !== "false"
  }));
});

app.get("/api/restaurants/:id/menu", requireUser, (req, res, next) => {
  try {
    return res.json(getMenu(req.user.id, req.params.id, { safe_only: req.query.safe_only !== "false" }));
  } catch (error) {
    return next(error);
  }
});

app.get("/api/profile", requireUser, (req, res) => res.json(req.user));
app.patch("/api/profile", requireUser, (req, res, next) => {
  const patchSchema = profileSchema.partial().extend({ name: z.string().trim().min(1).max(100).optional() });
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid profile.", details: parsed.error.flatten() });
  try {
    return res.json(updateProfile(req.user.id, parsed.data));
  } catch (error) {
    return next(error);
  }
});

app.get("/api/cart", requireUser, (req, res) => res.json(viewCart(req.user.id)));
app.post("/api/cart/items", requireUser, (req, res, next) => {
  const parsed = z.object({ dishId: z.string(), quantity: z.number().int().min(1).max(20).default(1) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide a dishId and quantity from 1 to 20." });
  try {
    return res.status(201).json(addToCart(req.user.id, parsed.data.dishId, parsed.data.quantity));
  } catch (error) {
    return next(error);
  }
});
app.patch("/api/cart/items/:dishId", requireUser, (req, res, next) => {
  const parsed = z.object({ quantity: z.number().int().min(0).max(20) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Quantity must be between 0 and 20." });
  try {
    return res.json(updateCart(req.user.id, req.params.dishId, parsed.data.quantity));
  } catch (error) {
    return next(error);
  }
});
app.delete("/api/cart/items/:dishId", requireUser, (req, res, next) => {
  try {
    return res.json(updateCart(req.user.id, req.params.dishId, 0));
  } catch (error) {
    return next(error);
  }
});

app.post("/api/groups", requireUser, (req, res, next) => {
  const parsed = z.object({ name: z.string().trim().min(1).max(80).optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ error: "Group name must be 1-80 characters." });
  try {
    const group = createOrderGroup(req.user.id, parsed.data.name);
    return res.status(201).json(viewOrderGroup(group.id, req.user.id));
  } catch (error) {
    return next(error);
  }
});
app.get("/api/groups/:id", requireUser, (req, res, next) => {
  try {
    joinOrderGroup(req.params.id, req.user.id);
    return res.json(viewOrderGroup(req.params.id, req.user.id));
  } catch (error) {
    return next(error);
  }
});
app.get("/api/groups/:id/restaurants", requireUser, (req, res, next) => {
  try {
    viewOrderGroup(req.params.id, req.user.id);
    return res.json(searchRestaurants(req.user.id, { query: req.query.query, cuisine: req.query.cuisine }));
  } catch (error) {
    return next(error);
  }
});
app.get("/api/groups/:id/restaurants/:restaurantId/menu", requireUser, (req, res, next) => {
  try {
    viewOrderGroup(req.params.id, req.user.id);
    return res.json(getMenu(req.user.id, req.params.restaurantId));
  } catch (error) {
    return next(error);
  }
});
app.post("/api/groups/:id/items", requireUser, (req, res, next) => {
  const parsed = z.object({
    dishId: z.string().regex(/^D\d{4}$/), quantity: z.number().int().min(1).max(20).default(1)
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Provide a dishId and quantity from 1 to 20." });
  try {
    return res.status(201).json(addGroupItem(req.params.id, req.user.id, parsed.data.dishId, parsed.data.quantity));
  } catch (error) {
    return next(error);
  }
});
app.post("/api/groups/:id/preview", requireUser, (req, res, next) => {
  try {
    return res.json(previewOrderGroup(req.params.id, req.user.id));
  } catch (error) {
    return next(error);
  }
});
app.post("/api/groups/:id/place", requireUser, (req, res, next) => {
  const parsed = z.object({
    confirmationId: z.string().min(1), confirmOver2000: z.boolean().optional().default(false)
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "A preview confirmationId is required." });
  try {
    return res.status(201).json(placeOrderGroup(
      req.params.id, req.user.id, parsed.data.confirmationId, parsed.data.confirmOver2000
    ));
  } catch (error) {
    return next(error);
  }
});

app.post("/api/orders/preview", requireUser, (req, res, next) => {
  try {
    return res.json(previewOrder(req.user.id));
  } catch (error) {
    return next(error);
  }
});
app.post("/api/orders", requireUser, (req, res, next) => {
  const parsed = z.object({
    confirmationId: z.string().min(1),
    confirmOver2000: z.boolean().optional().default(false)
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "A preview confirmationId is required." });
  try {
    return res.status(201).json(placeOrder(req.user.id, parsed.data.confirmationId, parsed.data.confirmOver2000));
  } catch (error) {
    return next(error);
  }
});
app.get("/api/orders", requireUser, (req, res) => res.json(getOrders(req.user.id)));
app.get("/api/orders/:id/stream", requireUser, (req, res, next) => {
  let order;
  try {
    order = trackOrder(req.user.id, req.params.id);
  } catch (error) {
    return next(error);
  }
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  let lastStatus = null;
  const sendStatus = () => {
    try {
      order = trackOrder(req.user.id, req.params.id);
      if (order.status !== lastStatus) {
        lastStatus = order.status;
        res.write(`event: status\ndata: ${JSON.stringify(order)}\n\n`);
      }
      if (["DELIVERED", "CANCELLED"].includes(order.status)) {
        clearInterval(timer);
        res.end();
      }
    } catch (error) {
      clearInterval(timer);
      if (!res.writableEnded) res.end();
      console.error("Order status stream failed:", error);
    }
  };
  const timer = setInterval(sendStatus, 2000);
  sendStatus();
  res.on("close", () => clearInterval(timer));
});
app.get("/api/orders/:id", requireUser, (req, res, next) => {
  try {
    return res.json(trackOrder(req.user.id, req.params.id));
  } catch (error) {
    return next(error);
  }
});
app.delete("/api/orders/:id", requireUser, (req, res, next) => {
  try {
    return res.json(cancelOrder(req.user.id, req.params.id));
  } catch (error) {
    return next(error);
  }
});

app.post("/api/chat", requireUser, async (req, res, next) => {
  const parsed = z.object({
    message: z.string().trim().min(1).max(2000),
    confirmationId: z.string().optional(),
    confirmOver2000: z.boolean().optional()
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Write a message up to 2,000 characters." });
  try {
    return res.json(await processGenieRequest(req.user.id, parsed.data));
  } catch (error) {
    return next(error);
  }
});

app.post("/api/chat/stream", requireUser, async (req, res) => {
  const parsed = z.object({
    message: z.string().trim().min(1).max(2000),
    confirmationId: z.string().optional(),
    confirmOver2000: z.boolean().optional()
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Write a message up to 2,000 characters." });
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  try {
    const result = await processGenieRequest(req.user.id, parsed.data, (event) => {
      res.write(`event: tool\ndata: ${JSON.stringify(event)}\n\n`);
    });
    const chunks = result.reply.match(/.{1,24}/gu) ?? [result.reply];
    for (const text of chunks) res.write(`event: delta\ndata: ${JSON.stringify({ text })}\n\n`);
    res.write(`event: done\ndata: ${JSON.stringify(result)}\n\n`);
    res.end();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected server error.";
    res.write(`event: error\ndata: ${JSON.stringify({ error: message })}\n\n`);
    res.end();
  }
});

app.all("/mcp", requireUser, async (req, res, next) => {
  try {
    await handleMcpRequest(req, res, req.user.id);
  } catch (error) {
    next(error);
  }
});

app.use(express.static(publicDirectory));
app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  const message = error instanceof Error ? error.message : "Unexpected server error.";
  const status = /only the group organizer|join this group/i.test(message) ? 403
    : /not found|does not serve|closed|conflicts|empty|confirmation|over ₹|maximum|must be|group/i.test(message) ? 400 : 500;
  if (status === 500) console.error(error);
  return res.status(status).json({ error: message });
});

setInterval(advanceOrders, 2000).unref();
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  app.listen(port, () => console.log(`Twiggy Genie listening on http://localhost:${port}`));
}
