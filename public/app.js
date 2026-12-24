const $ = (selector) => document.querySelector(selector);
const welcome = $("#welcome");
const app = $("#app");
const authForm = $("#auth-form");
const authError = $("#auth-error");
let authMode = "demo";
let token = sessionStorage.getItem("twiggy_token");
let profile = null;
let pendingConfirmation = null;
let pendingGroupConfirmation = null;
let activeGroup = null;
let toastTimer;
let deliveryCoordinates = {};
let orderStreamController = null;
let streamedOrderId = null;
let speechEnabled = false;
let recognition = null;
const money = (amount) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(amount);

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2800);
}

async function request(url, options = {}) {
  const headers = { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers };
  const response = await fetch(url, { ...options, headers });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Something went wrong.");
  return data;
}

function setAuthMode(mode) {
  authMode = mode;
  document.querySelectorAll(".auth-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.mode === mode));
  $("#name-field").classList.toggle("hidden", mode === "login");
  $("#email-field").classList.toggle("hidden", mode === "demo");
  $("#password-field").classList.toggle("hidden", mode === "demo");
  $(".profile-fields").classList.toggle("hidden", mode === "login");
  $("#submit-auth").innerHTML = mode === "demo" ? "Start exploring <span>↗</span>" : mode === "register" ? "Create my account <span>↗</span>" : "Welcome back <span>↗</span>";
  authError.textContent = "";
}

function selectedAllergens() {
  return [...document.querySelectorAll('input[name="allergens"]:checked')].map((input) => input.value);
}

async function enterApp(session) {
  token = session.token;
  sessionStorage.setItem("twiggy_token", token);
  profile = session.user ?? await request("/api/profile");
  welcome.classList.add("hidden");
  app.classList.remove("hidden");
  $("#profile-name").textContent = profile.name || "Food lover";
  $("#avatar").textContent = (profile.name || "T").trim().charAt(0).toUpperCase();
  $("#city-label").textContent = profile.city;
  const allergies = profile.allergens.length ? profile.allergens.join(", ").replaceAll("_", " ") : "none saved";
  $("#safety-copy").textContent = `${profile.diet} · allergies: ${allergies}. Checks run before every addition.`;
  configureTimeSuggestions();
  await Promise.all([loadCart(), loadOrders()]);
  const sharedGroupId = new URLSearchParams(location.search).get("group");
  if (sharedGroupId) {
    try {
      activateGroup(await request(`/api/groups/${encodeURIComponent(sharedGroupId)}`));
      await loadGroupRestaurants();
    } catch (error) {
      showToast(error.message);
    }
  }
}

function configureTimeSuggestions() {
  const hour = new Date().getHours();
  const options = hour < 11
    ? [["A light breakfast under ₹250", "Light breakfast"], ["Something filling under ₹300", "Easy lunch"], ["Paneer biryani", "Paneer biryani"]]
    : hour < 16
      ? [["A healthy lunch under ₹350", "Healthy lunch"], ["Something quick under ₹300", "Quick & easy"], ["Paneer biryani", "Paneer biryani"]]
      : [["A spicy dinner under ₹400", "Spicy dinner"], ["Something light and healthy", "Light & healthy"], ["Paneer biryani", "Paneer biryani"]];
  document.querySelectorAll(".suggestion[data-prompt]").forEach((button, index) => {
    const [prompt, label] = options[index];
    button.dataset.prompt = prompt;
    button.querySelector("span").textContent = label;
  });
}

document.querySelectorAll(".auth-tab").forEach((tab) => tab.addEventListener("click", () => setAuthMode(tab.dataset.mode)));
$("#use-location").addEventListener("click", () => {
  const status = $("#location-status");
  if (!navigator.geolocation) {
    status.textContent = "Location isn't supported by this browser.";
    return;
  }
  status.textContent = "Requesting your location…";
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      deliveryCoordinates = { lat: coords.latitude, lng: coords.longitude };
      status.textContent = "Location saved for a more accurate delivery estimate.";
    },
    () => {
      status.textContent = "Couldn't access location. You can continue with a city-based estimate.";
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
  );
});
authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  authError.textContent = "";
  const fields = new FormData(authForm);
  const commonProfile = {
    diet: fields.get("diet"),
    allergens: selectedAllergens(),
    city: fields.get("city"),
    budget: Number(fields.get("budget")) || 500,
    ...(fields.get("address") ? { address: fields.get("address") } : {}),
    ...deliveryCoordinates
  };
  try {
    let session;
    if (authMode === "demo") {
      const result = await fetch("/api/eval/token", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(commonProfile)
      });
      session = await result.json();
      if (!result.ok) throw new Error(session.error ?? "Couldn't start the demo.");
      session.user = { name: fields.get("name") || "Riya", ...commonProfile };
      sessionStorage.setItem("twiggy_demo_name", session.user.name);
      session.user = await fetchProfileWithDemoName(session.token, session.user.name);
    } else if (authMode === "register") {
      session = await request("/api/auth/register", {
        method: "POST", body: JSON.stringify({
          name: fields.get("name"), email: fields.get("email"), password: fields.get("password"), profile: commonProfile
        })
      });
    } else {
      session = await request("/api/auth/login", {
        method: "POST", body: JSON.stringify({ email: fields.get("email"), password: fields.get("password") })
      });
    }
    await enterApp(session);
  } catch (error) {
    authError.textContent = error.message;
  }
});

