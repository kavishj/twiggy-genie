const byId = id => document.getElementById(id);
const account = byId('account');
const accountForm = byId('account-form');
const conversation = byId('conversation');
const composer = byId('composer');
const message = byId('message');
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
let busy = false;
let currentCart;
let orderChannel;
let chatOrderStatus;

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
  currentCart = cart;
  const container = byId('cart-content');
  const items = cart?.items ?? [];
  byId('cart-count').textContent = items.reduce((count, dish) => count + dish.quantity, 0);
  byId('cart-total').textContent = currency.format(cart?.total ?? 0);
  byId('checkout').disabled = busy || !items.length;
  if (!items.length) {
    container.replaceChildren(byId('cart-empty-template').content.cloneNode(true));
    return;
  }
  container.replaceChildren(element('p', `${cart.restaurant.name} · ${cart.eta_minutes} min`, 'cart-store'));
  for (const dish of items) {
    const row = element('div', '', 'cart-item');
    row.append(element('span', `${dish.quantity} × ${dish.name}`), element('strong', currency.format(dish.line_total)));
    container.append(row);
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
  byId('profile-button').textContent = profile ? 'My profile' : 'Sign in';
  const delivery = byId('delivery-city');
  delivery.textContent = profile ? `Delivering to ${profile.city}` : '';
  delivery.hidden = !profile;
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
  sessionStorage.removeItem('twiggy-token');
  setProfile(null);
  drawCart(null);
  orderChannel?.abort();
  chatOrderStatus = undefined;
  byId('tracking').hidden = true;
  conversation.querySelectorAll('.chat-user, .chat-reply').forEach(node => node.remove());
  byId('welcome').hidden = false;
}

async function submit(text) {
  if (!text || busy) return;
  if (!token) {
    queued = text;
    openAccount();
    return;
  }
  busy = true;
  byId('send').disabled = true;
  drawCart(currentCart);
  message.value = '';
  byId('welcome').hidden = true;
  conversation.querySelectorAll('.chat-actions').forEach(node => node.remove());
  conversation.append(element('div', text, 'chat-user'));
  const response = element('article', '', 'chat-reply');
  const copy = element('p', 'Checking Twiggy…', 'chat-copy');
  const trace = element('details', '', 'trace');
  trace.append(element('summary', 'Tool activity'), element('ul'));
  trace.hidden = true;
  response.append(copy, trace);
  conversation.append(response);
  const calls = new Map();
  let hasText = false;
  let finished = false;
  const scroll = () => { conversation.scrollTop = conversation.scrollHeight; };
  scroll();
  try {
    await stream('/api/genie/chat', (event, data) => {
      if (event === 'tool') {
        trace.hidden = false;
        if (!calls.has(data.id)) {
          const item = element('li');
          trace.lastChild.append(item);
          calls.set(data.id, item);
        }
        const item = calls.get(data.id);
        item.textContent = `${labels[data.name] ?? data.name} · ${data.status}${data.ms === undefined ? '' : ` (${data.ms} ms)`}`;
        if (data.message) item.title = data.message;
      }
      if (event === 'cart') drawCart(data);
      if (event === 'text') {
        if (!hasText) copy.textContent = '';
        hasText = true;
        copy.append(document.createTextNode(data.text));
      }
      if (event === 'error') {
        copy.textContent = data.message;
        finished = true;
      }
      if (event === 'result') {
        finished = true;
        copy.textContent = data.message;
        if (data.cart) drawCart(data.cart);
        if (data.order) subscribeOrder(data.order, response);
        if (data.preview) {
          const actions = element('div', '', 'chat-actions');
          const yes = element('button', data.preview.requires_additional_confirmation ? 'Approve total' : 'Place order', 'primary');
          const no = element('button', 'Not yet', 'quiet');
          yes.addEventListener('click', () => void submit('yes'));
          no.addEventListener('click', () => void submit('no'));
          actions.append(yes, no);
          response.append(actions);
        }
      }
      scroll();
    }, { body: { text } });
    if (!finished) copy.textContent = 'The connection ended early. Review your cart or track your latest order before trying again.';
  } catch (error) {
    if (error.status === 401) {
      resetSession();
      queued = text;
      openAccount();
    } else copy.textContent = error.message;
  } finally {
    busy = false;
    byId('send').disabled = false;
    drawCart(currentCart);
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
for (const prompt of document.querySelectorAll('[data-prompt]')) {
  prompt.addEventListener('click', () => void submit(prompt.dataset.prompt));
}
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
      const next = queued;
      queued = undefined;
      void submit(next);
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
