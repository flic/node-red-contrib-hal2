'use strict';
const { describe, it } = require('mocha');
const assert = require('assert');
const analyzePatterns = require('../core/analyzePatterns');

// Local time, as the module reads it. A Monday.
const START = new Date(2026, 8, 7).getTime();
const at = (day, h, m, s) => { const d = new Date(START); d.setDate(d.getDate() + day); d.setHours(h, m || 0, s || 0, 0); return d.getTime(); };
const weekday = day => (day % 7) < 5;

const NAMES = new Map([
    ['lamp', { name: 'Lamp', items: new Map([['on', { item_name: 'On', ha_type: 'switch' }], ['on2', { item_name: 'On 2', ha_type: 'switch' }]]) }],
    ['plug', { name: 'Plug', items: new Map([['on', { item_name: 'On', ha_type: 'switch' }]]) }],
    ['anna', { name: 'Anna', items: new Map([['home', { item_name: 'Presence', ha_type: 'presence' }]]) }],
    ['pir', { name: 'PIR', items: new Map([['m', { item_name: 'Motion', ha_type: 'presence' }]]) }],
    ['phone', { name: 'Phone', items: new Map([['rssi', { item_name: 'Signal', ha_type: 'signal_strength' }]]) }]
]);
const rec = (thing_id, item_id, state, ts, source) => ({ thing_id, item_id, state, ts, source: source || 'external' });
const DAYS = 42;
const run = (docs, opts) => analyzePatterns(docs.sort((a, b) => a.ts - b.ts),
    NAMES, Object.assign({ threshold: 0.7, now: at(DAYS, 0), persons: new Set(['anna']) }, opts));
const only = (r, id, state) => r.suggestions.filter(s => s.id === id && s.state === state);

// Something every day, so that every day counts as one the history covers.
// How things were when the history began: the first value of an item is not a change.
const BEFORE = [rec('plug', 'on', false, at(0, 0, 1)), rec('anna', 'home', true, at(0, 0, 1))];
const alive = () => BEFORE.concat(Array.from({ length: DAYS }, (_, d) => rec('pir', 'm', d % 2 === 0, at(d, 12))));

