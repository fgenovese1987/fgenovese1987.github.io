// Pure logic, no DOM: everything here is covered by test/lib.test.mjs.

export const MIN = 60_000;
export const HOUR = 60 * MIN;

// GTFS route_type -> kind. RANK is the order in which platforms are listed.
const KIND = { 0: 'tram', 1: 'metro', 2: 'train', 3: 'bus', 4: 'ferry', 7: 'funicular', 11: 'trolleybus' };
export const RANK = ['metro', 'tram', 'trolleybus', 'bus', 'funicular', 'ferry', 'train', 'other'];
export const KIND_NAME = {
  metro: 'Metro', tram: 'Tram', trolleybus: 'Trolleybus', bus: 'Bus',
  funicular: 'Funicular', ferry: 'Ferry', train: 'Train', other: 'Other',
};

/**
 * API departure -> the flat record the app uses; null if it has no departure time.
 *
 * The API joins live vehicle data by trip id alone, not by date, so tomorrow's run of a trip
 * can carry today's delay. No PID trip lasts 12 hours, so live data on a departure
 * further away than that belongs to another day and is dropped.
 */
export function normalise(d, stopNames, now) {
  const sched = Date.parse(d.departure_timestamp?.scheduled);
  if (Number.isNaN(sched)) return null;
  const pred = Date.parse(d.departure_timestamp?.predicted);
  const sameRun = sched - now < 12 * HOUR;
  const cancelled = sameRun && !!d.trip.is_canceled;
  const live = sameRun && !cancelled && !!d.delay?.is_available && !Number.isNaN(pred);
  return {
    id: `${d.trip.id}|${d.stop.id}|${sched}`, // the trip id alone repeats every day
    trip: d.trip.id,
    stopId: d.stop.id,
    t: live ? pred : sched,
    sched,
    live,
    cancelled,
    atStop: live && !!d.trip.is_at_stop,
    line: d.route.short_name || d.trip.short_name || '?',
    kind: KIND[d.route.type] ?? 'other',
    night: !!d.route.is_night,
    substitute: !!d.route.is_substitute_transport,
    to: d.trip.headsign || '',
    platform: d.stop.platform_code || '',
    stop: stopNames.get(d.stop.id) || '',
    wheelchair: !!d.trip.is_wheelchair_accessible,
    ac: sameRun ? d.trip.is_air_conditioned ?? null : null, // null = not known (yet)
  };
}

/**
 * Merge time windows fetched at different moments. The freshest window is authoritative
 * for its whole range: an older window's departure inside that range which the
 * fresher one does not list has left or moved, so it is dropped.
 * The API rounds windows to whole minutes, hence the one-minute margin.
 */
export function mergeChunks(chunks) {
  const byAge = [...chunks].sort((a, b) => b.at - a.at);
  const seen = new Set();
  const out = [];
  byAge.forEach((c, i) => {
    for (const d of c.deps) {
      if (seen.has(d.id)) continue;
      if (byAge.slice(0, i).some((f) => d.t >= f.from + MIN && d.t <= f.to - MIN)) continue;
      seen.add(d.id);
      out.push(d);
    }
  });
  return out.sort((a, b) => a.t - b.t || a.line.localeCompare(b.line, 'cs', { numeric: true }));
}

/**
 * Which section a departure belongs to. Metro and trains never share a section with street stops,
 * even if the platform codes coincide. All trains of a station form one section,
 * because the track is often announced only shortly before departure.
 */
export function groupKey(d) {
  if (d.kind === 'train') return `train|${d.stop}|`;
  return `${d.kind === 'metro' ? 'metro' : 'street'}|${d.stop}|${d.platform}`;
}

