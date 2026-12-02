'use strict';

const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';

const CARD_W = 184;
const CARD_H = 104;
const GAP_X = 36;
const TIER_GAP = 76;
const PAD = 32;
const SPARK_W = CARD_W - 28;
const SPARK_H = 20;

const svg = $('diagram');
const cards = new Map();
const linkEls = new Map();

let structureSig = '';
let lastMessageAt = 0;
let state = null;
let editing = null;

const ICONS = {
  cloud: ['M3.4 13.4a3.5 3.5 0 0 1 .7-6.9 4.7 4.7 0 0 1 9 .3 3.3 3.3 0 0 1-.5 6.6z'],
  firewall: ['M9 2.2 15 4.8v4.4c0 3.3-2.4 5.5-6 6.6-3.6-1.1-6-3.3-6-6.6V4.8z', 'M9 6.6v3.8'],
  switch: ['M2.4 6.2h13.2v5.6H2.4z', 'M5.2 8.3v1.4M7.7 8.3v1.4M10.2 8.3v1.4M12.7 8.3v1.4'],
  server: ['M3 3.4h12v4.6H3z', 'M3 10h12v4.6H3z', 'M5.2 5.7h1.2M5.2 12.3h1.2'],
  storage: [
    'M4 4.6c0-1.2 2.2-2.2 5-2.2s5 1 5 2.2v8.8c0 1.2-2.2 2.2-5 2.2s-5-1-5-2.2z',
    'M4 4.6c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2',
    'M4 9c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2',
  ],
  client: ['M2.4 4h13.2v8.2H2.4z', 'M6.8 15.2h4.4'],
  generic: ['M9 3.2a5.8 5.8 0 1 0 0 11.6 5.8 5.8 0 0 0 0-11.6z'],
};

const KIND_LABEL = {
  cloud: 'WAN',
  firewall: 'Firewall',
  switch: 'Switch',
  server: 'Server',
  storage: 'Storage',
  client: 'Client',
};

function el(tag, attrs, children) {
  const node = document.createElementNS(NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value != null) node.setAttribute(key, value);
    }
  }
  if (children) {
    for (const child of [].concat(children)) node.appendChild(child);
  }
  return node;
}

function txt(attrs, content) {
  const node = el('text', attrs);
  node.textContent = content;
  return node;
}

