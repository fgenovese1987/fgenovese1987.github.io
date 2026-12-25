import {
  MIN, HOUR, KIND_NAME, normalise, mergeChunks, groupKey, groupByPlatform, status, tone, countdown, tripStops,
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
const list = $('list');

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
const boards = new Map();       // node -> {chunks, infotexts, error, busy}

const current = () => S.stops[S.active];
const boardOf = (stop) => {
  if (!boards.has(stop.node)) boards.set(stop.node, { chunks: [], infotexts: [], error: null, busy: null });
  return boards.get(stop.node);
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

const startTime = () => S.from ?? Date.now() - MIN;
const loadedUntil = (b) => Math.max(...b.chunks.map((c) => c.to));

/** One request at a time per stop; `work` receives the board and adds to it. */
function run(stop, work) {
  const b = boardOf(stop);
  if (b.busy || !S.key) return b.busy ?? Promise.resolve();
  const from = S.from;
  b.busy = (async () => {
    try {
      const { chunk, infotexts, replaces } = await work(b);
      if (from !== S.from) return;              // the user jumped to another time meanwhile
      b.chunks = b.chunks.filter((c) => c !== replaces && c.to > startTime());
      b.chunks.push(chunk);
      if (infotexts) b.infotexts = infotexts;
      b.error = null;
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      b.error = e.message;
    } finally {
      b.busy = null;
      if (stop === current()) render();
    }
  })();
  renderStatus();
  return b.busy;
}

const isHead = (c) => c.head;
let lastRefresh = 0;
async function refresh(stop = current()) {
  if (!stop) return;
  lastRefresh = Date.now();
  await run(stop, async (b) => {
    const from = startTime();
    const r = await fetchWindow(stop, from, from + HEAD);
    r.chunk.head = true;
    return { ...r, replaces: b.chunks.find(isHead) };
  });
  // Later windows change slowly: renew at most one of them per round.
  const old = boardOf(stop).chunks.find((c) => !isHead(c) && Date.now() - c.at > FAR_REFRESH);
  if (old && !boardOf(stop).error) {
    await run(stop, async () => ({ chunk: (await fetchWindow(stop, Math.max(old.from, startTime()), old.to)).chunk, replaces: old }));
  }
}

function loadMore() {
  const stop = current();
  const b = stop && boardOf(stop);
  if (!b || b.busy || b.error || !b.chunks.length || loadedUntil(b) - startTime() >= MAX_AHEAD) return;
  run(stop, async () => {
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

// What is on screen, and what the drawing in progress will put there. Rows are reused while nothing in them changes.
let rows = new Map();             // departure id -> {sig, el}
let nextRows = new Map();
let hours = new Map();            // hour label -> {el, body}
let nextHours = new Map();
function row(d, now, { withPlatform, ownName }) {
  const left = d.t - now;
  const missed = left < (current().walk || 0) * MIN;
  const main = left >= HOUR ? clock(d.t)
    : d.cancelled ? '–' : d.atStop && left < MIN ? 'at stop' : countdown(left);
  const later = left >= HOUR && left < 3 * HOUR ? `in ${countdown(left)}` : '';
  const sig = JSON.stringify([d, main, later, missed, withPlatform, ownName]);
  let r = rows.get(d.id);
  if (r?.sig !== sig) r = { sig, el: drawRow(d, { main, later, missed, soon: left < HOUR, withPlatform, ownName }) };
  nextRows.set(d.id, r);
  return r.el;
}

function drawRow(d, { main, later, missed, soon, withPlatform, ownName }) {
  const st = status(d);
  const moved = d.live && clock(d.t) !== clock(d.sched);
  const track = d.kind === 'train' && d.platform ? `Track ${d.platform}` : '';
  const where = withPlatform
    ? [track || (d.platform && `Platform ${d.platform}`), d.stop !== ownName && d.stop].filter(Boolean).join(', ')
    : track;
  const was = moved && h('s', null, clock(d.sched));
  return h(`button.row${d.cancelled ? '.cancelled' : ''}${missed ? '.missed' : ''}`, { 'data-id': d.id, onclick: () => openTrip(d) },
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

function visibleDepartures(b, now) {
  return mergeChunks(b.chunks).filter((d) => (S.from ? d.t >= S.from : d.t >= now - 30_000 || (d.atStop && d.t >= now - 2 * MIN)));
}

const observer = new IntersectionObserver((entries) => {
  if (entries.at(-1).isIntersecting) loadMore();
}, { root: list, rootMargin: '600px' });

function render() {
  renderTabs();
  renderStatus();
  const stop = current();
  $('title').textContent = stop?.name ?? 'Odjezdy';
  $('when').hidden = !stop || !S.key;
  $('when-text').textContent = S.from ? hourLabel(S.from, Date.now()).replace(/\d\d:00$/, clock(S.from)) : 'Pick a time';
  $('now').hidden = !S.from;
  fillPicker();
  observer.disconnect();

  if (!S.key || !stop) {
    $('chips').replaceChildren();
    list.replaceChildren(welcome());
    return;
  }

  const now = Date.now();
  const b = boardOf(stop);
  const deps = visibleDepartures(b, now);
  const groups = groupByPlatform(deps, stop.name);
  const view = stop.view ?? 'platforms';
  renderChips(stop, groups, view);

  const keep = anchor();
  nextRows = new Map();
  nextHours = new Map();
  const out = infoBanner(b);
  if (!b.chunks.length) {
    out.push(b.error ? h('p.empty', null, b.error) : h('p.empty', null, 'Loading…'));
  } else if (view === 'platforms') {
    drawOverview(out, stop, groups, now, b);
  } else {
    drawTimeline(out, stop, view === 'time' ? deps : deps.filter((d) => groupKey(d) === view.key), now, b, view);
  }
  sync(list, out);
  rows = nextRows;
  hours = nextHours;
  restore(keep);
  const end = list.querySelector('.sentinel');
  if (end) observer.observe(end);
}

function drawOverview(out, stop, groups, now, b) {
  if (!groups.length) out.push(h('p.empty', null, `No departures until ${clock(loadedUntil(b))}. “By time” shows what comes later.`));
  let lastStop = stop.name;
  for (const g of groups) {
    if (g.stop !== lastStop) out.push(h('h2.other-stop', null, (lastStop = g.stop)));
    const open = () => setView({ key: g.key, label: sectionLabel(g), kind: g.kinds[0] });
    out.push(h('section', null,
      h('button.head', { onclick: open },
        h('span.kinds', null, g.kinds.map((k) => icon(k, '', KIND_NAME[k]))),
        h('span.head-text', null, h('b', null, sectionLabel(g)), h('small', null, `→ ${g.towards.join(', ')}`)),
        h('span.all', null, 'All ›')),
      g.deps.slice(0, PREVIEW).map((d) => row(d, now, { ownName: stop.name }))));
  }
}

function drawTimeline(out, stop, deps, now, b, view) {
  const byHour = new Map();
  for (const d of deps) {
    const label = hourLabel(d.t, now);
    if (!byHour.has(label)) byHour.set(label, []);
    byHour.get(label).push(row(d, now, { withPlatform: view === 'time', ownName: stop.name }));
  }
  for (const [label, its] of byHour) {
    let s = hours.get(label);
    if (!s) {
      const body = h('div');
      s = { body, el: h('section', null, h('div.hour', null, label), body) };
    }
    nextHours.set(label, s);
    sync(s.body, its);
    out.push(s.el);
  }
  const until = loadedUntil(b);
  const done = until - startTime() >= MAX_AHEAD;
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
function anchor() {
  if (list.scrollTop < 5) return null;
  const top = list.getBoundingClientRect().top;
  for (const r of list.querySelectorAll('.row')) {
    const y = r.getBoundingClientRect().top - top;
    if (y >= 0) return { id: r.dataset.id, y };
  }
  return null;
}
function restore(a) {
  if (!a) return;
  const r = list.querySelector(`[data-id="${CSS.escape(a.id)}"]`);
  if (r) list.scrollTop += r.getBoundingClientRect().top - list.getBoundingClientRect().top - a.y;
}

function renderChips(stop, groups, view) {
  const chip = (label, on, onclick, kind) =>
    h(`button.chip${on ? '.on' : ''}`, { onclick, 'aria-pressed': String(on) }, kind && icon(kind), label);
  const short = (g) => (g.kinds[0] === 'train' ? 'Trains' : g.platform || '?') + (g.stop === stop.name ? '' : ` ${g.stop}`);
  const chips = [
    chip('Platforms', view === 'platforms', () => setView('platforms')),
    chip('By time', view === 'time', () => setView('time')),
    ...groups.map((g) => chip(short(g), view.key === g.key, () => setView({ key: g.key, label: sectionLabel(g), kind: g.kinds[0] }), g.kinds[0])),
  ];
  // A chosen platform stays selectable even while nothing departs from it, e.g. metro at night.
  if (view.key && !groups.some((g) => g.key === view.key)) chips.push(chip(view.label, true, () => {}, view.kind));
  const bar = $('chips');
  const x = bar.scrollLeft;
  bar.replaceChildren(...chips);
  bar.scrollLeft = x;
}

function setView(view) {
  current().view = view;
  save();
  list.scrollTop = 0;
  render();
  document.querySelector('.chip.on')?.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function renderTabs() {
  $('tabs').replaceChildren(...S.stops.map((s, i) =>
    h(`button.tab${i === S.active ? '.on' : ''}`, { onclick: () => activate(i), 'aria-pressed': String(i === S.active) }, s.name)));
}

function renderStatus() {
  const stop = current();
  const el = $('status');
  if (!stop || !S.key) return el.replaceChildren();
  const b = boardOf(stop);
  const head = b.chunks.find(isHead);
  const age = head ? Math.round((Date.now() - head.at) / 1000) : 0;
  const stale = !!b.error || age > 90;
  const text = !head ? (b.error ? 'Tap to retry' : 'Loading…')
    : stale ? `${b.error || 'Not updated recently'}. Data from ${clock(head.at)}, tap to retry`
    : age < 3 ? 'Updated just now' : `Updated ${age} s ago`;
  el.className = stale ? 'stale' : '';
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
  list.scrollTop = 0;
  render();
  document.querySelector('.tab.on')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  refresh();
}

function jumpTo(ms) {
  S.from = ms;
  boards.clear();
  list.scrollTop = 0;
  render();
  refresh();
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
$('status').addEventListener('click', () => refresh());

// ---------- one trip ----------

let T = null;                     // the trip on screen: {d, features, info, vehicle, liveAt, error, placed}

function openTrip(d) {
  T = { d, features: null, info: null, vehicle: null, liveAt: 0, error: null, placed: false };
  drawTrip();
  $('trip').showModal();
  loadTrip();
}

async function loadTrip() {
  const t = T;
  const now = Date.now();
  t.d = boardOf(current()).chunks.length ? visibleDepartures(boardOf(current()), now).find((x) => x.id === t.d.id) ?? t.d : t.d;
  const show = () => { if (t === T) drawTrip(); };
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

function drawTrip() {
  const { d, features, info, liveAt, error } = T;
  const st = status(d);
  $('trip-head').replaceChildren(
    h(`span.badge.${badgeClass(d)}`, null, icon(d.kind, '', KIND_NAME[d.kind]), d.line),
    h('h2', null, d.to));
  const stops = features ? tripStops(features, d, d.cancelled ? null : info) : [];
  const expected = stops.some((s) => s.expArr || s.expDep);
  $('trip-status').replaceChildren(
    d.live || d.cancelled ? h(`span.status.${st.tone}`, null, `${st.text} `) : '',
    d.cancelled ? '' : info && expected ? `${Date.now() - liveAt > 90_000 ? 'Last live data from' : 'Live, as of'} ${clock(liveAt)}`
      : expected ? 'Position not available. Expected times use the current delay.'
      : 'Not tracked yet, so only the timetable is known.');
  const list = $('trip-stops');
  list.className = `scroll${expected ? '' : ' plain'}`;
  if (!stops.length) return list.replaceChildren(h('p.empty', null, error ?? 'Loading…'));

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
    out.push(h(`div.trip-row${s.passed ? '.passed' : ''}${s.mine ? '.mine' : ''}${s.here ? '.here' : ''}`, null,
      h('span.rail', null, s.here ? icon(d.kind) : h('i')),
      h('span.trip-stop', null, s.name, s.mine && h('small', null, 'your stop'), s.here && h('small', null, 'here now')),
      h('span.planned', null, time(s.arr, s.dep, i)),
      expected && h(`span.expected.status.${exp === null ? 'none' : tone(late)}`, null, exp === null ? '–' : time(s.expArr, s.expDep, i))));
  });
  if (stops.some((s) => s.passed)) out.push(h('p.hint', null, 'For stops already passed, “Expected” is when the vehicle was really there.'));
  const y = list.scrollTop;
  list.replaceChildren(...out);
  list.scrollTop = y;
  if (!T.placed && $('trip').open) {
    T.placed = true;
    list.querySelector('.mine')?.scrollIntoView({ block: 'center' });
  }
}
$('trip').addEventListener('close', () => { T = null; });

// ---------- adding a stop ----------

let allStops = null;
async function openSearch() {
  $('q').value = '';
  $('results').replaceChildren();
  $('search').showModal();
  $('q').focus();
  if (allStops) return;
  try {
    allStops = (await (await fetch('stops.json')).json()).stops;
    showResults();
  } catch {
    $('results').replaceChildren(h('p.empty', null, 'The list of stops could not be loaded. Check the connection and try again.'));
  }
}

const LETTER = { M: 'metro', T: 'tram', O: 'trolleybus', B: 'bus', R: 'train', F: 'ferry', L: 'funicular' };
function showResults() {
  if (!allStops) return;
  const q = $('q').value;
  const hits = searchStops(allStops, q);
  $('results').replaceChildren(...hits.map((s) => {
    const [name, town, node, kinds] = s;
    return h('button.result', { onclick: () => addStop(node, name) },
      h('span.result-name', null, name, town && h('small', null, town)),
      h('span.kinds', null, [...kinds].map((k) => icon(LETTER[k], '', KIND_NAME[LETTER[k]]))));
  }));
  if (!hits.length && q.trim()) $('results').append(h('p.empty', null, 'No stop with that name.'));
}

function addStop(node, name) {
  $('search').close();
  let i = S.stops.findIndex((s) => s.node === node && s.name === name);
  if (i < 0) i = S.stops.push({ node, name, walk: 0, view: 'platforms' }) - 1;
  activate(i);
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
  refresh();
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
  renderStatus();
  if (Date.now() - lastRefresh < REFRESH) return;
  render();                       // countdowns move on even without a connection
  refresh().then(() => T && loadTrip());
}, 1000);
document.addEventListener('visibilitychange', () => { if (awake()) lastRefresh = 0; });

activate(S.active);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
