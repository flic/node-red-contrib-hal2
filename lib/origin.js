'use strict';
// Where a change came from. A command is noted when it goes out and matched against what the
// thing reports for a short while after; the sender it carried becomes the change's origin.
// Everything here is about hal2's own doing. A change nothing here explains has no origin, which
// means a switch, another app or the device itself, and those cannot be told apart.

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

// Whether a commanded value can have led to the reported one. Only on/off can be contradicted: a
// brightness that settles at 99 of 100 is still the answer. A level above 0 means on, on this
// item or on another of the same thing; text (a colour, "toggle") says nothing about direction.
function agrees(value, state) {
    if (typeof state !== 'boolean') { return true; }
    if (typeof value === 'boolean') { return value === state; }
    if (typeof value === 'number')  { return (value > 0) === state; }
    return true;
}

function createCommandLedger(windowMs, now) {
    now = now || Date.now;
    const commands = new Map();     // thing id → [{ item, value, origin, expiresAt }], oldest first

    const live = thingId => {
        const t = now();
        const list = (commands.get(thingId) || []).filter(c => c.expiresAt > t);
        if (list.length) { commands.set(thingId, list); } else { commands.delete(thingId); }
        return list;
    };

    return {
        mark(thingId, itemId, value, origin) {
            if (!(windowMs > 0)) { return; }
            commands.set(thingId, live(thingId).concat({ item: itemId, value, origin: origin || null, expiresAt: now() + windowMs }));
        },
        // { origin } when a command explains the state, else null. The latest command on the item
        // itself comes first, then the latest on the thing, because a lamp commanded by its
        // brightness reports On as well. The command stays: one command can have several answers.
        // commandable: false for an item that only reports; a reading is no answer to a command.
        match(thingId, itemId, state, commandable) {
            const list = live(thingId).reverse().filter(c => agrees(c.value, state));
            const hit = list.find(c => c.item === itemId) || (commandable ? list[0] : undefined);
            return hit ? { origin: hit.origin } : null;
        },
        sweep() { for (const id of [...commands.keys()]) { live(id); } },
        clear() { commands.clear(); },
        size()  { return commands.size; }
    };
}

// The sender a command carried (lib/common.js senderOf, a tool, a group) as it is stored.
// flowName: a flow's id → its label, or nothing.
function describeOrigin(source, flowName) {
    if (!source) { return null; }
    if (typeof source === 'string') { return { kind: 'flow', name: source }; }
    if (source.type === 'group') {
        return Object.assign(describeOrigin(source.by, flowName) || { kind: 'group' }, { group: source.name || source.id });
    }
    if (source.type === 'MCP tool') {
        return Object.assign({ kind: 'mcp', tool: source.name }, source.sub ? { sub: source.sub } : {});
    }
    const flow = source.z && flowName ? flowName(source.z) : undefined;
    return Object.assign(
        source.type === 'hal2Api' ? { kind: 'api', tool: source.tool } : { kind: 'flow' },
        { node: source.id },
        source.name ? { name: source.name } : {},
        flow ? { flow } : {},
        source.trigger ? { trigger: source.trigger } : {},
        source.root ? { root: source.root } : {}
    );
}

// What an event node says about the change it reports, for the message it sends. The root is
// where the whole chain began, so a scene set by a person is told from one set by the clock.
function chainOf(event, trigger) {
    const origin = event && event.hal2 && event.hal2.origin;
    return Object.assign({ trigger }, origin ? { root: origin.root || origin } : {});
}

// The same, read back from a message on its way into an action.
function chainFrom(msg) {
    const h = msg && msg.hal2;
    if (!isObject(h)) { return {}; }
    return Object.assign({}, isObject(h.trigger) ? { trigger: h.trigger } : {}, isObject(h.root) ? { root: h.root } : {});
}

// An origin in a few words, for whoever reads the history: it is repeated on every record.
function causeOf(origin) {
    if (!isObject(origin)) { return undefined; }
    const by = o => {
        if (o.kind === 'mcp') { return 'tool ' + o.tool; }
        if (o.kind === 'group') { return 'group ' + o.group; }
        const flow = 'flow ' + ([o.flow, o.name].filter(Boolean).join(' / ') || 'node ' + o.node);
        return o.kind === 'api' && o.tool ? flow + ', tool ' + o.tool : flow;
    };
    const t = origin.trigger;
    return by(origin) + (t ? ', set off by ' + (t.name || t.thing) + ' = ' + t.value : '') +
        (origin.root ? ', begun by ' + by(origin.root) : '');
}

module.exports = { createCommandLedger, describeOrigin, chainOf, chainFrom, causeOf };
