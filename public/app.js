'use strict';

const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';

const CARD_W = 248;
const CARD_H = 104;
const GAP_X = 36;
const TIER_GAP = 76;
const PAD = 32;
const SPARK_W = CARD_W - 28;
const SPARK_H = 20;

// Zoom is a multiple of the size the panel already gives the drawing, so 100% is the larger
// drawing a large window already had. Past 100% the wrap scrolls, which is the point: the names
// grow with the picture instead of the picture being cropped.
const ZOOM_STEPS = [0.5, 0.75, 1, 1.5, 2, 3];

// A page that stops hearing from the server keeps its last picture rather than emptying, but it
// has to say the picture is history: the banner names when the data is from, the drawing loses its
// colour and motion, and Retry asks again. The frame limit is longer than the fallback refresh
// below, so a stream that is merely quiet is not called stale; the check limit scales with the
// poll, since a slow poll is a slow picture rather than a dead one.
const FRAME_STALE_MS = 15000;
const CHECK_STALE_FLOOR_MS = 30000;
// The page must not wait forever for a state: boot's first fetch and the stale banner's Retry
// both give up after this, so a server that accepts the connection and answers nothing still
// leaves a page that can show the banner and ask again.
const STATE_FETCH_TIMEOUT_MS = 8000;

const svg = $('diagram');
const notices = document.querySelector('.notices');
const cards = new Map();
const linkEls = new Map();

let structureSig = '';
let drawn = null; // size and fit of the last layout, so a zoom only resizes what is already there
let lastMessageAt = 0;
// When the page last applied a state, and when the check behind those readings is believed to
// have run. Both are local clocks, so the page can say how old its picture is without the server.
let lastFrameAt = 0;
let lastCheckSeenAt = 0;
let stream = null;
let state = null;
// The node dialog's state while it is open: the node it edits, the default count of failed checks,
// and the hooks that follow the saved check. Null while the dialog is closed.
let dialogState = null;

// The zoom is kept for this tab, so a reload lands on the size the operator picked rather than
// snapping back. A value the page no longer steps by is ignored, and so is storage that is off.
let zoom = 1;
// The point a zoom step holds under the middle of the view, in the drawing's own units, and where the
// step left the wrap. The point lasts across steps so that a step taken at the map's edge — where the
// clamp has no room left to hold it — comes back to the edge when it is reversed. A pan replaces it
// with the middle of what the operator moved to, and so does a rebuild: a new drawing is a new map.
let zoomFocus = null;
let zoomWritten = null;
try {
  const stored = Number(sessionStorage.getItem('netwatch-zoom'));
  if (ZOOM_STEPS.includes(stored)) zoom = stored;
} catch {
  // Storage disabled: the diagram starts at the size the panel gives it.
}

// Where the map was scrolled to is kept the same way, so a reload lands on the same picture in the
// same place. It is only read here: putting it back waits for the first frame that gives the
// drawing a size, because the wrap has no scroll range to put an offset into before that.
let pendingScroll = null;
try {
  const stored = JSON.parse(sessionStorage.getItem('netwatch-scroll') || 'null');
  if (stored && Number.isFinite(stored.left) && Number.isFinite(stored.top)) pendingScroll = stored;
} catch {
  // Storage disabled, or holding something that is not ours: the map starts at the top.
}

// The wrap is the scroller, so its own scroll events are what has moved. One is written per frame
// while the map is dragged, which is what sessionStorage can take; the reload reads the last one.
if (svg.parentElement) {
  const wrap = svg.parentElement;
  wrap.addEventListener(
    'scroll',
    () => {
      try {
        sessionStorage.setItem(
          'netwatch-scroll',
          JSON.stringify({ left: wrap.scrollLeft, top: wrap.scrollTop }),
        );
      } catch {
        // Storage disabled: the offset lasts until the next reload, like the zoom does.
      }
    },
    { passive: true },
  );
}

// A host can require a token (NETWATCH_TOKEN) for reads and changes alike, or NETWATCH_READ_TOKEN
// for reads only; it is asked for once and kept for this tab, since the page itself is public and
// has nowhere safe to store it. The server sets an HttpOnly cookie on the first request that
// carries the header, which is how the event stream and later page reloads prove themselves
// without a token in the URL.
let token = '';
try {
  token = sessionStorage.getItem('netwatch-token') || '';
} catch {
  // Storage disabled: the prompt will simply come back on the next request that needs it.
}
let prompting = false;

function rememberToken(value) {
  token = value;
  try {
    sessionStorage.setItem('netwatch-token', token);
  } catch {
    // Not persisting it is better than not sending it.
  }
}

async function askToken() {
  if (prompting) return false;
  prompting = true;
  const typed = window.prompt('This host requires a token (NETWATCH_TOKEN or NETWATCH_READ_TOKEN):');
  prompting = false;
  if (!typed || !typed.trim()) return false;
  rememberToken(typed.trim());
  return true;
}

