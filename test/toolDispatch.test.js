'use strict';
// The built-in tools as they are called: core/eventhandler.js loaded against a stub RED, a small
// house of Things registered on it, and every command it puts on the bus collected. The other
// tests cover the pure parts; this one is about which device a call actually reaches, which is
// where set_light once accepted a room and never read it.

const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const HANDLER = path.join(__dirname, '..', 'core', 'eventhandler.js');

const TYPES = {
    dimmable: [{ id: 'on', name: 'On', haType: 'light', type: 'both' }, { id: 'dim', name: 'Brightness', haType: 'dimmer', type: 'both' }],
    relay   : [{ id: 'on', name: 'On', haType: 'switch', type: 'both' }],
    logged  : [{ id: 'on', name: 'On', haType: 'switch', type: 'both', history: true }],
    mute    : [{ id: 'on', name: 'On', haType: 'light', type: 'command' }],
    dual    : [{ id: 'on1', name: 'On1', haType: 'switch', type: 'both' }, { id: 'on2', name: 'On2', haType: 'switch', type: 'both' }],
    readonly: [{ id: 'on', name: 'On', haType: 'switch', type: 'status' }],
    fan     : [{ id: 'speed', name: 'Speed', haType: 'fan' }],
    cover   : [{ id: 'pos', name: 'Position', haType: 'cover' }],
    scene   : [{ id: 'active', name: 'Active', haType: 'scene' }],
    presence: [{ id: 'home', name: 'Presence', haType: 'presence', history: true }],
    // A type nobody has listed as a sensor's.
    radar   : [{ id: 'dist', name: 'Distance', haType: 'other', history: true }]
};

// things: [{ id, name, room, type, classes: { itemId: class }, labels: { itemName: label } }]
function makeHandler(things, config) {
    const nodes = {};
    const warnings = [];
    const routes = {};
    let construct = null;
    const RED = {
        nodes: {
            createNode(node, cfg) {
                const bus = new EventEmitter();
                node.id = cfg.id;
                for (const m of ['on', 'emit', 'listenerCount', 'removeListener', 'setMaxListeners']) {
                    node[m] = bus[m].bind(bus);
                }
                const stored = {};
                node.context = () => ({ get: k => stored[k], set: (k, v) => { stored[k] = v; } });
                for (const m of ['status', 'debug', 'log', 'error', 'trace']) { node[m] = () => {}; }
                node.warn = m => warnings.push(m);
            },
            getNode: id => nodes[id] || null,
            eachNode: fn => things.forEach(t => fn({ id: t.id, type: 'hal2Thing' })),
            registerType: (name, fn) => { if (name === 'hal2EventHandler') { construct = fn; } }
        },
        events: new EventEmitter(),
        util: { generateId: () => 'id', cloneMessage: m => JSON.parse(JSON.stringify(m)) },
        settings: {},
        httpNode: { get: (p, ...stack) => { routes['GET ' + p] = stack[stack.length - 1]; }, use() {}, post: (p, ...stack) => { routes[p] = stack[stack.length - 1]; } },
        httpAdmin: { get() {}, post() {}, delete() {}, use() {} },
        auth: { needsPermission: () => (() => {}) },
        library: { register() {} }
    };
    delete require.cache[require.resolve(HANDLER)];
    require(HANDLER)(RED);

    const rooms = [...new Set(things.map(t => t.room).filter(Boolean))].map(name => ({ id: 'room-' + name, name }));
    const handler = { credentials: { localDebugToken: 'debug' } };
    construct.call(handler, Object.assign({ id: 'eh1', name: 'EH', heartbeat: 0, maxlisteners: 0, rooms, mcpEnabled: true }, config));
    nodes.eh1 = handler;

    const sent = [];
    for (const t of things) {
        nodes[t.id] = {
            id: t.id, type: 'hal2Thing', name: t.name, room: t.room ? 'room-' + t.room : '',
            eventHandler: handler, state: Object.assign({}, t.state), last_change: {}, alive: true,
            // A label is an attribute named after the item it labels.
            thingType: {
                id: 'tt-' + t.type, name: t.type, items: TYPES[t.type],
                attributes: Object.keys(t.labels || {}).map(name => ({ id: name, name }))
            },
            attributes: Object.entries(t.labels || {}).map(([id, val]) => ({ id, val })),
            itemFacts: Object.entries(t.classes || {}).map(([item, value]) => ({ kind: 'device_class', item, value }))
        };
        // A lamp answers after t.answers ms (at once unless said), with t.reports in place of the
        // value when it settles elsewhere, or never when answers is false.
        handler.on('command_' + t.id, (item, value) => {
            sent.push([t.id, item, value]);
            if (t.answers === false) { return; }
            const report = () => { nodes[t.id].state[item] = t.reports === undefined ? value : t.reports; };
            if (t.answers) { setTimeout(report, t.answers); } else { report(); }
        });
    }
    return {
        sent,
        warnings,
        // Groups are wired from the Things' memberships at flows:started; given ready-made here.
        groups: list => { handler.getGroups = () => list; },
        listTools: opts => handler.listTools(opts),
        // One request on the MCP route, past the debug token, as a client over HTTP makes it.
        rpc: (method, params) => new Promise((resolve, reject) => {
            const res = { set() { return res; }, status() { return res; }, json: resolve, send: resolve, end: resolve };
            Promise.resolve(routes['/mcp']({
                body: { jsonrpc: '2.0', id: 1, method, params }, headers: { authorization: 'Bearer debug' }, query: {}
            }, res)).catch(reject);
        }),
        // The OAuth metadata a client reads before it has signed in.
        metadata: () => {
            let meta;
            const res = { status() { return res; }, json: b => { meta = b; } };
            routes['GET /.well-known/oauth-protected-resource/mcp']({}, res);
            return meta;
        },
        raw: async (tool, args) => (await handler.callTool(tool, args)).text,
        envelope: (tool, args) => handler.callTool(tool, args),
        // Stops the handler's timers, which otherwise keep mocha running after the last test.
        close: () => handler.emit('close'),
        call: async (tool, args, opts) => JSON.parse((await handler.callTool(tool, args, null, opts)).text)
    };
}

