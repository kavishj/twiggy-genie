const byId = id => document.getElementById(id);
const account = byId('account');
const accountForm = byId('account-form');
const conversation = byId('conversation');
const composer = byId('composer');
const message = byId('message');
const welcome = byId('welcome');
const promptGroup = byId('starter-prompts');
const mealLabel = byId('meal-label');
const defaultPrompts = [...promptGroup.children];
const labels = {
  search_restaurants: 'Search restaurants', get_menu: 'Read menu', view_cart: 'Check cart',
  add_to_cart: 'Update cart', preview_order: 'Prepare order preview', place_order: 'Place order',
  track_order: 'Track order', cancel_order: 'Cancel order',
};
const states = {
  PLACED: 'Order placed', ACCEPTED: 'Accepted by the restaurant', PREPARING: 'Preparing your food',
  OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
};
const currency = new Intl.NumberFormat('en-IN', {
  style: 'currency', currency: 'INR', maximumFractionDigits: 0,
});
let token = sessionStorage.getItem('twiggy-token');
let profile;
let mode = 'login';
let queued;
let reviewedPreviewId = null;
let busy = false;
let currentCart;
let orderChannel;
let chatOrderStatus;
let suggestionRequest;

function element(tag, content = '', className) {
  const node = document.createElement(tag);
  node.textContent = content;
  if (className) node.className = className;
  return node;
}
function headersFor(body) {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  };
}
async function request(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, { method, headers: headersFor(body), body: body && JSON.stringify(body) });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message ?? 'Something went wrong.'), { status: response.status });
  return data;
}
async function stream(path, onEvent, { body, signal } = {}) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET', headers: headersFor(body), body: body && JSON.stringify(body), signal,
  });
  if (!response.ok) {
    const error = await response.json();
    throw Object.assign(new Error(error.message ?? 'Connection interrupted.'), { status: response.status });
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += value;
      let boundary;
      while ((boundary = pending.indexOf('\n\n')) >= 0) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        const event = frame.match(/^event: (.+)$/m)?.[1];
        const data = frame.match(/^data: (.+)$/m)?.[1];
        if (event && data) onEvent(event, JSON.parse(data));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function drawCart(cart) {
  const changed = currentCart?.revision !== cart?.revision;
  currentCart = cart;
  const container = byId('cart-content');
  const items = cart?.items ?? [];
  const count = items.reduce((total, dish) => total + dish.quantity, 0);
  byId('cart-count').textContent = count;
  byId('mobile-cart-count').textContent = count;
  byId('cart-total').textContent = currency.format(cart?.total ?? 0);
  const status = byId('cart-status');
  status.textContent = items.length ? `${cart.restaurant.name} · ${cart.eta_minutes} min` : '';
  status.hidden = !items.length;
  if (!items.length) {
    container.replaceChildren(element('p', 'Your cart is empty.', 'empty-cart'));
  } else {
    container.replaceChildren(...items.map(cartLine));
  }
  updateControls();
  if (changed) void refreshMealSuggestions({ reset: true });
}
function cartLine(dish) {
  const row = element('div', '', 'cart-item');
  row.dataset.dishId = dish.id;
  const info = element('div');
  info.append(element('h3', dish.name), element('p', currency.format(dish.line_total)));
  const quantity = element('div', '', 'quantity');
  for (const change of [-1, 1]) {
    if (change === 1) quantity.append(element('span', dish.quantity, 'quantity-value'));
    const button = element('button', change < 0 ? '−' : '+', 'quantity-button');
    button.type = 'button';
    button.dataset.change = change;
    button.setAttribute('aria-label', `${change < 0 ? 'Remove one' : 'Add one'} ${dish.name}`);
    if (change > 0 && dish.quantity >= 50) button.dataset.atLimit = 'true';
    button.addEventListener('click', () => void changeQuantity(dish, change, button));
    quantity.append(button);
  }
  row.append(info, quantity);
  return row;
}
function updateControls() {
  byId('send').disabled = busy;
  byId('profile-button').disabled = busy;
  byId('checkout').disabled = busy || !currentCart?.items.length;
  for (const prompt of promptGroup.children) prompt.disabled = busy;
  for (const button of document.querySelectorAll('.quantity-button, .chat-actions button')) {
    button.disabled = busy || button.dataset.atLimit === 'true';
  }
}
async function changeQuantity(dish, change, button) {
  if (busy) return;
  const errorMessage = byId('cart-error');
  errorMessage.hidden = true;
  busy = true;
  updateControls();
  let focusTarget = button;
  try {
    const cart = await request('/api/cart/items', {
      method: 'POST',
      body: { dish_id: dish.id, operation: 'set', quantity: dish.quantity + change },
    });
    conversation.querySelectorAll('.chat-actions').forEach(node => node.remove());
    reviewedPreviewId = null;
    drawCart(cart);
    focusTarget = [...byId('cart-content').querySelectorAll('.cart-item')]
      .find(row => row.dataset.dishId === dish.id)?.querySelector(`[data-change="${change}"]`);
  } catch (error) {
    if (error.status === 401) {
      resetSession();
      openAccount();
    } else {
      errorMessage.textContent = error.message;
      errorMessage.hidden = false;
    }
  } finally {
    busy = false;
    updateControls();
    if (!account.open && document.activeElement === document.body) {
      (focusTarget && !focusTarget.disabled ? focusTarget
        : currentCart?.items.length ? byId('checkout') : byId('cart')).focus({ preventScroll: true });
    }
  }
}
function drawOrder(order) {
  const slot = byId('tracking');
  slot.replaceChildren(element('strong', states[order.status]), element('p', order.restaurant.name));
  slot.hidden = false;
  if (chatOrderStatus) chatOrderStatus.textContent = states[order.status];
}
function subscribeOrder(order, chatReply) {
  orderChannel?.abort();
  if (chatReply) {
    chatOrderStatus = element('p', '', 'order-status');
    chatReply.append(chatOrderStatus);
  }
  drawOrder(order);
  if (['DELIVERED', 'CANCELLED'].includes(order.status)) return;
  const connection = new AbortController();
  orderChannel = connection;
  void stream(`/api/orders/${encodeURIComponent(order.order_id)}/events`, (event, data) => {
    if (event === 'order') drawOrder(data);
  }, { signal: connection.signal }).catch(() => {
    if (!connection.signal.aborted) {
      byId('tracking').append(element('p', 'Live updates paused. Ask Genie to track your order.'));
    }
  });
}
function setProfile(value) {
  profile = value;
  byId('profile-label').textContent = profile?.city ?? 'Sign in';
  byId('profile-button').setAttribute('aria-label', profile ? `Delivery profile for ${profile.city}` : 'Sign in');
  void refreshMealSuggestions({ reset: true });
}

async function refreshMealSuggestions({ reset = false } = {}) {
  suggestionRequest?.abort();
  if (reset) drawMealSuggestions('', []);
  if (!profile || welcome.hidden) return;

  const controller = new AbortController();
  suggestionRequest = controller;
  try {
    const response = await fetch('/api/genie/meal-suggestions', {
      headers: headersFor(), signal: controller.signal,
    });
    if (!response.ok) return;
    const { label, suggestions } = await response.json();
    if (controller.signal.aborted || welcome.hidden) return;
    drawMealSuggestions(label, suggestions);
  } catch {
    // The composer works even when suggestions are unavailable.
  }
}
function drawMealSuggestions(label, suggestions) {
  mealLabel.textContent = label;
  mealLabel.hidden = !suggestions.length;
  if (suggestions.length) {
    promptGroup.setAttribute('aria-labelledby', mealLabel.id);
    promptGroup.removeAttribute('aria-label');
    promptGroup.replaceChildren(...suggestions.map(({ dish, restaurant }) => {
      const button = element('button', dish, 'quiet');
      button.type = 'button';
      button.dataset.prompt = `Show me ${dish} options from ${restaurant}`;
      return button;
    }));
  } else {
    promptGroup.removeAttribute('aria-labelledby');
    promptGroup.setAttribute('aria-label', 'Try a request');
    promptGroup.replaceChildren(...defaultPrompts);
  }
  updateControls();
}
function fillProfile() {
  for (const name of ['city', 'diet', 'address', 'lat', 'lng', 'budget']) {
    accountForm.elements[name].value = profile?.[name] ?? (name === 'budget' ? 500
      : name === 'city' || name === 'diet' ? accountForm.elements[name].options[0]?.value ?? '' : '');
  }
  accountForm.elements.allergens.value = profile?.allergens.join(', ') ?? '';
}
function setMode(next) {
  mode = next;
  const title = { login: 'Sign in', signup: 'Create an account', profile: 'Delivery profile' };
  byId('account-title').textContent = title[mode];
  byId('account-submit').textContent = mode === 'profile' ? 'Save changes' : title[mode];
  byId('account-toggle').textContent = mode === 'profile' ? 'Sign out' : title[mode === 'login' ? 'signup' : 'login'];
  byId('credentials').hidden = mode === 'profile';
  byId('preferences').hidden = mode === 'login';
  accountForm.elements.email.required = mode !== 'profile';
  accountForm.elements.password.required = mode !== 'profile';
  accountForm.elements.password.autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
  accountForm.elements.budget.required = mode !== 'login';
  byId('account-error').hidden = true;
}
function openAccount() {
  fillProfile();
  setMode(profile ? 'profile' : 'login');
  if (!account.open) account.showModal();
}
function resetSession() {
  token = null;
  reviewedPreviewId = null;
  sessionStorage.removeItem('twiggy-token');
  setProfile(null);
  drawCart(null);
  byId('cart-error').hidden = true;
  orderChannel?.abort();
  chatOrderStatus = undefined;
  byId('tracking').hidden = true;
  conversation.querySelectorAll('.chat-user, .chat-reply').forEach(node => node.remove());
  welcome.hidden = false;
}

async function submit(text, confirmationId = reviewedPreviewId) {
  if (!text || busy) return;
  if (!token) {
    queued = { text, confirmationId };
    openAccount();
    return;
  }
  busy = true;
  reviewedPreviewId = null;
  byId('cart-error').hidden = true;
  updateControls();
  message.value = '';
  welcome.hidden = true;
  suggestionRequest?.abort();
  conversation.querySelectorAll('.chat-actions').forEach(node => node.remove());
  conversation.append(element('div', text, 'chat-user'));
  const response = element('article', '', 'chat-reply');
  const copy = element('p', 'Checking Twiggy…', 'chat-copy');
  const trace = element('details', '', 'trace');
  const summary = element('summary', 'Tool activity');
  const count = element('span', '', 'trace-count');
  summary.append(count);
  trace.append(summary, element('ol'));
  trace.hidden = true;
  response.append(copy, trace);
  conversation.append(response);
  const calls = new Map();
  let hasText = false;
  let finished = false;
  let pendingWords = [];
  let typingTimer;
  let displayed = '';
  function stopTyping() {
    clearTimeout(typingTimer);
    typingTimer = undefined;
    pendingWords = [];
  }
  function typeNext() {
    const word = pendingWords.shift();
    if (word === undefined) {
      typingTimer = undefined;
      return;
    }
    displayed += word;
    copy.textContent = displayed;
    typingTimer = setTimeout(typeNext, 45);
  }
  function queueText(value) {
    pendingWords.push(...(value.match(/\s*\S+\s*/g) ?? [value]));
    if (!typingTimer) typeNext();
  }
  response.scrollIntoView({ block: 'nearest' });
  try {
    await stream('/api/genie/chat', (event, data) => {
      if (event === 'tool') {
        trace.hidden = false;
        if (!calls.has(data.id)) {
          const item = element('li');
          trace.lastChild.append(item);
          calls.set(data.id, item);
          count.textContent = `${calls.size} ${calls.size === 1 ? 'call' : 'calls'}`;
        }
        const item = calls.get(data.id);
        const status = data.status === 'running' ? 'Running…' : data.status === 'error' ? 'Failed' : `${data.ms} ms`;
        item.replaceChildren(element('span', labels[data.name] ?? data.name), element('span', status, 'trace-time'));
        if (data.message) item.title = data.message;
      }
      if (event === 'cart') drawCart(data);
      if (event === 'text') {
        if (!hasText) copy.textContent = '';
        hasText = true;
        queueText(data.text);
      }
      if (event === 'error') {
        stopTyping();
        copy.textContent = data.message;
        finished = true;
      }
      if (event === 'result') {
        finished = true;
        const scheduled = displayed + pendingWords.join('');
        if (data.message.startsWith(scheduled)) queueText(data.message.slice(scheduled.length));
        else {
          stopTyping();
          displayed = '';
          copy.textContent = '';
          queueText(data.message);
        }
        if (data.cart) drawCart(data.cart);
        if (data.order) subscribeOrder(data.order, response);
        if (data.preview) {
          const previewId = data.preview.confirmation_id;
          reviewedPreviewId = previewId;
          const actions = element('div', '', 'chat-actions');
          const yes = element('button', data.preview.requires_additional_confirmation ? 'Approve total' : 'Place order', 'primary');
          const no = element('button', 'Not yet', 'quiet');
          yes.addEventListener('click', () => void submit('yes', previewId));
          no.addEventListener('click', () => void submit('no', previewId));
          actions.append(yes, no);
          response.append(actions);
        }
      }
    }, { body: { text, confirmation_id: confirmationId } });
    if (!finished) {
      stopTyping();
      copy.textContent = 'The connection ended early. Review your cart or track your latest order before trying again.';
    }
  } catch (error) {
    stopTyping();
    if (error.status === 401) {
      resetSession();
      queued = { text, confirmationId };
      openAccount();
    } else copy.textContent = error.message;
  } finally {
    busy = false;
    updateControls();
    if (!account.open) message.focus({ preventScroll: true });
  }
}

byId('profile-button').addEventListener('click', openAccount);
byId('close-account').addEventListener('click', () => account.close());
byId('checkout').addEventListener('click', () => void submit('checkout'));
accountForm.elements.city.addEventListener('change', () => {
  accountForm.elements.lat.value = '';
  accountForm.elements.lng.value = '';
});
promptGroup.addEventListener('click', event => {
  const prompt = event.target.closest('[data-prompt]');
  if (prompt) void submit(prompt.dataset.prompt);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refreshMealSuggestions();
});
composer.addEventListener('submit', event => {
  event.preventDefault();
  void submit(message.value.trim());
});
byId('account-toggle').addEventListener('click', async () => {
  if (mode === 'profile') {
    try {
      await request('/api/auth/logout', { method: 'POST' });
      resetSession();
      account.close();
    } catch (error) {
      byId('account-error').textContent = error.message;
      byId('account-error').hidden = false;
    }
    return;
  }
  setMode(mode === 'login' ? 'signup' : 'login');
});
accountForm.addEventListener('submit', async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(accountForm));
  const credentials = { email: values.email, password: values.password };
  const preferences = {
    city: values.city, diet: values.diet, budget: Number(values.budget),
    address: values.address.trim() || undefined,
    lat: values.lat ? Number(values.lat) : undefined, lng: values.lng ? Number(values.lng) : undefined,
    allergens: values.allergens.split(',').map(item => item.trim()).filter(Boolean),
  };
  const button = byId('account-submit');
  button.disabled = true;
  byId('account-error').hidden = true;
  try {
    if (mode === 'profile') {
      setProfile(await request('/api/profile', { method: 'PUT', body: preferences }));
    } else {
      const result = await request(`/api/auth/${mode}`, {
        method: 'POST', body: mode === 'signup' ? { ...credentials, profile: preferences } : credentials,
      });
      token = result.token;
      sessionStorage.setItem('twiggy-token', token);
      setProfile(result.profile);
      accountForm.elements.password.value = '';
    }
    drawCart(await request('/api/cart'));
    account.close();
    if (queued) {
      const { text, confirmationId } = queued;
      queued = undefined;
      void submit(text, confirmationId);
    }
  } catch (error) {
    byId('account-error').textContent = error.message;
    byId('account-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});

try {
  const options = await request('/api/config');
  if (options.googleClientId) {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.onload = () => {
      window.google.accounts.id.initialize({
        client_id: options.googleClientId,
        callback: async ({ credential }) => {
          try {
            const result = await request('/api/auth/google', { method: 'POST', body: { credential } });
            token = result.token;
            sessionStorage.setItem('twiggy-token', token);
            setProfile(result.profile);
            drawCart(await request('/api/cart'));
            if (result.isNew) {
              fillProfile();
              setMode('profile');
            } else {
              account.close();
              if (queued) {
                const { text, confirmationId } = queued;
                queued = undefined;
                void submit(text, confirmationId);
              }
            }
          } catch (error) {
            byId('account-error').textContent = error.message;
            byId('account-error').hidden = false;
          }
        },
      });
      window.google.accounts.id.renderButton(byId('google-signin'), { theme: 'outline', size: 'large' });
    };
    document.head.append(script);
  }
  const names = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-vegetarian' };
  for (const [field, values] of Object.entries({ city: options.cities, diet: options.diets })) {
    accountForm.elements[field].replaceChildren(...values.map(value => new Option(names[value] ?? value, value)));
  }
  if (token) {
    setProfile(await request('/api/profile'));
    drawCart(await request('/api/cart'));
    const { orders } = await request('/api/orders');
    if (orders.length) subscribeOrder(orders[0]);
  }
} catch (error) {
  if (error.status === 401) resetSession();
  else conversation.append(element('p', error.message, 'error'));
}