async function fetchProfileWithDemoName(authToken, name) {
  const response = await fetch("/api/profile", { headers: { Authorization: `Bearer ${authToken}` } });
  if (!response.ok) throw new Error("Couldn't load your profile.");
  const user = await response.json();
  return { ...user, name };
}

function addMessage(role, text = "") {
  const article = document.createElement("article");
  article.className = `message ${role === "user" ? "user-message" : "genie-message"}`;
  const avatar = document.createElement("div");
  avatar.className = "message-avatar";
  avatar.textContent = role === "user" ? (profile?.name || "Y").charAt(0).toUpperCase() : "✳";
  const content = document.createElement("div");
  content.className = "message-content";
  const meta = document.createElement("div");
  meta.className = "message-meta";
  meta.textContent = role === "user" ? "YOU" : "GENIE";
  const time = document.createElement("span");
  time.textContent = "just now";
  meta.append(time);
  const bubble = document.createElement("div");
  bubble.className = "message-bubble";
  bubble.textContent = text;
  content.append(meta, bubble);
  article.append(avatar, content);
  $("#messages").append(article);
  article.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return { article, bubble, content };
}

function addToolTrace(content, event) {
  let details = content.querySelector(".tool-trace");
  if (!details) {
    details = document.createElement("details");
    details.className = "tool-trace";
    details.open = true;
    const summary = document.createElement("summary");
    summary.textContent = "Genie's tool calls";
    details.append(summary);
    content.append(details);
  }
  const row = document.createElement("div");
  row.className = "tool-row";
  const name = document.createElement("strong");
  name.textContent = event.name.replaceAll("_", " ");
  const result = document.createElement("span");
  result.textContent = event.result;
  const duration = document.createElement("span");
  duration.textContent = `${event.duration_ms} ms`;
  row.append(name, result, duration);
  details.append(row);
}