const HOUSE = [
    { id: 'kok-tak',     name: 'Taklampa', room: 'Kök',        type: 'relay', classes: { on: 'light' } },
    { id: 'sov-tak',     name: 'Taklampa', room: 'Sovrum',     type: 'relay', classes: { on: 'light' } },
    { id: 'kontor-tak',  name: 'Taklampa', room: 'Kontor',     type: 'relay' },               // nobody said what it drives
    { id: 'kok-kaffe',   name: 'Eluttag Kaffemaskin', room: 'Kök', type: 'relay', classes: { on: 'appliance' } },
    { id: 'mat-fonster', name: 'Fönster',   room: 'Matsal',       type: 'dimmable' },
    { id: 'var-fonster', name: 'Fönster 1', room: 'Vardagsrum', type: 'dimmable' },
    { id: 'hall-dubbel', name: 'Dubbelbrytare', room: 'Hall', type: 'dual', classes: { on1: 'light', on2: 'light' },
      labels: { On1: 'Hyllbelysning', On2: 'Spegellampa' } },
    { id: 'natt',        name: 'Scen Natt', type: 'scene' },
    { id: 'helg',        name: 'Scen helgdag', type: 'scene' },
    { id: 'helg-imorgon', name: 'Scen helgdag i morgon', type: 'scene' }
];

describe('set_light reaches the lamp that was asked for', function () {
    let house;
    beforeEach(function () { house = makeHandler(HOUSE); });
    afterEach(function () { house.close(); });

    it('follows the room when several lamps share a name', async function () {
        const out = await house.call('set_light', { name: 'Taklampa', room: 'Kök', on: false });
        assert.deepStrictEqual(house.sent, [['kok-tak', 'on', false]]);
        assert.deepStrictEqual(out.sent, [{ room: 'Kök', name: 'Taklampa', on: false }]);
        assert.ok(/^Confirmed/.test(out.note));
    });

    it('refuses a name several lamps answer to, and sends nothing', async function () {
        const out = await house.call('set_light', { name: 'Taklampa', on: false });
        assert.strictEqual(out.error, 'ambiguous_name');
        assert.deepStrictEqual(out.matches.map(m => m.room), ['Kök', 'Sovrum'], 'only what it could switch');
        assert.deepStrictEqual(house.sent, []);
    });

    it('takes "Room Name" written as one string', async function () {
        await house.call('set_light', { name: 'Kök Taklampa', on: true });
        assert.deepStrictEqual(house.sent, [['kok-tak', 'on', true]]);
    });

    it('prefers the lamp whose whole name was given', async function () {
        await house.call('set_light', { name: 'fönster', on: true });
        assert.deepStrictEqual(house.sent, [['mat-fonster', 'on', true]]);
    });

    it('still takes an id', async function () {
        await house.call('set_light', { id: 'sov-tak', on: true });
        assert.deepStrictEqual(house.sent, [['sov-tak', 'on', true]]);
    });

    it('explains a lamp nobody has classed instead of saying it does not exist', async function () {
        const out = await house.call('set_light', { name: 'Taklampa', room: 'Kontor', on: true });
        assert.strictEqual(out.error, 'nothing_to_command');
        assert.strictEqual(out.things[0].id, 'kontor-tak');
        assert.deepStrictEqual(house.sent, []);
    });

    it('never switches what is declared something else', async function () {
        const out = await house.call('set_light', { name: 'Kaffemaskin', on: false });
        assert.strictEqual(out.error, 'nothing_to_command');
        assert.deepStrictEqual(house.sent, []);
    });

    it('switches only the channel a label names', async function () {
        await house.call('set_light', { name: 'spegel', on: true });
        assert.deepStrictEqual(house.sent, [['hall-dubbel', 'on2', true]]);
    });

    it('holds a label to the room as well', async function () {
        const out = await house.call('set_light', { name: 'spegel', room: 'Kök', on: true });
        assert.strictEqual(out.error, 'No matching light found');
        assert.deepStrictEqual(house.sent, []);
    });

    it('lists the lamps, not the whole house, when nothing matches', async function () {
        const out = await house.call('set_light', { name: 'finns inte', on: true });
        assert.strictEqual(out.error, 'No matching light found');
        assert.deepStrictEqual(out.available.map(a => a.id),
            ['kok-tak', 'sov-tak', 'mat-fonster', 'var-fonster', 'hall-dubbel']);
        assert.strictEqual(out.available[0].room, 'Kök');
    });
});

