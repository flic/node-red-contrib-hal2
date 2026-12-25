'use strict';
// Which changes are hal2's own doing, and what is kept about where they came from.

const assert = require('node:assert');
const { createCommandLedger, describeOrigin, chainFrom, causeOf } = require('../lib/origin');

const SENDER = { kind: 'flow', node: 'n1' };

function ledger(windowMs) {
    const clock = { t: 1000 };
    const l = createCommandLedger(windowMs === undefined ? 5000 : windowMs, () => clock.t);
    return { clock, mark: (item, value, origin) => l.mark('lamp', item, value, origin || SENDER),
        match: (item, state, status) => l.match('lamp', item, state, !status), ledger: l };
}

describe('lib/origin createCommandLedger', function () {
    it('recognises the answer on the item that was commanded', function () {
        const { mark, match } = ledger();
        mark('on', true);
        assert.deepStrictEqual(match('on', true), { origin: SENDER });
    });

    it('recognises the answer on another item: a brightness that lights the lamp', function () {
        const { mark, match } = ledger();
        mark('dim', 100);
        assert.deepStrictEqual(match('on', true), { origin: SENDER });
    });

    it('recognises every answer within the window, not only the first', function () {
        const { mark, match } = ledger();
        mark('dim', 100);
        assert.ok(match('dim', 100));
        assert.ok(match('on', true));
        assert.ok(match('dim', 99));
    });

    it('lets go of the command when the window has passed', function () {
        const { clock, mark, match } = ledger();
        mark('on', true);
        clock.t += 5001;
        assert.strictEqual(match('on', true), null);
    });

    it('takes an answer against the command as somebody else', function () {
        const { mark, match } = ledger();
        mark('on', true);
        assert.strictEqual(match('on', false), null);
        mark('dim', 0);
        assert.ok(match('on', false));
    });

    it('takes off after a brightness as somebody else', function () {
        const { mark, match } = ledger();
        mark('dim', 60);
        assert.strictEqual(match('on', false), null);
    });

    it('finds the command that agrees when two opposite ones are in flight', function () {
        const { mark, match } = ledger();
        const off = { kind: 'flow', node: 'off' }, on = { kind: 'flow', node: 'on' };
        mark('on', false, off);
        mark('on', true, on);
        assert.deepStrictEqual(match('on', false), { origin: off });
        assert.deepStrictEqual(match('on', true), { origin: on });
    });

    it('prefers the command on the same item over a later one on another', function () {
        const { mark, match } = ledger();
        const a = { kind: 'flow', node: 'a' }, b = { kind: 'flow', node: 'b' };
        mark('on', true, a);
        mark('dim', 50, b);
        assert.deepStrictEqual(match('on', true), { origin: a });
    });

    it('leaves a read-only item alone: a reading is not an answer', function () {
        const { mark, match } = ledger();
        mark('on', true);
        assert.strictEqual(match('motion', true, true), null);
    });

    it('does not let a command on one thing explain another', function () {
        const { mark, ledger: l } = ledger();
        mark('on', true);
        assert.strictEqual(l.match('other', 'on', true, true), null);
    });

    it('does nothing with a window of 0', function () {
        const { mark, match } = ledger(0);
        mark('on', true);
        assert.strictEqual(match('on', true), null);
    });

    it('matches without an origin when the sender is unknown', function () {
        const { ledger: l } = ledger();
        l.mark('lamp', 'on', true, null);
        assert.deepStrictEqual(l.match('lamp', 'on', true, true), { origin: null });
    });

    it('forgets old commands, so the ledger does not grow', function () {
        const { clock, mark, ledger: l } = ledger();
        mark('on', true);
        clock.t += 5001;
        l.sweep();
        assert.strictEqual(l.size(), 0);
    });
});