// A request that adds the token header when there is one, and asks for the token once on a 401
// when the caller says a prompt is useful (the first load and a click, not the quiet background
// poll that would otherwise keep asking while nobody is looking at the tab).
async function apiFetch(url, options = {}, promptOn401 = true) {
  const attempt = () =>
    fetch(url, {
      ...options,
      headers: {
        ...(options.headers || {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });

  let res = await attempt();
  if (res.status !== 401 || !promptOn401) return res;
  if (!(await askToken())) return res;
  res = await attempt();
  return res;
}

// Every change is JSON — the server refuses anything else.
async function mutate(url, options = {}) {
  return apiFetch(url, {
    ...options,
    headers: { ...(options.headers || {}), 'content-type': 'application/json' },
  });
}

// Copying a walk's OID is how it reaches network.json, and the dashboard is often plain HTTP on a
// LAN, where navigator.clipboard does not exist. A hidden textarea is the fallback for that page.
async function copyText(text) {
  // Only a secure page exposes the clipboard API, so its absence is the whole test for the fallback.
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // A refused permission is not the end of the copy: the textarea still works.
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  // An open modal dialog makes the rest of the page inert, so a textarea appended to body cannot
  // take the selection and execCommand copies nothing while still reporting success. Put the
  // fallback inside the topmost open dialog, which is where the copy button was clicked.
  const dialogs = document.querySelectorAll('dialog[open]');
  (dialogs[dialogs.length - 1] || document.body).appendChild(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}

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

// How old a reading is, in the shortest form that still says which unit: a card has one short
// metadata line, and the age is the thing an operator compares across cards.
function fmtAgo(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

// The tag is uppercased, so the age formatter's "15m" would read as "15M" — megabytes. The slow
// line spells minutes out; the checked line keeps "2m ago", where the word already says it is a time.
const fmtSlow = (ms) => fmtAgo(ms).replace(/m$/, ' min');

function fmtLeft(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

const tierOf = (node) => (Number.isFinite(node.tier) ? node.tier : 3);

const statusRank = { offline: 0, degraded: 1, unknown: 2, online: 3 };

// Distance between the wrapped rows inside one parent's block, and between two parents' blocks.
const ROW_GAP = 32;
const GROUP_GAP = 48;
// How far the vertical connector sits left of the block it feeds.
const TRUNK_INSET = 16;

// How many cards wide one parent's block may be. A single switch with six hosts is two rows of
// three rather than one line of six; several parents in a tier get narrower blocks so the tier
// does not just start growing sideways again.
const MAX_COLS = 3;

function columnsFor(cards, groups) {
  if (cards <= 1) return 1;
  if (groups === 1) return Math.min(MAX_COLS, cards);
  if (groups === 2) return Math.min(2, MAX_COLS, cards);
  return 1;
}

// How far a wide panel may spread the block, in layout units added to each gap and to the side
// padding. Space is the only thing a wide window is allowed to buy: a fourth column would undo
// the wrap, and a taller block would shrink the cards.
const MAX_SPREAD = 112;
const MAX_SPREAD_RATIO = 1.7;

// Cards are grouped by the node they hang under and wrapped into rows, so the picture stays a
// block of readable cards instead of a row that keeps getting wider. Each card remembers the x
// of the connector that feeds its block, which is what the links are routed along.
function computeLayout(nodes, extra = 0) {
  const tiers = [...new Set(nodes.map(tierOf))].sort((a, b) => a - b);
  const plans = tiers.map((tier) => {
    const inTier = nodes
      .filter((node) => tierOf(node) === tier)
      .sort(
        (a, b) =>
          String(a.parent || '').localeCompare(String(b.parent || '')) || a.name.localeCompare(b.name),
      );
    const byParent = new Map();
    for (const node of inTier) {
      const key = node.parent || '';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(node);
    }
    return [...byParent.values()].map((cards) => ({
      cards,
      cols: columnsFor(cards.length, byParent.size),
    }));
  });

  // The extra is shared out between the gaps and the side padding of the widest tier, so the
  // block grows with the panel instead of gaining a column or a row.
  const baseWidth = (groups) =>
    groups.reduce((sum, group) => sum + group.cols * CARD_W + (group.cols - 1) * GAP_X, 0) +
    GROUP_GAP * (groups.length - 1);
  let gaps = 0;
  let widest = 0;
  for (const groups of plans) {
    const span = baseWidth(groups);
    if (span <= widest) continue;
    widest = span;
    gaps = groups.reduce((sum, group) => sum + (group.cols - 1), 0) + (groups.length - 1);
  }

  const share = Math.min(MAX_SPREAD, extra / Math.max(1, gaps + 2));
  const gapX = GAP_X + share;
  const groupGap = GROUP_GAP + share;
  const padX = PAD + share;
  const groupWidth = (cols) => cols * CARD_W + (cols - 1) * gapX;
  const tierWidth = (groups) =>
    groups.reduce((sum, group) => sum + groupWidth(group.cols), 0) + groupGap * (groups.length - 1);
  const width = Math.round(Math.max(760, Math.max(...plans.map(tierWidth)) + padX * 2));

  const pos = new Map();
  let y = PAD;
  for (const groups of plans) {
    const span = tierWidth(groups);
    let x = (width - span) / 2;
    let bottom = y + CARD_H;
    for (const group of groups) {
      const trunk = x - TRUNK_INSET;
      const block = groupWidth(group.cols);
      group.cards.forEach((node, index) => {
        const row = Math.floor(index / group.cols);
        const column = index % group.cols;
        const inRow = Math.min(group.cols, group.cards.length - row * group.cols);
        const rowWidth = inRow * CARD_W + (inRow - 1) * gapX;
        const cardX = x + (block - rowWidth) / 2 + column * (CARD_W + gapX);
        const cardY = y + row * (CARD_H + ROW_GAP);
        pos.set(node.id, { x: cardX, y: cardY, w: CARD_W, h: CARD_H, trunk });
        bottom = Math.max(bottom, cardY + CARD_H);
      });
      x += block + groupGap;
    }
    y = bottom + TIER_GAP;
  }

  return { width, height: y - TIER_GAP + PAD, pos };
}

// The drawing is never scaled down: fitting it to a panel smaller than it is what made the labels
// unreadable, so a panel that does not fit scrolls instead. The panel's width is still spent, on
// spacing only, so a wide window does not leave the block floating in the middle of it. Growing to
// fill a panel with room to spare happens where the drawing is sized, in buildDiagram.
function layoutFor(nodes, box) {
  const base = computeLayout(nodes);
  // A hidden or not-yet-measured panel gives NaN or 0 here; both fall through to the base layout.
  const room = Math.min(Math.max(1, box.width), base.width * MAX_SPREAD_RATIO);
  const extra = room - base.width;
  return extra > 1 ? computeLayout(nodes, extra) : base;
}

// One segment of a bus: neutral, since it carries several hosts at once.
function busLine(d) {
  return el('g', { class: 'link bus' }, [
    el('path', { class: 'link-base', d }),
    el('path', { class: 'link-flow', d }),
  ]);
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

// What a card says on hover: the strings an SNMP agent names itself with, one line for each OID
// the check adds, then how to reach its row. A card whose check cannot read them shows only the
// last line.
function cardLabel(node) {
  const at = node.address ? ` (${node.address})` : '';
  const facts = [node.metrics && node.metrics.sysName, node.metrics && node.metrics.sysDescr]
    .filter(Boolean)
    .join(' — ');
  const extra = (node.metrics && Array.isArray(node.metrics.extra) ? node.metrics.extra : []).map(
    ({ label, value, above }) =>
      `${String(label).replace(/\s+/g, ' ')}: ${value == null ? '—' : value}${above != null ? ` (limit ${above})` : ''}`,
  );
  return [facts, ...extra, `Show ${node.name}${at} in the monitored list`]
    .filter(Boolean)
    .join('\n');
}

function buildCard(node, pos) {
  const group = el('g', { class: 'node', transform: `translate(${pos.x} ${pos.y})` });

  // A monitored card is the drawing's copy of a row in the list, so it can be clicked to reach that
  // row; the title is what says so on hover. It is a button for the keyboard too, because a drawing
  // that can only be clicked is one the keyboard cannot use. The WAN cloud and the switches have no
  // row to go to, so they stay pictures.
  if (node.monitored) {
    group.setAttribute('data-host', node.id);
    group.setAttribute('role', 'button');
    group.setAttribute('tabindex', '0');
    const label = el('title');
    // The address is here as well as in the value line, which a failed card spends on its reason.
    label.textContent = cardLabel(node);
    group.appendChild(label);
  }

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

// The panel with the drawing taken out of it. A drawing that does not fit puts a scrollbar in the
// wrap, and a scrollbar narrows the box the panel reports — so a measurement taken with the drawing
// in place makes the panel's size depend on what is being drawn, and a zoom step that started
// scrolling was read as a resize on the next frame. Hiding the drawing for the read measures the
// panel an empty wrap would — but it also empties a wrap that was scrolled, which clamps its offset
// to the top. This runs on every frame, so that clamp used to throw a scrolled diagram back to the
// start once a second; the offset is carried across the read and put back.
function panelBox() {
  const wrap = svg.parentElement;
  if (!wrap) return { width: 1024, height: 700 };
  const left = wrap.scrollLeft;
  const top = wrap.scrollTop;
  const display = svg.style.display;
  svg.style.display = 'none';
  const box = { width: wrap.clientWidth, height: wrap.clientHeight };
  svg.style.display = display;
  wrap.scrollLeft = left;
  wrap.scrollTop = top;
  return box;
}

function sizeDrawing() {
  if (!drawn) return;
  const scale = drawn.fit * zoom;
  svg.setAttribute('width', Math.round(drawn.width * scale));
  svg.setAttribute('height', Math.round(drawn.height * scale));
  // The message bars may have the strip above the drawing — the panel head and the pad the layout
  // starts its first tier below the drawing's top (PAD), in screen pixels at this zoom — and no
  // more. Past that the stack scrolls, because a bar over the cards would hide the drawing it is
  // reporting on. The drawing's top is taken in the wrap's own space: its viewport top moves up
  // with every pixel the map is panned, which would take the strip down with it.
  const wrap = svg.parentElement;
  const cardTop = svg.getBoundingClientRect().top + (wrap ? wrap.scrollTop : 0) + PAD * scale;
  notices.style.maxHeight = `${Math.round(cardTop - notices.getBoundingClientRect().top - 2)}px`;
}

function buildDiagram(next, box) {
  // A rebuild removes every card, the one the keyboard was on among them, and the focus falls back
  // to the page: a keyboard user who resized the window, or whose topology changed under them, has
  // lost their place. The card for the same host is given the focus back at the end, the way a
  // rebuilt row is given it back by id.
  const active = document.activeElement;
  const heldHost = active && svg.contains(active) ? active.getAttribute('data-host') : null;
  // A rebuild lays the cards out again, and the panel may give the drawing another size with them: a
  // point the last zoom step held can fall somewhere else on the new drawing, or off it. The next
  // step anchors on what is in front of the operator rather than on the drawing this one replaced.
  zoomFocus = null;
  zoomWritten = null;
  const layout = layoutFor(next.nodes, box);
  // One layout unit is one CSS pixel, so the 16px names are drawn at 16px. A panel with room to
  // spare grows the whole drawing; a panel that is too small does not shrink it — the wrap
  // scrolls, and the names stay readable.
  const fit = Math.min(box.width / layout.width, box.height / layout.height);
  drawn = { width: layout.width, height: layout.height, fit: Number.isFinite(fit) && fit > 1 ? fit : 1 };
  svg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
  sizeDrawing();
  svg.textContent = '';
  cards.clear();
  linkEls.clear();

  const linkLayer = el('g', { class: 'link-layer' });
  const nodeLayer = el('g', { class: 'node-layer' });
  svg.append(linkLayer, nodeLayer);

  // A parent with one child keeps the soft curve; a parent fanning out to several gets a bus,
  // drawn below, so the wrapped rows underneath stay readable.
  const children = new Map();
  for (const node of next.nodes) {
    if (!node.parent) continue;
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent).push(node);
  }

  for (const node of next.nodes) {
    const parent = node.parent ? layout.pos.get(node.parent) : null;
    const self = layout.pos.get(node.id);
    if (!parent || !self) continue;
    if ((children.get(node.parent) || []).length > 1) continue;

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

  // One bus per parent that fans out: down out of the card, across to the connector beside its
  // block, then a rail above each wrapped row with a short stem into every card. The rails sit in
  // the gaps between rows, so no line ever runs over a card.
  for (const [parentId, kids] of children) {
    if (kids.length < 2) continue;
    const parent = layout.pos.get(parentId);
    if (!parent) continue;
    const spots = kids.map((kid) => layout.pos.get(kid.id)).filter(Boolean);
    if (!spots.length) continue;

    const trunk = spots[0].trunk;
    const lane = parent.y + parent.h + 14;
    const rows = new Map();
    for (const spot of spots) {
      if (!rows.has(spot.y)) rows.set(spot.y, []);
      rows.get(spot.y).push(spot);
    }
    const rowYs = [...rows.keys()].sort((a, b) => a - b);

    linkLayer.appendChild(
      busLine(
        `M ${parent.x + parent.w / 2} ${parent.y + parent.h} V ${lane} H ${trunk} V ${rowYs[rowYs.length - 1] - 12}`,
      ),
    );
    for (const [rowY, rowSpots] of rows) {
      const right = Math.max(...rowSpots.map((spot) => spot.x + spot.w / 2));
      linkLayer.appendChild(busLine(`M ${trunk} ${rowY - 12} H ${right}`));
    }

    for (const kid of kids) {
      const spot = layout.pos.get(kid.id);
      if (!spot) continue;
      const group = el('g', { class: 'link' }, [
        el('path', {
          class: 'stem-base',
          d: `M ${spot.x + spot.w / 2} ${spot.y - 12} V ${spot.y}`,
        }),
      ]);
      linkLayer.appendChild(group);
      linkEls.set(kid.id, group);
    }
  }

  for (const node of next.nodes) {
    const pos = layout.pos.get(node.id);
    if (!pos) continue;
    const group = buildCard(node, pos);
    nodeLayer.appendChild(group);
    cards.set(node.id, group);
  }

  // Without preventScroll the card is scrolled into view, and the wrap writes that offset to
  // sessionStorage: a redraw would move the map, and the move would outlive a reload. A host that is
  // gone from the drawing has no card to take the focus, and nothing better to do with it than leave
  // it where the removal put it.
  if (heldHost) {
    const again = cards.get(heldHost);
    if (again) again.focus({ preventScroll: true });
  }
}

function updateCard(node, now) {
  const group = cards.get(node.id);
  if (!group) return;

  group.setAttribute('class', `node st-${node.status}`);

  // The agent's own name and description arrive with the metrics, so the hover is rewritten here
  // rather than only when the card was built.
  const label = group.querySelector('title');
  if (label) label.textContent = cardLabel(node);

  // A failed card says why instead of where: "offline" alone is the same card whether the host
  // just fell over or the monitor stopped watching it an hour ago. The reason is carried by the
  // state already, and the address stays in the row and in this card's title.
  const sysUptime = node.metrics && node.metrics.sysUptime;
  const where = node.address || node.detail || '';
  const sub = group.querySelector('.node-sub');
  sub.textContent = truncate(
    node.monitored && node.error
      ? node.error
      : sysUptime
        ? `${where} · up ${fmtDuration(sysUptime)}`
        : where,
    29,
  );

  const latency = group.querySelector('.node-latency');
  latency.textContent = node.monitored
    ? node.status === 'offline'
      ? 'offline'
      : node.latency != null
        ? `${Math.round(node.latency)} ms`
        : '—'
    : '';

  // The metadata line says when this card's own reading was taken. A host whose check has never
  // completed has no age to give, so it says nothing rather than inventing one. A degraded card
  // spends the line on why it is amber instead: the colour alone cannot tell a slow link from a
  // certificate running out or an OID over its limit, and the reason is the more useful half of
  // that line.
  const tag = group.querySelector('.node-tag');
  if (!node.monitored) tag.textContent = KIND_LABEL[node.kind] || '';
  else {
    // A failed check leaves the last good metrics in place, so the guard keeps the offline card's
    // own line rather than the certificate it used to serve.
    const certDays = node.status === 'degraded' && node.metrics ? node.metrics.tlsDaysLeft : null;
    // An over-limit OID is the reason the card is amber, so it comes before the slow stretch, which
    // would otherwise claim a card that is not slow at all.
    const overLimit =
      node.status === 'degraded' && node.metrics && Array.isArray(node.metrics.extra)
        ? node.metrics.extra.find((entry) => entry.over)
        : null;
    const reason = overLimit
      ? truncate(`${overLimit.label} over ${overLimit.above}`, 26)
      : node.degradedSince != null
        ? `slow ${fmtSlow(Math.max(0, now - node.degradedSince))}`
        : Number.isFinite(certDays)
          ? `cert ${Math.max(0, certDays)}d left`
          : '';
    const age = node.lastCheckAt ? fmtAgo(Math.max(0, now - node.lastCheckAt)) : '';
    tag.textContent =
      reason || (age ? `${node.status === 'offline' ? 'failed' : 'checked'} ${age} ago` : '');
  }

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

// The pill says what the zoom is and greys out the step it cannot take. It runs at load too, so a
// restored zoom is on the label before the first frame.
function showZoom() {
  $('zoom-level').textContent = `${Math.round(zoom * 100)}%`;
  $('zoom-in').disabled = zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1];
  $('zoom-out').disabled = zoom === ZOOM_STEPS[0];
}

function zoomTo(value) {
  if (value === zoom) return;
  // The view scrolls in pixels, so a drawing that grows away from its top-left corner would slide
  // the cards being watched out of it. The point under the middle is put back under the middle at
  // the new size; the wrap clamps whatever the drawing cannot cover, which is what a step at the
  // edge lands against.
  const wrap = svg.parentElement;
  const scale = drawn ? drawn.fit * zoom : 0;
  if (wrap && scale) {
    const panned =
      !zoomWritten ||
      Math.abs(wrap.scrollLeft - zoomWritten.left) > 1 ||
      Math.abs(wrap.scrollTop - zoomWritten.top) > 1;
    if (!zoomFocus || panned) {
      zoomFocus = {
        x: (wrap.scrollLeft + wrap.clientWidth / 2) / scale,
        y: (wrap.scrollTop + wrap.clientHeight / 2) / scale,
      };
    }
  }
  zoom = value;
  try {
    sessionStorage.setItem('netwatch-zoom', String(zoom));
  } catch {
    // Storage disabled: the zoom lasts until the next reload, and nothing else changes.
  }
  showZoom();
  sizeDrawing();
  if (wrap && zoomFocus && drawn) {
    const next = drawn.fit * zoom;
    wrap.scrollLeft = Math.round(zoomFocus.x * next - wrap.clientWidth / 2);
    wrap.scrollTop = Math.round(zoomFocus.y * next - wrap.clientHeight / 2);
    zoomWritten = { left: wrap.scrollLeft, top: wrap.scrollTop };
  }
}

function stepZoom(direction) {
  const next = ZOOM_STEPS[ZOOM_STEPS.indexOf(zoom) + direction];
  if (next != null) zoomTo(next);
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
      ? 'Checks are simulated — click to monitor the real devices in network.json'
      : `Polling every ${Math.round(next.pollMs / 1000)}s — click to go back to demo data`;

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
  const activeMaint = (next.maintenance || []).filter((window) => window.active);
  if (activeMaint.length) {
    const soonest = Math.min(...activeMaint.map((window) => window.end));
    add(`maintenance · ${fmtLeft(soonest - next.now)} left`, 'warn');
  }
  // Served beyond loopback without a token, so the port is readable by the whole LAN.
  if (next.openToLan) add('open to the LAN · no token', 'warn');
}

const CHECK_TYPES = [
  ['tcp', 'TCP port'],
  ['ping', 'Ping'],
  ['snmp', 'SNMP'],
  ['http', 'HTTP(S)'],
  ['dns', 'DNS lookup'],
];

const INFRA_KINDS = ['cloud', 'firewall', 'switch'];

const needsPort = (type) => type === 'tcp' || type === 'snmp';

// The server's rule for an extra OID, repeated so a typo is refused by the form that typed it
// rather than by a request that comes back with the reason. A walk prints a dotted number.
const OID_PATTERN = /^\d+(\.\d+)+$/;

// A check reads at most this many extra OIDs, because they ride in one small GET reply. A full
// check refuses a reading here, in the server's words, rather than with a round trip.
const MAX_EXTRA_OIDS = 10;

// One request to a route that answers with the whole snapshot. The server's refusal is the message
// a panel shows, so every panel reports a failed change the same way.
async function sendChange(url, options) {
  const res = await mutate(url, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `the server answered ${res.status}`);
  return body;
}

// The extra OIDs the saved check reads, listed in the host's own editor rather than in a walk's
// result: a reading with a mistyped OID, or a limit that is too low, has to be fixable while the
// host is unreachable, which is exactly when no walk can list anything. Change asks for the OID to
// read, Limit takes the number it warns above, and Remove takes the reading out of the check.
function extraOidEditor(host, now) {
  // The saved readings as the list holds them: a label, the OID it reads and the limit it warns
  // above. The list is built from this and takes it again whenever the saved check changes.
  const savedList = (next) => {
    const oids = (next.check && next.check.oids) || {};
    return Object.entries(oids).map(([label, spec]) => {
      const object = spec && typeof spec === 'object' && !Array.isArray(spec);
      return {
        label,
        oid: String(object ? spec.oid : spec),
        above: object && Number.isFinite(spec.above) ? spec.above : null,
      };
    });
  };
  let extras = savedList(host);
  // The last frame's host and its clock: a reading shows the value the check last read for it and
  // how old that answer is. The saved check names the rows; its answers give their values.
  let latest = host;
  let latestAt = now;
  const valueEls = new Map();
  // A form switched to another type is about to drop these readings, so the list hides with the
  // Walk button: both read the saved check.
  let shown = true;

  const box = document.createElement('div');
  box.className = 'snmp-extra-list';

  const head = document.createElement('p');
  head.className = 'snmp-extra-head';
  head.textContent = 'Extra OIDs this check reads';

  // The age of the values, once for the list: every reading comes from the same GET, so they share
  // one answer and one time.
  const age = document.createElement('span');
  age.className = 'snmp-extra-age';
  head.append(age);

  const status = document.createElement('p');
  status.className = 'snmp-extra-msg';
  status.setAttribute('role', 'status');

  // Where a refused Add, Change, Limit or Remove is shown: under the rows, so the reason is still
  // there when the row that was open has been put back.
  const problem = document.createElement('p');
  problem.className = 'snmp-extra-msg bad';
  problem.setAttribute('role', 'status');

  let reset = 0;
  const tell = (text) => {
    problem.textContent = '';
    status.textContent = text;
    clearTimeout(reset);
    reset = setTimeout(() => {
      status.textContent = '';
    }, 1600);
  };
  const clear = () => {
    status.textContent = '';
    problem.textContent = '';
  };

  const button = (className, text, title) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = className;
    el.textContent = text;
    el.title = title;
    return el;
  };

  // Add sits in the heading, so a reading can join the check while the host is unreachable and no
  // walk can list one.
  const addButton = button('snmp-extra-add', 'Add', 'Read one more OID with this check');
  addButton.addEventListener('click', () => startAdd());
  head.append(addButton);

  const saveButton = () => {
    const save = document.createElement('button');
    save.type = 'submit';
    save.textContent = 'Save';
    return save;
  };

  // The editor keeps its own Save and Cancel together, so a wrapped row never leaves one behind.
  const actionsOf = (save, cancel) => {
    const actions = document.createElement('span');
    actions.className = 'host-edit-actions';
    actions.append(save, cancel);
    return actions;
  };

  // A form that cannot be saved says why where a refused request goes, under the rows, and puts the
  // cursor back in the field that needs it. The words are the server's, so a reading refused here
  // and one refused there give the same reason.
  const refuse = (field, text) => {
    problem.textContent = text;
    field.focus();
  };

  // The check reads each object once and calls each reading by one name, so a second label for an
  // OID is refused here as the server would refuse it. A label's own OID is not a clash with
  // itself, which is why Change passes it.
  const alreadyRead = (oid, label) =>
    extras.find((entry) => entry.oid === oid && entry.label !== label);

  const cancelButton = (title, onClick) => {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.title = title;
    cancel.addEventListener('click', onClick);
    return cancel;
  };

  // A full check refuses the next reading, so both Adds — the list's and a walk line's — say why
  // and cannot be clicked, because a form whose only end is a refusal is worse than a dead button.
  const fullTitle = `This check reads at most ${MAX_EXTRA_OIDS} OIDs, so remove one to add another`;
  const atCap = () => extras.length >= MAX_EXTRA_OIDS;
  // What a walk line's Add says for an OID: a reading that already reads it, or a full check, leaves
  // nothing to add, and the line says why in the words the form would refuse with.
  const addState = (oid) => {
    const entry = extras.find((other) => other.oid === oid);
    if (entry) return { disabled: true, title: `That OID is already read as "${entry.label}"` };
    if (atCap()) return { disabled: true, title: fullTitle };
    return { disabled: false, title: 'Read this OID with the check' };
  };
  // A walk's lines are built once, so they hear about a reading added, changed or removed here.
  let listChanged = null;

  // The add form while it is open: it sits under the rows, because that is where the new reading
  // will be listed.
  let adding = null;

  // Each reading's last value, and the age of the answer it came from. A reading the device does
  // not hold says so, and one the check has not read yet says that, so a mistyped OID does not look
  // like a good reading. The value belongs to the OID that was read: a label pointed at another OID
  // keeps no value until the check reads the new one.
  const showValues = () => {
    const extra = latest && latest.metrics && Array.isArray(latest.metrics.extra) ? latest.metrics.extra : [];
    for (const entry of extras) {
      const span = valueEls.get(entry.label);
      if (!span) continue;
      const read = extra.find((other) => other.label === entry.label && other.oid === entry.oid);
      span.className = 'snmp-extra-value';
      if (!read) {
        span.textContent = '—';
        span.title = 'Not read yet';
      } else if (read.value == null) {
        span.textContent = 'no answer';
        span.className = 'snmp-extra-value bad';
        span.title = 'The device does not hold this OID';
      } else {
        span.textContent = read.value;
        // The text is cut short to keep the row narrow, so the title holds the whole value.
        span.title = read.value;
        // The over mark belongs to the limit the answer was read with: a limit just set or cleared
        // is not what this value was compared against, so it waits for the next read.
        if (read.over && (read.above ?? null) === entry.above) {
          span.className = 'snmp-extra-value over';
          span.title = `Over the limit of ${read.above}`;
        }
      }
    }
    const at = latest && latest.lastOkAt;
    age.textContent =
      Number.isFinite(at) && Number.isFinite(latestAt)
        ? `read ${fmtAgo(latestAt - at)} ago`
        : 'not read yet';
    if (latest && latest.error) age.textContent += ' · last check failed';
    age.title = 'The values are from the last answer this check got';
  };

  const render = () => {
    box.hidden = !shown;
    addButton.hidden = Boolean(adding);
    addButton.disabled = atCap();
    addButton.title = addButton.disabled ? fullTitle : 'Read one more OID with this check';
    if (listChanged) listChanged();
    valueEls.clear();
    const rows = extras.map((entry) => {
      const row = document.createElement('div');
      row.className = 'snmp-extra';

      const name = document.createElement('span');
      name.className = 'snmp-extra-label';
      name.textContent = entry.label;
      name.title = entry.label;

      const oidText = document.createElement('span');
      oidText.className = 'snmp-extra-oid';
      oidText.textContent = entry.oid;

      const value = document.createElement('span');
      value.className = 'snmp-extra-value';
      valueEls.set(entry.label, value);

      const change = button('snmp-extra-change', 'Change', 'Read another OID as this label');
      change.addEventListener('click', () => startChange(entry, row, name));

      const limit = button('snmp-extra-limit', 'Limit', 'Set or clear the number this reading warns above');
      limit.addEventListener('click', () => startLimit(entry, row, name, oidText));

      const remove = button('snmp-extra-remove', 'Remove', 'Stop reading this OID');
      remove.addEventListener('click', () => drop(entry, remove));

      row.append(name, oidText, value);
      // A limit belongs to the label, so a Change keeps it: it is shown beside the OID it applies to.
      if (entry.above != null) {
        const above = document.createElement('span');
        above.className = 'snmp-extra-above';
        above.textContent = `above ${entry.above}`;
        above.title = 'The card warns when the reading goes above this';
        row.append(above);
      }
      row.append(change, limit, remove);
      return row;
    });
    box.replaceChildren(head, ...rows, ...(adding ? [adding] : []), status, problem);
    showValues();
  };
  render();

  // The list follows the saved check: a reading added, changed or removed from another tab lands
  // here too. A list that already matches is left alone, so a form that is open keeps its place;
  // its values still follow every frame.
  const follow = (next, at) => {
    latest = next;
    latestAt = at;
    const list = savedList(next);
    if (JSON.stringify(list) === JSON.stringify(extras)) {
      showValues();
      return;
    }
    extras = list;
    render();
  };

  // A save the server took: the list is the saved check, so it is drawn again from that snapshot
  // rather than from a copy kept here, and the form that saved closes with it.
  const took = (body, text) => {
    adding = null;
    apply(body);
    render();
    tell(text);
  };

  // Add asks for the label and the OID, so a reading can join the check while the host is
  // unreachable. A walk line's Add opens the same form with the OID filled in, because that is
  // where the reading was found.
  const startAdd = (oid = '') => {
    clear();
    const addForm = document.createElement('form');
    addForm.className = 'host-edit-form snmp-extra-add-form';

    const label = document.createElement('input');
    label.className = 'snmp-extra-add-label';
    label.maxLength = 24;
    label.placeholder = 'label';
    label.required = true;
    label.setAttribute('aria-label', 'Label for this OID');

    const field = document.createElement('input');
    field.className = 'snmp-extra-oid-input';
    field.value = oid;
    field.placeholder = 'OID';
    field.required = true;
    field.setAttribute('aria-label', 'OID to read');

    const save = saveButton();
    const cancel = cancelButton('Close without adding a reading', () => {
      adding = null;
      clear();
      render();
    });

    addForm.append(label, field, actionsOf(save, cancel));
    addForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = label.value.trim();
      const wanted = field.value.trim();
      // `required` lets a field of only spaces through, so the form checks both fields itself, in
      // the server's rule and words: a reading is added while the host is unreachable, and a
      // refused request costs a round trip for a reason the form already knows.
      if (!text) return refuse(label, 'Label must be between 1 and 24 characters');
      // A label is the card's name for one reading, so a label the list already has is refused
      // here in the words the server would use.
      const taken = extras.some((entry) => entry.label === text);
      if (taken) return refuse(label, `An OID is already read as "${text}"`);
      if (!OID_PATTERN.test(wanted)) return refuse(field, 'OID must be a dotted number');
      const same = alreadyRead(wanted);
      if (same) return refuse(field, `That OID is already read as "${same.label}"`);
      if (extras.length >= MAX_EXTRA_OIDS) {
        return refuse(field, `An SNMP check reads at most ${MAX_EXTRA_OIDS} extra OIDs`);
      }
      save.disabled = true;
      try {
        const body = await sendChange(`/api/nodes/${encodeURIComponent(host.id)}/oids`, {
          method: 'POST',
          body: JSON.stringify({ label: text, oid: wanted }),
        });
        took(body, `Added ${text}`);
      } catch (err) {
        problem.textContent = err.message || 'Could not add the OID';
        save.disabled = false;
      }
    });

    adding = addForm;
    render();
    label.focus();
    addForm.scrollIntoView({ block: 'nearest' });
  };

  // Change points the label at a typed OID. A walk is the wrong place to look for the new one when
  // the old one is broken, so the field starts at the OID the label reads now and takes another.
  const startChange = (entry, row, name) => {
    clear();
    // The editor's own form class, so these fields and buttons look like the ones around them.
    const changeForm = document.createElement('form');
    changeForm.className = 'host-edit-form snmp-extra-change-form';

    const field = document.createElement('input');
    field.className = 'snmp-extra-oid-input';
    field.value = entry.oid;
    field.placeholder = 'OID';
    field.setAttribute('aria-label', `OID to read as ${entry.label}`);

    const save = saveButton();
    // A refusal was about the row that is now closed, so it goes with it.
    const cancel = cancelButton('Keep the OID this label reads now', () => {
      clear();
      render();
    });

    changeForm.append(field, actionsOf(save, cancel));
    changeForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const oid = field.value.trim();
      // The field starts at the OID the label reads now, so it can be emptied or mistyped: the form
      // says why that cannot be saved rather than the server.
      if (!OID_PATTERN.test(oid)) return refuse(field, 'OID must be a dotted number');
      const same = alreadyRead(oid, entry.label);
      if (same) return refuse(field, `That OID is already read as "${same.label}"`);
      save.disabled = true;
      try {
        const body = await sendChange(
          `/api/nodes/${encodeURIComponent(host.id)}/oids/${encodeURIComponent(entry.label)}`,
          { method: 'PUT', body: JSON.stringify({ oid }) },
        );
        took(body, `Changed ${entry.label} to ${oid}`);
      } catch (err) {
        problem.textContent = err.message || 'Could not change the OID';
        save.disabled = false;
      }
    });

    row.replaceChildren(name, changeForm);
    field.focus();
  };

  // A limit is one number on the label, and the card turns amber the moment the reading crosses
  // it. The row keeps the label and OID, because this is the reading the number is about: an empty
  // field clears what it warns above, and Enter is the save.
  const startLimit = (entry, row, name, oidText) => {
    clear();
    const limitForm = document.createElement('form');
    limitForm.className = 'host-edit-form snmp-extra-limit-form';

    const input = document.createElement('input');
    input.className = 'snmp-extra-limit-input';
    input.type = 'number';
    input.step = 'any';
    input.value = entry.above != null ? String(entry.above) : '';
    input.placeholder = 'limit';
    input.setAttribute('aria-label', `Warn above this value for ${entry.label}`);

    const save = saveButton();
    const cancel = cancelButton('Keep the limit this reading has now', () => {
      clear();
      render();
    });

    limitForm.append(input, actionsOf(save, cancel));
    limitForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      // The config takes a number or no limit at all, so the empty field is the clear.
      const above = text === '' ? null : Number(text);
      if (above !== null && !Number.isFinite(above)) return refuse(input, 'Limit must be a number');
      save.disabled = true;
      try {
        const body = await sendChange(
          `/api/nodes/${encodeURIComponent(host.id)}/oids/${encodeURIComponent(entry.label)}`,
          { method: 'PUT', body: JSON.stringify({ above }) },
        );
        took(
          body,
          above === null ? `Limit on ${entry.label} cleared` : `${entry.label} warns above ${above}`,
        );
      } catch (err) {
        problem.textContent = err.message || 'Could not save the limit';
        save.disabled = false;
      }
    });

    row.replaceChildren(name, oidText, limitForm);
    input.focus();
    input.select();
  };

  const drop = async (entry, remove) => {
    remove.disabled = true;
    clear();
    try {
      const body = await sendChange(
        `/api/nodes/${encodeURIComponent(host.id)}/oids/${encodeURIComponent(entry.label)}`,
        { method: 'DELETE' },
      );
      took(body, `Removed ${entry.label}`);
    } catch (err) {
      problem.textContent = err.message || 'Could not remove the OID';
      remove.disabled = false;
    }
  };

  return {
    box,
    // A walk line's Add opens the form with the OID it found: a typed one is a typo waiting to
    // happen when there is a line to pick from.
    start: startAdd,
    follow,
    addState,
    onChange(fn) {
      listChanged = fn;
    },
    show(on) {
      shown = on;
      render();
    },
  };
}

// One row per object: the line copies its OID, and Add hands that OID to the editor's reading form,
// where the label is typed and saved. Copy all copies every line. The status line says what reached
// the clipboard, because a copy that failed must not look like one that worked. The check's own
// readings are not listed here: they live in the editor row, where they can be fixed while the host
// is unreachable and this list is empty.
function showWalk(panel, payload, readings) {
  const count = payload.objects.length;
  const head = document.createElement('p');
  head.className = 'snmp-walk-head';
  const summary = document.createElement('span');
  summary.className = 'snmp-walk-summary';
  summary.textContent = `${payload.address} — ${count} object${count === 1 ? '' : 's'}`;
  const status = document.createElement('span');
  status.className = 'snmp-walk-msg';
  status.setAttribute('role', 'status');
  head.append(summary, status);

  let reset = 0;
  const tell = (text) => {
    status.textContent = text;
    clearTimeout(reset);
    reset = setTimeout(() => {
      status.textContent = '';
    }, 1600);
  };

  if (!count) {
    status.textContent = 'No objects answered.';
    panel.replaceChildren(head);
    return;
  }

  const lines = payload.objects.map(({ oid, value }) => `${oid} = ${value}`);
  const copyAll = document.createElement('button');
  copyAll.type = 'button';
  copyAll.className = 'snmp-copy-all';
  copyAll.textContent = 'Copy all';
  copyAll.title = 'Copy every OID and value';
  copyAll.addEventListener('click', async () => {
    tell((await copyText(lines.join('\n'))) ? `${count} line${count === 1 ? '' : 's'} copied` : 'Copy failed');
  });
  head.append(copyAll);

  const list = document.createElement('div');
  list.className = 'snmp-walk-list';
  const adds = [];
  payload.objects.forEach(({ oid }, index) => {
    const line = document.createElement('div');
    line.className = 'snmp-oid-row';

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'snmp-oid';
    row.textContent = lines[index];
    row.title = 'Copy this OID';
    row.addEventListener('click', async () => {
      tell((await copyText(oid)) ? 'OID copied' : 'Copy failed');
    });

    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'snmp-add';
    use.textContent = 'Add';
    // The reading form is in the editor, above this list: it opens with this OID filled in, and the
    // label is the one thing left to type.
    use.addEventListener('click', () => readings.start(oid));
    adds.push({ add: use, oid });

    line.append(row, use);
    list.append(line);
  });

  panel.replaceChildren(head, list);
  // A line's Add follows the readings list, which reports every change: an OID the check already
  // reads has nothing to add, and a full check refuses the next one, so each line says why and opens
  // nothing rather than a form whose only end is a refusal.
  const syncAdds = () => {
    for (const { add, oid } of adds) {
      const next = readings.addState(oid);
      add.disabled = next.disabled;
      add.title = next.title;
    }
  };
  readings.onChange(syncAdds);
  syncAdds();
  if (payload.truncated) {
    const note = document.createElement('p');
    note.className = 'snmp-walk-note';
    note.textContent = 'Stopped at the limit — use the CLI with a narrower root to see further.';
    panel.append(note);
  }
}

function descendantsOf(nodes, id) {
  const found = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of nodes) {
      if (found.has(node.id)) continue;
      if (node.parent === id || (node.parent && found.has(node.parent))) {
        found.add(node.id);
        grew = true;
      }
    }
  }
  return found;
}