describe('analyzePatterns', () => {
    it('finds a weekday habit, with its time, spread and how it held in the last third', () => {
        const docs = alive();
        for (let d = 0; d < DAYS; d++) {
            if (!weekday(d)) continue;
            docs.push(rec('plug', 'on', true, at(d, 6, 40 + (d * 7) % 20)), rec('plug', 'on', false, at(d, 9, (d * 13) % 60)));
        }
        const [s, more] = only(run(docs), 'plug', true);
        assert.strictEqual(more, undefined);
        assert.strictEqual(s.days, 'weekdays');
        assert.match(s.suggested_time, /^06:[45]\d$/);
        assert.strictEqual(s.consistency, 1);
        assert.strictEqual(s.coverage, 1);
        assert.strictEqual(s.recent.consistency, 1);
        assert.ok(s.recent.days >= 9);
        assert.ok(s.spread_minutes > 5 && s.spread_minutes <= 20, String(s.spread_minutes));
        assert.strictEqual(s.clockwork, false);
    });

    it('finds when a person leaves, although they stay home some days and go out again later', () => {
        const docs = alive();
        for (let d = 0; d < DAYS; d++) {
            if (!weekday(d) || d % 7 === 4) continue;
            docs.push(rec('anna', 'home', false, at(d, 7, 25 + d % 6)), rec('anna', 'home', true, at(d, 16, 30)),
                rec('anna', 'home', false, at(d, 18 + d % 4, 10)), rec('anna', 'home', true, at(d, 23, 5)));
        }
        const s = only(run(docs), 'anna', false).find(x => x.suggested_time.startsWith('07'));
        assert.ok(s);
        assert.strictEqual(s.consistency, 1);
        assert.strictEqual(s.coverage, 0.8);
    });

    it('leaves motion sensors out, but keeps the persons', () => {
        const docs = [];
        for (let d = 0; d < DAYS; d++) docs.push(rec('pir', 'm', true, at(d, 6, 30)), rec('pir', 'm', false, at(d, 6, 35)));
        assert.deepStrictEqual(run(docs).suggestions, []);
    });

    it('does not count the first value in the period as a change', () => {
        const r = run([rec('plug', 'on', true, at(0, 7)), rec('anna', 'home', false, at(0, 7))]);
        assert.strictEqual(r.changes, 0);
    });

    it('counts what follows a hal2 command on the same thing as an echo', () => {
        const docs = alive();
        for (let d = 0; d < DAYS; d++) {
            const m = (d * 7) % 20;
            docs.push(rec('lamp', 'on', true, at(d, 7, m), 'hal2'), rec('lamp', 'on2', true, at(d, 7, m, 2)),
                rec('lamp', 'on', false, at(d, 9), 'hal2'), rec('lamp', 'on2', false, at(d, 9, 0, 2)));
        }
        const r = run(docs);
        assert.deepStrictEqual(r.suggestions, []);
        assert.ok(r.excluded_echoes > 70, String(r.excluded_echoes));
    });

    it('leaves out the moments when everything reports at once', () => {
        const names = new Map(Array.from({ length: 6 }, (_, i) => ['t' + i, { name: 'T' + i, items: new Map([['on', { item_name: 'On', ha_type: 'switch' }]]) }]));
        const docs = [];
        for (let d = 0; d < DAYS; d++) for (let i = 0; i < 6; i++) docs.push(rec('t' + i, 'on', d % 2 === 0, at(d, 4, d % 9, i % 2)));
        const r = analyzePatterns(docs, names, { now: at(DAYS, 0) });
        assert.deepStrictEqual(r.suggestions, []);
        assert.ok(r.excluded_bursts > 200);
    });

    it('says when it happens on the minute, as another system\'s timer does', () => {
        const docs = alive();
        for (let d = 0; d < DAYS; d++) docs.push(rec('plug', 'on', true, at(d, 22, 0, d % 3)), rec('plug', 'on', false, at(d, 23, 30, d % 4)));
        assert.strictEqual(only(run(docs), 'plug', true)[0].clockwork, true);
    });

    it('does not take something that happens all day long for a habit', () => {
        const docs = alive();
        for (let d = 0; d < DAYS; d++) for (let i = 0; i < 80; i++) docs.push(rec('plug', 'on', i % 2 === 0, at(d, 0, i * 18)));
        assert.deepStrictEqual(run(docs).suggestions, []);
    });

    it('shows a habit that has stopped as one that no longer holds', () => {
        const docs = alive();
        for (let d = 0; d < 28; d++) docs.push(rec('plug', 'on', true, at(d, 6, d % 15)), rec('plug', 'on', false, at(d, 10, d % 15)));
        for (let d = 28; d < DAYS; d++) docs.push(rec('plug', 'on', true, at(d, 8, d % 15)), rec('plug', 'on', false, at(d, 10, d % 15)));
        const s = only(run(docs, { threshold: 0.5 }), 'plug', true).find(x => x.suggested_time.startsWith('06'));
        assert.ok(s);
        assert.strictEqual(s.recent.consistency, 0);
        assert.strictEqual(s.holds, false);
    });

    it('finds a habit around midnight', () => {
        const docs = alive();
        for (let d = 0; d < DAYS; d++) docs.push(rec('plug', 'on', false, at(d, 23, 50 + (d * 3) % 20)), rec('plug', 'on', true, at(d, 17, d % 50)));
        const s = only(run(docs), 'plug', false)[0];
        assert.match(s.suggested_time, /^(23:5\d|00:0\d)$/);
        assert.strictEqual(s.occurrences, DAYS);
    });

    it('reports what has been silent for a month, sensors included', () => {
        const docs = [rec('phone', 'rssi', -50, at(0, 1)), rec('plug', 'on', true, at(30, 1))];
        assert.deepStrictEqual(run(docs, { includeSensors: true }).stale_items.map(s => s.id), ['phone']);
    });

    it('survives an empty history', () => {
        assert.deepStrictEqual(run([]).suggestions, []);
    });
});