function speakReply(text) {
  if (!speechEnabled || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "en-IN";
  window.speechSynthesis.speak(utterance);
}

async function sendMessage(message) {
  const text = message.trim();
  if (!text) return;
  const isYes = /^(yes|yes please|confirm|place it|place order|go ahead)[.! ]*$/i.test(text);
  const isNo = /^(no|no thanks|cancel)[.! ]*$/i.test(text);
  if (isNo && (pendingConfirmation || pendingGroupConfirmation)) {
    addMessage("user", text);
    const assistant = addMessage("genie", "No problem — I won't place it. Your cart is still here if you'd like to make a change.");
    pendingConfirmation = null;
    pendingGroupConfirmation = null;
    if (!activeGroup) await loadCart();
    return assistant;
  }
  if (isYes && pendingGroupConfirmation) {
    addMessage("user", text);
    $("#chat-input").value = "";
    $("#send-button").disabled = true;
    const assistant = addMessage("genie", "Placing the group order…");
    const confirmation = pendingGroupConfirmation;
    try {
      const order = await request(`/api/groups/${encodeURIComponent(confirmation.groupId)}/place`, {
        method: "POST",
        body: JSON.stringify({ confirmationId: confirmation.id, confirmOver2000: confirmation.over2000 })
      });
      pendingGroupConfirmation = null;
      assistant.bubble.textContent = `Group order ${order.id} is placed. The organizer can track it in Orders.`;
      speakReply(assistant.bubble.textContent);
      activateGroup(await request(`/api/groups/${encodeURIComponent(confirmation.groupId)}`));
      await loadOrders();
      showToast(`Group order ${order.id} placed.`);
    } catch (error) {
      assistant.bubble.textContent = error.message;
      showToast(error.message);
    } finally {
      $("#send-button").disabled = false;
      $("#chat-input").focus();
    }
    return assistant;
  }
  addMessage("user", text);
  $("#chat-input").value = "";
  $("#send-button").disabled = true;
  const assistant = addMessage("genie", "");
  const confirmation = isYes ? pendingConfirmation : null;
  try {
    const response = await fetch("/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        message: text,
        ...(confirmation ? {
          confirmationId: confirmation.id,
          confirmOver2000: confirmation.over2000
        } : {})
      })
    });
    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error ?? "Genie couldn't complete that request.");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let resultData = null;
    const handleBlock = (block) => {
      let eventName = "message";
      let dataText = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        if (line.startsWith("data:")) dataText += line.slice(5).trim();
      }
      if (!dataText) return;
      const data = JSON.parse(dataText);
      if (eventName === "tool") addToolTrace(assistant.content, data);
      if (eventName === "delta") assistant.bubble.textContent += data.text;
      if (eventName === "done") resultData = data;
      if (eventName === "error") throw new Error(data.error);
    };
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop();
      for (const block of blocks) handleBlock(block);
      if (done) break;
    }
    if (buffer.trim()) handleBlock(buffer);
    if (!resultData) throw new Error("Genie's response ended unexpectedly.");
    speakReply(resultData.reply);
    if (resultData.preview) {
      pendingConfirmation = {
        id: resultData.preview.confirmation_id,
        over2000: resultData.preview.requires_extra_confirmation
      };
    } else if (resultData.order) {
      pendingConfirmation = null;
      showToast(`Order ${resultData.order.id} is on its way to the kitchen.`);
      await loadOrders();
    }
    await loadCart(resultData.cart);
  } catch (error) {
    assistant.bubble.textContent = error.message;
    showToast(error.message);
  } finally {
    $("#send-button").disabled = false;
    $("#chat-input").focus();
  }
}

$("#chat-form").addEventListener("submit", (event) => {
  event.preventDefault();
  sendMessage($("#chat-input").value);
});
$("#chat-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("#chat-form").requestSubmit();
  }
});
document.querySelectorAll(".suggestion[data-prompt]").forEach((button) => {
  button.addEventListener("click", () => sendMessage(button.dataset.prompt));
});

