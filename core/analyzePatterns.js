'use strict';
// Finds habits in the history: a value that changes at about the same time on most of the days it changes at
// all around that time. Tried on 90 days of a real house, which is where the rules below come from:
//
// - Days are counted, not changes. A lamp switched ten times one evening is one evening.
// - A habit is found in the first two thirds of the period and tried on the last third, which it was not found
//   in. Searching many devices, states and times always finds some that fit by chance; those do not hold.
// - What follows a hal2 command on the same thing is an echo, whoever the device says it came from. Most
//   changes marked external are.
// - When many things change in the same moment it is a hub that reports, not a person.
// - Where the history says what caused a change (origin), that decides: an assistant, or a flow named as a
//   person's, is somebody asking. Before the first origin was written the house's own doing is mixed in with
//   people's, so what hal2 can command is judged from there on only.

// What is measured rather than done. A person's presence is the exception, see `persons`.
const EXCLUDED_HA_TYPES = new Set([
    'temperature', 'humidity', 'battery', 'binary_sensor', 'presence', 'room', 'water leak',
    'illuminance', 'power', 'pressure', 'depth', 'motion', 'occupancy',
    'sensor', 'co2', 'signal_strength', 'signal strength', 'rssi', 'linkquality', 'energy', 'voltage', 'current', 'timestamp'
]);

const DAY_MIN        = 1440;
const DAY_MS         = 86400000;
const STALE_MS       = 30 * DAY_MS;
const ECHO_MS        = 15000;   // how long after a hal2 command a change on the same thing is its echo
const BURST_MS       = 2000;
const BURST_THINGS   = 5;
const STEP           = 5;       // minutes between the windows that are tried
const NEAR           = 360;     // the part of the day, in minutes, that a window is compared with
const MIN_LIFT       = 2;       // times more often than the rest of the day would give by chance
const MAX_PER_STATE  = 3;
const MAX_STATES     = 12;      // more distinct values than this is a measurement, whatever it is called

function normaliseState(state) {
    if (state === 'on'  || state === 'true')  return true;
    if (state === 'off' || state === 'false') return false;
    return state;
}

// Round a number to a given number of significant figures, so micro-fluctuations
// in continuous numeric series (e.g. lux 287/289/294) collapse to one value (290).
function quantizeNumber(n, sigFigs) {
    if (n === 0) return 0;
    const mag    = Math.floor(Math.log10(Math.abs(n)));
    const factor = Math.pow(10, mag - (sigFigs - 1));
    return Math.round(n / factor) * factor;
}

// Normalise on/off → boolean, then quantize numeric values (numbers or numeric
// strings). Discrete/enum states (e.g. "heat") pass through unchanged.
function quantizeState(state, sigFigs) {
    const norm = normaliseState(state);
    if (typeof norm === 'boolean') return norm;
    const num = (typeof norm === 'number') ? norm
              : (typeof norm === 'string' && norm.trim() !== '' && isFinite(Number(norm))) ? Number(norm)
              : null;
    if (num !== null && isFinite(num)) return quantizeNumber(num, sigFigs);
    return norm;
}