describe('analyzePatterns, once the history says where a change came from', () => {
    const FLOW = { kind: 'flow', node: 'n1', name: 'Light up', flow: 'Motion' };
    const VOICE = { kind: 'flow', node: 'n2', flow: 'Voice' };
    const TOOL = { kind: 'mcp', tool: 'set_light', sub: 'abc' };
    const HOUSE = new Map([
        ['lamp', { name: 'Lamp', items: new Map([['on', { item_name: 'On', ha_type: 'light', commandable: true }]]) }],
        ['scene', { name: 'Scene', items: new Map([['on', { item_name: 'Active', ha_type: 'scene', commandable: true }]]) }],
        ['door', { name: 'Door', items: new Map([['open', { item_name: 'Contact', ha_type: 'contact' }]]) }],
        ['pir', NAMES.get('pir')]
    ]);
    const caused = (thing_id, item_id, state, ts, origin) => Object.assign(rec(thing_id, item_id, state, ts, 'hal2'), { origin });
    const look = (docs, opts) => analyzePatterns(docs.sort((a, b) => a.ts - b.ts), HOUSE, Object.assign({ threshold: 0.7, now: at(DAYS, 0) }, opts));
    // On at seven and off at nine, every day from one to another.
    const daily = (thing, from, to, origin) => {
        const docs = [rec(thing, 'on', false, at(from, 0, 1))];
        for (let d = from; d < to; d++) {
            for (const [state, h] of [[true, 7], [false, 9]]) {
                const ts = at(d, h, (d * 7) % 20);
                docs.push(origin ? caused(thing, 'on', state, ts, origin) : rec(thing, 'on', state, ts));
            }
        }
        return docs;
    };
    const base = () => Array.from({ length: DAYS }, (_, d) => rec('pir', 'm', d % 2 === 0, at(d, 12)));
    // The day the first origin was written, on something else.
    const since = day => [caused('scene', 'on', true, at(day, 0, 2), FLOW)];
    const names = r => [...new Set(r.suggestions.map(s => s.name))];

    it('does not trust what is said about a lamp before that', () => {
        const r = look([...base(), ...daily('lamp', 0, 20), ...since(20)]);
        assert.deepStrictEqual(names(r), []);
        assert.strictEqual(r.causes_known_since, new Date(at(20, 0, 2)).toISOString());
        assert.ok(r.excluded_unknown_cause >= 38, String(r.excluded_unknown_cause));
    });

    it('measures a lamp against the days since, not the whole period', () => {
        const r = look([...base(), ...since(20), ...daily('lamp', 20, DAYS)]);
        const s = r.suggestions.find(x => x.name === 'Lamp' && x.state === true);
        assert.ok(s, 'no habit');
        assert.strictEqual(s.coverage, 1);
        assert.strictEqual(s.holds, true);
    });

    it('keeps the whole period for what hal2 cannot command', () => {
        const docs = [rec('door', 'open', false, at(0, 0, 1))];
        for (let d = 0; d < DAYS; d++) docs.push(rec('door', 'open', true, at(d, 7, d % 9)), rec('door', 'open', false, at(d, 7, 10 + d % 9)));
        const r = look([...base(), ...docs, ...since(40)]);
        assert.strictEqual(r.suggestions.find(s => s.name === 'Door').occurrences, DAYS);
    });

    it('takes the whole period while no change has an origin', () => {
        const r = look([...base(), ...daily('lamp', 0, DAYS)]);
        assert.deepStrictEqual(names(r), ['Lamp']);
        assert.strictEqual(r.causes_known_since, undefined);
    });

    it('takes what an assistant was asked to do for something a person did', () => {
        assert.deepStrictEqual(names(look([...base(), ...since(0), ...daily('lamp', 0, DAYS, TOOL)])), ['Lamp']);
    });

    it('follows the chain to where it began', () => {
        assert.deepStrictEqual(names(look([...base(), ...since(0), ...daily('lamp', 0, DAYS, Object.assign({ root: TOOL }, FLOW))])), ['Lamp']);
        assert.deepStrictEqual(names(look([...base(), ...since(0), ...daily('lamp', 0, DAYS, Object.assign({ root: FLOW }, VOICE))], { personFlows: ['Voice'] })), []);
    });

    it('takes a flow for a person only when told to, whatever its case', () => {
        const docs = () => [...base(), ...since(0), ...daily('lamp', 0, DAYS, VOICE)];
        assert.deepStrictEqual(names(look(docs())), []);
        assert.deepStrictEqual(names(look(docs(), { personFlows: ['voice'] })), ['Lamp']);
    });

    it('does not take a scene nobody signed for a habit: only a flow can have set it', () => {
        assert.deepStrictEqual(names(look([...base(), ...since(0), ...daily('scene', 0, DAYS)])), []);
        assert.deepStrictEqual(names(look([...base(), ...since(0), ...daily('scene', 0, DAYS, TOOL)])), ['Scene']);
    });
});

describe('analyzePatterns.personsOf', () => {
    const thing = (id, extra) => Object.assign({ id, items: [{ item_id: 'p', ha_type: 'Presence' }] }, extra);
    const ids = list => [...analyzePatterns.personsOf(list)];

    it('takes those tagged person, and only them', () => {
        assert.deepStrictEqual(ids([thing('anna', { tags: ['Person'], room: 'Hall' }), thing('phone', { tags: ['device'] }), thing('other')]), ['anna']);
    });
    it('goes by room and the device tag where nobody is tagged', () => {
        assert.deepStrictEqual(ids([thing('anna'), thing('radar', { room: 'Hall' }), thing('phone', { tags: ['device'] }),
            { id: 'lamp', items: [{ item_id: 'on', ha_type: 'light' }] }]), ['anna']);
    });
});