describe('activate_scene', function () {
    let house;
    beforeEach(function () { house = makeHandler(HOUSE); });
    afterEach(function () { house.close(); });

    it('activates when active is left out', async function () {
        const out = await house.call('activate_scene', { name: 'Scen Natt' });
        assert.deepStrictEqual(house.sent, [['natt', 'active', true]]);
        assert.deepStrictEqual(out.results, [{ name: 'Scen Natt', active: true }]);
    });

    it('deactivates when told to', async function () {
        await house.call('activate_scene', { name: 'Scen Natt', active: false });
        assert.deepStrictEqual(house.sent, [['natt', 'active', false]]);
    });

    it('reaches a scene whose name another scene begins with', async function () {
        await house.call('activate_scene', { name: 'Scen helgdag' });
        assert.deepStrictEqual(house.sent, [['helg', 'active', true]]);
    });

    it('refuses what is not a scene, and names the scenes', async function () {
        for (const args of [{ name: 'Taklampa', room: 'Kök' }, { id: 'kok-tak' }]) {
            const out = await house.call('activate_scene', args);
            assert.strictEqual(out.error, 'No matching scene found');
            assert.deepStrictEqual(out.available.map(a => a.id), ['natt', 'helg', 'helg-imorgon']);
        }
        assert.deepStrictEqual(house.sent, []);
    });
});

// A kitchen where the lamps can do different things, which is what a whole room is.
const ROOMS = HOUSE.concat([
    { id: 'kok-iris',  name: 'Iris',       room: 'Kök', type: 'dimmable' },
    { id: 'kok-strip', name: 'Lightstrip', room: 'Kök', type: 'dimmable', state: { 1: false } },   // offline
    { id: 'var-play1', name: 'Play 1', room: 'Vardagsrum', type: 'dimmable' },
    { id: 'var-play2', name: 'Play 2', room: 'Vardagsrum', type: 'dimmable' },
    { id: 'ute-dubbel', name: 'Dubbelbrytare', room: 'Ute', type: 'dual', classes: { on1: 'light', on2: 'outlet' } },
    { id: 'kok-gardin', name: 'Gardin', room: 'Kök', type: 'cover' },
    { id: 'var-gardin', name: 'Gardin', room: 'Vardagsrum', type: 'cover' },
    { id: 'sov-flakt', name: 'Takfläkt', room: 'Sovrum', type: 'fan' },
    { id: 'mat-flakt1', name: 'Fläkt', room: 'Matsal', type: 'relay', classes: { on: 'fan' } },
    { id: 'mat-flakt2', name: 'Bordsfläkt', room: 'Matsal', type: 'relay', classes: { on: 'fan' } }
]);

describe('set_light takes a room', function () {
    let house;
    beforeEach(function () { house = makeHandler(ROOMS); });
    afterEach(function () { house.close(); });
    const ids = () => house.sent.map(s => s[0]);

    it('switches every light in it, and nothing that is not one', async function () {
        const out = await house.call('set_light', { room: 'kök', on: false });
        assert.deepStrictEqual(house.sent,
            [['kok-tak', 'on', false], ['kok-iris', 'on', false], ['kok-strip', 'on', false]]);
        assert.deepStrictEqual(out.sent.map(x => x.name), ['Taklampa', 'Iris', 'Lightstrip']);
    });

    it('says which lamps are offline, and commands them all the same', async function () {
        const out = await house.call('set_light', { room: 'Kök', on: false });
        assert.deepStrictEqual(out.offline, [{ room: 'Kök', name: 'Lightstrip' }]);
        assert.ok(ids().includes('kok-strip'));
    });

    it('takes several rooms', async function () {
        await house.call('set_light', { room: ['Hall', 'Sovrum'], on: true });
        assert.deepStrictEqual(house.sent, [['hall-dubbel', 'on1', true], ['hall-dubbel', 'on2', true], ['sov-tak', 'on', true]]);
    });

    it('sends nothing when one of the rooms does not exist, and names those that do', async function () {
        const out = await house.call('set_light', { room: ['Kök', 'Halen'], on: false });
        assert.strictEqual(out.error, 'unknown_room');
        assert.ok(out.message.includes('Halen') && !out.message.includes('Kök'));
        assert.deepStrictEqual(out.rooms, ['Hall', 'Kök', 'Matsal', 'Sovrum', 'Ute', 'Vardagsrum']);
        assert.deepStrictEqual(house.sent, []);
    });

    it('takes every match in the room when a name is given too', async function () {
        await house.call('set_light', { room: 'Vardagsrum', name: 'Play', on: true });
        assert.deepStrictEqual(ids(), ['var-play1', 'var-play2']);
    });

    it('takes a name in several rooms, and sends nothing if one of them lacks it', async function () {
        await house.call('set_light', { room: ['Kök', 'Sovrum'], name: 'Taklampa', on: true });
        assert.deepStrictEqual(ids(), ['kok-tak', 'sov-tak']);
        house.sent.length = 0;
        const out = await house.call('set_light', { room: ['Kök', 'Hall'], name: 'Taklampa', on: true });
        assert.strictEqual(out.error, 'No matching light found');
        assert.deepStrictEqual(house.sent, []);
    });

    it('commands a room once, however often it is named', async function () {
        await house.call('set_light', { room: ['Hall', 'hall'], on: true });
        assert.strictEqual(house.sent.length, 2);
    });

    it('says which of several rooms has a lamp nobody has classed', async function () {
        const out = await house.call('set_light', { room: ['Kök', 'Kontor'], name: 'Taklampa', on: true });
        assert.deepStrictEqual(ids(), ['kok-tak']);
        assert.deepStrictEqual(out.skipped, [{ room: 'Kontor', name: 'Taklampa', reason: 'not classed as a light' }]);
    });

    it('dims what can be dimmed and says what could not', async function () {
        const out = await house.call('set_light', { room: 'Kök', brightness: 30 });
        assert.deepStrictEqual(house.sent, [['kok-iris', 'dim', 30], ['kok-strip', 'dim', 30]]);
        assert.deepStrictEqual(out.skipped, [{ room: 'Kök', name: 'Taklampa', reason: 'no brightness' }]);
    });

    it('leaves the outlet beside the lamp alone', async function () {
        await house.call('set_light', { room: 'Ute', on: false });
        assert.deepStrictEqual(house.sent, [['ute-dubbel', 'on1', false]]);
    });

    it('never reads an empty call as the whole house', async function () {
        for (const args of [{ on: false }, { room: [], on: false }, { room: '', on: false }, { name: '', on: false }]) {
            const out = await house.call('set_light', args);
            assert.ok(out.error, JSON.stringify(args));
        }
        assert.deepStrictEqual(house.sent, []);
    });

    it('asks what to do when only told where', async function () {
        const out = await house.call('set_light', { room: 'Kök' });
        assert.ok(/on, brightness, color_temp or color/.test(out.error));
        assert.deepStrictEqual(house.sent, []);
    });

    it('accepts one room or a list over MCP', async function () {
        for (const room of ['Hall', ['Hall', 'Kök']]) {
            const out = await house.rpc('tools/call', { name: 'set_light', arguments: { room, on: true } });
            assert.ok(!out.result.isError, JSON.stringify(out));
        }
        const bad = await house.rpc('tools/call', { name: 'set_light', arguments: { room: [7], on: true } });
        assert.strictEqual(bad.result.isError, true);
    });
});

