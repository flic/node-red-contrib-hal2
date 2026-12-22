'use strict';
// core/bayes.js needs a Node-RED runtime, so it is loaded against a stub RED — the approach
// test/eventRuntime.test.js takes. What is under test is output 1: when it sends and what payload
// it carries. One rule on one thing item drives the node on; releasing the item and resetting
// drops it back to the prior (a reset alone would be re-convinced at once by the held condition).

const assert = require('node:assert');
const path = require('node:path');

const BAYES = path.join(__dirname, '..', 'core', 'bayes.js');

function makeBayes(config) {
    const ctx = {};
    const nodeContext = {
        get: k => ctx[k], set: (k, v) => { ctx[k] = v; },
        flow:   { get: k => ({ nightValue: 'flow-night' })[k] },
        global: { get: () => undefined }
    };
    const sent = [];
    const thing = { name: 'Sensor', state: { i1: false },
                    thingType: { items: [{ id: 'i1', name: 'Motion' }] } };
    // A second thing for the requirement tests: a phone that is charging until told otherwise.
    const phone = { name: 'Phone', state: { c1: true },
                    thingType: { items: [{ id: 'c1', name: 'Charging' }] } };
    const warnings = [];
    let status = null;
    const listeners = [];
    const eventHandler = {
        contextStore: 'memory',
        subscribe: (ev, id, fn) => { listeners.push(fn); },
        unsubscribe: () => {},
        getGroups: () => []
    };
    const handlers = {};
    let registered = null;
    const RED = {
        nodes: {
            createNode(node) {
                node.id = 'b1';
                node.context = () => nodeContext;
                node.on = (ev, fn) => { handlers[ev] = fn; };
                node.status = st => { status = st; };
                node.warn = w => { warnings.push(w); }; node.error = () => {};
                node.send = m => { sent.push(m); };
            },
            getNode: id => (id === 't1' ? thing : id === 'ph' ? phone : eventHandler),
            registerType: (name, fn) => { registered = fn; }
        },
        events: { on: () => {}, removeListener: () => {} },
        util: {
            evaluateNodeProperty: (v, t) => {
                if (t === 'num')  { return Number(v); }
                if (t === 'bool') { return v === true || v === 'true'; }
                if (t === 'json') { return JSON.parse(v); }
                return v;
            }
        }
    };

    delete require.cache[require.resolve(BAYES)];
    require(BAYES)(RED);

    const node = {};
    registered.call(node, Object.assign({
        eventHandler: 'eh1', tickInterval: 3600,
        rules: [{ id: 'r1', strength: 'certain', direction: 'true',
                  steps: [{ src: 'thing', thing: 't1', item: 'i1', operator: 'true', pattern: 'is' }] }]
    }, config));

    const report = state => {
        const laststate = thing.state.i1;
        thing.state.i1 = state;
        listeners.forEach(fn => fn('tt1', 't1', 'i1', { state, laststate }));
    };
    const charging = state => {
        const laststate = phone.state.c1;
        phone.state.c1 = state;
        listeners.forEach(fn => fn('tt2', 'ph', 'c1', { state, laststate }));
    };
    const input = msg => handlers.input(msg, m => sent.push(m), () => {});
    const fall  = () => { report(false); input({ topic: 'reset' }); };
    const out1 = () => sent.map(m => m[0]).filter(Boolean);
    return { report, fall, charging, out1, warnings, status: () => status,
             close: () => handlers.close() };
}

describe('core/bayes.js — output 1', function () {
    it('sends the result on both edges by default', function () {
        const b = makeBayes({});
        b.report(true);
        b.fall();
        b.close();
        assert.deepStrictEqual(b.out1().map(m => m.payload), [true, false]);
    });

    it('on "only when it turns true" sends the rising edge and not the fall', function () {
        const b = makeBayes({ emitOn: 'true' });
        b.report(true);
        b.report(true);                 // still true: nothing new
        b.fall();                       // falls back: not news on this setting
        b.report(true);                 // turns true again
        b.close();
        assert.deepStrictEqual(b.out1().map(m => m.payload), [true, true]);
        assert.ok(b.out1().every(m => m.changed === true));
    });

    it('carries a fixed value instead of the result when Output names one', function () {
        const b = makeBayes({ emitOn: 'true', outputType: 'bool', outputValue: 'false' });
        b.report(true);
        b.close();
        const [m] = b.out1();
        assert.strictEqual(m.payload, false, 'the node that recognises waking says false');
        assert.strictEqual(typeof m.probability, 'number', 'probability still travels with it');
    });

    it('reads a flow variable at the moment of sending', function () {
        const b = makeBayes({ outputType: 'flow', outputValue: 'nightValue' });
        b.report(true);
        b.close();
        assert.strictEqual(b.out1()[0].payload, 'flow-night');
    });

    it('treats a node saved before Output existed as sending the result', function () {
        const b = makeBayes({ outputType: undefined, outputValue: undefined });
        b.report(true);
        b.close();
        assert.strictEqual(b.out1()[0].payload, true);
    });
});