$("#voice-toggle").addEventListener("click", () => {
  if (!window.speechSynthesis) return showToast("Voice replies aren't supported by this browser.");
  speechEnabled = !speechEnabled;
  $("#voice-toggle").classList.toggle("active", speechEnabled);
  $("#voice-toggle").setAttribute("aria-pressed", String(speechEnabled));
  $("#voice-toggle").setAttribute("aria-label", speechEnabled ? "Turn voice replies off" : "Turn voice replies on");
  if (!speechEnabled) window.speechSynthesis.cancel();
});
$("#voice-input").addEventListener("click", () => {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) return showToast("Voice input isn't supported by this browser.");
  if (recognition) {
    recognition.stop();
    return;
  }
  recognition = new Recognition();
  recognition.lang = "en-IN";
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  recognition.onstart = () => $("#voice-input").classList.add("listening");
  recognition.onresult = (event) => {
    const spoken = event.results[0][0].transcript.trim();
    $("#chat-input").value = spoken;
    sendMessage(spoken);
  };
  recognition.onerror = (event) => {
    if (event.error !== "no-speech" && event.error !== "aborted") showToast("Couldn't recognize that. Please try again.");
  };
  recognition.onend = () => {
    recognition = null;
    $("#voice-input").classList.remove("listening");
  };
  try {
    recognition.start();
  } catch (error) {
    recognition = null;
    showToast("Couldn't start voice input. Please try again.");
  }
});

function renderCart(cart) {
  const items = $("#cart-items");
  $("#cart-count").textContent = cart.count || 0;
  items.replaceChildren();
  if (!cart.items.length) {
    const empty = document.createElement("div");
    empty.className = "empty-cart";
    empty.innerHTML = "<span>🛍️</span><strong>Good things go here</strong><p>Your picks will show up here as we chat.</p>";
    items.append(empty);
    $("#cart-summary").classList.add("hidden");
    return;
  }
  for (const item of cart.items) {
    const line = document.createElement("div");
    line.className = "cart-line";
    const detail = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = item.name;
    const restaurant = document.createElement("p");
    restaurant.textContent = item.restaurant;
    const qty = document.createElement("div");
    qty.className = "quantity-control";
    const decrease = document.createElement("button");
    decrease.type = "button";
    decrease.dataset.dishId = item.dish_id;
    decrease.dataset.quantity = Math.max(0, item.quantity - 1);
    decrease.textContent = "−";
    const count = document.createElement("span");
    count.textContent = item.quantity;
    const increase = document.createElement("button");
    increase.type = "button";
    increase.dataset.dishId = item.dish_id;
    increase.dataset.quantity = item.quantity + 1;
    increase.textContent = "+";
    qty.append(decrease, count, increase);
    detail.append(title, restaurant, qty);
    const price = document.createElement("div");
    price.className = "cart-line-price";
    price.textContent = money(item.line_total);
    line.append(detail, price);
    items.append(line);
  }
  $("#cart-total").textContent = money(cart.total);
  $("#cart-eta").textContent = `~${cart.eta_minutes} min`;
  $("#cart-summary").classList.remove("hidden");
}

async function loadCart(cart) {
  try {
    renderCart(cart ?? await request("/api/cart"));
  } catch (error) {
    showToast(error.message);
  }
}

$("#cart-items").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-dish-id]");
  if (!button) return;
  try {
    const cart = await request(`/api/cart/items/${encodeURIComponent(button.dataset.dishId)}`, {
      method: "PATCH", body: JSON.stringify({ quantity: Number(button.dataset.quantity) })
    });
    pendingConfirmation = null;
    renderCart(cart);
  } catch (error) {
    showToast(error.message);
  }
});

$("#checkout-button").addEventListener("click", async () => {
  try {
    const preview = await request("/api/orders/preview", { method: "POST", body: "{}" });
    pendingConfirmation = { id: preview.confirmation_id, over2000: preview.requires_extra_confirmation };
    const note = preview.requires_extra_confirmation
      ? `This cart is ${money(preview.total)}, over ₹2,000. Type “yes” to explicitly confirm this amount.`
      : `Your cart is ${money(preview.total)} and should arrive in about ${preview.eta_minutes} minutes. Type “yes” when you're ready to place it.`;
    addMessage("genie", note);
  } catch (error) {
    showToast(error.message);
  }
});