describe('set_light waits for the lamps to answer', function () {
    const lamp = (id, extra) => Object.assign({ id, name: id, room: 'Rum', type: 'dimmable' }, extra);
    let house;
    afterEach(function () { house.close(); });
    const timed = async (args, opts) => {
        const t = Date.now();
        const out = await house.call('set_light', args, opts);
        return { out, ms: Date.now() - t };
    };

    it('answers as soon as the last one has, and says they are confirmed', async function () {
        house = makeHandler([lamp('a', { answers: 60 }), lamp('b', { answers: 150 })]);
        const { out, ms } = await timed({ room: 'Rum', on: true });
        assert.ok(ms >= 140 && ms < 700, ms + ' ms');
        assert.ok(!('unconfirmed' in out));
        assert.ok(/^Confirmed/.test(out.note) && /no need to read/i.test(out.note));
    });

    it('names the lamp that stays silent, after a second and a half', async function () {
        house = makeHandler([lamp('a'), lamp('b', { answers: false })]);
        const { out, ms } = await timed({ room: 'Rum', on: true });
        assert.ok(ms >= 1400 && ms < 2200, ms + ' ms');
        assert.deepStrictEqual(out.unconfirmed, [{ room: 'Rum', name: 'b', reason: 'no answer yet' }]);
        assert.ok(!/^Confirmed/.test(out.note));
        assert.strictEqual(out.sent.length, 2);
    });

    it('does not take a lamp that answers something else for one that obeyed', async function () {
        house = makeHandler([lamp('a', { reports: false })]);
        const { out } = await timed({ name: 'a', on: true });
        assert.strictEqual(out.unconfirmed.length, 1);
    });

    it('allows for a dimmer that rounds', async function () {
        house = makeHandler([lamp('a', { reports: 29.8 })]);
        const { out, ms } = await timed({ name: 'a', brightness: 30 });
        assert.ok(!out.unconfirmed && ms < 500, ms + ' ms');
    });

    it('does not wait for a lamp that is offline, or one that never reports', async function () {
        house = makeHandler([lamp('a', { answers: false, state: { 1: false } }), lamp('b', { type: 'mute', answers: false })]);
        const { out, ms } = await timed({ room: 'Rum', on: true });
        assert.ok(ms < 300, ms + ' ms');
        assert.deepStrictEqual(out.offline, [{ room: 'Rum', name: 'a' }]);
        assert.deepStrictEqual(out.unconfirmed, [{ room: 'Rum', name: 'b', reason: 'does not report back' }]);
    });

    it('does not hold up a flow, which commands lamps one after another', async function () {
        house = makeHandler([lamp('a', { answers: false })]);
        const { out, ms } = await timed({ name: 'a', on: true }, { wait: false });
        assert.ok(ms < 100, ms + ' ms');
        assert.ok(!('unconfirmed' in out));
        assert.ok(/not confirmed/.test(out.note));
    });
});

