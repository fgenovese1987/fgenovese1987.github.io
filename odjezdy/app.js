import {
  MIN, HOUR, KIND_NAME, normalise, mergeChunks, groupKey, groupByPlatform, status, tone, countdown, tripStops,
  arrival, findNode,
  clock, toLocalInput, fromLocalInput, hourLabel, searchStops,
} from './lib.js';
import { icon } from './icons.js';

const API = 'https://api.golemio.cz';
const HEAD = 90 * MIN;          // the window that is refreshed continuously
const STEP = 3 * HOUR;          // how much further each load at the end of the list goes
const MAX_AHEAD = 48 * HOUR;
const REFRESH = 20_000;         // Golemio allows 20 requests per 8 s per key
const FAR_REFRESH = 5 * MIN;
const LIMIT = 1000;             // the API maximum
const PREVIEW = 4;              // departures per platform in the overview

const $ = (id) => document.getElementById(id);

// ---------- settings kept on the phone ----------

const load = (k, fallback) => { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } };
const save = () => {
  localStorage.setItem('stops', JSON.stringify(S.stops));
  localStorage.setItem('active', JSON.stringify(S.active));
  localStorage.setItem('key', JSON.stringify(S.key));
};
const S = {
  key: load('key', ''),
  stops: load('stops', []),     // {node, name, walk, view} ; view = 'platforms' | 'time' | {key, label, kind}
  active: load('active', 0),
  from: null,                   // null = now, otherwise the chosen time in ms
};
const boards = new Map();       // node -> board
const newBoard = () => ({ chunks: [], infotexts: [], error: null, busy: null });
const boardOf = (stop) => {
  if (!boards.has(stop.node)) boards.set(stop.node, newBoard());
  return boards.get(stop.node);
};

const watch = (el, viewOf) => new IntersectionObserver((entries) => {
  if (entries.at(-1).isIntersecting) loadMore(viewOf());
}, { root: el, rootMargin: '600px' });
const newRows = () => ({
  // Now on screen, and what the drawing in progress will put there. Rows are reused while nothing in them changes.
  rows: new Map(), nextRows: new Map(),       // departure id -> {sig, el}
  hours: new Map(), nextHours: new Map(),     // hour label -> {el, body}
});
/**
 * A view is a place that lists one stop's departures: `main`, or a stop opened from a trip.
 * arrive: list only what leaves after this time, when a trip brings the user there; null = from S.from or now.
 */
const main = {
  ...newRows(),
  list: $('list'), chips: $('chips'), status: $('status'), arrive: null,
  observer: watch($('list'), () => main),
  draw: () => render(),
  get stop() { return S.stops[S.active]; },
  get board() { return this.stop && boardOf(this.stop); },
};

// ---------- data ----------

class ApiError extends Error {}