function renderGroup(group) {
  activeGroup = group;
  $("#create-group").classList.add("hidden");
  $("#group-active").classList.remove("hidden");
  $("#group-link").value = `${location.origin}${location.pathname}?group=${encodeURIComponent(group.id)}`;
  $("#group-summary").textContent = `${group.name} · ${group.member_count} member${group.member_count === 1 ? "" : "s"} · ${group.status.toLowerCase()}`;
  const cart = $("#group-cart");
  cart.replaceChildren();
  if (!group.items.length) {
    cart.textContent = "No dishes yet. Everyone can add items from the same restaurant.";
  } else {
    for (const item of group.items) {
      const row = document.createElement("div");
      row.className = "group-dish";
      const detail = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = `${item.quantity} × ${item.name}`;
      const restaurant = document.createElement("small");
      restaurant.textContent = item.restaurant;
      detail.append(name, restaurant);
      const price = document.createElement("small");
      price.textContent = money(item.line_total);
      row.append(detail, price);
      cart.append(row);
    }
    const total = document.createElement("strong");
    total.textContent = `Total ${money(group.total)}`;
    cart.append(total);
  }
  const isOwner = group.owner_id === profile.id;
  $("#group-checkout").classList.toggle("hidden", !isOwner || group.status !== "OPEN");
  $("#group-checkout").disabled = group.items.length === 0;
  if (group.status !== "OPEN") $("#group-checkout").textContent = "Group order placed";
}

function activateGroup(group) {
  renderGroup(group);
}

async function loadGroupRestaurants() {
  if (!activeGroup) return;
  const restaurants = await request(`/api/groups/${encodeURIComponent(activeGroup.id)}/restaurants`);
  const select = $("#group-restaurant");
  select.replaceChildren(new Option("Choose a restaurant", ""));
  for (const restaurant of restaurants) select.add(new Option(`${restaurant.name} · ${restaurant.rating}★`, restaurant.id));
}

$("#create-group").addEventListener("click", async () => {
  try {
    activateGroup(await request("/api/groups", { method: "POST", body: JSON.stringify({}) }));
    await loadGroupRestaurants();
  } catch (error) {
    showToast(error.message);
  }
});
$("#copy-group-link").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#group-link").value);
    showToast("Invite link copied.");
  } catch (error) {
    showToast("Couldn't copy the link. Select and copy it manually.");
  }
});
$("#load-group-menu").addEventListener("click", async () => {
  const restaurantId = $("#group-restaurant").value;
  if (!activeGroup || !restaurantId) return showToast("Choose a restaurant first.");
  try {
    const menu = await request(`/api/groups/${encodeURIComponent(activeGroup.id)}/restaurants/${encodeURIComponent(restaurantId)}/menu`);
    const container = $("#group-menu");
    container.replaceChildren();
    if (!menu.length) {
      container.textContent = "No dishes match your saved preferences at this restaurant.";
      return;
    }
    for (const dish of menu) {
      const row = document.createElement("div");
      row.className = "group-dish";
      const detail = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = dish.name;
      const description = document.createElement("small");
      description.textContent = `${money(dish.price)} · ${dish.veg_type}${dish.allergens?.length ? ` · contains ${dish.allergens.join(", ")}` : ""}`;
      detail.append(name, description);
      const add = document.createElement("button");
      add.type = "button";
      add.textContent = "Add";
      add.dataset.dishId = dish.id;
      row.append(detail, add);
      container.append(row);
    }
  } catch (error) {
    showToast(error.message);
  }
});
$("#group-menu").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-dish-id]");
  if (!button || !activeGroup) return;
  try {
    activateGroup(await request(`/api/groups/${encodeURIComponent(activeGroup.id)}/items`, {
      method: "POST", body: JSON.stringify({ dishId: button.dataset.dishId, quantity: 1 })
    }));
    showToast("Added to the group cart.");
  } catch (error) {
    showToast(error.message);
  }
});
$("#group-checkout").addEventListener("click", async () => {
  if (!activeGroup) return;
  try {
    const preview = await request(`/api/groups/${encodeURIComponent(activeGroup.id)}/preview`, {
      method: "POST", body: "{}"
    });
    pendingGroupConfirmation = {
      id: preview.confirmation_id, groupId: activeGroup.id,
      over2000: preview.requires_extra_confirmation
    };
    addMessage("genie", `Group cart total: ${money(preview.total)}${preview.requires_extra_confirmation ? " — over ₹2,000, so please explicitly confirm the amount" : ""}. Type “yes” to place the group order.`);
  } catch (error) {
    showToast(error.message);
  }
});