describe('a room is enough for the other tools too', function () {
    let house;
    beforeEach(function () { house = makeHandler(ROOMS); });
    afterEach(function () { house.close(); });

    it('finds the one cover or fan in it', async function () {
        await house.call('control_cover', { room: 'Kök', open: false });
        await house.call('control_fan', { room: 'Sovrum', speed: 0 });
        assert.deepStrictEqual(house.sent, [['kok-gardin', 'pos', 0], ['sov-flakt', 'speed', 0]]);
    });

    it('refuses when there are several', async function () {
        const out = await house.call('control_fan', { room: 'Matsal', speed: 1 });
        assert.strictEqual(out.error, 'ambiguous_name');
        assert.deepStrictEqual(out.matches.map(m => m.id), ['mat-flakt1', 'mat-flakt2']);
        assert.deepStrictEqual(house.sent, []);
    });

    it('counts only what the tool can control as a match', async function () {
        await house.call('control_fan', { name: 'tak', speed: 2 });
        assert.deepStrictEqual(house.sent, [['sov-flakt', 'speed', 2]], 'Taklampa is not a fan');
    });

    it('lists only what it could have controlled when nothing matches', async function () {
        const out = await house.call('control_cover', { room: 'Hall', open: true });
        assert.strictEqual(out.error, 'No matching cover found');
        assert.deepStrictEqual(out.available.map(a => a.room), ['Kök', 'Vardagsrum']);
    });

    it('still explains a thing it found but cannot control', async function () {
        const out = await house.call('control_cover', { name: 'Iris', open: true });
        assert.strictEqual(out.error, 'nothing_to_command');
    });

    it('needs a name, an id or a room', async function () {
        const out = await house.call('control_cover', { open: true });
        assert.strictEqual(out.error, 'No matching cover found');
        assert.deepStrictEqual(house.sent, []);
    });

    it('reads a whole room in short form', async function () {
        const out = await house.call('get_state', { room: 'Sovrum' });
        assert.strictEqual(out.room, 'Sovrum');
        assert.deepStrictEqual(out.devices, [
            { id: 'sov-tak', name: 'Taklampa', alive: true, state: { On: 'no value' } },
            { id: 'sov-flakt', name: 'Takfläkt', alive: true, state: { Speed: 'no value' } }
        ]);
        assert.strictEqual((await house.call('get_state', { room: 'Halen' })).error, 'unknown_room');
    });
});

describe('answers carry no more than they need', function () {
    let house;
    beforeEach(function () {
        house = makeHandler(ROOMS);
        house.groups([{ id: 'g1', name: 'Alla lampor', haType: 'light', stateMembers: 3, commandMembers: 3 }]);
    });
    afterEach(function () { house.close(); });

    it('has no indentation', async function () {
        for (const [tool, args] of [['get_all_states', {}], ['get_all_states', { fields: 'full' }], ['get_groups', {}],
            ['get_state', { id: 'kok-iris' }], ['get_state', { id: 'kok-iris', item_id: 'on' }], ['get_state', { room: 'Kök' }]]) {
            assert.ok(!(await house.raw(tool, args)).includes('\n'), tool + ' ' + JSON.stringify(args));
        }
    });

    it('leaves the groups of the whole house out of an answer about one room', async function () {
        assert.strictEqual((await house.call('get_all_states', {})).groups.length, 1);
        assert.ok(!('groups' in await house.call('get_all_states', { room: 'Kök' })));
    });

    it('tells a lamp from a coffee machine in the item index', async function () {
        const out = await house.call('get_all_states', { fields: 'items', room: 'Kök' });
        const item = id => out.devices.find(d => d.id === id).items[0];
        assert.strictEqual(item('kok-kaffe').device_class, 'appliance');
        assert.ok(!('device_class' in item('kok-iris')));
    });

    it('does not send the model off to look things up first', async function () {
        const { result } = await house.rpc('initialize', {});
        assert.ok(!/when in doubt/i.test(result.instructions));
        assert.ok(!/available tools/i.test(result.instructions));
        assert.ok(/no lookup/i.test(result.instructions));
    });
});

describe('what tools/list says about this house', function () {
    let house;
    afterEach(function () { house.close(); });
    const listed = async () => (await house.rpc('tools/list', {})).result.tools;
    const text = (tools, name) => tools.find(t => t.name === name).description;

    it('names the rooms with lights, in order, and the scenes', async function () {
        house = makeHandler(ROOMS);
        const tools = await listed();
        assert.ok(text(tools, 'set_light').includes('Rooms with lights: Hall, Kök, Matsal, Sovrum, Ute, Vardagsrum.'));
        assert.ok(text(tools, 'control_cover').includes('Rooms with covers: Kök, Vardagsrum.'));
        assert.ok(text(tools, 'activate_scene').includes('Scen helgdag, Scen helgdag i morgon, Scen Natt'));
        assert.deepStrictEqual(house.listTools({ meta: true }).map(t => [t.name, t.description]),
            tools.map(t => [t.name, t.description]), 'an agent in this Node-RED sees the same');
    });

    it('names the groups that take commands', async function () {
        house = makeHandler(ROOMS);
        house.groups([{ id: 'g1', name: 'Alla lampor', stateMembers: 3, commandMembers: 3 },
            { id: 'g2', name: 'Temperatur inne', stateMembers: 4, commandMembers: 0 }]);
        assert.ok(text(await listed(), 'control_group').endsWith('Groups: Alla lampor.'));
    });

    it('leaves the catalog itself alone', async function () {
        const { MCP_TOOLS } = require('../core/mcp-tools');
        const before = JSON.stringify(MCP_TOOLS);
        house = makeHandler(ROOMS, { mcpLoadUpfront: true });
        await listed();
        assert.strictEqual(JSON.stringify(MCP_TOOLS), before);
    });

    it('marks the everyday tools when asked to, and only then', async function () {
        house = makeHandler(ROOMS);
        assert.ok((await listed()).every(t => !('_meta' in t)));
        house.close();
        house = makeHandler(ROOMS, { mcpLoadUpfront: true });
        const marked = tools => tools.filter(t => t._meta && t._meta['anthropic/alwaysLoad'] === true).map(t => t.name).sort();
        const want = ['activate_scene', 'control_cover', 'control_device', 'control_fan', 'get_state', 'set_light'];
        assert.deepStrictEqual(marked(await listed()), want);
        assert.deepStrictEqual(marked(house.listTools({ meta: true })), want);
    });
});