describe('core/bayes.js — a requirement', function () {
    // The motion rule from makeBayes, plus a requirement that the phone is not charging.
    const withRequirement = (pattern, extra) => makeBayes(Object.assign({
        rules: [
            { id: 'req', kind: 'required',
              steps: [{ src: 'thing', thing: 'ph', item: 'c1', operator: 'false', pattern: pattern || 'is' }] },
            { id: 'r1', strength: 'certain', direction: 'true',
              steps: [{ src: 'thing', thing: 't1', item: 'i1', operator: 'true', pattern: 'is' }] }
        ]
    }, extra));

    it('holds output 1 back while blocked and sends when the requirement is met', function () {
        const b = withRequirement('is', { emitOn: 'true', outputType: 'bool', outputValue: 'false' });
        b.report(true);                          // up and about, phone still charging
        assert.deepStrictEqual(b.out1(), [], 'nothing while blocked');
        assert.match(b.status().text, /blocked/);
        assert.strictEqual(b.status().fill, 'yellow');
        b.charging(false);                       // the phone leaves the charger
        b.close();
        assert.deepStrictEqual(b.out1().map(m => m.payload), [false], 'day, at that moment');
    });

    it('reads an event pattern in a requirement as a condition, and says so', function () {
        const b = withRequirement('becomes');
        b.report(true);
        b.charging(false);
        b.close();
        assert.ok(b.warnings.some(w => /requirement is a set of conditions/.test(w)));
        assert.deepStrictEqual(b.out1().map(m => m.payload), [true]);
    });
});

describe('core/bayes.js — flows:started', function () {
    // A node left open keeps its timer, and mocha running.
    const open = [];
    afterEach(function () { open.splice(0).forEach(n => n.emit('close')); });

    // Node warns from the eleventh listener on one event, and a house has more Bayes nodes than
    // that leaves room for.
    it('is listened to once for all Bayes nodes, and by none when they are closed', function () {
        const events = new (require('node:events').EventEmitter)();
        const things = { getState: 0 };
        const thing = { name: 'Sensor', thingType: { items: [{ id: 'i1', name: 'Motion' }] } };
        Object.defineProperty(thing, 'state', { get() { things.getState++; return { i1: false }; } });
        const eventHandler = { contextStore: 'memory', subscribe() {}, unsubscribe() {}, getGroups: () => [] };
        let construct = null;
        const RED = {
            nodes: {
                createNode(node) {
                    const bus = new (require('node:events').EventEmitter)();
                    node.on = bus.on.bind(bus);
                    node.emit = bus.emit.bind(bus);
                    node.context = () => ({ get() {}, set() {}, flow: { get() {} }, global: { get() {} } });
                    for (const m of ['status', 'warn', 'error', 'send']) { node[m] = () => {}; }
                },
                getNode: id => (id === 't1' ? thing : eventHandler),
                registerType: (name, fn) => { construct = fn; }
            },
            events,
            util: { evaluateNodeProperty: v => v }
        };
        delete require.cache[require.resolve(BAYES)];
        require(BAYES)(RED);
        const make = () => {
            const node = {};
            open.push(node);
            construct.call(node, { eventHandler: 'eh1', tickInterval: 3600, rules: [{ id: 'r1', strength: 'certain',
                direction: 'true', steps: [{ src: 'thing', thing: 't1', item: 'i1', operator: 'true', pattern: 'is' }] }] });
            return node;
        };

        const nodes = Array.from({ length: 12 }, make);
        assert.strictEqual(events.listenerCount('flows:started'), 1);

        // Every node still evaluates when the flows have started, and a closed one no longer does.
        const readsOnStart = () => { things.getState = 0; events.emit('flows:started'); return things.getState; };
        const all = readsOnStart();
        assert.ok(all >= 12, String(all));
        nodes.slice(0, 6).forEach(n => n.emit('close'));
        assert.strictEqual(readsOnStart(), all / 2);
        nodes.slice(6).forEach(n => n.emit('close'));
        assert.strictEqual(events.listenerCount('flows:started'), 0);

        make();
        assert.strictEqual(events.listenerCount('flows:started'), 1, 'back after a full redeploy');
    });
});
