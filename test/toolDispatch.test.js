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
    dimmable: [{ id: 'on', name: 'On', haType: 'light' }, { id: 'dim', name: 'Brightness', haType: 'dimmer' }],
    relay   : [{ id: 'on', name: 'On', haType: 'switch' }],
    dual    : [{ id: 'on1', name: 'On1', haType: 'switch' }, { id: 'on2', name: 'On2', haType: 'switch' }],
    scene   : [{ id: 'active', name: 'Active', haType: 'scene' }]
};

// things: [{ id, name, room, type, classes: { itemId: class }, labels: { itemName: label } }]
function makeHandler(things, config) {
    const nodes = {};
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
                for (const m of ['status', 'debug', 'log', 'warn', 'error', 'trace']) { node[m] = () => {}; }
            },
            getNode: id => nodes[id] || null,
            eachNode: fn => things.forEach(t => fn({ id: t.id, type: 'hal2Thing' })),
            registerType: (name, fn) => { if (name === 'hal2EventHandler') { construct = fn; } }
        },
        events: new EventEmitter(),
        util: { generateId: () => 'id', cloneMessage: m => JSON.parse(JSON.stringify(m)) },
        settings: {},
        httpNode: { get() {}, post() {}, use() {} },
        httpAdmin: { get() {}, post() {}, delete() {}, use() {} },
        auth: { needsPermission: () => (() => {}) },
        library: { register() {} }
    };
    delete require.cache[require.resolve(HANDLER)];
    require(HANDLER)(RED);

    const rooms = [...new Set(things.map(t => t.room).filter(Boolean))].map(name => ({ id: 'room-' + name, name }));
    const handler = {};
    construct.call(handler, Object.assign({ id: 'eh1', name: 'EH', heartbeat: 0, maxlisteners: 0, rooms }, config));
    nodes.eh1 = handler;

    const sent = [];
    for (const t of things) {
        nodes[t.id] = {
            id: t.id, type: 'hal2Thing', name: t.name, room: t.room ? 'room-' + t.room : '',
            eventHandler: handler, state: {}, last_change: {}, alive: true,
            // A label is an attribute named after the item it labels.
            thingType: {
                id: 'tt-' + t.type, name: t.type, items: TYPES[t.type],
                attributes: Object.keys(t.labels || {}).map(name => ({ id: name, name }))
            },
            attributes: Object.entries(t.labels || {}).map(([id, val]) => ({ id, val })),
            itemFacts: Object.entries(t.classes || {}).map(([item, value]) => ({ kind: 'device_class', item, value }))
        };
        handler.on('command_' + t.id, (item, value) => sent.push([t.id, item, value]));
    }
    return {
        sent,
        // Stops the handler's timers, which otherwise keep mocha running after the last test.
        close: () => handler.emit('close'),
        call: async (tool, args) => JSON.parse((await handler.callTool(tool, args)).text)
    };
}

const HOUSE = [
    { id: 'kok-tak',     name: 'Taklampa', room: 'Kök',        type: 'relay', classes: { on: 'light' } },
    { id: 'sov-tak',     name: 'Taklampa', room: 'Sovrum',     type: 'relay', classes: { on: 'light' } },
    { id: 'kontor-tak',  name: 'Taklampa', room: 'Kontor',     type: 'relay' },               // nobody said what it drives
    { id: 'kok-kaffe',   name: 'Eluttag Kaffemaskin', room: 'Kök', type: 'relay', classes: { on: 'appliance' } },
    { id: 'maja-fonster', name: 'Fönster',   room: 'Maja',       type: 'dimmable' },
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
        assert.strictEqual(out.success, true);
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
        assert.deepStrictEqual(house.sent, [['maja-fonster', 'on', true]]);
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
            ['kok-tak', 'sov-tak', 'maja-fonster', 'var-fonster', 'hall-dubbel']);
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