function clock(minutes) {
    const m = ((Math.round(minutes) % DAY_MIN) + DAY_MIN) % DAY_MIN;
    return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

// Minutes since 1970 on the local clock: a habit follows the clock on the wall through a DST change.
function localMinute(ts) {
    const d = new Date(ts);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 60000 + d.getHours() * 60 + d.getMinutes();
}
const DAY_KINDS = {
    all     : () => true,
    weekdays: day => { const w = (day + 4) % 7; return w >= 1 && w <= 5; },   // day 0 was a Thursday
    weekend : day => { const w = (day + 4) % 7; return w === 0 || w === 6; }
};
const round2 = x => Math.round(x * 100) / 100;
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

// Whether an item is worth reading for this at all: what is asked of the database, too.
function isAnalyzed(thingId, itemId, haType, opts) {
    if (itemId === '1') return false;
    if (opts.includeSensors) return true;
    const type = String(haType || '').toLowerCase();
    if (type === 'presence') return !!(opts.persons && opts.persons.has(thingId));
    return !EXCLUDED_HA_TYPES.has(type);
}

// How the changes fall around one window: the days with a change inside it, and the days with one within
// NEAR of its middle. The day is the one the window starts in, so a habit around midnight is one habit.
function around(minutes, start, width, keep) {
    const from = start + width / 2 - NEAR / 2;
    const hit = new Set(), near = new Set(), offsets = [];
    let inside = 0;
    for (const m of minutes) {
        const day = Math.floor((m - from) / DAY_MIN);
        if (!keep(day)) continue;
        const off = m - from - day * DAY_MIN;
        if (off >= NEAR) continue;
        near.add(day);
        const o = off - (NEAR - width) / 2;
        if (o >= 0 && o < width) { inside++; if (!hit.has(day)) offsets.push(o); hit.add(day); }
    }
    return { hit, near, offsets, inside };
}

function habitsOf(minutes, kindName, days, split, opts) {
    const kind = DAY_KINDS[kindName];
    const width = opts.windowMinutes;
    const total = [...days].filter(kind).length;
    const learnDays = [...days].filter(d => kind(d) && d < split).length;
    if (!learnDays) return [];
    const learn = minutes.filter(m => m < split * DAY_MIN && kind(Math.floor(m / DAY_MIN)));
    if (learn.length < opts.minOccurrences) return [];

    const found = [];
    const starts = new Set(learn.map(m => Math.floor((m % DAY_MIN) / STEP) * STEP));
    for (const s of [...starts]) starts.add((s - STEP * Math.floor(width / STEP / 2) + DAY_MIN) % DAY_MIN);
    for (const start of starts) {
        const a = around(learn, start, width, d => kind(d) && d < split);
        if (a.hit.size < opts.minOccurrences) continue;
        const consistency = a.hit.size / a.near.size;
        if (consistency < opts.threshold) continue;
        const elsewhere = Math.max(0, learn.length - a.inside) / (DAY_MIN - width) / learnDays;
        const byChance = 1 - Math.exp(-elsewhere * width);
        if (a.hit.size / learnDays < MIN_LIFT * byChance) continue;
        found.push({ start, score: a.hit.size * consistency });
    }
    found.sort((x, y) => y.score - x.score || x.start - y.start);

    const kept = [];
    for (const f of found) {
        if (kept.length >= MAX_PER_STATE) break;
        const apart = k => { const d = Math.abs(k.start - f.start); return Math.min(d, DAY_MIN - d); };
        if (kept.some(k => apart(k) < NEAR / 2)) continue;
        kept.push(f);
    }
    return kept.map(({ start }) => {
        const all    = around(minutes, start, width, kind);
        const recent = around(minutes, start, width, d => kind(d) && d >= split);
        const offs   = all.offsets.sort((x, y) => x - y);
        const median = percentile(offs, 0.5);
        const recentShare = recent.near.size ? recent.hit.size / recent.near.size : 0;
        return {
            start,
            days           : kindName,
            suggested_time : clock(start + median),
            consistency    : round2(all.hit.size / all.near.size),
            coverage       : round2(all.hit.size / total),
            occurrences    : all.hit.size,
            total_in_period: all.near.size,
            spread_minutes : Math.round(percentile(offs, 0.9) - percentile(offs, 0.1)),
            clockwork      : offs.filter(o => Math.abs(o - median) <= 1).length >= 0.8 * offs.length,
            recent         : { days: recent.near.size, consistency: round2(recentShare) },
            holds          : recent.near.size >= 3 && recentShare >= opts.threshold
        };
    });
}

// The things whose presence is a person's: those tagged person. Where nobody has tagged any, those with a
// presence item and no room, unless tagged device: a sensor sits in a room, and a phone is not its owner.
function personsOf(devices) {
    const present = devices.filter(d => d.items.some(i => String(i.ha_type || '').toLowerCase() === 'presence'));
    const tagged = (d, tag) => [d, ...d.items].some(x => (x.tags || []).some(t => String(t).toLowerCase() === tag));
    const said = present.filter(d => tagged(d, 'person'));
    return new Set((said.length ? said : present.filter(d => !d.room && !tagged(d, 'device'))).map(d => d.id));
}

// Whether a person was behind what hal2 did: the chain began with an assistant's tool, or in a flow whose
// name is among personFlows (lower case), such as the one a voice assistant comes in through.
function askedByPerson(origin, personFlows) {
    const o = origin && (origin.root || origin);
    if (!o) return false;
    return o.kind === 'mcp' || personFlows.has(String(o.flow || '').toLowerCase());
}

// docs: records in time order, { thing_id, item_id, state, ts, source, origin }.
// thingNameMap: id → { name, items }, an item being { item_name, ha_type, commandable }.
// opts.personFlows: the names of the flows that act for a person.
// opts.persons: the ids of the things that are persons, whose presence is a habit and not a sensor's reading.
function analyzePatterns(docs, thingNameMap, options) {
    const o = options || {};
    const opts = {
        windowMinutes   : o.windowMinutes  || 30,
        threshold       : o.threshold      || 0.7,
        minOccurrences  : o.minOccurrences || 5,
        includeInternal : o.includeInternal === true,
        includeSensors  : o.includeSensors === true,
        numericPrecision: Number.isFinite(o.numericPrecision) ? Math.max(1, Math.min(6, o.numericPrecision)) : 2,
        persons         : o.persons,
        personFlows     : new Set((o.personFlows || []).map(f => String(f).trim().toLowerCase()).filter(Boolean)),
        now             : o.now || Date.now()
    };

    // Changes per item, and what caused them.
    const series = new Map();
    const commanded = new Map();
    const covered = new Set();
    const changes = [];
    const firstCaused = docs.find(d => d.origin);
    const causedFrom = firstCaused ? firstCaused.ts : -Infinity;
    const coveredCaused = new Set();    // the days what hal2 can command is judged by
    let excludedInternal = 0, excludedEchoes = 0, excludedUnknown = 0;
    for (const doc of docs) {
        const day = Math.floor(localMinute(doc.ts) / DAY_MIN);
        covered.add(day);
        if (doc.ts >= causedFrom) coveredCaused.add(day);
        const thing = thingNameMap.get(doc.thing_id);
        const item = thing && thing.items.get(doc.item_id);
        if (!item || !isAnalyzed(doc.thing_id, doc.item_id, item.ha_type, opts)) continue;
        if (doc.state === null || doc.state === undefined || doc.state === 'no value') continue;

        const key = doc.thing_id + '::' + doc.item_id;
        let s = series.get(key);
        const state = quantizeState(doc.state, opts.numericPrecision);
        const source = doc.source || 'external';
        if (source === 'hal2') commanded.set(doc.thing_id, doc.ts);
        if (!s) {
            // The first value says how it was, not that it changed.
            series.set(key, { thing, item, id: doc.thing_id, item_id: doc.item_id, state, lastTs: doc.ts, states: new Set([state]) });
            continue;
        }
        s.lastTs = doc.ts;
        if (state === s.state) continue;
        s.state = state;
        s.states.add(state);
        if (!opts.includeInternal && !(source === 'hal2' && askedByPerson(doc.origin, opts.personFlows))) {
            if (source === 'hal2' || source === 'heartbeat') { excludedInternal++; continue; }
            if (doc.ts - (commanded.get(doc.thing_id) || -Infinity) <= ECHO_MS) { excludedEchoes++; continue; }
            // A scene is no device: nobody can switch it but through hal2, so without an origin a flow set it.
            const unsigned = firstCaused && String(item.ha_type).toLowerCase() === 'scene';
            if (unsigned || (item.commandable && doc.ts < causedFrom)) { excludedUnknown++; continue; }
        }
        changes.push({ s, state, ts: doc.ts });
    }

    // A burst: many things within the same two seconds.
    let excludedBursts = 0;
    const keep = [];
    for (let i = 0, from = 0, to = 0; i < changes.length; i++) {
        while (changes[i].ts - changes[from].ts > BURST_MS) from++;
        while (to < changes.length && changes[to].ts - changes[i].ts <= BURST_MS) to++;
        const things = new Set();
        for (let j = from; j < to && things.size < BURST_THINGS; j++) things.add(changes[j].s.id);
        if (things.size >= BURST_THINGS) excludedBursts++;
        else keep.push(changes[i]);
    }

    const byState = new Map();
    for (const c of keep) {
        if (!opts.includeSensors && c.s.states.size > MAX_STATES) continue;
        const key = c.s.id + '::' + c.s.item_id + '::' + String(c.state);
        if (!byState.has(key)) byState.set(key, { s: c.s, state: c.state, minutes: [] });
        byState.get(key).minutes.push(localMinute(c.ts));
    }

    const splitOf = days => days.size ? [...days].sort((a, b) => a - b)[Math.floor(days.size * 2 / 3)] : 0;
    const whole  = { days: covered, split: splitOf(covered) };
    const caused = { days: coveredCaused, split: splitOf(coveredCaused) };
    const suggestions = [];
    for (const { s, state, minutes } of byState.values()) {
        // Weekdays or weekends only when that says clearly more than every day does.
        const picked = [];
        const period = s.item.commandable && !opts.includeInternal ? caused : whole;
        const candidates = Object.keys(DAY_KINDS).flatMap(k => habitsOf(minutes, k, period.days, period.split, opts))
            .map(h => ({ h, score: h.consistency * h.coverage * (h.days === 'all' ? 1.15 : 1) }))
            .sort((a, b) => b.score - a.score);
        for (const { h } of candidates) {
            const same = p => { const d = Math.abs(p.start - h.start); return Math.min(d, DAY_MIN - d) < NEAR / 2; };
            const overlaps = p => same(p) && (p.days === 'all' || h.days === 'all' || p.days === h.days);
            if (h.consistency >= opts.threshold && picked.length < MAX_PER_STATE && !picked.some(overlaps)) picked.push(h);
        }
        for (const h of picked) {
            const out = Object.assign({
                id: s.id, name: s.thing.name, room: s.thing.room || undefined, item_id: s.item_id,
                item_name: s.item.item_name, ha_type: s.item.ha_type, state
            }, h);
            delete out.start;
            suggestions.push(out);
        }
    }
    suggestions.sort((a, b) => b.holds - a.holds || b.consistency * b.coverage - a.consistency * a.coverage
        || b.occurrences - a.occurrences);

    const staleItems = [];
    for (const s of series.values()) {
        if (s.lastTs < opts.now - STALE_MS) {
            staleItems.push({
                id: s.id, name: s.thing.name, item_id: s.item_id, item_name: s.item.item_name,
                last_seen_days_ago: Math.floor((opts.now - s.lastTs) / DAY_MS)
            });
        }
    }

    return {
        analyzed_records : docs.length,
        days_covered     : covered.size,
        changes          : keep.length,
        excluded_internal: excludedInternal,
        excluded_echoes  : excludedEchoes,
        excluded_bursts  : excludedBursts,
        excluded_unknown_cause: excludedUnknown,
        causes_known_since: firstCaused ? new Date(causedFrom).toISOString() : undefined,
        window_minutes   : opts.windowMinutes,
        suggestions,
        stale_items      : staleItems
    };
}

module.exports = analyzePatterns;
module.exports.isAnalyzed = isAnalyzed;
module.exports.personsOf = personsOf;
module.exports.MAX_STATES = MAX_STATES;