async function loadOrders() {
  try {
    const orders = await request("/api/orders");
    const active = orders.find((order) => !["DELIVERED", "CANCELLED"].includes(order.status));
    if (!active) {
      $("#order-card").classList.add("hidden");
      orderStreamController?.abort();
      orderStreamController = null;
      streamedOrderId = null;
      return;
    }
    subscribeToOrder(active.id);
    $("#order-card").classList.remove("hidden");
    $("#order-status").replaceChildren();
    const status = document.createElement("div");
    status.className = "order-status";
    const title = document.createElement("strong");
    title.textContent = `${active.id} · ${active.status.replaceAll("_", " ")}`;
    const description = document.createElement("p");
    description.textContent = active.status === "OUT_FOR_DELIVERY" ? "Your delivery partner is on the way." : `Estimated delivery in about ${active.eta_minutes} minutes.`;
    status.append(title, description);
    $("#order-status").append(status);
  } catch (error) {
    showToast(error.message);
  }
}

async function subscribeToOrder(orderId) {
  if (streamedOrderId === orderId) return;
  orderStreamController?.abort();
  orderStreamController = new AbortController();
  streamedOrderId = orderId;
  try {
    const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/stream`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: orderStreamController.signal
    });
    if (!response.ok) throw new Error("Couldn't subscribe to order updates.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const handleBlock = (block) => {
      const event = block.split("\n").find((line) => line.startsWith("event:"))?.slice(6).trim();
      const dataLine = block.split("\n").find((line) => line.startsWith("data:"));
      if (event !== "status" || !dataLine) return;
      const order = JSON.parse(dataLine.slice(5).trim());
      if (order.status === "PLACED") return;
      const statusText = order.status.replaceAll("_", " ").toLowerCase();
      addMessage("genie", `Order update: ${order.id} is now ${statusText}.`);
    };
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop();
      for (const block of blocks) handleBlock(block);
      if (done) break;
    }
    if (buffer.trim()) handleBlock(buffer);
  } catch (error) {
    if (error.name !== "AbortError") showToast(error.message);
  } finally {
    if (streamedOrderId === orderId) {
      streamedOrderId = null;
      orderStreamController = null;
    }
  }
}

$("#profile-button").addEventListener("click", () => {
  const allergens = profile.allergens.length ? profile.allergens.join(", ").replaceAll("_", " ") : "none";
  showToast(`${profile.diet} · ${profile.city} · allergies: ${allergens} · budget ${money(profile.budget)}`);
});
$("#logout").addEventListener("click", () => {
  sessionStorage.removeItem("twiggy_token");
  sessionStorage.removeItem("twiggy_demo_name");
  location.reload();
});
$("#messages").addEventListener("click", (event) => {
  const prompt = event.target.closest(".inline-prompt");
  if (prompt) sendMessage(prompt.dataset.prompt);
});

if (token) {
  fetch("/api/profile", { headers: { Authorization: `Bearer ${token}` } })
    .then(async (response) => {
      if (!response.ok) throw new Error("Session expired.");
      const user = await response.json();
      if (sessionStorage.getItem("twiggy_demo_name")) user.name = sessionStorage.getItem("twiggy_demo_name");
      await enterApp({ token, user });
    })
    .catch(() => {
      sessionStorage.removeItem("twiggy_token");
      token = null;
    });
}
setInterval(() => {
  if (token) loadOrders();
}, 6000);
