'use strict';
// The origin of a change, through the nodes themselves: the event handler, an event node and an
// action node against one stub RED, with the history database replaced by an array. The rules
// are covered in origin.test.js; this is about every way in handing its sender on.

const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const core = f => path.join(__dirname, '..', 'core', f + '.js');
const HISTORY = core('historyDb');

const ITEMS = {
    lamp  : [{ id: 'on', name: 'On', haType: 'light', type: 'both', history: true },
             { id: 'dim', name: 'Brightness', haType: 'dimmer', type: 'both', history: true }],
    scene : [{ id: 'active', name: 'Active', haType: 'scene', type: 'both', history: true }],
    sensor: [{ id: 'motion', name: 'Motion', haType: 'motion', type: 'status', history: true }]
};

function house() {
    const nodes = {}, types = {}, buses = [], log = [];
    const saved = require.cache[require.resolve(HISTORY)];
    require.cache[require.resolve(HISTORY)] = { id: HISTORY, filename: HISTORY, loaded: true,
        exports: () => ({ insert: r => log.push(r), prune: () => 0, close() {} }) };
    const RED = {
        nodes: {
            createNode(node, cfg) {
                const bus = new EventEmitter();
                buses.push(bus);
                Object.assign(node, { id: cfg.id, type: cfg.type, z: cfg.z, name: cfg.name, credentials: { localDebugToken: 'debug' } });
                for (const m of ['on', 'emit', 'addListener', 'removeListener', 'listenerCount', 'setMaxListeners']) { node[m] = bus[m].bind(bus); }
                const stored = {};
                node.context = () => ({ get: k => stored[k], set: (k, v) => { stored[k] = v; } });
                for (const m of ['status', 'debug', 'log', 'warn', 'error', 'trace']) { node[m] = () => {}; }
                node.sent = [];
                node.send = m => node.sent.push(m);
                nodes[cfg.id] = node;
            },
            getNode: id => nodes[id] || null,
            eachNode: fn => {
                fn({ id: 'tab1', type: 'tab', label: 'Motion' });
                Object.values(nodes).filter(n => n.type === 'hal2Thing').forEach(n => fn({ id: n.id, type: n.type }));
            },
            registerType: (name, fn) => { types[name] = fn; }
        },
        events: new EventEmitter(),
        util: { generateId: () => 'id', cloneMessage: m => structuredClone(m), evaluateNodeProperty: (v, t) => (t === 'bool' ? v === 'true' : v),
            getMessageProperty: (m, p) => m[p] },
        settings: {},
        httpNode: { get() {}, use() {}, post: (p, ...stack) => { RED.route = stack[stack.length - 1]; } },
        httpAdmin: { get() {}, post() {}, delete() {}, use() {} },
        auth: { needsPermission: () => (() => {}) },
        library: { register() {} }
    };
    for (const f of ['eventhandler', 'event', 'action', 'api']) {
        delete require.cache[require.resolve(core(f))];
        require(core(f))(RED);
    }
    const make = (type, cfg) => { const n = {}; types[type].call(n, Object.assign({ type }, cfg)); return n; };
    const eh = make('hal2EventHandler', { id: 'eh1', name: 'EH', heartbeat: 0, maxlisteners: 0, rooms: [], mcpEnabled: true,
        historyEnabled: true, historyDbPath: ':none:', groups: [{ id: 'g1', name: 'All lamps', ratelimit: 0 }] });
    const thing = (id, type, groups) => {
        nodes['tt-' + type] = { id: 'tt-' + type, name: type, items: ITEMS[type], attributes: [] };
        nodes[id] = { id, type: 'hal2Thing', name: id, room: '', eventHandler: eh, state: {}, last_change: {}, heartbeat: { 1: 1 }, alive: true,
            groups: groups || [], thingType: nodes['tt-' + type], attributes: [], itemFacts: [] };
        eh.on('command_' + id, (item, value) => { if (nodes[id].answer) { nodes[id].answer(item, value); } });
    };
    // One report from the device, as core/thing.js hands it on.
    const report = (id, item, state) => {
        const t = nodes[id], laststate = t.state[item];
        t.state[item] = state;
        eh.publishUpdate(t.thingType.id, id, item, { state, laststate, payload: state, thing: { id, name: t.name }, item: { id: item, name: item } }, 'ingress');
    };
    thing('lamp', 'lamp', [{ item: 'on', group: 'g1' }]);
    thing('scene', 'scene');
    thing('sensor', 'sensor');
    const event = (id, on, item) => make('hal2Event', { id, eventHandler: 'eh1', thing: on, item, typeSel: 'hal2Thing', operator: 'always', change: '1',
        compareValue: '', compareType: 'num', outputType: 'state', outputValue: 'payload', topic: '', rate: '1', rateUnits: 'hour', ratetype: 'all' });
    const action = (id, on, item, value, type) => make('hal2Action', { id, name: id, z: 'tab1', eventHandler: 'eh1', ratelimit: 0,
        commandset: [{ thing: on, item, value, type: type || 'bool' }] });
    const run = (node, msg) => new Promise(done => node.emit('input', msg || {}, () => {}, done));
    return { nodes, eh, log, report, event, action, run, make, RED,
        last: () => log[log.length - 1],
        close: () => {
            eh.emit('close');
            if (saved) { require.cache[require.resolve(HISTORY)] = saved; } else { delete require.cache[require.resolve(HISTORY)]; }
        } };
}