// Valid parents for a node. An edit leaves out the node itself and everything below it, and offers
// the top level; a new node offers every node, with the deepest unchecked one picked by default,
// which is the same attachment the old add form made.
function fillParents(select, nodes, node) {
  select.textContent = '';
  if (node) {
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '— top level —';
    select.appendChild(none);
  }

  const blocked = node ? descendantsOf(nodes, node.id) : new Set();
  if (node) blocked.add(node.id);
  const options = nodes
    .filter((entry) => !blocked.has(entry.id))
    .sort((a, b) => tierOf(a) - tierOf(b) || a.name.localeCompare(b.name));
  for (const other of options) {
    const option = document.createElement('option');
    option.value = other.id;
    option.textContent = `${'\u00a0\u00a0'.repeat(tierOf(other))}${other.name}`;
    select.appendChild(option);
  }

  if (node) {
    select.value = node.parent || '';
    return;
  }
  const fallback = options.filter((entry) => !entry.monitored).pop() || options[0];
  select.value = fallback ? fallback.id : '';
}

// Native dialog, so removing something with children is a deliberate choice.
function askRemove(node, children) {
  const dialog = $('remove-dialog');
  const where = node.parent ? 'its parent' : 'the top level';
  $('remove-title').textContent = `Remove ${node.name}?`;
  $('remove-text').textContent = children.length
    ? `${children.length} ${children.length === 1 ? 'node sits' : 'nodes sit'} under it. Keep children reattaches ${children.length === 1 ? 'it' : 'them'} to ${where}; remove all takes ${children.length === 1 ? 'it' : 'them'} along.`
    : 'It is removed from network.json.';
  $('remove-keep').hidden = !children.length;
  $('remove-subtree').textContent = children.length ? `Remove all ${children.length + 1}` : 'Remove';
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue || 'cancel'), { once: true });
  });
}