async function api(path, notFound) {
  let r;
  try {
    r = await fetch(API + path, { headers: { 'X-Access-Token': S.key }, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new ApiError('No connection');
  }
  if (r.status === 401 || r.status === 403) throw new ApiError('Golemio rejected the API key. Check it in Settings.');
  if (r.status === 404) throw new ApiError(notFound);
  if (r.status === 429) throw new ApiError('Too many requests, retrying shortly');
  if (!r.ok) throw new ApiError(`Golemio is not responding properly (error ${r.status})`);
  return r.json();
}

async function fetchWindow(stop, from, to) {
  const now = Date.now();
  const p = new URLSearchParams({
    'aswIds[]': String(stop.node),   // the whole interchange: metro, trams, buses, trains
    // Relative minutes rather than timeFrom, which only reaches 2 days ahead.
    minutesBefore: String(Math.ceil((now - from) / MIN)),
    minutesAfter: String(Math.ceil((to - now) / MIN)),
    limit: String(LIMIT),
  });
  const body = await api(`/v2/pid/departureboards?${p}`, 'Golemio does not know this stop. It may have been renamed; try adding it again.');
  const names = new Map(body.stops.map((s) => [s.stop_id, s.stop_name]));
  const deps = body.departures.map((d) => normalise(d, names, now)).filter(Boolean);
  // A full response was cut off, so it only covers the time up to its last departure.
  if (body.departures.length >= LIMIT) to = Math.min(to, Math.max(...deps.map((d) => d.t)));
  return { chunk: { from, to, at: now, deps }, infotexts: body.infotexts || [] };
}

const startTime = (v) => (v.arrive > Date.now() ? v.arrive : S.from ?? Date.now() - MIN);
const loadedUntil = (b) => Math.max(...b.chunks.map((c) => c.to));

/** One request at a time per board; `work` returns what to add to it. */
function run(v, work) {
  const b = v.board;
  if (b.busy || !S.key) return b.busy ?? Promise.resolve();
  b.busy = (async () => {
    try {
      const { chunk, infotexts, replaces } = await work();
      b.chunks = b.chunks.filter((c) => c !== replaces && c.to > startTime(v));
      b.chunks.push(chunk);
      if (infotexts) b.infotexts = infotexts;
      b.error = null;
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      b.error = e.message;
    } finally {
      b.busy = null;
      if (v.board === b) v.draw();              // otherwise the user went to another tab or time meanwhile
    }
  })();
  renderStatus(v);
  return b.busy;
}

const isHead = (c) => c.head;
let lastRefresh = 0;
async function refresh(v) {
  lastRefresh = Date.now();
  const { stop, board: b } = v;
  if (!b || !stop.node) return;
  await run(v, async () => {
    const from = startTime(v);
    const r = await fetchWindow(stop, from, from + HEAD);
    r.chunk.head = true;
    return { ...r, replaces: b.chunks.find(isHead) };
  });
  // Later windows change slowly: renew at most one of them per round.
  const old = b.chunks.find((c) => !isHead(c) && Date.now() - c.at > FAR_REFRESH);
  if (old && !b.error && v.board === b) {
    await run(v, async () => ({ chunk: (await fetchWindow(stop, Math.max(old.from, startTime(v)), old.to)).chunk, replaces: old }));
  }
}

function loadMore(v) {
  const { stop, board: b } = v ?? {};
  if (!b || b.busy || b.error || !b.chunks.length || loadedUntil(b) - startTime(v) >= MAX_AHEAD) return;
  run(v, async () => {
    const from = loadedUntil(b) - 3 * MIN;      // overlap, because windows are cut at whole minutes
    return { chunk: (await fetchWindow(stop, from, from + STEP)).chunk };
  });
}

// ---------- drawing ----------

/** h('div.cls', {attr}, ...children): text always goes in as text, never as HTML. */
function h(tag, props, ...children) {
  const [name, ...cls] = tag.split('.');
  const e = document.createElement(name);
  if (cls.length) e.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return e;
}

const badgeClass = (d) =>
  d.kind === 'metro' ? `metro-${d.line.toLowerCase()}` : d.substitute ? 'substitute' : d.night ? 'night' : d.kind;

/** One of three states each: yes, no, and (air conditioning only) not known. */
function features(d) {
  return [
    d.wheelchair ? icon('wheelchair', 'yes', 'Wheelchair accessible') : icon('noWheelchair', 'no', 'Not wheelchair accessible'),
    d.ac === true ? icon('ac', 'yes ac', 'Air-conditioned')
      : d.ac === false ? icon('ac', 'no crossed', 'No air conditioning')
      : h('span.unknown', { title: 'Air conditioning not known', 'aria-label': 'Air conditioning not known' }, icon('ac', 'no'), '?'),
  ];
}

/**
 * Make `wanted` the children of `parent`, touching only what differs: detaching and
 * re-attaching a list of a thousand rows would make the phone lay it all out again.
 */
function sync(parent, wanted) {
  const keep = new Set(wanted);
  for (const n of [...parent.childNodes]) if (!keep.has(n)) n.remove();
  let at = parent.firstChild;
  for (const n of wanted) {
    if (n === at) at = at.nextSibling;
    else parent.insertBefore(n, at);
  }
}

function row(v, d, now, { withPlatform, ownName }) {
  const left = d.t - now;
  const missed = left < (v.stop.walk || 0) * MIN;
  // After a ride the waiting time matters, not the time from now.
  const riding = !!v.arrive && d.trip === v.trip.d.trip && Math.abs(d.t - v.arrive) < HOUR;
  const soon = left < HOUR && !v.arrive;
  const main = !soon ? clock(d.t)
    : d.cancelled ? '–' : d.atStop && left < MIN ? 'at stop' : countdown(left);
  const later = v.arrive ? (d.cancelled || riding ? '' : `${countdown(d.t - v.arrive)} wait`)
    : left >= HOUR && left < 3 * HOUR ? `in ${countdown(left)}` : '';
  const sig = JSON.stringify([d, main, later, missed, riding, withPlatform, ownName]);
  let r = v.rows.get(d.id);
  if (r?.sig !== sig) r = { sig, el: drawRow(v, d, { main, later, missed, soon, riding, withPlatform, ownName }) };
  v.nextRows.set(d.id, r);
  return r.el;
}

function drawRow(v, d, { main, later, missed, soon, riding, withPlatform, ownName }) {
  const st = status(d);
  const moved = d.live && clock(d.t) !== clock(d.sched);
  const track = d.kind === 'train' && d.platform ? `Track ${d.platform}` : '';
  const where = [
    riding && 'the one you are on',
    track || (withPlatform && d.platform && `Platform ${d.platform}`),
    withPlatform && d.stop !== ownName && d.stop,
  ].filter(Boolean).join(', ');
  const was = moved && h('s', null, clock(d.sched));
  return h(`button.row${d.cancelled ? '.cancelled' : ''}${missed ? '.missed' : ''}`, { 'data-id': d.id, onclick: () => openTrip(d, v) },
    h(`span.badge.${badgeClass(d)}`, null, icon(d.kind, '', KIND_NAME[d.kind]), d.line),
    h('div.what', null,
      h('div.to', null, d.to),
      h('div.sub', null, h(`span.status.${st.tone}`, null, st.text), ...features(d), where && h('span.where', null, where))),
    // Within the hour the countdown matters most, later on the clock time does.
    soon
      ? h('div.time', null, h('div.main', null, main), h('div.clock', null, was, clock(d.t)))
      : h('div.time', null, h('div.main.clock', null, main), (was || later) && h('div.later', null, was, later)));
}

const sectionLabel = (g) =>
  g.kinds[0] === 'train' ? 'Trains'
    : g.kinds[0] === 'metro' ? `Metro ${[...new Set(g.deps.map((d) => d.line))].join('/')}, platform ${g.platform || '?'}`
    : g.platform ? `Platform ${g.platform}` : 'Platform not given';

function visibleDepartures(v, now) {
  // The minute of arrival counts in full: the prediction is not good to the second.
  const from = v.arrive > now ? Math.floor(v.arrive / MIN) * MIN : S.from;
  return mergeChunks(v.board.chunks).filter((d) => (from ? d.t >= from : d.t >= now - 30_000 || (d.atStop && d.t >= now - 2 * MIN)));
}

function render() {
  renderTabs();
  renderStatus(main);
  const { stop, list } = main;
  $('title').textContent = stop?.name ?? 'Odjezdy';
  $('when').hidden = !stop || !S.key;
  $('when-text').textContent = S.from ? hourLabel(S.from, Date.now()).replace(/\d\d:00$/, clock(S.from)) : 'Pick a time';
  $('now').hidden = !S.from;
  fillPicker();
  if (S.key && stop) return drawBoard(main);
  main.observer.disconnect();
  main.chips.replaceChildren();
  list.replaceChildren(welcome());
}

function drawBoard(v) {
  const { stop, board: b, list } = v;
  const now = Date.now();
  const deps = visibleDepartures(v, now);
  const groups = groupByPlatform(deps, stop.name);
  const view = stop.view ?? 'platforms';
  renderChips(v, groups, view);

  const keep = anchor(list);
  v.observer.disconnect();
  v.nextRows = new Map();
  v.nextHours = new Map();
  const out = infoBanner(b);
  if (!b.chunks.length) {
    out.push(b.error ? h('p.empty', null, b.error) : h('p.empty', null, 'Loading…'));
  } else if (view === 'platforms') {
    drawOverview(v, out, groups, now);
  } else {
    drawTimeline(v, out, view === 'time' ? deps : deps.filter((d) => groupKey(d) === view.key), now, view);
  }
  sync(list, out);
  v.rows = v.nextRows;
  v.hours = v.nextHours;
  restore(list, keep);
  const end = list.querySelector('.sentinel');
  if (end) v.observer.observe(end);
}

function drawOverview(v, out, groups, now) {
  const { stop } = v;
  if (!groups.length) out.push(h('p.empty', null, `No departures until ${clock(loadedUntil(v.board))}. “By time” shows what comes later.`));
  let lastStop = stop.name;
  for (const g of groups) {
    if (g.stop !== lastStop) out.push(h('h2.other-stop', null, (lastStop = g.stop)));
    const open = () => setView(v, { key: g.key, label: sectionLabel(g), kind: g.kinds[0] });
    out.push(h('section', null,
      h('button.head', { onclick: open },
        h('span.kinds', null, g.kinds.map((k) => icon(k, '', KIND_NAME[k]))),
        h('span.head-text', null, h('b', null, sectionLabel(g)), h('small', null, `→ ${g.towards.join(', ')}`)),
        h('span.all', null, 'All ›')),
      g.deps.slice(0, PREVIEW).map((d) => row(v, d, now, { ownName: stop.name }))));
  }
}

function drawTimeline(v, out, deps, now, view) {
  const byHour = new Map();
  for (const d of deps) {
    const label = hourLabel(d.t, now);
    if (!byHour.has(label)) byHour.set(label, []);
    byHour.get(label).push(row(v, d, now, { withPlatform: view === 'time', ownName: v.stop.name }));
  }
  for (const [label, its] of byHour) {
    let s = v.hours.get(label);
    if (!s) {
      const body = h('div');
      s = { body, el: h('section', null, h('div.hour', null, label), body) };
    }
    v.nextHours.set(label, s);
    sync(s.body, its);
    out.push(s.el);
  }
  const b = v.board;
  const until = loadedUntil(b);
  const done = until - startTime(v) >= MAX_AHEAD;
  out.push(h(`p.empty${done ? '' : '.sentinel'}`, null,
    done ? 'End of the 48-hour window' : b.error ? b.error : `Loading departures after ${clock(until)}…`));
}

function infoBanner(b) {
  const texts = [...new Set(b.infotexts.map((i) => i.text_en || i.text).filter(Boolean))];
  return texts.map((t) => h('details.info', { open: openInfos.has(t), ontoggle: (e) => openInfos[e.target.open ? 'add' : 'delete'](t) },
    h('summary', null, t)));
}
const openInfos = new Set();

/** Rows above the one being read disappear as vehicles leave; keep that row where it is. */
function anchor(list) {
  if (list.scrollTop < 5) return null;
  const top = list.getBoundingClientRect().top;
  for (const r of list.querySelectorAll('.row')) {
    const y = r.getBoundingClientRect().top - top;
    if (y >= 0) return { id: r.dataset.id, y };
  }
  return null;
}
function restore(list, a) {
  if (!a) return;
  const r = list.querySelector(`[data-id="${CSS.escape(a.id)}"]`);
  if (r) list.scrollTop += r.getBoundingClientRect().top - list.getBoundingClientRect().top - a.y;
}

function renderChips(v, groups, view) {
  const { stop, chips: bar } = v;
  const chip = (label, on, onclick, kind) =>
    h(`button.chip${on ? '.on' : ''}`, { onclick, 'aria-pressed': String(on) }, kind && icon(kind), label);
  const short = (g) => (g.kinds[0] === 'train' ? 'Trains' : g.platform || '?') + (g.stop === stop.name ? '' : ` ${g.stop}`);
  const chips = [
    chip('Platforms', view === 'platforms', () => setView(v, 'platforms')),
    chip('By time', view === 'time', () => setView(v, 'time')),
    ...groups.map((g) => chip(short(g), view.key === g.key, () => setView(v, { key: g.key, label: sectionLabel(g), kind: g.kinds[0] }), g.kinds[0])),
  ];
  // A chosen platform stays selectable even while nothing departs from it, e.g. metro at night.
  if (view.key && !groups.some((g) => g.key === view.key)) chips.push(chip(view.label, true, () => {}, view.kind));
  const x = bar.scrollLeft;
  bar.replaceChildren(...chips);
  bar.scrollLeft = x;
}

function setView(v, view) {
  v.stop.view = view;
  save();
  v.list.scrollTop = 0;
  v.draw();
  v.chips.querySelector('.chip.on')?.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function renderTabs() {
  $('tabs').replaceChildren(...S.stops.map((s, i) =>
    h(`button.tab${i === S.active ? '.on' : ''}`, { onclick: () => activate(i), 'aria-pressed': String(i === S.active) }, s.name)));
}

function renderStatus(v) {
  if (v !== main && v !== top()) return;        // the stop is further down in the sheet
  const { board: b, status: el } = v;
  if (!b || !S.key) return el.replaceChildren();
  const head = b.chunks.find(isHead);
  const age = head ? Math.round((Date.now() - head.at) / 1000) : 0;
  const stale = !!b.error || age > 90;
  const text = !head ? (b.error ? 'Tap to retry' : 'Loading…')
    : stale ? `${b.error || 'Not updated recently'}. Data from ${clock(head.at)}, tap to retry`
    : age < 3 ? 'Updated just now' : `Updated ${age} s ago`;
  el.className = `fresh${stale ? ' stale' : ''}`;
  el.replaceChildren(h(`span.dot${b.busy ? '.busy' : ''}`), text);
}

function welcome() {
  if (!S.key) {
    return h('div.welcome', null,
      h('h2', null, 'One-time setup'),
      h('ol', null,
        h('li', null, 'Get a free key at ', h('a', { href: 'https://api.golemio.cz/api-keys', target: '_blank', rel: 'noopener' }, 'api.golemio.cz/api-keys'), '.'),
        h('li', null, 'Paste it in Settings.'),
        h('li', null, 'Add your stops.')),
      h('button.big', { onclick: openSettings }, 'Open Settings'));
  }
  return h('div.welcome', null,
    h('h2', null, 'No stops yet'),
    h('p', null, 'Each stop you add becomes a tab at the bottom.'),
    h('button.big', { onclick: openSearch }, 'Add a stop'));
}

// ---------- actions ----------

function activate(i) {
  S.active = Math.max(0, Math.min(i, S.stops.length - 1));
  save();
  main.list.scrollTop = 0;
  render();
  document.querySelector('.tab.on')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  refresh(main);
}

function jumpTo(ms) {
  S.from = ms;
  boards.clear();
  main.list.scrollTop = 0;
  render();
  refresh(main);
}

function fillPicker() {
  const input = $('when-input');
  if (document.activeElement === input) return;
  const now = Date.now();
  input.min = toLocalInput(now);
  input.max = toLocalInput(now + 47 * HOUR);
  input.value = toLocalInput(S.from ?? now);
}
let pickTimer;
$('when-input').addEventListener('change', (e) => {
  clearTimeout(pickTimer);        // the iPhone wheel fires while it is still turning
  pickTimer = setTimeout(() => {
    if (!e.target.value) return jumpTo(null);
    const ms = fromLocalInput(e.target.value);
    const now = Date.now();
    jumpTo(ms <= now + MIN ? null : Math.min(ms, now + 47 * HOUR));
  }, 400);
});
$('now').addEventListener('click', () => jumpTo(null));
main.status.addEventListener('click', () => refresh(main));

// ---------- the sheet: a trip, a stop on it, a trip from there, ... ----------

const sheet = [];                 // what was opened, each from the one before; the last is on screen
const top = () => sheet.at(-1);
const sheetBody = $('sheet-body');
const sheetObserver = watch(sheetBody, top);

function push(v) {
  if (top()) top().scroll = sheetBody.scrollTop;
  sheet.push(v);
  sheetBody.scrollTop = 0;
  if (!$('sheet').open) $('sheet').showModal();
  v.draw();
}

function back() {
  if (sheet.length < 2) return $('sheet').close();
  sheet.pop();
  top().draw();
  sheetBody.scrollTop = top().scroll;
  refreshAll();
}
$('back').addEventListener('click', back);
$('sheet').addEventListener('cancel', (e) => { e.preventDefault(); back(); });   // Escape, or Android's back gesture
$('sheet').addEventListener('close', () => {
  sheet.length = 0;
  sheetObserver.disconnect();
  sheetBody.replaceChildren();
  render();
  refreshAll();
});

/** The parts above the list; those that only a stop has are hidden for a trip. */
function drawSheet(v, title, ...line) {
  $('back').hidden = sheet.length < 2;
  $('sheet-head').replaceChildren(...title);
  $('sheet-line').replaceChildren(...line.filter(Boolean));
  $('sheet-bar').hidden = $('sheet-chips').hidden = v.kind !== 'stop';
  sheetBody.className = `scroll of-${v.kind}`;
  sheetObserver.disconnect();
}

const badge = (d) => h(`span.badge.${badgeClass(d)}`, null, icon(d.kind, '', KIND_NAME[d.kind]), d.line);

/** Renew what is on screen, and nothing else. */
function refreshAll() {
  lastRefresh = Date.now();
  const v = top();
  if (!v) return refresh(main);
  if (v.kind === 'trip') return refreshTrip(v);
  refresh(v);
  if (v.trip && arrivalAt(v)) refreshTrip(v.trip);     // the list starts when that vehicle arrives
}

// ---------- one trip ----------

/** `from` is the view in which the user tapped the departure `d`. */
function openTrip(d, from) {
  const t = {
    kind: 'trip', d, from, features: null, info: null, vehicle: null, liveAt: 0, error: null, placed: false, scroll: 0,
    draw: () => drawTrip(t),
  };
  push(t);
  loadTrip(t);
  loadStops().catch(() => {});    // so that a stop opens without delay
}

const refreshTrip = (t) => refresh(t.from).then(() => loadTrip(t));

async function loadTrip(t) {
  const now = Date.now();
  t.d = mergeChunks(t.from.board.chunks).find((x) => x.id === t.d.id) ?? t.d;
  const show = () => { if (top() === t || top()?.trip === t) top().draw(); };
  const id = encodeURIComponent(t.d.trip);
  const timetable = t.features ? null : api(`/v2/public/gtfs/trips/${id}?scopes=stop_times`, 'Golemio has no timetable for this trip')
    .then((r) => { t.features ??= r.stop_times.features; t.error = null; })
    .catch((e) => { if (!(e instanceof ApiError)) throw e; t.error = e.message; })
    .then(show);
  // Without a delay there is no vehicle to ask about.
  const live = t.d.live || t.vehicle ? (async () => {
    t.vehicle ??= await findVehicle(t.d, now);
    if (!t.vehicle) return;
    const r = await api(`/v2/public/vehiclepositions/${encodeURIComponent(t.vehicle)};gtfsTripId=${id}?scopes=info&scopes=stop_times`, 'not tracked');
    if (r.gtfs_trip_id !== t.d.trip) return;
    [t.features, t.info, t.liveAt] = [r.stop_times.features, r, Date.now()];
  })().catch((e) => { if (!(e instanceof ApiError)) throw e; }).then(show) : null;   // the last known data stays, with its time
  await Promise.all([timetable, live]);
}

/** The list of departures does not say which vehicle runs a trip, but this one does. */
async function findVehicle(d, now) {
  const m = (d.t - now) / MIN;
  const p = new URLSearchParams({
    'stopIds[]': JSON.stringify({ 0: [d.stopId] }),
    minutesBefore: String(Math.max(-359, Math.min(30, Math.ceil(3 - m)))),
    minutesAfter: String(Math.max(1, Math.min(360, Math.ceil(m + 3)))),
    limit: '30',
  });
  const r = await api(`/v3/public/departureboards?${p}`, 'not tracked');
  return r.stop_groups.flatMap((g) => g.departures).find((x) => x.trip.id === d.trip && x.vehicle.id)?.vehicle.id ?? null;
}

const stopsOf = ({ features, d, info }) => (features ? tripStops(features, d, d.cancelled ? null : info) : []);

function drawTrip(t) {
  const { d, info, liveAt, error } = t;
  const st = status(d);
  const stops = stopsOf(t);
  const expected = stops.some((s) => s.expArr || s.expDep);
  drawSheet(t, [badge(d), h('h2', null, d.to)],
    d.live || d.cancelled ? h(`span.status.${st.tone}`, null, `${st.text} `) : '',
    d.cancelled ? '' : info && expected ? `${Date.now() - liveAt > 90_000 ? 'Last live data from' : 'Live, as of'} ${clock(liveAt)}`
      : expected ? 'Position not available. Expected times use the current delay.'
      : 'Not tracked yet, so only the timetable is known.');
  if (!expected) sheetBody.classList.add('plain');
  if (!stops.length) return sheetBody.replaceChildren(h('p.empty', null, error ?? 'Loading…'));

  const time = (arr, dep, i) => [
    h('span', null, clock(i ? arr ?? dep : dep ?? arr)),
    i > 0 && i < stops.length - 1 && arr && dep && clock(arr) !== clock(dep) && h('small', null, `dep ${clock(dep)}`)];
  const out = [h('div.trip-row.trip-cols', null, h('span'), h('span', null, 'Stop'), h('span', null, 'Timetable'), expected && h('span', null, 'Expected'))];
  stops.forEach((s, i) => {
    const exp = s.expArr ?? s.expDep;
    const late = exp === null ? 0 : s.expArr !== null ? s.expArr - s.arr : s.expDep - s.dep;
    if (i && stops[i - 1].passed && !s.passed && !s.here) {
      out.push(h('div.trip-row.vehicle', null, h('span.rail', null, icon(d.kind)), h('span', null, `Now on the way to ${s.name}`)));
    }
    out.push(h(`button.trip-row${s.passed ? '.passed' : ''}${s.mine ? '.mine' : ''}${s.here ? '.here' : ''}`, { onclick: () => openStop(s, t) },
      h('span.rail', null, s.here ? icon(d.kind) : h('i')),
      h('span.trip-stop', null, s.name, s.mine && h('small', null, 'your stop'), s.here && h('small', null, 'here now')),
      h('span.planned', null, time(s.arr, s.dep, i)),
      expected && h(`span.expected.status.${exp === null ? 'none' : tone(late)}`, null, exp === null ? '–' : time(s.expArr, s.expDep, i))));
  });
  if (stops.some((s) => s.passed)) out.push(h('p.hint', null, 'For stops already passed, “Expected” is when the vehicle was really there.'));
  const y = sheetBody.scrollTop;
  sheetBody.replaceChildren(...out);
  sheetBody.scrollTop = y;
  if (!t.placed) {
    t.placed = true;
    sheetBody.querySelector('.mine')?.scrollIntoView({ block: 'center' });
  }
}

// ---------- departures from a stop of a trip ----------

const arrivalAt = (v) => arrival(stopsOf(v.trip), v.seq, v.trip.d.cancelled);

async function openStop({ seq, name, at }, trip) {
  const v = {
    ...newRows(),
    kind: 'stop', trip, seq, scroll: 0,
    stop: { node: null, name, view: 'platforms' }, board: newBoard(), arrive: null, onArrival: true,
    list: sheetBody, chips: $('sheet-chips'), status: $('sheet-status'), observer: sheetObserver,
    draw: () => { if (top() === v) drawStop(v); },
  };
  push(v);
  try {
    v.stop.node = findNode(await loadStops(), name, at);
    if (!v.stop.node) v.board.error = 'Departures from this stop are not available: its name is not in the app’s list of stops.';
  } catch {
    v.board.error = 'The list of stops could not be loaded. Go back and try again.';
  }
  v.draw();
  refresh(v);
}

function drawStop(v) {
  const { d, info, liveAt } = v.trip;
  const a = arrivalAt(v);
  const ahead = !!a && a.at > Date.now();
  v.arrive = ahead && v.onArrival ? a.at : null;
  const old = info && Date.now() - liveAt > 90_000;
  drawSheet(v, [h('h2', null, v.stop.name)],
    ahead && badge(d),
    ahead && h('span', null, 'gets you here at ', h('b', null, clock(a.at)),
      !a.expected ? ' by timetable' : old ? `, as expected at ${clock(liveAt)}` : ', expected'));
  const pick = (label, on) => h(`button.chip${v.onArrival === on ? '.on' : ''}`, {
    'aria-pressed': String(v.onArrival === on),
    onclick: () => { v.onArrival = on; v.board = newBoard(); sheetBody.scrollTop = 0; v.draw(); refresh(v); },
  }, label);
  const saved = S.stops.some((s) => s.node === v.stop.node && s.name === v.stop.name);
  $('sheet-pick').replaceChildren(...ahead
    ? [pick('After you arrive', true), pick(S.from ? `From ${clock(S.from)}` : 'From now', false)] : []);
  $('sheet-add').hidden = $('sheet-status').hidden = !v.stop.node;
  $('sheet-add').disabled = saved;
  $('sheet-add').textContent = saved ? 'In my stops' : 'Add to my stops';
  renderStatus(v);
  drawBoard(v);
}
$('sheet-status').addEventListener('click', () => refreshAll());
$('sheet-add').addEventListener('click', () => {
  keepStop(top().stop.node, top().stop.name);
  save();
  render();
  top().draw();
});

// ---------- adding a stop ----------

let allStops = null;              // stops.json
async function loadStops() {
  return (allStops ??= await (await fetch('stops.json')).json());
}

async function openSearch() {
  $('q').value = '';
  $('results').replaceChildren();
  $('search').showModal();
  $('q').focus();
  if (allStops) return;
  try {
    await loadStops();
    showResults();
  } catch {
    $('results').replaceChildren(h('p.empty', null, 'The list of stops could not be loaded. Check the connection and try again.'));
  }
}

const LETTER = { M: 'metro', T: 'tram', O: 'trolleybus', B: 'bus', R: 'train', F: 'ferry', L: 'funicular' };
function showResults() {
  if (!allStops) return;
  const q = $('q').value;
  const hits = searchStops(allStops.stops, q);
  $('results').replaceChildren(...hits.map((s) => {
    const [name, town, node, kinds] = s;
    return h('button.result', { onclick: () => addStop(node, name) },
      h('span.result-name', null, name, town && h('small', null, town)),
      h('span.kinds', null, [...kinds].map((k) => icon(LETTER[k], '', KIND_NAME[LETTER[k]]))));
  }));
  if (!hits.length && q.trim()) $('results').append(h('p.empty', null, 'No stop with that name.'));
}

/** Its place among the tabs; a new one goes to the end. */
function keepStop(node, name) {
  const i = S.stops.findIndex((s) => s.node === node && s.name === name);
  return i >= 0 ? i : S.stops.push({ node, name, walk: 0, view: 'platforms' }) - 1;
}

function addStop(node, name) {
  $('search').close();
  activate(keepStop(node, name));
}

// ---------- settings ----------

function openSettings() {
  drawStops();
  $('key').value = S.key;
  $('settings').showModal();
}

function drawStops() {
  const swap = (i) => {
    [S.stops[i - 1], S.stops[i]] = [S.stops[i], S.stops[i - 1]];
    if (S.active === i) S.active--; else if (S.active === i - 1) S.active++;
    save(); drawStops();
  };
  const remove = (i) => {
    S.stops.splice(i, 1);
    if (S.active > i || S.active === S.stops.length) S.active = Math.max(0, S.active - 1);
    save(); drawStops();
  };
  $('stops').replaceChildren(...S.stops.map((s, i) => h('div.stop', null,
    h('span.stop-name', null, s.name),
    h('label', null, 'Walk ', h('input', {
      type: 'number', inputmode: 'numeric', min: 0, max: 60, value: s.walk || 0, 'aria-label': `Minutes to walk to ${s.name}`,
      onfocus: (e) => e.target.select(),
      oninput: (e) => { s.walk = Math.max(0, Math.min(60, parseInt(e.target.value, 10) || 0)); save(); },
    })),
    h('button.icon', { 'aria-label': `Move ${s.name} up`, disabled: i === 0, onclick: () => swap(i) }, icon('up')),
    h('button.icon.danger', { 'aria-label': `Remove ${s.name}`, onclick: () => remove(i) }, icon('bin')))));
  if (!S.stops.length) $('stops').append(h('p.hint', null, 'None yet.'));
}

$('settings').addEventListener('close', () => {
  const key = $('key').value.trim();
  if (key !== S.key) boards.clear();
  S.key = key;
  save();
  render();
  refresh(main);
});
for (const d of document.querySelectorAll('dialog')) d.querySelector('.close').addEventListener('click', () => d.close());

$('legend').append(...[
  [icon('wheelchair', 'yes'), 'wheelchair accessible'],
  [icon('noWheelchair', 'no'), 'not accessible, or not stated'],
  [icon('ac', 'yes ac'), 'air-conditioned'],
  [icon('ac', 'no crossed'), 'no air conditioning'],
  [h('span.unknown', null, icon('ac', 'no'), '?'), 'not known; Golemio only knows it once a vehicle is assigned'],
  [h('span.status.good', null, 'on time'), 'tracked live, running to the timetable'],
  [h('span.status.none', null, 'timetable'), 'not tracked yet, so the time is only the scheduled one'],
].flatMap(([a, b]) => [h('dt', null, a), h('dd', null, b)]));

// ---------- start ----------

$('when').prepend(icon('clock'));
$('add').append(icon('add'));
$('gear').append(icon('gear'));
$('add').addEventListener('click', openSearch);
$('gear').addEventListener('click', openSettings);
$('q').addEventListener('input', showResults);

const awake = () => document.visibilityState === 'visible';
setInterval(() => {
  if (!awake()) return;
  const v = top() ?? main;
  if (v.status) renderStatus(v);
  if (Date.now() - lastRefresh < REFRESH) return;
  v.draw();                       // countdowns move on even without a connection
  refreshAll();
}, 1000);
document.addEventListener('visibilitychange', () => { if (awake()) lastRefresh = 0; });

activate(S.active);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