describe('origin of a change, through the nodes', function () {
    let h;
    beforeEach(function () { h = house(); });
    afterEach(function () { h.close(); });

    it('a lamp lit by its brightness is the flow\'s doing, on both items', async function () {
        const act = h.action('Light up', 'lamp', 'dim', 100, 'num');
        await h.run(act);
        h.report('lamp', 'dim', 100);
        h.report('lamp', 'on', true);
        assert.deepStrictEqual(h.log.map(r => [r.item_id, r.source, r.origin]), [
            ['dim', 'hal2', { kind: 'flow', node: 'Light up', name: 'Light up', flow: 'Motion' }],
            ['on',  'hal2', { kind: 'flow', node: 'Light up', name: 'Light up', flow: 'Motion' }]
        ]);
    });

    it('a switch on the wall has no origin', function () {
        h.report('lamp', 'on', true);
        assert.strictEqual(h.last().source, 'external');
        assert.ok(!h.last().origin);
    });

    it('somebody turning it off right after the automation is not the automation', async function () {
        await h.run(h.action('Light up', 'lamp', 'on', 'true'));
        h.report('lamp', 'on', true);
        h.report('lamp', 'on', false);
        assert.deepStrictEqual(h.log.map(r => r.source), ['hal2', 'external']);
        assert.ok(!h.last().origin);
    });

    it('a sensor that starts a flow is the trigger', async function () {
        const ev = h.event('ev1', 'sensor', 'motion');
        h.report('sensor', 'motion', true);
        await h.run(h.action('Light up', 'lamp', 'on', 'true'), ev.sent[0]);
        h.report('lamp', 'on', true);
        assert.deepStrictEqual(h.last().origin, { kind: 'flow', node: 'Light up', name: 'Light up', flow: 'Motion',
            trigger: { thing: 'sensor', name: 'sensor', item: 'motion', value: true } });
    });

    it('a scene set by an assistant leads back to the assistant', async function () {
        const ev = h.event('ev1', 'scene', 'active');
        h.nodes.scene.answer = (item, value) => h.report('scene', item, value);
        const out = await h.eh.callTool('activate_scene', { name: 'scene' }, { sub: 'abc' }, { verified: { sub: 'abc' } });
        assert.ok(out.ok, out.message);
        await h.run(h.action('Night', 'lamp', 'on', 'false'), ev.sent[0]);
        h.report('lamp', 'on', true);
        h.report('lamp', 'on', false);
        assert.deepStrictEqual(h.last().origin.trigger, { thing: 'scene', name: 'scene', item: 'active', value: true });
        assert.deepStrictEqual(h.last().origin.root, { kind: 'mcp', tool: 'activate_scene', sub: 'abc' });
    });

    it('does not take a login the route has not verified', async function () {
        await h.eh.callTool('set_light', { name: 'lamp', on: true }, { sub: 'claimed' }, { wait: false });
        h.report('lamp', 'on', true);
        assert.deepStrictEqual(h.last().origin, { kind: 'mcp', tool: 'set_light' });
    });

    it('names the login of a call over HTTP', async function () {
        const res = {};
        await new Promise((resolve, reject) => {
            Object.assign(res, { set: () => res, status: () => res, json: resolve, send: resolve, end: resolve });
            Promise.resolve(h.RED.route({ body: { jsonrpc: '2.0', id: 1, method: 'tools/call',
                params: { name: 'control_device', arguments: { id: 'scene', item_id: 'active', value: true } } },
            headers: { authorization: 'Bearer debug' }, query: {} }, res)).catch(reject);
        });
        h.report('scene', 'active', true);
        assert.deepStrictEqual(h.last().origin, { kind: 'mcp', tool: 'control_device', sub: 'debug' });
    }).timeout(8000);

    it('says which API node asked, not the claims in the message', async function () {
        const api = h.make('hal2Api', { id: 'api1', name: 'Remote', z: 'tab1', eventHandler: 'eh1' });
        api.emit('input', { payload: { tool: 'set_light', args: { name: 'lamp', on: true } }, claims: { sub: 'claimed' } }, () => {}, () => {});
        await new Promise(resolve => setTimeout(resolve, 20));
        h.report('lamp', 'on', true);
        assert.deepStrictEqual(h.last().origin, { kind: 'api', tool: 'set_light', node: 'api1', name: 'Remote', flow: 'Motion' });
    });

    it('looks through a group to the action that commanded it', async function () {
        h.RED.events.emit('flows:started');
        await h.run(h.action('All off', 'g1', 'g1', 'true'));
        h.report('lamp', 'on', true);
        assert.deepStrictEqual(h.last().origin, { kind: 'flow', node: 'All off', name: 'All off', flow: 'Motion', group: 'All lamps' });
    });

    it('keeps the origin out of what a group says moved it', async function () {
        h.RED.events.emit('flows:started');
        await h.run(h.action('Light up', 'lamp', 'on', 'true'));
        h.report('lamp', 'on', true);
        assert.ok(!JSON.stringify(h.eh.groupState).includes('"origin"'));
    });
});