function truncate(value, max) {
  const text = String(value == null ? '' : value).trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function fmtDuration(seconds) {
  const value = Math.max(0, Math.round(seconds));
  const days = Math.floor(value / 86400);
  const hours = Math.floor((value % 86400) / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function fmtLeft(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

const tierOf = (node) => (Number.isFinite(node.tier) ? node.tier : 3);

const statusRank = { offline: 0, degraded: 1, unknown: 2, online: 3 };

function computeLayout(nodes) {
  const tiers = [...new Set(nodes.map(tierOf))].sort((a, b) => a - b);
  const rows = tiers.map((tier) => nodes.filter((node) => tierOf(node) === tier));
  const widest = rows.reduce((max, row) => Math.max(max, row.length), 1);
  const width = Math.max(760, widest * CARD_W + (widest - 1) * GAP_X + PAD * 2);

  const pos = new Map();
  let y = PAD;
  for (const row of rows) {
    const rowWidth = row.length * CARD_W + (row.length - 1) * GAP_X;
    let x = (width - rowWidth) / 2;
    for (const node of row) {
      pos.set(node.id, { x, y, w: CARD_W, h: CARD_H });
      x += CARD_W + GAP_X;
    }
    y += CARD_H + TIER_GAP;
  }

  return { width, height: y - TIER_GAP + PAD, pos };
}

function sparkPath(history, width, height) {
  const samples = (history || []).slice(-36);
  const ok = samples.filter((sample) => sample.ok && sample.ms != null);
  if (ok.length < 2) return '';

  const ceiling = Math.max(20, ...ok.map((sample) => sample.ms)) * 1.15;
  const stepX = width / Math.max(1, samples.length - 1);
  let d = '';
  let drawing = false;

  samples.forEach((sample, index) => {
    if (sample.ok && sample.ms != null) {
      const x = index * stepX;
      const y = height - Math.min(1, sample.ms / ceiling) * height;
      d += `${drawing ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
      drawing = true;
    } else {
      drawing = false;
    }
  });

  return d;
}

function buildCard(node, pos) {
  const group = el('g', { class: 'node', transform: `translate(${pos.x} ${pos.y})` });

  group.appendChild(el('rect', { class: 'card', width: pos.w, height: pos.h, rx: 14 }));
  group.appendChild(el('circle', { class: 'halo', cx: pos.w - 18, cy: 22, r: 5 }));
  group.appendChild(el('circle', { class: 'status-dot', cx: pos.w - 18, cy: 22, r: 4.5 }));

  const icon = el(
    'g',
    { class: 'icon', transform: 'translate(14 14)' },
    (ICONS[node.kind] || ICONS.generic).map((d) =>
      el('path', {
        d,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.4,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    ),
  );
  group.appendChild(icon);

  group.appendChild(txt({ class: 'node-name', x: 38, y: 27 }, truncate(node.name, 17)));
  group.appendChild(
    txt({ class: 'node-sub', x: 14, y: 51 }, truncate(node.address || node.detail || '', 29)),
  );
  group.appendChild(txt({ class: 'node-tag', x: 14, y: 74 }, ''));
  group.appendChild(txt({ class: 'node-latency', x: pos.w - 14, y: 74, 'text-anchor': 'end' }, ''));

  const spark = el('g', { transform: 'translate(14 80)' });
  spark.appendChild(
    el('line', { class: 'spark-empty', x1: 0, y1: 11, x2: SPARK_W, y2: 11 }),
  );
  spark.appendChild(el('path', { class: 'spark-line', d: '' }));
  group.appendChild(spark);

  return group;
}

function buildDiagram(next) {
  const layout = computeLayout(next.nodes);
  svg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  svg.textContent = '';
  cards.clear();
  linkEls.clear();

  const linkLayer = el('g', { class: 'link-layer' });
  const nodeLayer = el('g', { class: 'node-layer' });
  svg.append(linkLayer, nodeLayer);

  for (const node of next.nodes) {
    const parent = node.parent ? layout.pos.get(node.parent) : null;
    const self = layout.pos.get(node.id);
    if (!parent || !self) continue;

    const x1 = parent.x + parent.w / 2;
    const y1 = parent.y + parent.h;
    const x2 = self.x + self.w / 2;
    const y2 = self.y;
    const mid = (y1 + y2) / 2;
    const d = `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;

    const group = el('g', { class: 'link' }, [
      el('path', { class: 'link-base', d }),
      el('path', { class: 'link-flow', d }),
    ]);
    linkLayer.appendChild(group);
    linkEls.set(node.id, group);
  }

  for (const node of next.nodes) {
    const pos = layout.pos.get(node.id);
    if (!pos) continue;
    const group = buildCard(node, pos);
    nodeLayer.appendChild(group);
    cards.set(node.id, group);
  }
}

function updateCard(node) {
  const group = cards.get(node.id);
  if (!group) return;

  group.setAttribute('class', `node st-${node.status}`);

  const latency = group.querySelector('.node-latency');
  latency.textContent = node.monitored
    ? node.status === 'offline'
      ? 'offline'
      : node.latency != null
        ? `${Math.round(node.latency)} ms`
        : '—'
    : '';

  const tag = group.querySelector('.node-tag');
  if (!node.monitored) tag.textContent = KIND_LABEL[node.kind] || '';
  else if (node.metrics && node.metrics.sysUptime) tag.textContent = `up ${fmtDuration(node.metrics.sysUptime)}`;
  else tag.textContent = '';

  const line = group.querySelector('.spark-line');
  const samples =
    node.history.length > 2 ? node.history : (node.buckets || []).map(([, ms]) => ({ ok: ms != null, ms }));
  const d = node.monitored ? sparkPath(samples, SPARK_W, SPARK_H) : '';
  line.setAttribute('d', d);
  line.style.opacity = node.status === 'offline' ? '0.35' : '0.8';

  const empty = group.querySelector('.spark-empty');
  empty.setAttribute('visibility', node.monitored && !d ? 'visible' : 'hidden');

  const link = linkEls.get(node.id);
  if (link) link.setAttribute('class', `link st-${node.status}`);
}

function renderHeader(next) {
  $('title').textContent = next.title || 'Network';

  const muted = next.mutedUntil && next.mutedUntil > next.now;
  const muteButton = $('mute-all');
  muteButton.textContent = muted ? 'Unmute all' : 'Mute all';
  muteButton.classList.toggle('on', Boolean(muted));
  muteButton.title = muted
    ? `All alerts are silenced for another ${fmtLeft(next.mutedUntil - next.now)}`
    : 'Silence all alerts for the selected period';

  const badge = $('mode-badge');
  badge.textContent = next.mode === 'demo' ? 'Demo data' : 'Live checks';
  badge.className = `mode ${next.mode}`;
  badge.title =
    next.mode === 'demo'
      ? 'Checks are simulated. Set "mode": "live" in network.json to monitor real devices.'
      : `Polling every ${Math.round(next.pollMs / 1000)}s`;

  $('updated').textContent = new Date(next.now).toLocaleTimeString([], { hour12: false });
}

function renderChips(next) {
  const wrap = $('chips');
  wrap.textContent = '';

  const add = (label, tone) => {
    const chip = document.createElement('span');
    chip.className = `chip ${tone || ''}`.trim();
    chip.textContent = label;
    wrap.appendChild(chip);
  };

  const s = next.summary;
  add(`${s.online}/${s.total} online`, s.offline ? 'bad' : 'ok');
  if (s.offline) add(`${s.offline} offline`, 'bad');
  if (s.degraded) add(`${s.degraded} degraded`, 'warn');
  add(`avg ${s.avgLatency != null ? `${Math.round(s.avgLatency)} ms` : '—'}`);
  if (next.mutedUntil && next.mutedUntil > next.now) {
    add(`muted · ${fmtLeft(next.mutedUntil - next.now)} left`, 'warn');
  }
}

function renderParents(next) {
  const select = $('parent-select');
  const previous = select.value;
  select.textContent = '';

  const ordered = [...next.nodes].sort((a, b) => tierOf(a) - tierOf(b) || a.name.localeCompare(b.name));
  for (const node of ordered) {
    const option = document.createElement('option');
    option.value = node.id;
    option.textContent = node.name;
    select.appendChild(option);
  }

  const fallback = ordered.filter((node) => !node.monitored).pop();
  select.value = ordered.some((node) => node.id === previous)
    ? previous
    : fallback
      ? fallback.id
      : ordered[0]
        ? ordered[0].id
        : '';
}

const CHECK_TYPES = [
  ['tcp', 'TCP port'],
  ['ping', 'Ping'],
  ['snmp', 'SNMP'],
  ['http', 'HTTP(S)'],
];

const needsPort = (type) => type === 'tcp' || type === 'snmp';

// Inline editor for one host: check type, address and port, saved with PATCH.
function editorRow(host) {
  const check = host.check || {};
  const row = document.createElement('div');
  row.className = 'host-row editing';
  row.dataset.id = host.id;

  const form = document.createElement('form');
  form.className = 'host-edit-form';
  form.autocomplete = 'off';

  const type = document.createElement('select');
  type.name = 'type';
  type.setAttribute('aria-label', 'Check type');
  for (const [value, label] of CHECK_TYPES) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    type.appendChild(option);
  }
  type.value = check.type || 'tcp';

  const address = document.createElement('input');
  address.name = 'address';
  address.value = check.address || '';
  address.required = true;
  address.setAttribute('aria-label', 'Address');

  const port = document.createElement('input');
  port.name = 'port';
  port.type = 'number';
  port.min = '1';
  port.max = '65535';
  port.placeholder = '22';
  port.value = check.port || '';
  port.setAttribute('aria-label', 'Port');

  const save = document.createElement('button');
  save.type = 'submit';
  save.textContent = 'Save';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';

  const message = document.createElement('p');
  message.className = 'host-edit-msg';

  const sync = () => {
    port.hidden = !needsPort(type.value);
    port.required = needsPort(type.value);
    address.placeholder = type.value === 'http' ? 'https://192.168.1.21/health' : '192.168.1.21';
  };
  sync();
  type.addEventListener('change', sync);

  const close = () => {
    editing = null;
    renderHosts(state);
  };

  cancel.addEventListener('click', close);
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    message.className = 'host-edit-msg';
    message.textContent = 'Saving…';
    save.disabled = true;
    try {
      const res = await fetch(`/api/hosts/${encodeURIComponent(host.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: type.value,
          address: address.value.trim(),
          port: needsPort(type.value) ? port.value : undefined,
        }),
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || 'Could not update host');
      editing = null;
      apply(payload);
    } catch (err) {
      save.disabled = false;
      message.className = 'host-edit-msg err';
      message.textContent = err.message || 'Could not update host';
    }
  });

  const label = document.createElement('span');
  label.className = 'host-edit-name';
  label.textContent = `Editing ${host.name}`;

  form.append(type, address, port, save, cancel);
  row.append(label, form, message);
  return row;
}

const rows = new Map(); // host id -> { el, sig }

function rowSig(host, now) {
  const muted = host.mutedUntil && host.mutedUntil > now;
  const sysUptime = host.metrics && host.metrics.sysUptime;
  return [
    host.name,
    host.status,
    host.latency,
    host.uptime24,
    host.address,
    host.detail,
    host.error,
    sysUptime ? fmtDuration(sysUptime) : '',
    muted ? fmtLeft(host.mutedUntil - now) : '',
  ].join('|');
}

function hostRow(host, now) {
  const muted = host.mutedUntil && host.mutedUntil > now;
  const row = document.createElement('div');
    row.className = `host-row st-${host.status}${muted ? ' is-muted' : ''}`;
    row.dataset.id = host.id;

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');

    const main = document.createElement('div');
    main.className = 'host-main';
    const name = document.createElement('span');
    name.className = 'host-name';
    name.textContent = host.name;
    name.title = host.name;
    const sub = document.createElement('span');
    sub.className = 'host-sub';
    const sysUptime = host.metrics && host.metrics.sysUptime;
    sub.textContent = sysUptime
      ? `${host.address} · up ${fmtDuration(sysUptime)}`
      : host.address || host.detail || '';
    sub.title = host.error ? `${host.address} — ${host.error}` : sub.textContent;
    main.append(name, sub);

    const stats = document.createElement('div');
    stats.className = 'host-stats';
    const latency = document.createElement('span');
    latency.className = 'host-lat';
    latency.textContent =
      host.status === 'offline'
        ? 'offline'
        : host.latency != null
          ? `${Math.round(host.latency)} ms`
          : '—';
    const uptime = document.createElement('span');
    uptime.className = 'host-up';
    uptime.textContent = host.uptime24 != null ? `${host.uptime24.toFixed(1)}% 24h` : 'no data';
    uptime.title =
      host.uptime24 != null
        ? `${host.uptime24.toFixed(1)}% over the last 24h · ${host.uptime != null ? host.uptime.toFixed(1) : '—'}% since start`
        : 'No history yet';
    stats.append(latency, uptime);

    const mute = document.createElement('button');
    mute.type = 'button';
    mute.className = `host-mute${muted ? ' on' : ''}`;
    mute.textContent = muted ? `muted ${fmtLeft(host.mutedUntil - now)}` : 'mute';
    mute.title = muted
      ? `Alerts are silenced for this host — click to unmute`
      : `Silence alerts for ${host.name} for 30 minutes`;
    mute.setAttribute('aria-label', mute.title);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'host-remove';
    remove.textContent = '×';
    remove.title = `Stop monitoring ${host.name}`;
    remove.setAttribute('aria-label', `Stop monitoring ${host.name}`);

    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'host-edit';
    edit.textContent = 'edit';
    edit.title = `Change what ${host.name} checks`;
    edit.setAttribute('aria-label', edit.title);

  row.append(dot, main, stats, edit, mute, remove);
  return row;
}

// Rows are reused by id, so an open editor is never rebuilt: only its own row is held
// still while every other row keeps tracking status, latency and mute countdowns.
function renderHosts(next) {
  const wrap = $('hosts');
  const hosts = next.nodes.filter((node) => node.monitored);
  hosts.sort((a, b) => statusRank[a.status] - statusRank[b.status] || a.name.localeCompare(b.name));

  if (editing && !hosts.some((host) => host.id === editing.id)) editing = null;

  if (!hosts.length) {
    wrap.textContent = '';
    rows.clear();
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No hosts are being monitored yet. Add one below.';
    wrap.appendChild(empty);
    $('host-count').textContent = `${next.summary.online}/${next.summary.total} online`;
    return;
  }

  const empty = wrap.querySelector('.empty');
  if (empty) empty.remove();

  const seen = new Set();
  for (const host of hosts) {
    seen.add(host.id);
    const entry = rows.get(host.id);
    const isEditing = editing && editing.id === host.id;
    const sig = isEditing ? 'editor' : rowSig(host, next.now);
    if (entry && entry.sig === sig && entry.el.isConnected) continue;

    const el = isEditing ? editorRow(host) : hostRow(host, next.now);
    if (entry && entry.el.isConnected) entry.el.replaceWith(el);
    else wrap.appendChild(el);
    rows.set(host.id, { el, sig });
  }

  for (const [id, entry] of rows) {
    if (seen.has(id)) continue;
    if (entry.el.isConnected) entry.el.remove();
    rows.delete(id);
  }

  // Reorder only when nothing is being edited: moving the editor would drop the caret.
  if (!editing) {
    let cursor = wrap.firstChild;
    for (const host of hosts) {
      const { el } = rows.get(host.id);
      if (el === cursor) {
        cursor = cursor.nextSibling;
        continue;
      }
      wrap.insertBefore(el, cursor);
    }
  }

  $('host-count').textContent = `${next.summary.online}/${next.summary.total} online`;
}

function renderEvents(next) {
  const list = $('events');
  const events = next.events || [];
  list.textContent = '';

  for (const event of events) {
    const item = document.createElement('li');
    item.className = `event ${event.type}`;

    const time = document.createElement('time');
    time.textContent = new Date(event.at).toLocaleTimeString([], { hour12: false });

    const dot = document.createElement('span');
    dot.className = 'ev-dot';
    dot.setAttribute('aria-hidden', 'true');

    const message = document.createElement('span');
    message.className = 'ev-msg';
    message.textContent = event.message;

    item.append(time, dot, message);
    list.appendChild(item);
  }

  $('event-count').textContent = `${events.length} recent`;
}

function apply(next) {
  state = next;

  const sig = next.nodes
    .map(
      (node) =>
        `${node.id}|${node.tier}|${node.parent || ''}|${node.name}|${node.kind}|${node.detail}|${node.address}|${node.monitored}`,
    )
    .join(';');

  if (sig !== structureSig) {
    structureSig = sig;
    buildDiagram(next);
    renderParents(next);
  }

  for (const node of next.nodes) updateCard(node);
  renderHeader(next);
  renderChips(next);
  renderHosts(next);
  renderEvents(next);
}

async function refresh() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (res.ok) apply(await res.json());
  } catch {
    /* server may be restarting */
  }
}

async function boot() {
  await refresh();

  if (typeof EventSource !== 'undefined') {
    const source = new EventSource('/api/stream');
    source.onmessage = (event) => {
      lastMessageAt = Date.now();
      try {
        apply(JSON.parse(event.data));
      } catch {
        /* ignore malformed frame */
      }
    };
  }

  setInterval(() => {
    if (Date.now() - lastMessageAt > 12000) refresh();
  }, 6000);
}

function syncFormFields() {
  const type = $('type-select').value;
  const portField = $('port-field');
  portField.hidden = type !== 'tcp';
  portField.querySelector('input').required = type === 'tcp';
  $('community-field').hidden = type !== 'snmp';
  $('address-input').placeholder =
    type === 'http' ? 'https://192.168.1.21/health' : type === 'tcp' ? '192.168.1.21' : '192.168.1.1';
}

const testButton = $('test-alert');
testButton.addEventListener('click', async () => {
  testButton.disabled = true;
  testButton.textContent = 'Sending…';
  try {
    const res = await fetch('/api/alerts/test', { method: 'POST' });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`);
    testButton.textContent = 'Alert sent ✓';
    testButton.title = `The webhook answered HTTP ${payload.status}`;
  } catch (err) {
    testButton.textContent = 'Alert failed';
    testButton.title = err.message || 'The webhook did not answer';
  } finally {
    setTimeout(() => {
      testButton.disabled = false;
      testButton.textContent = 'Test alert';
    }, 3000);
  }
});

$('mute-all').addEventListener('click', async () => {
  const button = $('mute-all');
  const muted = state && state.mutedUntil && state.mutedUntil > state.now;
  const minutes = muted ? 0 : Number($('mute-period').value) || 60;

  button.disabled = true;
  try {
    const res = await fetch('/api/mute', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ minutes }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not change mute');
    apply(payload);
  } catch (err) {
    $('form-msg').className = 'form-msg err';
    $('form-msg').textContent = err.message || 'Could not change mute';
  } finally {
    button.disabled = false;
  }
});

// Row actions: edit opens the inline editor, mute silences for 30 minutes, × removes.
$('hosts').addEventListener('click', async (event) => {
  const editButton = event.target.closest('.host-edit');
  if (editButton) {
    const editRow = editButton.closest('.host-row');
    if (editRow) {
      editing = { id: editRow.dataset.id };
      renderHosts(state);
    }
    return;
  }

  const muteButton = event.target.closest('.host-mute');
  const removeButton = muteButton ? null : event.target.closest('.host-remove');
  const button = muteButton || removeButton;
  if (!button) return;

  const row = button.closest('.host-row');
  if (!row) return;
  const id = encodeURIComponent(row.dataset.id);

  if (removeButton) {
    const host = state && state.nodes.find((node) => node.id === row.dataset.id);
    const name = host ? host.name : row.dataset.id;
    if (!window.confirm(`Stop monitoring ${name}?\n\nIt is removed from network.json.`)) return;
  }

  button.disabled = true;
  try {
    const res = muteButton
      ? await fetch(`/api/hosts/${id}/mute`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ minutes: button.classList.contains('on') ? 0 : 30 }),
        })
      : await fetch(`/api/hosts/${id}`, { method: 'DELETE' });
    const payload = await res.json();
    if (!res.ok) {
      throw new Error(payload.error || (muteButton ? 'Could not change mute' : 'Could not remove host'));
    }
    apply(payload);
    if (removeButton) {
      $('form-msg').className = 'form-msg';
      $('form-msg').textContent = 'Stopped monitoring that host.';
    }
  } catch (err) {
    button.disabled = false;
    $('form-msg').className = 'form-msg err';
    $('form-msg').textContent = err.message || 'Request failed';
  }
});

$('type-select').addEventListener('change', syncFormFields);
syncFormFields();

$('add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const body = {
    name: String(data.get('name') || '').trim(),
    address: String(data.get('address') || '').trim(),
    type: String(data.get('type') || 'tcp'),
    port: data.get('port') || undefined,
    community: data.get('community') || undefined,
    parent: data.get('parent') || undefined,
  };

  const message = $('form-msg');
  const button = form.querySelector('button');
  message.className = 'form-msg';
  message.textContent = 'Adding…';
  button.disabled = true;

  try {
    const res = await fetch('/api/hosts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not add host');
    apply(payload);
    form.reset();
    syncFormFields();
    renderParents(payload);
    message.className = 'form-msg ok';
    message.textContent = `Monitoring ${body.name}`;
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not add host';
  } finally {
    button.disabled = false;
  }
});
boot();