describe('control_device takes a name', function () {
    const SHOP = [
        { id: 'printer',   name: 'Eluttag Printer', room: 'Hobbyrum', type: 'relay', classes: { on: 'appliance' } },
        { id: 'printing',  name: 'Scen Printer Active', type: 'scene' },
        { id: 'kok-el',    name: 'Eluttag Element', room: 'Kök',        type: 'relay', classes: { on: 'appliance' } },
        { id: 'tvatt-el',  name: 'Eluttag Element', room: 'Tvättstuga', type: 'relay', classes: { on: 'appliance' } },
        { id: 'tak',       name: 'Taklampa', room: 'Kök', type: 'relay', classes: { on: 'light' } },
        { id: 'pump',      name: 'Pump', room: 'Källare', type: 'dual', classes: { on1: 'appliance', on2: 'appliance' } },
        { id: 'sensor',    name: 'Läge', room: 'Hall', type: 'readonly' },
        { id: 'lins',      name: 'Spis', room: 'Kök', type: 'relay', classes: { on: 'appliance' }, answers: false }
    ];
    let house;
    beforeEach(function () { house = makeHandler(SHOP); });
    afterEach(function () { house.close(); });

    it('switches the one device with that name, past a scene that shares it', async function () {
        const out = await house.call('control_device', { name: 'printer', on: true });
        assert.deepStrictEqual(house.sent, [['printer', 'on', true]]);
        assert.strictEqual(out.success, true);
        assert.strictEqual(out.name, 'Eluttag Printer');
        assert.strictEqual(out.room, 'Hobbyrum');
        assert.ok(/^Confirmed/.test(out.note));
    });

    it('reads value on/off without an item as on', async function () {
        await house.call('control_device', { name: 'printer', value: 'off' });
        await house.call('control_device', { name: 'printer', value: true });
        assert.deepStrictEqual(house.sent, [['printer', 'on', false], ['printer', 'on', true]]);
    });

    it('refuses a name two devices share, and follows the room', async function () {
        const out = await house.call('control_device', { name: 'element', on: false });
        assert.strictEqual(out.error, 'ambiguous_name');
        assert.deepStrictEqual(house.sent, []);
        await house.call('control_device', { name: 'element', room: 'Kök', on: false });
        assert.deepStrictEqual(house.sent, [['kok-el', 'on', false]]);
    });

    it('does not take a room alone, or nothing at all', async function () {
        for (const args of [{ room: 'Hobbyrum', on: false }, { on: false }, {}]) {
            assert.ok((await house.call('control_device', args)).error, JSON.stringify(args));
        }
        assert.deepStrictEqual(house.sent, []);
    });

    it('asks which item when a device has several switches', async function () {
        const out = await house.call('control_device', { name: 'pump', on: true });
        assert.ok(out.error);
        assert.deepStrictEqual(out.available_items.map(i => i.item_id), ['on1', 'on2']);
        assert.deepStrictEqual(house.sent, []);
        await house.call('control_device', { name: 'pump', item_id: 'on2', on: true });
        assert.deepStrictEqual(house.sent, [['pump', 'on2', true]]);
    });

    it('never writes a read-only switch', async function () {
        const out = await house.call('control_device', { name: 'läge', on: true });
        assert.ok(out.error);
        assert.deepStrictEqual(house.sent, []);
    });

    it('needs to be told what to send', async function () {
        for (const args of [{ name: 'printer' }, { name: 'printer', value: 40 }, { id: 'printer', item_id: 'on' }]) {
            assert.ok((await house.call('control_device', args)).error, JSON.stringify(args));
        }
        assert.deepStrictEqual(house.sent, []);
    });

    it('names the devices when nothing matches', async function () {
        const out = await house.call('control_device', { name: 'finns inte', on: true });
        assert.ok(out.error);
        assert.deepStrictEqual(out.available.map(d => d.id).sort(), ['kok-el', 'lins', 'printer', 'pump', 'tvatt-el']);
    });

    it('works with id, item_id and value as before', async function () {
        const out = await house.call('control_device', { id: 'printer', item_id: 'on', value: 'on' });
        assert.deepStrictEqual(house.sent, [['printer', 'on', true]]);
        assert.strictEqual(out.success, true);
        assert.strictEqual(out.item_id, 'on');
        assert.strictEqual(out.value, 'on');
        assert.ok((await house.call('control_device', { id: 'nej', item_id: 'on', value: 1 })).error);
    });

    it('says so when the device has not answered, and does not wait for hal2Api', async function () {
        const out = await house.call('control_device', { name: 'spis', on: true });
        assert.strictEqual(out.success, true);
        assert.ok(/not/.test(out.note), out.note);
        const started = Date.now();
        await house.call('control_device', { name: 'spis', on: true }, { wait: false });
        assert.ok(Date.now() - started < 500);
    });

    it('names what it can switch in its description, lights left to set_light', async function () {
        const text = (await house.rpc('tools/list')).result.tools.find(t => t.name === 'control_device').description;
        assert.ok(text.includes('Eluttag Printer (Hobbyrum)'), text);
        assert.ok(!text.includes('Taklampa') && !text.includes('Läge') && !text.includes('Scen Printer'), text);
    });
});