describe('lib/origin describeOrigin', function () {
    const flowName = z => ({ tab1: 'Motion' })[z];

    it('names the node and its flow', function () {
        assert.deepStrictEqual(describeOrigin({ type: 'hal2Action', name: 'Light up', id: 'n1', z: 'tab1' }, flowName),
            { kind: 'flow', node: 'n1', name: 'Light up', flow: 'Motion' });
    });

    it('keeps what started the flow', function () {
        const trigger = { thing: 's1', name: 'Sensor', item: 'motion', value: true };
        const root = { kind: 'mcp', tool: 'activate_scene' };
        assert.deepStrictEqual(describeOrigin({ type: 'hal2Action', id: 'n1', trigger, root }, flowName),
            { kind: 'flow', node: 'n1', trigger, root });
    });

    it('says which tool and which verified login', function () {
        assert.deepStrictEqual(describeOrigin({ type: 'MCP tool', name: 'set_light', sub: 'abc' }, flowName),
            { kind: 'mcp', tool: 'set_light', sub: 'abc' });
        assert.deepStrictEqual(describeOrigin({ type: 'MCP tool', name: 'set_light' }, flowName),
            { kind: 'mcp', tool: 'set_light' });
    });

    it('says which API node and tool', function () {
        assert.deepStrictEqual(describeOrigin({ type: 'hal2Api', name: 'Remote', id: 'a1', z: 'tab1', tool: 'set_light' }, flowName),
            { kind: 'api', tool: 'set_light', node: 'a1', name: 'Remote', flow: 'Motion' });
    });

    it('looks through a group to whoever commanded it', function () {
        assert.deepStrictEqual(describeOrigin({ type: 'group', name: 'All lamps', id: 'g1', by: { type: 'MCP tool', name: 'control_group', sub: 'abc' } }, flowName),
            { kind: 'mcp', tool: 'control_group', sub: 'abc', group: 'All lamps' });
        assert.deepStrictEqual(describeOrigin({ type: 'group', name: 'All lamps', id: 'g1' }, flowName),
            { kind: 'group', group: 'All lamps' });
    });

    it('has nothing to say about an unknown sender', function () {
        assert.strictEqual(describeOrigin(undefined, flowName), null);
    });
});

describe('lib/origin chainFrom', function () {
    it('takes the trigger and root an event put on the message', function () {
        const hal2 = { trigger: { thing: 's1', item: 'on', value: true }, root: { kind: 'mcp', tool: 'x' } };
        assert.deepStrictEqual(chainFrom({ hal2 }), hal2);
    });

    it('ignores anything else a message calls hal2', function () {
        for (const msg of [undefined, {}, { hal2: 'x' }, { hal2: { trigger: 'x', root: [1] } }, { hal2: { origin: {} } }]) {
            assert.deepStrictEqual(chainFrom(msg), {});
        }
    });
});

describe('lib/origin causeOf', function () {
    it('says in short what did it and what set it off', function () {
        assert.strictEqual(causeOf({ kind: 'flow', node: 'n', name: 'Light up', flow: 'Motion', trigger: { thing: 't', name: 'PIR', item: 'm', value: true } }),
            'flow Motion / Light up, set off by PIR = true');
        assert.strictEqual(causeOf({ kind: 'mcp', tool: 'set_light', sub: 'abc' }), 'tool set_light');
        assert.strictEqual(causeOf({ kind: 'api', node: 'n', tool: 'set_light', flow: 'Voice' }), 'flow Voice, tool set_light');
        assert.strictEqual(causeOf({ kind: 'flow', node: 'n1' }), 'flow node n1');
        assert.strictEqual(causeOf({ kind: 'group', group: 'All' }), 'group All');
    });

    it('names where a longer chain began', function () {
        assert.strictEqual(causeOf({ kind: 'flow', flow: 'Events', name: 'Night', trigger: { thing: 's', name: 'Night scene', item: 'a', value: true },
            root: { kind: 'mcp', tool: 'activate_scene' } }), 'flow Events / Night, set off by Night scene = true, begun by tool activate_scene');
    });

    it('has nothing to say without an origin', function () {
        assert.strictEqual(causeOf(null), undefined);
    });
});