async function removeNodeFlow(id, button) {
  const node = state && state.nodes.find((item) => item.id === id);
  if (!node) return;
  const choice = await askRemove(node, [...descendantsOf(state.nodes, id)]);
  if (choice === 'cancel') return;

  button.disabled = true;
  try {
    const res = await mutate(`/api/nodes/${encodeURIComponent(id)}?mode=${choice}`, {
      method: 'DELETE',
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not remove node');
    apply(payload);
    $('form-msg').className = 'form-msg';
    $('form-msg').textContent = `Removed ${node.name}.`;
  } catch (err) {
    button.disabled = false;
    $('form-msg').className = 'form-msg err';
    $('form-msg').textContent = err.message || 'Could not remove node';
  }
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
    host.uptime7,
    host.uptime30,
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
  for (const [label, days, value] of [
    ['7d', 7, host.uptime7],
    ['30d', 30, host.uptime30],
  ]) {
    if (value == null) continue;
    const span = document.createElement('span');
    span.className = 'host-up';
    span.textContent = `${value.toFixed(1)}% ${label}`;
    span.title = `${value.toFixed(1)}% over the last ${days} days`;
    stats.append(span);
  }

  const history = document.createElement('button');
  history.type = 'button';
  history.className = 'host-history';
  history.textContent = 'history';
  history.title = `Show ${host.name}'s uptime history`;
  history.setAttribute('aria-label', history.title);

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
  edit.title = `Change ${host.name}'s check, name, note, parent or alert count`;
  edit.setAttribute('aria-label', edit.title);

  row.append(dot, main, stats, edit, history, mute, remove);
  return row;
}

// How a focused control is found again in the row that replaced the one holding it: by its first
// class, which each control a row keeps across a rebuild has to itself. The node dialog lives
// outside the rows, so a poll never replaces a form under a caret.
function controlSelector(node) {
  const cls = String(node.className || '').trim().split(/\s+/)[0];
  return cls ? `.${cls}` : null;
}

// Keyed rows: reuse by id, rebuild only when a row's signature changes, and move rows back into
// order.
function renderList(wrap, items, store, { signature, build, empty }) {
  // A row is rebuilt when its readings move and the list re-orders as statuses change; either would
  // drop the focus off a control that was put there, which is how a card's click reaches a row's
  // actions. What had the focus is noted here and given back to the row with the same id at the end.
  const active = document.activeElement;
  const holding = active && wrap.contains(active) ? active.closest('[data-id]') : null;
  const held = holding ? { id: holding.dataset.id, selector: controlSelector(active) } : null;
  const giveBack = () => {
    if (!held || document.activeElement === active) return;
    const row = [...wrap.querySelectorAll('[data-id]')].find((el) => el.dataset.id === held.id);
    const again = row && held.selector ? row.querySelector(held.selector) : null;
    if (again) again.focus({ preventScroll: true });
  };

  if (!items.length) {
    // The rows the focus was in are gone with the list, so there is nothing to give it back to.
    wrap.textContent = '';
    store.clear();
    const note = document.createElement('p');
    note.className = 'empty';
    note.textContent = empty;
    wrap.appendChild(note);
    return;
  }

  const placeholder = wrap.querySelector('.empty');
  if (placeholder) placeholder.remove();

  const seen = new Set();
  for (const item of items) {
    seen.add(item.id);
    const sig = signature(item);
    const entry = store.get(item.id);
    if (entry && entry.sig === sig && entry.el.isConnected) continue;

    const el = build(item);
    if (entry && entry.el.isConnected) entry.el.replaceWith(el);
    else wrap.appendChild(el);
    store.set(item.id, { el, sig });
  }

  for (const [id, entry] of store) {
    if (seen.has(id)) continue;
    if (entry.el.isConnected) entry.el.remove();
    store.delete(id);
  }

  let cursor = wrap.firstChild;
  for (const item of items) {
    const { el } = store.get(item.id);
    if (el === cursor) {
      cursor = cursor.nextSibling;
      continue;
    }
    wrap.insertBefore(el, cursor);
  }

  giveBack();
}

// A card and a row are two views of one host: going to a host puts its row in view and the focus on
// its first control, where the host is edited or muted. The focus is the selection — the list's
// render path gives it back to a rebuilt row, and the row is styled by it — so there is no second
// copy of "which host" to keep in step.
function selectHost(id) {
  const row = [...$('hosts').querySelectorAll('[data-id]')].find((el) => el.dataset.id === id);
  if (!row) return;
  row.scrollIntoView({ block: 'nearest' });
  const control = row.querySelector('button, select, input, a[href]');
  if (control) control.focus({ preventScroll: true });
}

// Lowest 30-day uptime first; a host with no history yet sorts after every host that has some.
function worstFirst(a, b) {
  if (a.uptime30 !== b.uptime30) {
    return (a.uptime30 ?? Infinity) - (b.uptime30 ?? Infinity);
  }
  return statusRank[a.status] - statusRank[b.status] || a.name.localeCompare(b.name);
}

function renderHosts(next) {
  const hosts = next.nodes.filter((node) => node.monitored);
  if ($('host-sort').value === 'worst') hosts.sort(worstFirst);
  else hosts.sort((a, b) => statusRank[a.status] - statusRank[b.status] || a.name.localeCompare(b.name));
  renderList($('hosts'), hosts, rows, {
    signature: (host) => rowSig(host, next.now),
    build: (host) => hostRow(host, next.now),
    empty: 'No hosts are being monitored yet — use + Host to add one.',
  });

  $('host-count').textContent = `${next.summary.online}/${next.summary.total} online`;

  // The jump goes to the first offline row in the order the list is showing, whether that is status
  // or worst-first. With every host online there is nowhere to go, so the button is not offered at
  // all.
  const firstOffline = hosts.find((host) => host.status === 'offline') || null;
  const jump = $('first-offline');
  jump.hidden = !firstOffline;
  jump.title = firstOffline
    ? `Jump to ${firstOffline.name}, the first host that is offline`
    : 'Every monitored host is online';
}

const infraRows = new Map(); // node id -> { el, sig }

function infraSig(node, next) {
  const attached = next.nodes.filter((child) => child.parent === node.id).length;
  return [node.name, node.kind, node.detail, node.parent || '', attached].join('|');
}

function infraRow(node, next) {
  const row = document.createElement('div');
  row.className = `infra-row kind-${node.kind || 'node'}`;
  row.dataset.id = node.id;

  const kind = document.createElement('span');
  kind.className = 'infra-kind';
  kind.textContent = KIND_LABEL[node.kind] || node.kind || 'Node';

  const main = document.createElement('div');
  main.className = 'host-main';
  const name = document.createElement('span');
  name.className = 'host-name';
  name.textContent = node.name;
  name.title = node.name;
  const sub = document.createElement('span');
  sub.className = 'host-sub';
  const attached = next.nodes.filter((child) => child.parent === node.id).length;
  sub.textContent = [node.detail, attached ? `${attached} attached` : 'nothing attached']
    .filter(Boolean)
    .join(' · ');
  main.append(name, sub);

  const parent = document.createElement('select');
  parent.className = 'infra-parent';
  parent.title = `Where ${node.name} hangs in the diagram`;
  parent.setAttribute('aria-label', `Parent of ${node.name}`);
  fillParents(parent, next.nodes, node);

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'host-edit';
  edit.textContent = 'edit';
  edit.title = `Change ${node.name}'s name, kind, note, parent or check`;
  edit.setAttribute('aria-label', edit.title);

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'host-remove';
  remove.textContent = '×';
  remove.title = `Remove ${node.name}`;
  remove.setAttribute('aria-label', remove.title);

  row.append(kind, main, parent, edit, remove);
  return row;
}

// Switches, firewalls and the WAN cloud: no checks, just where they hang.
function renderInfra(next) {
  const nodes = next.nodes.filter((node) => !node.monitored);
  nodes.sort((a, b) => tierOf(a) - tierOf(b) || a.name.localeCompare(b.name));

  renderList($('infra'), nodes, infraRows, {
    signature: (node) => infraSig(node, next),
    build: (node) => infraRow(node, next),
    empty: 'No switches or firewalls yet — use + Infrastructure to add one.',
  });

  $('infra-count').textContent = nodes.length ? `${nodes.length} node${nodes.length === 1 ? '' : 's'}` : 'none';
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
  lastFrameAt = Date.now();
  // The snapshot carries how long ago the last check finished. Turning that into a local clock
  // reading is what lets the page keep counting the silence after the frames themselves stop.
  const checkedAt = next.lastCheckAt || next.startedAt;
  lastCheckSeenAt = checkedAt ? lastFrameAt - Math.max(0, next.now - checkedAt) : 0;

  // An open node dialog follows its node before the page redraws: another tab, or an OID change
  // made from the dialog itself, changes the saved check under the form.
  if (dialogState && dialogState.watch) {
    const node = next.nodes.find((entry) => entry.id === dialogState.id);
    if (node) dialogState.watch(node, next.now);
  }

  // The rest of the page is filled in before the panel is measured, so the drawing is laid out
  // against the page it will be part of rather than one that is still filling in.
  renderHeader(next);
  renderChips(next);
  renderHosts(next);
  renderInfra(next);
  renderEvents(next);
  renderNotice(next);
  if ($('alerts-dialog').open) {
    fillWebhooks(next.alerts || {});
    fillQueue(next.alerts || {}, next.now);
    fillHeartbeat(next.heartbeat || {});
    $('alerts-state').textContent = alertsStateText(next.alerts || {});
  }
  if ($('maint-dialog').open) fillMaintenance(next);

  // The panel's size is part of the signature: the block spreads to fill its width and the drawing
  // grows into its height, so a window that was resized gets the layout that suits it on the next
  // frame rather than a resize away. It is measured without the drawing in it, so a drawing that
  // had to scroll — or a zoom that made it scroll — is not read as a resize.
  const panel = panelBox();
  const sig = [
    `${Math.round(panel.width)}x${Math.round(panel.height)}`,
    next.nodes
      .map(
        (node) =>
          `${node.id}|${node.tier}|${node.parent || ''}|${node.name}|${node.kind}|${node.detail}|${node.address}|${node.monitored}`,
      )
      .join(';'),
  ].join('#');

  if (sig !== structureSig) {
    structureSig = sig;
    buildDiagram(next, panel);
    // The drawing has a size now, so the wrap can be put back where the tab left it. Once: after
    // this the offset belongs to the operator's scrolling, and the listener above keeps it.
    if (pendingScroll) {
      const wrap = svg.parentElement;
      if (wrap) {
        wrap.scrollLeft = pendingScroll.left;
        wrap.scrollTop = pendingScroll.top;
      }
      pendingScroll = null;
    }
  }

  for (const node of next.nodes) updateCard(node, next.now);
  renderStale();
}

// The one place the page admits it is not watching: alerts off entirely, or a webhook that keeps
// failing. Both are otherwise invisible until the day something goes down.
function renderNotice(next) {
  const el = $('notice');
  const alerts = next.alerts || {};
  let text = '';
  let tone = 'warn';

  if (next.mode === 'live' && !alerts.enabled) {
    text =
      'Alerts are off — press Alerts in the hosts panel, or nothing will tell you when a host goes down.';
  } else if (alerts.lastError) {
    const at = alerts.lastErrorAt
      ? ` since ${new Date(alerts.lastErrorAt).toLocaleTimeString([], { hour12: false })}`
      : '';
    text = `Alerts are failing${at} (${alerts.lastError}) — nothing is being delivered. Try a test alert once that is fixed.`;
    tone = 'bad';
  } else if (alerts.email && alerts.email.lastError) {
    // The webhook may still be delivering, so this is a warning about one way out rather than a
    // notice that nothing is being sent.
    const at = alerts.email.lastErrorAt
      ? ` since ${new Date(alerts.email.lastErrorAt).toLocaleTimeString([], { hour12: false })}`
      : '';
    text = `Email alerts are failing${at} (${alerts.email.lastError}) — the webhook, if one is set, is still delivering.`;
    tone = 'bad';
  } else if (next.heartbeat && next.heartbeat.configured && next.heartbeat.lastError) {
    const heartbeat = next.heartbeat;
    const at = heartbeat.lastErrorAt
      ? ` since ${new Date(heartbeat.lastErrorAt).toLocaleTimeString([], { hour12: false })}`
      : '';
    text = `External heartbeat is failing${at} (${heartbeat.lastError}) — your heartbeat service may report Netwatch as silent.`;
    tone = 'bad';
  } else if (next.journal && next.journal.lastError) {
    // The checks keep running and the page keeps updating while none of it reaches the disk, so
    // this is the only place the history quietly stopping is visible.
    const at = next.journal.lastErrorAt
      ? ` since ${new Date(next.journal.lastErrorAt).toLocaleTimeString([], { hour12: false })}`
      : '';
    text = `The journal cannot be written${at} (${next.journal.lastError}) — uptime and history are only in memory until that is fixed.`;
    tone = 'bad';
  }

  el.hidden = !text;
  el.textContent = text;
  el.className = `notice ${tone}`;
}

// The short message under the top bar, for an action that succeeded and needs no dialog.
function flash(text, tone = 'notice') {
  const bar = $('action-msg');
  bar.textContent = text;
  bar.className = tone;
  bar.hidden = false;
  setTimeout(() => {
    bar.hidden = true;
  }, 6000);
}

async function refresh(timeoutMs = STATE_FETCH_TIMEOUT_MS, promptOn401 = false) {
  try {
    const res = await apiFetch(
      '/api/state',
      {
        cache: 'no-store',
        // Every state fetch has a deadline, including the fallback poll: one that hangs must not
        // sit on a connection the retry needs.
        signal: AbortSignal.timeout(timeoutMs),
      },
      promptOn401,
    );
    if (res.ok) {
      apply(await res.json());
      return true;
    }
  } catch {
    /* server may be restarting */
  }
  return false;
}

// The tab is the only part of the page visible from another tab or a minimized window, so it says
// the same thing as the banner: a short title and a crossed red icon while the picture is stale,
// and the pair the page loaded with as soon as a frame arrives again.
const TAB_TITLE = document.title;
const tabIcon = document.querySelector('link[rel="icon"]');
const TAB_ICON = tabIcon.getAttribute('href');
const STALE_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E" +
  "%3Ccircle cx='12' cy='12' r='9' fill='none' stroke='%23fb7185' stroke-width='2'/%3E" +
  "%3Cpath d='M6.6 17.4 17.4 6.6' stroke='%23fb7185' stroke-width='2.4' stroke-linecap='round'/%3E" +
  '%3C/svg%3E';
let tabStale = false;

function markTab(stale) {
  if (stale === tabStale) return;
  tabStale = stale;
  document.title = stale ? 'Stale — Netwatch' : TAB_TITLE;
  tabIcon.setAttribute('href', stale ? STALE_ICON : TAB_ICON);
}

// Two ways the page can be showing a picture rather than the network: the state itself stopped
// arriving, or states keep arriving while no check completes. Both are called the same thing,
// because from the operator's seat they are the same thing — the colour on screen is history.
function renderStale() {
  const now = Date.now();
  const pollMs = state && state.pollMs ? state.pollMs : 5000;
  const frameStale = !lastFrameAt || now - lastFrameAt > FRAME_STALE_MS;
  const checkStale =
    !frameStale &&
    lastCheckSeenAt > 0 &&
    state &&
    state.summary.total > 0 &&
    now - lastCheckSeenAt > Math.max(CHECK_STALE_FLOOR_MS, pollMs * 2 + 5000);
  const stale = frameStale || checkStale;

  document.body.classList.toggle('is-stale', stale);
  markTab(stale);
  $('stale').hidden = !stale;
  if (!stale) return;

  const at = (value) => new Date(value).toLocaleTimeString([], { hour12: false });
  const lastCheck = state && state.lastCheckAt;
  let text;
  if (frameStale) {
    text = state
      ? `Not updating — showing the last data from ${at(state.now)}.`
      : 'Not connected — no data has arrived yet.';
  } else if (lastCheck) {
    text = `Checks have stopped — the readings are from the last check at ${at(lastCheck)}.`;
  } else {
    // A run that has never finished a check has no check time to show: the start of the run is the
    // only clock behind the picture, and a missing one must not be rendered as the epoch.
    text = state && state.startedAt
      ? `No check has completed yet — the picture is from when the server started at ${at(state.startedAt)}.`
      : 'No check has completed yet.';
  }
  $('stale-text').textContent = text;
}

// The stream is opened again by Retry, which is why it is not a local inside boot: a page that
// lost the connection has to be able to ask for another one without a reload.
function openStream() {
  if (typeof EventSource === 'undefined') return;
  if (stream) stream.close();
  stream = new EventSource('/api/stream');
  stream.onmessage = (event) => {
    lastMessageAt = Date.now();
    try {
      apply(JSON.parse(event.data));
    } catch {
      /* ignore malformed frame */
    }
  };
}

async function boot() {
  // A first fetch that never settles would keep the stream, the stale banner and the interval
  // from ever starting, so it has the same deadline as the retry. It asks for the token before
  // the stream opens, because the stream's cookie comes from the request that just succeeded.
  await refresh(STATE_FETCH_TIMEOUT_MS, true);
  openStream();
  renderStale();

  setInterval(() => {
    renderStale();
    if (Date.now() - lastMessageAt > 12000) refresh(STATE_FETCH_TIMEOUT_MS);
  }, 6000);
}

$('zoom-in').addEventListener('click', () => stepZoom(1));
$('zoom-out').addEventListener('click', () => stepZoom(-1));
$('zoom-level').addEventListener('click', () => zoomTo(1));
showZoom();

// A retry is both halves of a connection: the stream is opened again, since a closed EventSource
// does not always come back on its own, and one state is fetched. The banner clears only on a
// frame that actually arrived, so a retry while the server is still gone leaves it up. The fetch
// has a deadline of its own: a server that accepts the connection and then says nothing must not
// leave the button disabled on "Retrying…" for as long as it hangs.
$('stale-retry').addEventListener('click', async () => {
  const button = $('stale-retry');
  button.disabled = true;
  button.textContent = 'Retrying…';
  await refresh(STATE_FETCH_TIMEOUT_MS, true);
  openStream();
  renderStale();
  button.disabled = false;
  button.textContent = 'Retry';
});

// A monitored card is the drawing's copy of a row in the list, so activating one selects that row:
// with a click, or with Enter or Space once the card has the focus. The WAN and the switches have no
// row, so they stay pictures of the topology.
function openCard(event) {
  if (event.type === 'keydown') {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault(); // Space would otherwise scroll the panel.
  }
  const card = event.target.closest('[data-host]');
  if (card) selectHost(card.getAttribute('data-host'));
}
svg.addEventListener('click', openCard);
svg.addEventListener('keydown', openCard);

// The first offline row is the first offline host: the button's own subject, read from what the
// list is showing rather than from a second copy of the same order.
$('first-offline').addEventListener('click', () => {
  const row = $('hosts').querySelector('.host-row.st-offline');
  if (row) selectHost(row.dataset.id);
});

// A hand-edited network.json is adopted by the same reload SIGHUP runs; the report says what
// was taken, or why the file was refused.
const reloadButton = $('reload-config');
reloadButton.addEventListener('click', async () => {
  const message = $('reload-msg');
  reloadButton.disabled = true;
  reloadButton.textContent = 'Reloading…';
  try {
    const res = await mutate('/api/reload', { method: 'POST' });
    const report = await res.json().catch(() => ({}));
    if (res.ok) {
      const moved = [];
      if (report.added.length) moved.push(`added ${report.added.join(', ')}`);
      if (report.removed.length) moved.push(`removed ${report.removed.join(', ')}`);
      if (report.changed.length) moved.push(`changed ${report.changed.join(', ')}`);
      message.textContent = `network.json reloaded — ${moved.length ? moved.join('; ') : 'no changes'}`;
      message.className = 'notice warn';
      await refresh();
    } else {
      // A refused request carries one error; a file that failed the checks carries several.
      // Saying "could not read it" for a 403 would hide the reason the button failed.
      const reason = report.error || (report.problems || []).join('; ') || `the server answered ${res.status}`;
      message.textContent = `network.json not reloaded — ${reason}`;
      message.className = 'notice bad';
    }
  } catch (err) {
    message.textContent = `network.json not reloaded — ${err.message}`;
    message.className = 'notice bad';
  } finally {
    message.hidden = false;
    reloadButton.disabled = false;
    reloadButton.textContent = 'Reload config';
  }
});

const testButton = $('test-alert');
testButton.addEventListener('click', async () => {
  testButton.disabled = true;
  testButton.textContent = 'Sending…';
  try {
    const res = await mutate('/api/alerts/test', {
      method: 'POST',
    });
    const payload = await res.json().catch(() => ({}));
    const webhookResults = Array.isArray(payload.webhooks)
      ? payload.webhooks
      : payload.webhook
        ? [payload.webhook]
        : [];
    const channelError = [
      ...webhookResults
        .filter((result) => result && !result.ok)
        .map((result) => (result.name ? `${result.name}: ${result.error}` : result.error)),
      payload.email && !payload.email.ok ? payload.email.error : null,
    ]
      .filter(Boolean)
      .join('; ');
    if (!res.ok) throw new Error(payload.error || channelError || `HTTP ${res.status}`);
    const sent = [
      ...webhookResults
        .filter((result) => result && result.ok)
        .map((result) =>
          result.name
            ? `${result.name} HTTP ${result.status}`
            : `webhook HTTP ${result.status}`,
        ),
      payload.email && payload.email.ok ? 'email sent' : null,
    ].filter(Boolean);
    testButton.textContent = 'Alert sent ✓';
    testButton.title = sent.length ? `Delivered: ${sent.join(', ')}` : 'Delivered';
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
    const res = await mutate('/api/mute', {
      method: 'POST',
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

$('host-sort').addEventListener('change', () => {
  if (state) renderHosts(state);
});

// Row actions: history opens the host's 30-day view, edit opens the node dialog, mute silences for
// 30 minutes, × removes.
$('hosts').addEventListener('click', async (event) => {
  const historyButton = event.target.closest('.host-history');
  if (historyButton) {
    const historyRow = historyButton.closest('.host-row');
    if (historyRow) await openHostHistory(historyRow.dataset.id);
    return;
  }

  const editButton = event.target.closest('.host-edit');
  if (editButton) {
    const editRow = editButton.closest('.host-row');
    const node = editRow && state ? state.nodes.find((entry) => entry.id === editRow.dataset.id) : null;
    if (node) openNodeDialog('edit', node);
    return;
  }

  const removeButton = event.target.closest('.host-remove');
  if (removeButton) {
    const row = removeButton.closest('.host-row');
    if (row) await removeNodeFlow(row.dataset.id, removeButton);
    return;
  }

  const button = event.target.closest('.host-mute');
  if (!button) return;
  const row = button.closest('.host-row');
  if (!row) return;

  button.disabled = true;
  try {
    const res = await mutate(`/api/hosts/${encodeURIComponent(row.dataset.id)}/mute`, {
      method: 'POST',
      body: JSON.stringify({ minutes: button.classList.contains('on') ? 0 : 30 }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not change mute');
    apply(payload);
  } catch (err) {
    button.disabled = false;
    $('form-msg').className = 'form-msg err';
    $('form-msg').textContent = err.message || 'Could not change mute';
  }
});

$('infra').addEventListener('click', (event) => {
  const editButton = event.target.closest('.host-edit');
  if (editButton) {
    const editRow = editButton.closest('.infra-row');
    const node = editRow && state ? state.nodes.find((entry) => entry.id === editRow.dataset.id) : null;
    if (node) openNodeDialog('edit', node);
    return;
  }

  const button = event.target.closest('.host-remove');
  if (!button) return;
  const row = button.closest('.infra-row');
  if (row) removeNodeFlow(row.dataset.id, button);
});

$('infra').addEventListener('change', async (event) => {
  const select = event.target.closest('.infra-parent');
  if (!select) return;
  const row = select.closest('.infra-row');
  if (!row) return;

  select.disabled = true;
  try {
    const res = await mutate(`/api/nodes/${encodeURIComponent(row.dataset.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ parent: select.value || null }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not move node');
    apply(payload);
  } catch (err) {
    select.disabled = false;
    $('form-msg').className = 'form-msg err';
    $('form-msg').textContent = err.message || 'Could not move node';
  }
});

// One dialog for adding and editing every node: a panel opens it on the kind it adds, and a row's
// edit opens it filled from the node. The check fields follow the check type, and a saved SNMP
// check also carries its readings and Walk button, which save in place rather than with the form.
const ADD_KIND_OPTIONS = [
  ['host', 'Host (checked)'],
  ['switch', 'Switch'],
  ['firewall', 'Firewall'],
  ['cloud', 'Cloud / WAN'],
];

function defaultDownAfter() {
  const value = state && state.alerts ? state.alerts.downAfter : null;
  return Number.isInteger(value) ? value : 2;
}

function setSelectOptions(select, options, value) {
  select.textContent = '';
  for (const [id, label] of options) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = label;
    select.appendChild(option);
  }
  if (options.some(([id]) => id === value)) select.value = value;
}

function syncNodeFields() {
  const dialog = dialogState;
  if (!dialog) return;
  const editingNode = dialog.mode === 'edit';
  const checkedForm = editingNode || $('kind-select').value === 'host';
  const type = $('type-select').value;
  const noCheck = checkedForm && type === '';

  $('check-field').hidden = !checkedForm;
  $('address-field').hidden = !checkedForm || noCheck;
  $('address-input').required = checkedForm && !noCheck;
  const portField = $('port-field');
  const port = portField.querySelector('input');
  portField.hidden = !checkedForm || noCheck || !needsPort(type);
  port.required = checkedForm && type === 'tcp';
  port.placeholder = type === 'snmp' ? '161' : '22';
  $('community-field').hidden = !checkedForm || type !== 'snmp';
  $('dns-field').hidden = !checkedForm || type !== 'dns';
  const showDownAfter = checkedForm && !noCheck;
  $('downafter-field').hidden = !showDownAfter;
  $('downafter-hint').hidden = !showDownAfter;
  $('address-input').placeholder =
    type === 'http' ? 'https://192.168.1.21/health' : type === 'tcp' ? '192.168.1.21' : '192.168.1.1';
  if (dialog.syncExtras) dialog.syncExtras();
}

// The count of failed checks the form asks for, or undefined when it already matches what the
// node follows. Clearing an edit's field sends null, which hands the host back to alerts.downAfter;
// a count the host sets stays its own even when it equals the alert setting.
function downAfterChange(dialog, raw) {
  const text = String(raw || '').trim();
  const stored =
    dialog.node && Number.isInteger(dialog.node.downAfter) ? dialog.node.downAfter : null;
  if (text === '') return { value: dialog.mode === 'edit' && stored != null ? null : undefined };
  const checks = Number(text);
  if (!Number.isInteger(checks) || checks < 1 || checks > 10) {
    return { error: 'Down after must be a whole number of checks from 1 to 10' };
  }
  if (dialog.mode === 'add') {
    return { value: checks === dialog.defaultDownAfter ? undefined : checks };
  }
  if (checks === stored) return { value: undefined };
  if (stored == null && checks === dialog.defaultDownAfter) return { value: undefined };
  return { value: checks };
}

// Only send check fields when one differs from what is saved, so editing the note, parent or
// down count leaves the host's counters, history and current status alone.
function checkFormChanged(node, data) {
  const saved = (node && node.check) || null;
  if (!saved) return true;
  const type = String(data.get('type') || '');
  const address = String(data.get('address') || '').trim();
  const port = String(data.get('port') || '').trim();
  if (type !== saved.type || address !== (saved.address || '')) return true;
  if (port !== (saved.port == null ? '' : String(saved.port))) return true;
  if (type === 'snmp' && String(data.get('community') || '').trim()) return true;
  if (type === 'dns') {
    if (String(data.get('server') || '').trim() !== (saved.server || '')) return true;
    if (String(data.get('expect') || '').trim() !== (typeof saved.expect === 'string' ? saved.expect : '')) {
      return true;
    }
  }
  return false;
}

function resetNodeDialog() {
  if ($('add-dialog').open) return;
  dialogState = null;
  $('node-extras').textContent = '';
  $('node-extras').hidden = true;
}

function closeNodeDialog() {
  const dialog = $('add-dialog');
  if (dialog.open) dialog.close();
  resetNodeDialog();
}

function openNodeDialog(mode, node, addKind) {
  const form = $('add-form');
  const dialog = $('add-dialog');
  form.reset();
  const message = $('form-msg');
  message.textContent = '';
  message.className = 'form-msg';

  const isEdit = mode === 'edit';
  const check = (node && node.check) || null;
  const defaultAfter = defaultDownAfter();
  dialogState = {
    mode,
    id: node ? node.id : null,
    node: node || null,
    defaultDownAfter: defaultAfter,
    syncExtras: null,
    moved: null,
    watch: null,
  };

  $('add-title').textContent = isEdit
    ? `Edit ${node.name}`
    : addKind === 'host'
      ? 'Add a host'
      : 'Add infrastructure';
  $('add-submit').textContent = isEdit ? 'Save' : 'Add';

  // A checked host keeps its own kind (server, storage, client), which this form does not change,
  // so the select is only offered for an add or an unchecked infrastructure node.
  const showKind = !isEdit || !check;
  $('kind-field').hidden = !showKind;
  if (!isEdit) {
    setSelectOptions($('kind-select'), ADD_KIND_OPTIONS, addKind || 'host');
  } else if (!check) {
    const kinds = INFRA_KINDS.map((id) => [id, KIND_LABEL[id] || id]);
    if (node.kind && !INFRA_KINDS.includes(node.kind)) {
      kinds.unshift([node.kind, KIND_LABEL[node.kind] || node.kind]);
    }
    setSelectOptions($('kind-select'), kinds, node.kind || 'switch');
  }

  const typeOptions = isEdit ? [['', 'No check'], ...CHECK_TYPES] : CHECK_TYPES;
  setSelectOptions($('type-select'), typeOptions, check ? check.type || 'tcp' : isEdit ? '' : 'tcp');

  form.querySelector('input[name="name"]').value = node ? node.name : '';
  $('address-input').value = check ? check.address || '' : '';
  const portInput = $('port-field').querySelector('input');
  portInput.value = check && check.port ? String(check.port) : '';
  const communityInput = $('community-field').querySelector('input');
  communityInput.value = isEdit ? '' : 'public';
  communityInput.placeholder = isEdit ? 'keep current' : 'public';
  form.querySelector('input[name="server"]').value = check && check.server ? check.server : '';
  form.querySelector('input[name="expect"]').value =
    check && typeof check.expect === 'string' ? check.expect : '';
  form.querySelector('input[name="detail"]').value = node && node.detail ? node.detail : '';
  $('downafter-input').value = String(
    node && Number.isInteger(node.downAfter) ? node.downAfter : defaultAfter,
  );

  fillParents($('parent-select'), state ? state.nodes : [], node || null);

  const extrasBox = $('node-extras');
  extrasBox.textContent = '';
  extrasBox.hidden = true;
  if (node && check) {
    extrasBox.hidden = false;
    // The walk asks the device what it holds, which is how an OID is found without a shell. It
    // reads the saved check, not the form: a port typed but not saved is not the host the monitor
    // checks. The saved readings sit above it, because a host that cannot be walked is exactly
    // when a wrong OID or limit still has to be fixed.
    const type = $('type-select');
    const addressInput = $('address-input');
    const readings = extraOidEditor(node, state ? state.now : Date.now());
    const walk = document.createElement('button');
    walk.type = 'button';
    walk.className = 'snmp-walk';
    walk.textContent = 'Walk OIDs';
    walk.title = 'Read the saved SNMP check';
    const walked = document.createElement('div');
    walked.className = 'snmp-walk-out';
    walked.hidden = true;

    let walkedCheck = null;
    const clearWalk = () => {
      walkedCheck = null;
      walked.hidden = true;
      walked.textContent = '';
    };
    // The same check: a port the form leaves empty and one the config leaves out are both the
    // default port, so they read alike.
    const sameCheck = (a, b) =>
      a.type === b.type &&
      a.address === b.address &&
      (a.port == null ? '' : String(a.port)) === (b.port == null ? '' : String(b.port));
    // The type the saved check had when the dialog opened, which the Walk button and the readings
    // follow: another tab can turn the check into something that has neither, and both belong to
    // the saved check, not to the form.
    let savedType = type.value;

    walk.addEventListener('click', async () => {
      walk.disabled = true;
      walk.textContent = 'Walking…';
      walkedCheck = null;
      walked.hidden = false;
      walked.className = 'snmp-walk-out';
      walked.textContent = 'Asking the device…';
      try {
        const res = await mutate('/api/snmp/walk', {
          method: 'POST',
          body: JSON.stringify({ node: node.id }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(payload.error || `the server answered ${res.status}`);
        showWalk(walked, payload, readings);
        walkedCheck =
          ((state && state.nodes.find((entry) => entry.id === node.id)) || node).check || {};
      } catch (err) {
        walked.className = 'snmp-walk-out bad';
        walked.textContent = `Walk failed — ${err.message || 'the server did not answer'}`;
      } finally {
        walk.disabled = false;
        walk.textContent = 'Walk OIDs';
      }
    });

    // The panel names the address it walked. A form that now names another address or port is
    // about a check that is being changed, so the panel clears rather than naming the old one.
    dialogState.moved = () => {
      if (!walkedCheck) return;
      const current = {
        type: type.value,
        address: addressInput.value.trim(),
        port: portInput.value.trim(),
      };
      if (!sameCheck(walkedCheck, current)) clearWalk();
    };

    // SNMP falls back to 161 on the server, so only a TCP port is genuinely required. Only a
    // saved SNMP check can be walked, so switching the type to SNMP shows the button after the
    // save, not before it.
    dialogState.syncExtras = () => {
      walk.hidden = type.value !== 'snmp' || savedType !== 'snmp';
      extrasBox.hidden = walk.hidden;
      readings.show(!walk.hidden);
      if (walk.hidden) walked.hidden = true;
    };

    extrasBox.append(readings.box, walk, walked);
    // A state frame can change the saved check under the open dialog: another tab, or an OID
    // change made here, and the panel would still name the address it walked.
    dialogState.watch = (next, at) => {
      const saved = next.check || {};
      readings.follow(next, at);
      if (walkedCheck && !sameCheck(walkedCheck, saved)) clearWalk();
      // The saved type can change too: a check that is no longer SNMP has nothing to walk and no
      // readings to list, so the dialog follows the saved type and not the one it opened with.
      if (saved.type !== savedType) {
        // A type the operator has just picked is about the check they are about to save, so it
        // stays theirs; a select that still shows the saved type follows the one the check now
        // has, and a removed check takes it to "No check".
        if (type.value === savedType) type.value = saved.type || '';
        savedType = saved.type;
        syncNodeFields();
      }
    };
  }

  syncNodeFields();
  dialog.showModal();
  const nameInput = form.querySelector('input[name="name"]');
  if (nameInput) nameInput.focus();
}

function openAdd(kind) {
  openNodeDialog('add', null, kind);
}

$('add-host').addEventListener('click', () => openAdd('host'));
$('add-infra').addEventListener('click', () => openAdd('switch'));
$('add-cancel').addEventListener('click', closeNodeDialog);
$('type-select').addEventListener('change', syncNodeFields);
$('kind-select').addEventListener('change', syncNodeFields);
$('address-input').addEventListener('input', () => {
  if (dialogState && dialogState.moved) dialogState.moved();
});
$('port-field').querySelector('input').addEventListener('input', () => {
  if (dialogState && dialogState.moved) dialogState.moved();
});
$('add-dialog').addEventListener('close', resetNodeDialog);

$('add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const dialog = dialogState;
  if (!dialog) return;
  const data = new FormData(event.currentTarget);
  const message = $('form-msg');
  const button = $('add-submit');
  message.className = 'form-msg';
  message.textContent = dialog.mode === 'add' ? 'Adding…' : 'Saving…';
  button.disabled = true;
  const wasAdd = dialog.mode === 'add';
  const kind = String(data.get('kind') || 'host');
  const name = String(data.get('name') || '').trim();

  try {
    let url;
    let method;
    let body;
    if (wasAdd) {
      const parent = data.get('parent') || undefined;
      const detail = String(data.get('detail') || '').trim();
      if (kind === 'host') {
        const after = downAfterChange(dialog, data.get('downAfter'));
        if (after.error) throw new Error(after.error);
        body = {
          name,
          address: String(data.get('address') || '').trim(),
          type: String(data.get('type') || 'tcp'),
          port: data.get('port') || undefined,
          community: data.get('community') || undefined,
          parent,
          detail,
          ...(after.value !== undefined ? { downAfter: after.value } : {}),
        };
        url = '/api/hosts';
      } else {
        body = { name, kind, parent, detail };
        url = '/api/nodes';
      }
      method = 'POST';
    } else {
      const node = dialog.node || {};
      const savedCheck = node.check || null;
      const type = String(data.get('type') || '');
      body = {
        name,
        detail: String(data.get('detail') || '').trim(),
        parent: data.get('parent') || null,
      };
      if (!$('kind-field').hidden) {
        const nextKind = String(data.get('kind') || '');
        if (nextKind && nextKind !== node.kind) body.kind = nextKind;
      }
      if (type === '') {
        if (savedCheck) body.type = '';
      } else {
        if (checkFormChanged(node, data)) {
          body.type = type;
          body.address = String(data.get('address') || '').trim();
          if (needsPort(type)) body.port = data.get('port') || undefined;
          if (type === 'snmp') {
            const community = String(data.get('community') || '').trim();
            if (community) body.community = community;
          }
          if (type === 'dns') {
            body.server = String(data.get('server') || '').trim();
            body.expect = String(data.get('expect') || '').trim();
          }
          // A hand-written expect block survives an edit made in the dashboard.
          if (type === 'http' && savedCheck && savedCheck.expect) body.expect = savedCheck.expect;
        }
        const after = downAfterChange(dialog, data.get('downAfter'));
        if (after.error) throw new Error(after.error);
        if (after.value !== undefined) body.downAfter = after.value;
      }
      url = `/api/nodes/${encodeURIComponent(dialog.id)}`;
      method = 'PATCH';
    }

    const res = await mutate(url, {
      method,
      body: JSON.stringify(body),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || (wasAdd ? 'Could not add node' : 'Could not update node'));
    apply(payload);
    closeNodeDialog();
    flash(wasAdd ? (kind === 'host' ? `Monitoring ${name}` : `Added ${name}`) : `Saved ${name}`);
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || (wasAdd ? 'Could not add node' : 'Could not update node');
  } finally {
    button.disabled = false;
  }
});
// Mode is a file setting, and the server writes it while switching the running loop, so the demo
// a fresh install starts on is one click from watching real devices — and one from going back.
async function switchMode(mode) {
  const badge = $('mode-badge');
  badge.disabled = true;
  try {
    const res = await mutate('/api/mode', { method: 'POST', body: JSON.stringify({ mode }) });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not switch mode');
    apply(payload);
    flash(
      mode === 'live'
        ? 'Live checks are on — every configured address is contacted for real.'
        : 'Back to demo data: the checks are simulated again.',
      mode === 'live' ? 'notice warn' : 'notice',
    );
  } catch (err) {
    flash(err.message || 'Could not switch mode', 'notice bad');
  } finally {
    badge.disabled = false;
  }
}

$('mode-badge').addEventListener('click', () => {
  const mode = state && state.mode === 'live' ? 'demo' : 'live';
  if (mode === 'live' && !window.confirm('Switch to live checks? Every address in network.json is contacted for real from now on.')) {
    return;
  }
  switchMode(mode);
});

// Webhooks can be added and removed here, but their URLs are never read back: one can carry a
// token, and the page should not hold it. Each target has an id, a name and the health of its
// last delivery, so the operator can tell which of several ways out is failing.
function alertsStateText(alerts) {
  const email = alerts.email || {};
  const targets = Array.isArray(alerts.webhooks) ? alerts.webhooks : [];
  const onOff = alerts.enabled ? 'on' : 'off until the mode is live';
  const channels = [
    targets.length ? `${targets.length} webhook${targets.length === 1 ? '' : 's'}` : null,
    email.configured ? 'email' : null,
  ].filter(Boolean);
  return channels.length
    ? `Alerts go out by ${channels.join(' and ')}, and are ${onOff}.`
    : 'Nothing is set, so nothing is delivered.';
}

// The bodies a webhook can ask for: JSON is the alert object, the rest are the small shapes chat
// and push services read without a relay. The server keeps the same list.
const WEBHOOK_FORMATS = [
  ['json', 'JSON'],
  ['slack', 'Slack'],
  ['discord', 'Discord'],
  ['ntfy', 'ntfy'],
  ['gotify', 'Gotify'],
];

function webhookStatusText(target) {
  if (target.lastError) return `failing: ${target.lastError}`;
  if (target.lastDeliveredAt) return `last delivered ${new Date(target.lastDeliveredAt).toLocaleString()}`;
  return 'no alert delivered yet';
}

function webhookFormatLabel(format) {
  const match = WEBHOOK_FORMATS.find(([id]) => id === format);
  return match ? match[1] : format || 'JSON';
}

function fillWebhooks(alerts) {
  const list = $('webhook-list');
  const targets = Array.isArray(alerts.webhooks) ? alerts.webhooks : [];
  const locked = Boolean(alerts.webhooksLocked);
  list.textContent = '';
  if (!targets.length) {
    const empty = document.createElement('li');
    empty.className = 'history-empty';
    empty.textContent = locked ? 'No webhook is set.' : 'No webhooks set.';
    list.append(empty);
  }
  for (const target of targets) {
    const item = document.createElement('li');
    const name = document.createElement('strong');
    name.className = 'list-name';
    name.textContent = target.name;
    const detail = document.createElement('span');
    detail.className = 'history-detail';
    detail.textContent = webhookStatusText(target);
    detail.title = detail.textContent;
    item.append(name, detail);
    const format = target.format || 'json';
    if (!locked && target.id !== 'default') {
      const pick = document.createElement('select');
      pick.className = 'webhook-format';
      pick.title = `Body format for ${target.name}`;
      pick.setAttribute('aria-label', `Body format for ${target.name}`);
      setSelectOptions(pick, WEBHOOK_FORMATS, format);
      pick.addEventListener('change', () => changeWebhookFormat(target.id, pick, format));
      item.append(pick);
    } else {
      const fixed = document.createElement('span');
      fixed.className = 'webhook-format-fixed';
      fixed.textContent = webhookFormatLabel(format);
      fixed.title =
        target.id === 'default'
          ? 'The single Webhook entry always uses JSON. Add a webhook with a format to choose the body.'
          : 'NETWATCH_WEBHOOK is set for this process; its format comes from NETWATCH_WEBHOOK_FORMAT.';
      item.append(fixed);
    }
    if (!locked) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'mute-btn';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => removeWebhook(target.id, remove));
      item.append(remove);
    }
    list.append(item);
  }

  $('webhook-name').disabled = locked;
  $('webhook-url').disabled = locked;
  $('webhook-format').disabled = locked;
  $('webhook-add').disabled = locked;
  $('webhook-hint').textContent = locked
    ? 'NETWATCH_WEBHOOK is set for this process: it is the one webhook in use, and its URL and format are changed where they are set.'
    : 'Write-only: a URL can carry a token, so it is never sent back. Format picks the body: JSON, Slack, Discord, ntfy or Gotify. Each alert goes to every webhook listed here; up to 5 can be set.';
  $('alerts-off').hidden = !targets.length || locked;
}

// The external heartbeat is one write-only URL and an interval. It is shown with its last
// success or error, never the URL itself, so the page can say whether the outside world last
// heard from this process without holding a token that could silence it.
function heartbeatStatusText(heartbeat) {
  const beat = heartbeat || {};
  if (beat.lastError) {
    const at = beat.lastErrorAt
      ? ` at ${new Date(beat.lastErrorAt).toLocaleTimeString([], { hour12: false })}`
      : '';
    return `Failing${at}: ${beat.lastError}`;
  }
  if (beat.lastSentAt) return `Last sent ${new Date(beat.lastSentAt).toLocaleString()}`;
  if (beat.configured) return 'No heartbeat sent yet.';
  return 'No heartbeat URL set.';
}

function fillHeartbeat(heartbeat) {
  const beat = heartbeat || {};
  const locked = Boolean(beat.locked);
  $('heartbeat-state').textContent = heartbeatStatusText(beat);
  if (document.activeElement !== $('heartbeat-every')) {
    $('heartbeat-every').value = beat.everyMs != null ? beat.everyMs : 300000;
  }
  $('heartbeat-url').disabled = locked;
  $('heartbeat-url').placeholder = locked ? 'Set by NETWATCH_HEARTBEAT' : 'https://hc-ping.com/…';
  $('heartbeat-off').hidden = !beat.configured || locked;
  $('heartbeat-hint').textContent = locked
    ? 'NETWATCH_HEARTBEAT is set for this process: its URL is changed where it is set. The interval can be changed here.'
    : 'Write-only: a URL can carry a token, so it is never sent back. Leave it blank to keep the current URL; Turn off heartbeat clears it. The outside service alerts you when the requests stop.';
}

// The outbox as the dialog lists it: the host and event that are stuck, where the alert still
// has to go, when it was queued and when it is next due. Retry sends it at once; Drop forgets
// it for good.
function fillQueue(alerts, now) {
  const queue = Array.isArray(alerts.queue) ? alerts.queue : [];
  const list = $('queue-list');
  list.textContent = '';
  $('queue-field').hidden = !queue.length;
  if (!queue.length) return;
  const targets = Array.isArray(alerts.webhooks) ? alerts.webhooks : [];
  const at = Number.isFinite(now) ? now : Date.now();
  const clock = (ms) =>
    new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  for (const entry of queue) {
    const item = document.createElement('li');
    const host = document.createElement('strong');
    host.className = 'list-name';
    host.textContent = entry.host;
    host.title = entry.host;
    const detail = document.createElement('span');
    detail.className = 'history-detail';
    const channels = entry.channels || {};
    const names = (Array.isArray(channels.webhooks) ? channels.webhooks : []).map((id) => {
      const target = targets.find((item) => item.id === id);
      return target ? target.name : id;
    });
    if (channels.email) names.push('email');
    const bits = [
      entry.event,
      names.length ? `to ${names.join(', ')}` : 'no channel left',
      `queued ${clock(entry.firstAt)}`,
      entry.nextAt > at ? `next try ${clock(entry.nextAt)}` : 'due now',
    ];
    detail.textContent = bits.join(' · ');
    detail.title = detail.textContent;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'mute-btn';
    retry.textContent = 'Retry';
    retry.title = 'Send this alert now';
    retry.addEventListener('click', () => queueAction(entry.id, 'retry', retry));
    const drop = document.createElement('button');
    drop.type = 'button';
    drop.className = 'mute-btn';
    drop.textContent = 'Drop';
    drop.title = 'Remove this alert without sending it';
    drop.addEventListener('click', () => queueAction(entry.id, 'drop', drop));
    item.append(host, detail, retry, drop);
    list.append(item);
  }
}

async function queueAction(id, action, button) {
  const message = $('alerts-msg');
  button.disabled = true;
  try {
    const res = await mutate('/api/alerts/queue', {
      method: 'POST',
      body: JSON.stringify({ id, action }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `the server answered ${res.status}`);
    apply(payload);
    message.className = 'form-msg';
    message.textContent = action === 'retry' ? 'Retrying queued alert.' : 'Queued alert dropped.';
  } catch (err) {
    button.disabled = false;
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not change that queued alert';
  }
}

function openAlerts() {
  const next = state || {};
  const alerts = next.alerts || {};
  const email = alerts.email || {};

  $('webhook-name').value = '';
  $('webhook-url').value = '';
  setSelectOptions($('webhook-format'), WEBHOOK_FORMATS, 'json');
  $('heartbeat-url').value = '';
  $('quiet-ms').value = alerts.quietMs != null ? alerts.quietMs : 60000;
  $('repeat-ms').value = alerts.repeatMs != null ? alerts.repeatMs : 0;
  fillWebhooks(alerts);
  fillQueue(alerts, next.now || Date.now());
  fillHeartbeat(next.heartbeat || {});
  $('alerts-state').textContent = alertsStateText(alerts);

  // The block is editable here; the password is not, and never leaves the environment.
  $('email-host').value = email.host || '';
  $('email-port').value = email.port != null ? email.port : '';
  $('email-tls').value = email.tls || 'starttls';
  $('email-from').value = email.from || '';
  $('email-to').value = (email.to || []).join(', ');
  $('email-user').value = email.user || '';
  $('email-off').hidden = !email.configured;
  $('email-hint').textContent = email.hasPassword
    ? 'The password is set in NETWATCH_SMTP_PASSWORD and is never shown here.'
    : 'The password comes from NETWATCH_SMTP_PASSWORD, which is empty for this process — a user without one is refused.';
  const message = $('alerts-msg');
  message.textContent = '';
  message.className = 'form-msg';
  $('alerts-dialog').showModal();
}

async function addWebhook() {
  const message = $('alerts-msg');
  const name = $('webhook-name').value.trim();
  const url = $('webhook-url').value.trim();
  const format = $('webhook-format').value;
  if (!url) {
    message.className = 'form-msg err';
    message.textContent = 'A webhook needs a URL.';
    $('webhook-url').focus();
    return;
  }
  message.className = 'form-msg';
  message.textContent = 'Adding…';
  try {
    const res = await mutate('/api/webhooks', {
      method: 'POST',
      body: JSON.stringify({ name, url, format }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `the server answered ${res.status}`);
    apply(payload);
    $('webhook-name').value = '';
    $('webhook-url').value = '';
    $('webhook-format').value = 'json';
    message.className = 'form-msg';
    message.textContent = 'Webhook added.';
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not add that webhook';
  }
}

// The URL stays write-only, so changing the body a target reads must not ask for it again.
async function changeWebhookFormat(id, select, previous) {
  const message = $('alerts-msg');
  select.disabled = true;
  message.className = 'form-msg';
  message.textContent = 'Saving…';
  try {
    const res = await mutate(`/api/webhooks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ format: select.value }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `the server answered ${res.status}`);
    apply(payload);
    message.className = 'form-msg';
    message.textContent = 'Webhook format saved.';
  } catch (err) {
    select.disabled = false;
    select.value = previous;
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not change that webhook format';
  }
}

async function removeWebhook(id, button) {
  const message = $('alerts-msg');
  button.disabled = true;
  try {
    const res = await mutate(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `the server answered ${res.status}`);
    apply(payload);
    message.className = 'form-msg';
    message.textContent = 'Webhook removed.';
  } catch (err) {
    button.disabled = false;
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not remove that webhook';
  }
}

async function saveAlerts(body, note) {
  const message = $('alerts-msg');
  message.className = 'form-msg';
  message.textContent = 'Saving…';
  try {
    const res = await mutate('/api/alerts', { method: 'POST', body: JSON.stringify(body) });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not save alerts');
    apply(payload);
    $('alerts-dialog').close();
    flash(note);
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not save alerts';
  }
}

$('alert-settings').addEventListener('click', openAlerts);
$('alerts-cancel').addEventListener('click', () => $('alerts-dialog').close());
$('webhook-add').addEventListener('click', addWebhook);

// The heartbeat inputs as the server expects them: a blank URL keeps the current one, which is
// why an existing heartbeat is saved without a url field at all. Under NETWATCH_HEARTBEAT the
// URL is disabled and only the interval is sent.
function heartbeatFields() {
  const beat = (state && state.heartbeat) || {};
  const url = $('heartbeat-url').value.trim();
  const rawEvery = $('heartbeat-every').value.trim();
  const everyMs = rawEvery === '' ? 300000 : Number(rawEvery);
  if (beat.locked) return { everyMs };
  if (url) return { url, everyMs };
  if (beat.configured) return { everyMs };
  return null;
}

// The email inputs as the server expects them, or null when the section is empty. The fields open
// filled in from the running config, so an empty one is a deliberate removal, not a stray save.
function emailFields() {
  const host = $('email-host').value.trim();
  const from = $('email-from').value.trim();
  const to = $('email-to')
    .value.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!host && !from && !to.length) return null;

  const port = $('email-port').value.trim();
  const user = $('email-user').value.trim();
  return {
    host,
    from,
    to,
    tls: $('email-tls').value,
    ...(port ? { port: Number(port) } : {}),
    ...(user ? { user } : {}),
  };
}

$('alerts-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const rawQuiet = $('quiet-ms').value.trim();
  const rawRepeat = $('repeat-ms').value.trim();
  const quietMs = rawQuiet === '' ? undefined : Number(rawQuiet);
  const repeatMs = rawRepeat === '' ? 0 : Number(rawRepeat);
  const email = emailFields();
  const heartbeat = heartbeatFields();
  saveAlerts(
    {
      ...(quietMs === undefined ? {} : { quietMs }),
      repeatMs,
      email,
      ...(heartbeat ? { heartbeat } : {}),
    },
    'Alert settings saved.',
  );
});

$('alerts-off').addEventListener('click', () =>
  saveAlerts({ webhooksOff: true }, 'All webhooks turned off.'),
);
$('email-off').addEventListener('click', () => saveAlerts({ email: null }, 'Email alerts removed.'));
$('heartbeat-off').addEventListener('click', () =>
  saveAlerts({ heartbeat: null }, 'External heartbeat turned off.'),
);

// One host's stored hourly buckets as a grid of local days, each row 24 hours from midnight.
function localDayKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

async function openHostHistory(id) {
  const host = state && state.nodes.find((node) => node.id === id);
  if (!host) return;
  $('host-history-title').textContent = `${host.name} · last 30 days`;
  $('host-history-stats').textContent = '';
  $('host-history-chart').textContent = 'Loading…';
  $('host-history-msg').textContent = '';
  $('host-history-msg').className = 'form-msg';
  $('host-history-dialog').showModal();
  try {
    const res = await apiFetch(`/api/history?host=${encodeURIComponent(id)}`);
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not read the history');
    const [entry] = payload.hosts || [];
    if (!entry) throw new Error(`No host matches ${host.name}`);
    fillHostHistory(entry, payload.now);
  } catch (err) {
    $('host-history-stats').textContent = '';
    $('host-history-chart').textContent = '';
    $('host-history-msg').className = 'form-msg err';
    $('host-history-msg').textContent = err.message || 'Could not read the history';
  }
}

function fillHostHistory(entry, now) {
  const stats = $('host-history-stats');
  stats.textContent = '';
  for (const [label, value] of [
    ['24h', entry.uptime24],
    ['7d', entry.uptime7],
    ['30d', entry.uptime30],
    ['Since start', entry.uptime],
  ]) {
    const item = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = label;
    const def = document.createElement('dd');
    def.textContent = value != null ? `${value.toFixed(1)}%` : 'no data';
    item.append(term, def);
    stats.append(item);
  }

  // Hourly buckets start at a UTC hour; place each on its local day and hour so the grid reads in
  // the operator's clock. A repeated local hour around a daylight-saving change adds into the same
  // cell instead of dropping one of the buckets.
  const slowMs = Number.isFinite(entry.slowMs) ? entry.slowMs : null;
  const cells = new Map();
  for (const [at, checks, fails, latency] of entry.hourly || []) {
    const date = new Date(at);
    const key = `${localDayKey(date)}|${date.getHours()}`;
    const cell = cells.get(key) || { checks: 0, fails: 0, latencySum: 0, latencyCount: 0 };
    cell.checks += checks;
    cell.fails += fails;
    if (latency != null) {
      cell.latencySum += latency;
      cell.latencyCount += 1;
    }
    cells.set(key, cell);
  }

  const chart = $('host-history-chart');
  chart.textContent = '';
  const head = document.createElement('div');
  head.className = 'history-day history-day-head';
  const blank = document.createElement('span');
  const hours = document.createElement('div');
  hours.className = 'history-hours';
  for (let h = 0; h < 24; h += 1) {
    const tick = document.createElement('span');
    tick.className = 'history-hour-label';
    tick.textContent = h % 6 === 0 ? String(h).padStart(2, '0') : '';
    hours.append(tick);
  }
  const totalHead = document.createElement('span');
  head.append(blank, hours, totalHead);
  chart.append(head);

  const today = new Date(now || Date.now());
  today.setHours(12, 0, 0, 0);
  for (let back = 29; back >= 0; back -= 1) {
    const day = new Date(today);
    day.setDate(today.getDate() - back);
    const dayKey = localDayKey(day);
    const label = document.createElement('span');
    label.className = 'history-day-label';
    label.textContent = day.toLocaleDateString([], { month: 'short', day: 'numeric' });
    const strip = document.createElement('div');
    strip.className = 'history-hours';
    let dayChecks = 0;
    let dayFails = 0;
    for (let h = 0; h < 24; h += 1) {
      const cell = document.createElement('span');
      const data = cells.get(`${dayKey}|${h}`);
      let className = 'history-hour hour-none';
      let detail = 'no checks';
      if (data && data.checks) {
        dayChecks += data.checks;
        dayFails += data.fails;
        const uptime = (1 - data.fails / data.checks) * 100;
        const kind = data.fails === 0 ? 'hour-ok' : data.fails === data.checks ? 'hour-bad' : 'hour-warn';
        const avg = data.latencyCount ? data.latencySum / data.latencyCount : null;
        const slow = slowMs != null && avg != null && avg > slowMs;
        className = `history-hour ${kind}${slow ? ' hour-slow' : ''}`;
        detail = `${uptime.toFixed(1)}% — ${data.checks} check${data.checks === 1 ? '' : 's'}`;
        if (data.fails) detail += `, ${data.fails} failed`;
        if (avg != null) detail += ` — avg ${avg.toFixed(1)} ms`;
        if (slow) detail += ` (slow, over ${slowMs} ms)`;
      }
      cell.className = className;
      cell.title = `${label.textContent} ${String(h).padStart(2, '0')}:00 — ${detail}`;
      cell.setAttribute('aria-label', cell.title);
      strip.append(cell);
    }
    const row = document.createElement('div');
    row.className = 'history-day';
    const dayTotal = document.createElement('span');
    dayTotal.className = 'history-day-up';
    dayTotal.textContent = dayChecks
      ? `${((1 - dayFails / dayChecks) * 100).toFixed(1)}%`
      : '—';
    dayTotal.title = dayChecks
      ? `${dayTotal.textContent} over ${dayChecks} check${dayChecks === 1 ? '' : 's'}`
      : 'No checks';
    row.append(label, strip, dayTotal);
    chart.append(row);
  }
}

// Every save keeps the file it replaced, so the way back is a list rather than a shell. The
// names are the server's; the page only ever echoes one it was given.
function historyTime(iso) {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
}

async function openHistory() {
  const message = $('history-msg');
  message.textContent = '';
  message.className = 'form-msg';
  $('history-list').textContent = 'Loading…';
  $('history-dialog').showModal();
  await fillHistory();
}

async function fillHistory() {
  const list = $('history-list');
  const message = $('history-msg');
  let versions = [];
  try {
    const res = await apiFetch('/api/config/history');
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || 'Could not read the history');
    versions = payload.versions || [];
  } catch (err) {
    list.textContent = '';
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not read the history';
    return;
  }

  list.textContent = '';
  if (!versions.length) {
    const empty = document.createElement('li');
    empty.className = 'history-empty';
    empty.textContent = 'No earlier versions yet — one is kept each time this dashboard saves.';
    list.append(empty);
    return;
  }

  for (const version of versions) {
    const item = document.createElement('li');
    const when = document.createElement('time');
    when.dateTime = version.savedAt;
    when.textContent = historyTime(version.savedAt);
    const detail = document.createElement('span');
    detail.className = 'history-detail';
    const bits = [];
    if (version.title) bits.push(version.title);
    if (version.nodes != null) bits.push(`${version.nodes} node${version.nodes === 1 ? '' : 's'}`);
    if (version.mode) bits.push(version.mode);
    detail.textContent = bits.join(' · ') || version.name;
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'mute-btn';
    restore.textContent = 'Restore';
    restore.addEventListener('click', () => restoreVersion(version, restore));
    item.append(when, detail, restore);
    list.append(item);
  }
}

async function restoreVersion(version, button) {
  if (!window.confirm(`Replace network.json with the version from ${historyTime(version.savedAt)}? The current file is kept in this list.`)) {
    return;
  }
  const message = $('history-msg');
  message.className = 'form-msg';
  message.textContent = 'Restoring…';
  button.disabled = true;
  try {
    const res = await mutate('/api/config/restore', {
      method: 'POST',
      body: JSON.stringify({ name: version.name }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const reason = payload.error || (payload.problems || []).join('; ') || `the server answered ${res.status}`;
      throw new Error(reason);
    }
    if (payload.state) apply(payload.state);
    $('history-dialog').close();
    flash(`Restored network.json from ${historyTime(version.savedAt)}.`);
    await refresh();
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not restore that version';
    button.disabled = false;
  }
}

// The config as a file: a download to keep a copy, and an upload that replaces the whole file
// after the same checks a reload runs. The download leaves webhook and heartbeat URLs out,
// because they can carry tokens and the file is made to be copied around; uploading it again
// keeps the current URLs, so a backup round trip does not stop alerting or the heartbeat.
$('config-download').addEventListener('click', async () => {
  const message = $('history-msg');
  message.className = 'form-msg';
  message.textContent = 'Preparing…';
  try {
    const res = await apiFetch('/api/config/download');
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const text = await res.text();
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'network.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    message.className = 'form-msg';
    message.textContent = 'Downloaded network.json (webhook and heartbeat URLs left out).';
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not download the config';
  }
});

$('config-upload').addEventListener('click', () => $('config-file').click());
$('config-file').addEventListener('change', async () => {
  const input = $('config-file');
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  const message = $('history-msg');
  let parsed;
  try {
    parsed = JSON.parse(await file.text());
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = `That file is not JSON — ${err.message}`;
    return;
  }
  if (!window.confirm(`Replace network.json with ${file.name}? The current file is kept in History.`)) {
    return;
  }
  message.className = 'form-msg';
  message.textContent = 'Importing…';
  try {
    const res = await mutate('/api/config/import', {
      method: 'POST',
      body: JSON.stringify({ config: parsed }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const reason = payload.error || (payload.problems || []).join('; ') || `the server answered ${res.status}`;
      throw new Error(reason);
    }
    if (payload.state) apply(payload.state);
    $('history-dialog').close();
    flash(
      payload.keptWebhooks ? `Imported ${file.name}. Current webhooks kept.` : `Imported ${file.name}.`,
    );
    await refresh();
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not import that config';
  }
});

$('config-history').addEventListener('click', openHistory);

// Planned maintenance windows: listed from the snapshot, added with a start and end time and
// cancelled by id. While one covers every host a page is about, that page is dropped just as a
// muted one is, and the checks and event log carry on.
function maintenanceTime(ms) {
  return new Date(ms).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function localInputValue(ms) {
  const at = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function maintenanceTargetText(entry, nodes) {
  if (!entry.nodes || !entry.nodes.length) return 'All hosts';
  return entry.nodes
    .map((id) => {
      const node = nodes.find((entry) => entry.id === id);
      return node ? node.name : id;
    })
    .join(', ');
}

function maintenanceRepeatText(entry) {
  if (entry.repeat === 'daily') return 'Every day';
  if (entry.repeat === 'weekly') return 'Every week';
  return '';
}

function fillMaintenance(next) {
  const list = $('maint-list');
  const windows = (next && next.maintenance) || [];
  const nodes = (next && next.nodes) || [];
  list.textContent = '';
  if (!windows.length) {
    const empty = document.createElement('li');
    empty.className = 'history-empty';
    empty.textContent = 'No maintenance windows scheduled.';
    list.append(empty);
    return;
  }
  for (const entry of windows) {
    const item = document.createElement('li');
    const when = document.createElement('time');
    when.dateTime = new Date(entry.start).toISOString();
    when.textContent = `${maintenanceTime(entry.start)} → ${maintenanceTime(entry.end)}`;
    const detail = document.createElement('span');
    detail.className = 'history-detail';
    const bits = [entry.active ? 'Active' : 'Upcoming', maintenanceTargetText(entry, nodes)];
    const repeat = maintenanceRepeatText(entry);
    if (repeat) bits.push(entry.until ? `${repeat} until ${maintenanceTime(entry.until)}` : repeat);
    if (entry.note) bits.push(entry.note);
    detail.textContent = bits.join(' · ');
    detail.title = detail.textContent;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mute-btn';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => deleteMaintenance(entry.id, cancel));
    item.append(when, detail, cancel);
    list.append(item);
  }
}

function openMaintenance() {
  const next = state || {};
  const targets = $('maint-targets');
  targets.textContent = '';
  for (const node of (next.nodes || []).filter((entry) => entry.monitored)) {
    const label = document.createElement('label');
    label.className = 'maint-target-option';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = node.id;
    const name = document.createElement('span');
    name.textContent = node.name;
    label.append(box, name);
    targets.append(label);
  }
  $('maint-all').checked = true;
  const start = Math.ceil(Date.now() / 300000) * 300000;
  $('maint-start').value = localInputValue(start);
  $('maint-end').value = localInputValue(start + 3600000);
  $('maint-repeat').value = '';
  $('maint-until').value = '';
  $('maint-until-field').hidden = true;
  $('maint-note').value = '';
  const message = $('maint-msg');
  message.className = 'form-msg';
  message.textContent = '';
  fillMaintenance(next);
  $('maint-dialog').showModal();
}

async function deleteMaintenance(id, button) {
  const message = $('maint-msg');
  button.disabled = true;
  try {
    const res = await mutate(`/api/maintenance/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `the server answered ${res.status}`);
    apply(payload);
    message.className = 'form-msg';
    message.textContent = 'Maintenance window cancelled.';
  } catch (err) {
    button.disabled = false;
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not cancel that window';
  }
}

$('maint-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const message = $('maint-msg');
  const startValue = $('maint-start').value;
  const endValue = $('maint-end').value;
  const start = new Date(startValue);
  const end = new Date(endValue);
  if (!startValue || !endValue || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    message.className = 'form-msg err';
    message.textContent = 'Pick a start and an end time.';
    return;
  }
  const allHosts = $('maint-all').checked;
  const targetIds = [...$('maint-targets').querySelectorAll('input:checked')].map((box) => box.value);
  if (!allHosts && !targetIds.length) {
    message.className = 'form-msg err';
    message.textContent = 'Pick one or more hosts, or All hosts.';
    return;
  }
  const repeat = $('maint-repeat').value;
  const untilValue = repeat ? $('maint-until').value : '';
  const until = untilValue ? new Date(untilValue) : null;
  const note = $('maint-note').value.trim();
  const body = {
    start: start.toISOString(),
    end: end.toISOString(),
    ...(repeat ? { repeat } : {}),
    ...(repeat && until ? { until: until.toISOString() } : {}),
    ...(allHosts ? {} : { nodes: targetIds }),
    ...(note ? { note } : {}),
  };
  message.className = 'form-msg';
  message.textContent = 'Scheduling…';
  try {
    const res = await mutate('/api/maintenance', { method: 'POST', body: JSON.stringify(body) });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `the server answered ${res.status}`);
    apply(payload);
    $('maint-note').value = '';
    message.className = 'form-msg';
    message.textContent = 'Maintenance window scheduled.';
  } catch (err) {
    message.className = 'form-msg err';
    message.textContent = err.message || 'Could not schedule that window';
  }
});

// All hosts and the host list are two ways to pick the same thing: checking a host drops All hosts,
// and checking All hosts clears the hosts. One listener on the list covers every box it builds.
$('maint-targets').addEventListener('change', (event) => {
  if (event.target.checked) $('maint-all').checked = false;
});
$('maint-all').addEventListener('change', () => {
  if (!$('maint-all').checked) return;
  for (const box of $('maint-targets').querySelectorAll('input')) box.checked = false;
});
$('maint-repeat').addEventListener('change', () => {
  const repeat = $('maint-repeat').value;
  $('maint-until-field').hidden = !repeat;
  if (!repeat) $('maint-until').value = '';
});
$('maintenance').addEventListener('click', openMaintenance);
$('maint-close').addEventListener('click', () => $('maint-dialog').close());

boot();