describe('describeForHouse', function () {
    const { describeForHouse, MCP_TOOLS } = require('../core/mcp-tools');
    const tool = name => MCP_TOOLS.find(t => t.name === name);

    it('stays under what Claude Code shows of a tool loaded upfront', function () {
        const scenes = Array.from({ length: 900 }, (_, i) => 'Scen nummer ' + i);
        const out = describeForHouse(tool('activate_scene'), { scenes });
        assert.ok(out.description.length <= 4096, String(out.description.length));
        assert.ok(/and \d+ more\.$/.test(out.description));
    });

    it('adds nothing when there is nothing to name', function () {
        assert.strictEqual(describeForHouse(tool('set_light'), { rooms: {} }), tool('set_light'));
        assert.strictEqual(describeForHouse(tool('get_history'), { scenes: ['x'] }), tool('get_history'));
    });
});

describe('the catalog keeps its descriptions short', function () {
    const { MCP_TOOLS } = require('../core/mcp-tools');
    it('stays within what they were cut to in 4.6.0', function () {
        const over = MCP_TOOLS.filter(t => t.description.length > 1500).map(t => t.name + ' ' + t.description.length);
        assert.deepStrictEqual(over, []);
    });
});

describe('analyze_patterns reads what it needs from the database', function () {
    const fs = require('node:fs');
    const os = require('node:os');
    let dir, house;
    before(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hal2-'));
        const db = require('../core/historyDb')(path.join(dir, 'h.sqlite'));
        const at = (ago, h, m) => { const d = new Date(); d.setDate(d.getDate() - ago); d.setHours(h, m, 0, 0); return d.getTime(); };
        const put = (thing_id, item_id, state, ts, source) => db.insert({ thing_id, item_id, state, ts, source });
        put('kaffe', 'on', false, at(41, 0, 0)); put('anna', 'home', true, at(41, 0, 0)); put('hall', 'home', false, at(41, 0, 0));
        for (let ago = 40; ago > 0; ago--) {
            put('kaffe', 'on', true, at(ago, 6, 40 + ago % 10)); put('kaffe', 'on', true, at(ago, 6, 55)); put('kaffe', 'on', false, at(ago, 9, ago));
            put('anna', 'home', false, at(ago, 7, 20 + ago % 9)); put('anna', 'home', true, at(ago, 17, ago));
            for (let i = 0; i < 5; i++) { put('radar', 'dist', ago * 10 + i, at(ago, 7, 20 + i)); }
            put('hall', 'home', true, at(ago, 7, 21)); put('hall', 'home', false, at(ago, 7, 25));
        }
        db.close();
        house = makeHandler([
            { id: 'kaffe', name: 'Kaffemaskin', room: 'Kök', type: 'relay' },
            { id: 'anna', name: 'Anna', type: 'presence' },
            { id: 'hall', name: 'Närvaro', room: 'Hall', type: 'presence' },
            { id: 'radar', name: 'Radar', room: 'Hall', type: 'radar' }
        ], { historyEnabled: true, historyDbPath: path.join(dir, 'h.sqlite'), historyRetentionDays: 90 });
    });
    after(function () {
        if (house) { house.close(); }
        if (dir) { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    it('finds the habit and the person, and not the sensor in the hall', async function () {
        const out = await house.call('analyze_patterns', {});
        assert.strictEqual(out.lookback_days, 90);
        const got = out.suggestions.filter(s => s.holds).map(s => [s.name, s.state, s.suggested_time.slice(0, 2)]);
        assert.ok(got.some(g => g.join() === 'Kaffemaskin,true,06'), JSON.stringify(got));
        assert.ok(got.some(g => g.join() === 'Anna,false,07'), JSON.stringify(got));
        assert.ok(!got.some(g => g[0] === 'Närvaro'));
    });

    it('reads no more than the latest value of what turns out to be a measurement', async function () {
        const out = await house.call('analyze_patterns', {});
        assert.strictEqual(out.analyzed_records, 2 + 40 * 4 + 1);
    });
});

describe('history that cannot be opened', function () {
    const HISTORY = require.resolve('../core/historyDb');
    const on = { historyEnabled: true, historyDbPath: '/no/such/directory/h.sqlite' };
    let house;
    const said = () => house.warnings.filter(w => /^History/.test(w));
    afterEach(function () { if (house) { house.close(); } house = null; });

    it('says what is needed when SQLite is not in this Node, and the house still works', async function () {
        const saved = require.cache[HISTORY];
        require.cache[HISTORY] = { id: HISTORY, filename: HISTORY, loaded: true,
            exports: () => { throw new Error('No such built-in module: node:sqlite'); } };
        try {
            house = makeHandler([{ id: 'lampa', name: 'Lampa', room: 'Kök', type: 'logged', state: { on: true } }], on);
            assert.strictEqual(said().length, 1);
            assert.match(said()[0], /History unavailable.*Node\.js 22\.13.*No such built-in module: node:sqlite/);
            assert.match((await house.call('get_history', { id: 'lampa', item_id: 'on' })).error, /not enabled/);
        } finally {
            if (saved) { require.cache[HISTORY] = saved; } else { delete require.cache[HISTORY]; }
        }
    });

    it('gives the reason when the file cannot be opened', function () {
        house = makeHandler([], on);
        assert.match(said()[0], /History unavailable.*unable to open database file/);
    });
});

describe('the history tools say what caused a change', function () {
    const fs = require('node:fs');
    const os = require('node:os');
    let dir, house;
    const FLOW = { kind: 'flow', node: 'n', name: 'Light up', flow: 'Motion' };
    before(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hal2-'));
        const db = require('../core/historyDb')(path.join(dir, 'h.sqlite'));
        const at = (ago, h, m) => { const d = new Date(); d.setDate(d.getDate() - ago); d.setHours(h, m, 0, 0); return d.getTime(); };
        db.insert({ thing_id: 'lampa', item_id: 'on', state: false, ts: at(31, 0, 0), source: 'external' });
        for (let ago = 30; ago > 0; ago--) {
            db.insert({ thing_id: 'lampa', item_id: 'on', state: true, ts: at(ago, 7, ago % 9), source: 'hal2', origin: Object.assign({}, FLOW, { flow: 'Voice' }) });
            db.insert({ thing_id: 'lampa', item_id: 'on', state: false, ts: at(ago, 9, ago), source: ago === 1 ? 'external' : 'hal2', origin: ago === 1 ? null : FLOW });
        }
        db.close();
        house = makeHandler([{ id: 'lampa', name: 'Lampa', room: 'Kök', type: 'logged' }],
            { historyEnabled: true, historyDbPath: path.join(dir, 'h.sqlite'), historyRetentionDays: 90, historyPersonFlows: 'Shortcuts, voice' });
    });
    after(function () {
        if (house) { house.close(); }
        if (dir) { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    it('get_history gives the cause where there is one, and nothing where there is none', async function () {
        const { data } = await house.call('get_history', { id: 'lampa', item_id: 'on', hours: 72 });
        const [on, off] = data.slice(-2);
        assert.strictEqual(on.cause, 'flow Voice / Light up');
        assert.strictEqual('cause' in off, false);
    });

    it('get_history gives it for a moment as well', async function () {
        const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1); yesterday.setHours(8, 30, 0, 0);
        const { record } = await house.call('get_history', { id: 'lampa', item_id: 'on', at: yesterday.getTime() });
        assert.strictEqual(record.cause, 'flow Voice / Light up');
    });

    it('analyze_patterns takes the flows named on the event handler for a person', async function () {
        const out = await house.call('analyze_patterns', {});
        assert.deepStrictEqual([...new Set(out.suggestions.map(s => s.state))], [true]);
    });
});

describe('hal2EventHandler OAuth metadata', function () {
    it('names the server with Server name, not with the name of the node', function () {
        for (const [config, name] of [[{ mcpServerName: 'Hemma (hal2)' }, 'Hemma (hal2)'], [{}, 'hal2-mcp']]) {
            const h = makeHandler([], config);
            try { assert.strictEqual(h.metadata().resource_name, name); } finally { h.close(); }
        }
    });
});

describe('a refusal is marked as an error', function () {
    let house;
    beforeEach(function () { house = makeHandler(HOUSE); });
    afterEach(function () { house.close(); });

    it('over MCP as isError, with the same text as before', async function () {
        for (const [name, args, error] of [
            ['get_state', { name: 'Finns inte' }, 'Device not found'],
            ['get_state', { name: 'Taklampa' }, 'ambiguous_name'],
            ['get_state', { room: 'Halen' }, 'unknown_room'],
            ['set_light', { name: 'Finns inte', on: true }, 'No matching light found'],
            ['control_device', { name: 'Finns inte', on: true }, 'No matching device found'],
            ['control_fan', { room: 'Kök', speed: 1 }, 'not_configured'],
            ['get_history', { id: 'kok-tak', item_id: 'on' }, 'History is not enabled on this event handler']
        ]) {
            const { result } = await house.rpc('tools/call', { name, arguments: args });
            assert.strictEqual(result.isError, true, name);
            assert.strictEqual(JSON.parse(result.content[0].text).error, error);
        }
        assert.deepStrictEqual(house.sent, []);
    });

    it('not for an answer', async function () {
        for (const [name, args] of [['get_state', { name: 'Eluttag Kaffemaskin' }], ['get_state', { room: 'Kök' }], ['get_all_states', {}],
            ['set_light', { room: 'Kök', on: true }], ['activate_scene', { name: 'Scen Natt' }]]) {
            const { result } = await house.rpc('tools/call', { name, arguments: args });
            assert.ok(!('isError' in result), name);
        }
    });

    it('keeps ok for flows, which read the error in the result', async function () {
        const out = await house.envelope('get_state', { name: 'Finns inte' });
        assert.deepStrictEqual(out, { ok: true, text: '{"error":"Device not found"}', isError: true });
    });
});
