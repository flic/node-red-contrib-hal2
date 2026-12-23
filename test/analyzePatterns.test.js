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