/** Sections ordered: the stop the user picked first, then by vehicle type, then by platform code. */
export function groupByPlatform(deps, ownName) {
  const groups = new Map();
  for (const d of deps) {
    const key = groupKey(d);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, stop: d.stop, platform: d.kind === 'train' ? '' : d.platform, deps: [], kinds: [] }));
    g.deps.push(d);
    if (!g.kinds.includes(d.kind)) g.kinds.push(d.kind);
  }
  const list = [...groups.values()];
  for (const g of list) {
    g.kinds.sort((a, b) => RANK.indexOf(a) - RANK.indexOf(b));
    g.towards = topHeadsigns(g.deps);
  }
  const other = (g) => (g.stop === ownName ? 0 : 1);
  return list.sort((a, b) =>
    other(a) - other(b) ||
    a.stop.localeCompare(b.stop, 'cs') ||
    RANK.indexOf(a.kinds[0]) - RANK.indexOf(b.kinds[0]) ||
    a.platform.localeCompare(b.platform, 'cs', { numeric: true }));
}

function topHeadsigns(deps, n = 2) {
  const count = new Map();
  for (const d of deps) count.set(d.to, (count.get(d.to) || 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, n).map(([h]) => h);
}

/** {text, tone} describing how the vehicle runs against the timetable. */
export function status(d) {
  if (d.cancelled) return { text: 'cancelled', tone: 'bad' };
  if (!d.live) return { text: 'timetable', tone: 'none' };
  const m = Math.trunc((d.t - d.sched) / MIN);
  const text = m > 0 ? `+${m} min` : m < 0 ? `${-m} min early` : 'on time';
  return { text, tone: tone(d.t - d.sched) };
}

export function tone(delay) {
  const m = Math.trunc(delay / MIN);
  return m >= 5 ? 'bad' : m > 0 ? 'late' : m < 0 ? 'early' : 'good';
}

/** Time left, rounded down so that it never promises more time than there is. */
export function countdown(ms) {
  const m = Math.floor(ms / MIN);
  if (m < 1) return '<1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

// ---- one trip, stop by stop ----

const DAY_S = 86_400;
const seconds = (hms) => hms.split(':').reduce((sum, x) => sum * 60 + Number(x), 0);
/** Signed distance between two times of day, the short way round midnight. */
const around = (s) => ((s % DAY_S) + 1.5 * DAY_S) % DAY_S - DAY_S / 2;

/**
 * The whole trip as [{seq, name, arr, dep, expArr, expDep, passed, here, mine, at}], times in ms, at = [lon, lat].
 *
 * features: stop_times from Golemio, whose times are bare "HH:MM:SS". They get their date from
 *   the departure `d` the user tapped, which is one of these stops.
 * info: the vehicle's state, or null when no vehicle data was found. Then, if `d` is live, its
 *   delay is applied from the user's stop onwards, which is what the list of departures shows.
 */
export function tripStops(features, d, info) {
  const known = info && info.delay !== null && info.delay !== undefined;
  const list = features.map((f) => ({ ...f.properties, at: f.geometry?.coordinates ?? null })).sort((a, b) => a.stop_sequence - b.stop_sequence);
  let prev = null;
  const unwrap = (hms) => (prev = prev === null ? seconds(hms) : prev + around(seconds(hms) - prev));
  const rel = list.map((p) => [unwrap(p.arrival_time), unwrap(p.departure_time)]);

  // Same name and nearest time: a line may call at the same stop twice.
  const mineAt = seconds(clockS(d.sched));
  const miss = (i) => Math.abs(around(rel[i][1] - mineAt)) + (list[i].stop_name === d.stop ? 0 : DAY_S);
  let mine = 0;
  for (let i = 1; i < list.length; i++) if (miss(i) < miss(mine)) mine = i;
  if (!list.length) return [];
  const base = d.sched - rel[mine][1] * 1000;

  const last = known ? info.last_stop_sequence : null;
  const atStop = known && info.state_position === 'at_stop';
  return list.map((p, i) => {
    const [arr, dep] = rel[i].map((r) => base + r * 1000);
    const real = (hms, sched) => (known && hms ? sched + around(seconds(hms) - seconds(clockS(sched))) * 1000 : null);
    let expArr = real(p.realtime_arrival_time, arr);
    let expDep = real(p.realtime_departure_time, dep);
    if (!known && d.live && i >= mine) [expArr, expDep] = [arr + d.t - d.sched, dep + d.t - d.sched];
    const moving = last !== null && last !== undefined && !/^(before|cancel)/.test(info.state_position || '');
    const here = moving && atStop && p.stop_sequence === last;
    return {
      seq: p.stop_sequence, name: p.stop_name, at: p.at,
      arr, dep, expArr, expDep, here, passed: moving && p.stop_sequence <= last && !here, mine: i === mine,
    };
  });
}

/**
 * When the vehicle brings you to stop `seq` of a trip: {at, expected}, or null if it does not:
 * the trip is cancelled, the stop is not after yours, or the vehicle has already been there.
 */
export function arrival(stops, seq, cancelled) {
  const mine = stops.findIndex((s) => s.mine);
  const i = stops.findIndex((s) => s.seq === seq);
  if (cancelled || i <= mine || stops[i].passed || stops[i].here) return null;
  const s = stops[i];
  const exp = s.expArr ?? s.expDep;
  return { at: exp ?? s.arr, expected: exp !== null };
}

/**
 * The number under which departures of a trip's stop are listed; null if that is not certain.
 * data = stops.json: names in `near` are settled by position, all others belong to one stop only.
 */
export function findNode({ stops, near = [] }, name, at) {
  const same = near.filter((s) => s[0] === name);
  if (same.length) {
    if (!at) return null;
    const metres = ([, , lat, lon]) => Math.hypot((lat - at[1]) * 111_200, (lon - at[0]) * 71_500);   // at 50° north
    const best = same.reduce((a, b) => (metres(b) < metres(a) ? b : a));
    return metres(best) < 1500 ? best[1] : null;
  }
  const nodes = new Set(stops.filter((s) => s[0] === name).map((s) => s[2]));
  return nodes.size === 1 ? [...nodes][0] : null;
}

// ---- Prague time, whatever time zone the phone is in ----

const TZ = 'Europe/Prague';
const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hms = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const wday = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });

export const clock = (ms) => hm.format(ms);
const clockS = (ms) => hms.format(ms);
export const day = (ms) => ymd.format(ms);
/** Value for <input type="datetime-local">. */
export const toLocalInput = (ms) => `${day(ms)}T${clock(ms)}`;

/** Inverse of toLocalInput: reads "YYYY-MM-DDTHH:MM" as Prague wall-clock time. */
export function fromLocalInput(s) {
  const asUtc = Date.parse(`${s.slice(0, 16)}Z`);
  let ms = asUtc;
  // The offset depends on the instant itself, so a second pass is needed around DST changes.
  for (let i = 0; i < 2; i++) ms = asUtc - (Date.parse(`${toLocalInput(ms)}Z`) - Math.floor(ms / MIN) * MIN);
  return ms;
}

export function hourLabel(ms, now) {
  const h = `${clock(ms).slice(0, 2)}:00`;
  if (day(ms) === day(now)) return h;
  return `${day(ms) === day(now + 24 * HOUR) ? 'Tomorrow' : wday.format(ms)} ${h}`;
}

// ---- stop search ----

export const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** stops: [name, town, node, kinds]. Every typed word must start a word of the name or the town, or the query must start the name with spaces ignored. */
export function searchStops(stops, query, limit = 40) {
  const q = fold(query);
  if (!q) return [];
  const words = q.split(' ');
  const joined = words.join('');    // "ip pavlova" must find "I. P. Pavlova"
  const hits = [];
  for (const s of stops) {
    const name = (s.f ??= fold(s[0]));
    const all = ` ${name} ${(s.ft ??= fold(s[1]))}`;
    const run = name.replaceAll(' ', '').startsWith(joined);
    if (!run && !words.every((w) => all.includes(` ${w}`))) continue;
    // exact name, then name prefix, then the rest; Prague and rail-served stops first within each
    const score = (name === q ? 0 : run ? 10 : 20) + (s[1] ? 5 : 0) - (/[MR]/.test(s[3]) ? 3 : 0) - (s[3].includes('T') ? 1 : 0);
    hits.push([score, s]);
  }
  return hits.sort((a, b) => a[0] - b[0] || a[1][0].localeCompare(b[1][0], 'cs')).slice(0, limit).map((h) => h[1]);
}
