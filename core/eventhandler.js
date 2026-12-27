const http            = require('http');
const https           = require('https');
const crypto          = require('crypto');
const analyzePatterns = require('./analyzePatterns');
const common          = require('../lib/common');
const { createMcpAuth } = require('./mcp-auth');
const oauthDiscovery = require('../lib/oauth-discovery');
const { createHttpGuards, hostFilter, hostRegistry, removeOwnedRoutes } = require('../lib/httpGuards');
const { validateArgs, withoutNulls, unsupportedKeywords, invalidPatterns } = require('../lib/schema');

const {
    MCP_TOOLS, toolClass,
    TOOL_HARDWARE_REQUIREMENTS, expandHaTypeFilter, deriveCategories,
    itemMatchesHaTypeFilter, takesLightCommand, writesOnOff, resolveLights, lightCommands, tookValue, asksLightFor, unknownRoom, roomsOf, roomState,
    serverInstructions, describeForHouse, markUpfront, nothingToCommand, itemSatisfies, fanValue, presenceIdentity, resolveByName, projectDevices
} = require('./mcp-tools');
const { createToolGate, requiredScopeChallenge,
        advertisedScopes, visibleTools,
        gateReadsClaim } = require('../lib/claim-gate');
const toolResult = require('../lib/tool-result');
const groupAggregate = require('../resources/group-aggregate');
const groupTools = require('../lib/group-tools');
const { createCommandLedger, describeOrigin, causeOf } = require('../lib/origin');

// How long set_light and control_device wait for an answer. Lamps have within about a second; a model that is
// told nothing reads them back instead, at two seconds or more a time.
const CONFIRM_MS = 1500;
const CONFIRM_POLL_MS = 50;

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function httpGet(url, headers) {
    return new Promise((resolve, reject) => {
        const u    = new URL(url);
        const lib  = u.protocol === 'https:' ? https : http;
        const opts = {
            hostname : u.hostname,
            port     : u.port || (u.protocol === 'https:' ? 443 : 80),
            path     : u.pathname + (u.search || ''),
            method   : 'GET',
            headers  : headers || {}
        };
        const req = lib.request(opts, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try   { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
                catch { resolve({ status: res.statusCode, body: data }); }
            });
        });
        req.on('error', reject);
        req.end();
    });
}

// Every name the built-in dispatchers answer to. A dynamic hal2MCPIn tool with one of
// these names would register fine but never fire — node.callTool tries the built-ins
// first — so registration refuses it loudly instead (see registerMCPTool).
const BUILTIN_TOOL_NAMES = new Set([
    ...MCP_TOOLS.map(t => t.name),
    'control_light'   // undocumented alias of set_light, accepted by the dispatcher
]);

// The built-in tools' input schemas by name, checked before a call on the MCP route is run.
const BUILTIN_SCHEMAS = new Map(MCP_TOOLS.map(t => [t.name, t.inputSchema]));

// ── EventHandler node ─────────────────────────────────────────────────────────

module.exports = function(RED) {

    function hal2EventHandler(config) {
        RED.nodes.createNode(this, config);

        this.host           = config.name;
        // Exposed so other nodes (e.g. hal2Emit) can read it off the resolved EventHandler
        // instance — internally this is only ever read off the closed-over `config`.
        this.locationName   = config.locationName || '';
        this.contextStore   = config.contextStore;
        this.maxlisteners   = config.maxlisteners;
        this.heartbeat      = config.heartbeat;
        this.groups         = config.groups || [];
        this.ingressLibrary = config.ingressLibrary || [];
        this.egressLibrary  = config.egressLibrary  || [];

        if (typeof this.contextStore === 'undefined') { this.contextStore = ''; }

        const node  = this;

        // ── Dynamic MCP tool registry (used by hal2MCPIn / hal2MCPOut) ─────────

        // Null-prototype: tool names arrive from remote callers in tools/call, and a plain
        // {} resolves names like "__proto__" or "constructor" through the prototype chain —
        // past the "Unknown tool" check and into a listener-less 30 s hang.
        node.mcpRegisteredTools = Object.create(null);
        node.mcpPendingCalls    = Object.create(null);

        // ── Shared function library lookup helpers ────────────────────────────

        node.findIngressFn = function (id) {
            return (node.ingressLibrary || []).find(f => f.id === id);
        };
        node.findEgressFn = function (id) {
            return (node.egressLibrary || []).find(f => f.id === id);
        };

        // opts.access: 'read' or 'write' (the default) — which of the read and write gates a call
        // must clear, as for the built-in tools. opts.validate: false lets a tool take arguments
        // its schema does not describe; checked against the schema otherwise (lib/schema.js).
        node.registerMCPTool = function (toolName, description, schema, timeoutSec, requiredValue, ownerId, opts) {
            const access   = opts && opts.access === 'read' ? 'read' : 'write';
            const validate = !(opts && opts.validate === false);
            // A built-in name is refused, not shadowed: callTool dispatches to the built-ins
            // before the dynamic registry, so a flow behind this name would never run — and
            // registering it anyway would list the same name twice in tools/list.
            if (BUILTIN_TOOL_NAMES.has(toolName)) {
                node.warn('MCP tool "' + toolName + '" collides with a built-in tool of the same name — '
                    + 'the built-in always wins, so this flow would never be called. Rename the tool.');
                return;
            }
            // Duplicate names are a silent conflict: the registry entry is overwritten but
            // BOTH hal2MCPIn listeners keep firing, so one call runs two flows and whichever
            // hal2MCPOut answers first wins. Say so rather than debug it in production.
            const existing = node.mcpRegisteredTools[toolName];
            if (existing && existing.ownerId !== ownerId) {
                node.warn('MCP tool "' + toolName + '" is registered by more than one hal2MCPIn node — '
                    + 'each call will run every one of those flows, with unpredictable results. '
                    + 'Rename the tools so each name is unique.');
            }
            // Said once, at registration: a keyword the validator does not check would otherwise
            // look like a constraint that holds.
            const unchecked = validate ? unsupportedKeywords(schema) : [];
            if (unchecked.length) {
                node.warn('MCP tool "' + toolName + '": the input schema uses ' + unchecked.join(', ')
                    + ', which argument validation does not check. Everything else in it is checked.');
            }
            const broken = validate ? invalidPatterns(schema) : [];
            if (broken.length) {
                node.warn('MCP tool "' + toolName + '": the input schema\'s pattern ' + broken.join(', ')
                    + ' is not a valid regular expression, so every call naming that argument is refused. Fix the pattern.');
            }
            node.mcpRegisteredTools[toolName] = {
                description, schema, timeoutMs: (timeoutSec || 30) * 1000,
                requiredValue: requiredValue || '', access, validate, ownerId
            };
            node.log('MCP tool registered: ' + toolName);
        };

        node.unregisterMCPTool = function (toolName, ownerId) {
            // Only the registering node may remove its entry — when two hal2MCPIn nodes
            // collide on a name, deleting the loser must not tear down the survivor.
            const entry = node.mcpRegisteredTools[toolName];
            if (!entry) { return; }
            if (ownerId !== undefined && entry.ownerId !== undefined && entry.ownerId !== ownerId) { return; }
            delete node.mcpRegisteredTools[toolName];
            node.log('MCP tool unregistered: ' + toolName);
        };

        node.resolveMCPCall = function (callId, text) {
            const pending = node.mcpPendingCalls[callId];
            if (!pending) { node.warn('resolveMCPCall: no pending call for ' + callId); return; }
            clearTimeout(pending.timer);
            delete node.mcpPendingCalls[callId];
            pending.resolve(text);
        };
        let   hbList = [];

        node.debug("Max listeners set to " + node.maxlisteners);
        node.setMaxListeners(Number(node.maxlisteners));

        // ── Heartbeat ─────────────────────────────────────────────────────────

        // The sweep itself lives in lib/common.js (checkHeartbeats) so the transition logic
        // is unit-tested; this is glue binding it to the live registry and clock.
        function checkHeartbeat() {
            common.checkHeartbeats(hbList, id => RED.nodes.getNode(id), Date.now(), m => node.debug(m));
        }

        if (this.heartbeat) {
            node.debug("Heartbeat check interval set to " + node.heartbeat);
            // Keep refs so both timers can be cleared on close — otherwise every redeploy
            // leaks a live interval that keeps running against stale nodes.
            node.hbTimeout  = setTimeout(checkHeartbeat, 5000);
            node.hbInterval = setInterval(checkHeartbeat, this.heartbeat * 1000);
        }

        node.registerHeartbeat = function (id, ttl) {
            hbList.push({ id, ttl });
            node.debug("Added heartbeat TTL check for " + id);
        };

        node.unregisterHeartbeat = function (id) {
            hbList = hbList.filter(hb => hb.id !== id);
            node.debug("Removed heartbeat TTL check for " + id);
        };

        // ── History ───────────────────────────────────────────────────────────

        let historyDb = null;

        if (config.historyEnabled && config.historyDbPath) {
            const retentionMs = (Number(config.historyRetentionDays) || 30) * 24 * 60 * 60 * 1000;
            try {
                const createHistoryDb = require('./historyDb');
                historyDb = createHistoryDb(config.historyDbPath);
                node.log('History enabled (SQLite), db: ' + config.historyDbPath);

                const pruneHistory = () => {
                    const n = historyDb.prune(Date.now() - retentionMs);
                    if (n > 0) { node.log('History pruned ' + n + ' records'); }
                };
                pruneHistory();
                const historyPruneInterval = setInterval(pruneHistory, 60 * 60 * 1000);
                node.on('close', () => {
                    clearInterval(historyPruneInterval);
                    historyDb.close();
                    historyDb = null;
                });
            } catch (err) {
                node.warn('History unavailable (it needs Node.js 22.13 or later, and a database file it can open): ' + err.message);
                historyDb = null;
            }
        }

        // ── Hal2 command correlation ──────────────────────────────────────────
        // When hal2 issues a command via publishCommand, it is noted for a short window. What
        // the thing reports in that window, on the commanded item or another, is then attributed
        // to hal2 (source='hal2') and to the sender (origin), unless it contradicts the command.
        // lib/origin.js holds the rules.

        const correlationCfg = Number(config.hal2CorrelationMs);
        node.hal2CorrelationMs   = Number.isFinite(correlationCfg) && correlationCfg >= 0 ? correlationCfg : 5000;
        const commandLedger = createCommandLedger(node.hal2CorrelationMs);
        const correlationCleanupInterval = setInterval(() => commandLedger.sweep(), 60_000);

        // A flow's id → its label. A node inside a subflow instance has the instance's id, which
        // is named by the instance or by the subflow itself. Read once per deploy.
        let flowNames = null;
        const forgetFlowNames = () => { flowNames = null; };
        RED.events.on('flows:started', forgetFlowNames);
        const flowName = (z) => {
            if (!flowNames) {
                flowNames = new Map();
                RED.nodes.eachNode(cfg => {
                    const type = String(cfg.type || '');
                    if (type === 'tab')                    { flowNames.set(cfg.id, cfg.label || ''); }
                    else if (type === 'subflow')           { flowNames.set(cfg.id, cfg.name || ''); }
                    else if (type.startsWith('subflow:')) { flowNames.set(cfg.id, cfg.name || { of: type.slice(8) }); }
                });
            }
            const found = flowNames.get(z);
            return (found && found.of ? flowNames.get(found.of) : found) || undefined;
        };

        node.on('close', () => {
            clearInterval(correlationCleanupInterval);
            RED.events.removeListener('flows:started', forgetFlowNames);
            commandLedger.clear();
        });

        // ── Event bus ─────────────────────────────────────────────────────────

        node.subscribe = function (event, id, listener) {
            const eventStr = event + "_" + id;
            this.addListener(eventStr, listener);
            node.debug("Added listener for event " + eventStr + ", count: " + this.listenerCount(eventStr));
        };

        node.unsubscribe = function (event, id, listener) {
            const eventStr = event + "_" + id;
            this.removeListener(eventStr, listener);
            node.debug("Removed listener for event " + eventStr);
        };

        // `source` says who is asking — { type, name, id, z } of the sending node, or a plain
        // label. It rides along to the listener so a refusal there can name the sender, and it
        // becomes the origin of the change the command leads to.
        node.publishCommand = function (id, itemid, payload, source) {
            // Normalise string on/off/true/false to boolean
            if (payload === 'on'  || payload === 'true')  payload = true;
            if (payload === 'off' || payload === 'false') payload = false;
            node.debug('publishCommand: thing=' + id + ', item=' + itemid + ', payload=' + JSON.stringify(payload) + ', listeners=' + this.listenerCount("command_" + id));

            commandLedger.mark(id, itemid, payload, describeOrigin(source, flowName));
            this.emit("command_" + id, itemid, payload, source);
        };

        node.publishUpdate = function (thingtypeid, thingid, itemid, payload, logtype) {
            const thingType = thingtypeid ? RED.nodes.getNode(thingtypeid) : null;
            const item = thingType && thingType.items ? thingType.items.find(i => i.id === itemid) : null;
            const changed = payload.state !== payload.laststate;
            const logged = !!(historyDb && item && item.history && (item.historyAllUpdates || changed));
            if (item && (changed || logged)) {
                const cause = (logtype === 'ingress' || logtype === 'egress')
                    ? commandLedger.match(thingid, itemid, payload.state, item.type !== 'status') : null;
                const origin = cause && cause.origin;
                // On the event before anyone hears it: an event node passes it on to the flow
                // it starts, and that flow's commands then say where the chain began.
                if (changed && origin) { payload.hal2 = { origin }; }
                if (logged) {
                    let source = 'external';
                    if (logtype === 'heartbeat') {
                        source = 'heartbeat';
                    } else if (logtype === 'egress' || cause) {
                        source = 'hal2';
                    }
                    historyDb.insert({ thing_id: thingid, item_id: itemid, state: payload.state, ts: Date.now(), source, origin });
                }
            }
            if (thingtypeid !== null) {
                node.debug("Update event: Thingtype " + thingtypeid + " Item " + itemid);
                this.emit("update_" + thingtypeid, thingtypeid, thingid, itemid, payload);
            }
            node.debug("Update event: Thing " + thingid + " Item " + itemid);
            this.emit("update_" + thingid, thingtypeid, thingid, itemid, payload);
        };

        node.queryHistory = function (thingid, itemid, fromMs, toMs, cb) {
            if (!historyDb) { cb(null, []); return; }
            historyDb.queryHistory(thingid, itemid, fromMs, toMs, cb);
        };

        // The changes of the given [thingId, itemId] pairs, in time order. One item at a time, with the event
        // loop in between: read in one go, a month of a real house stopped Node-RED for eight seconds.
        node.queryHistoryChanges = async function (pairs, fromMs, toMs, maxStates) {
            const out = [];
            for (const [thingId, itemId] of pairs) {
                if (!historyDb) { break; }
                for (const rec of historyDb.queryChanges(thingId, itemId, fromMs, toMs, maxStates)) { out.push(rec); }
                await new Promise(resolve => setImmediate(resolve));
            }
            return out.sort((a, b) => a.ts - b.ts);
        };

        node.publishLog = function (payload) {
            node.debug("Log event");
            this.emit("log_", payload);
        };

        // ── Group engine ────────────────────────────────────────────────────────
        // Groups are no longer separate nodes. Their identity (name, haType, notes,
        // ratelimit, aggregate) lives here on the EventHandler; membership lives per item
        // on each hal2Thing (thing.groups = [{item, group}]). This engine resolves
        // membership and wires, per group: a command listener that broadcasts to members,
        // and update listeners that maintain the group's own value and emit it.
        //
        // A group with an `aggregate` function has a state of its own, computed from its
        // members and shaped exactly like a hal2Thing item's — state/laststate, its own
        // last_update/last_change — so hal2Event, hal2Value, hal2Gate and hal2Bayes can
        // read a group wherever they can read a thing.

        node.groupWirings = [];
        // groupId -> { state, laststate, last_update, last_change, members, live, fn, name }
        // Restored so laststate and last_change survive a restart, the same way a thing
        // persists its own (core/thing.js:52-55). The values themselves are recomputed from
        // live members at startup regardless.
        const groupContext = node.context();
        node.groupState = groupContext.get('groupState', node.contextStore) || {};
        function persistGroupState() {
            groupContext.set('groupState', node.groupState, node.contextStore);
        }

        const commandCapableItem = common.commandCapableItem;
        const statusCapableItem  = common.statusCapableItem;

        // The reserved heartbeat item. It is never aggregated, but a change to it flips a
        // member in or out of every group it belongs to, so it has to trigger a recompute.
        const HEARTBEAT_ITEM = '1';

        // Read by hal2Value / hal2Gate / hal2Bayes. Returns undefined for an unknown group
        // or one with no value configured, which reads as "nothing to compare" everywhere.
        node.getGroupState = function (groupId) {
            return node.groupState[groupId];
        };

        // The registry as the MCP tools need it: every group, including the command-only ones
        // that have no state record at all. Membership only changes on deploy, so wireGroups
        // fills this in once; liveness is read per call from the state record, which tracks it.
        node.groupInfo = [];
        node.getGroups = function () { return node.groupInfo; };

        // Rooms are a flat registry on this handler: id → name. The tools report and filter on the
        // name, never the id — an id is an editor concern, and an assistant asked about "Kontor"
        // should not have to learn one.
        const roomNames = () => {
            const map = new Map();
            for (const r of (Array.isArray(config.rooms) ? config.rooms : [])) {
                if (r && r.id && r.name) { map.set(r.id, r.name); }
            }
            return map;
        };
        node.getRooms = function () {
            return (Array.isArray(config.rooms) ? config.rooms : []).map(r => ({ id: r.id, name: r.name, notes: r.notes || '' }));
        };
        // Resolved once. The registry only changes on deploy, and this is read on every message a
        // Thing emits — rebuilding the map per message would be a map per message. Returns '' for
        // a Thing with no room, which is a complete answer and not a gap.
        const roomNameById = roomNames();
        node.getRoomName = function (roomId) {
            return (roomId && roomNameById.get(roomId)) || '';
        };
        // groupId → send(payload) → { queued, skipped }. Rebuilt by wireGroups on every deploy.
        node.groupCommanders = {};
        // groupId → read(fn) → { value, live, members }. The configured function is only a
        // default: the same members answer different questions depending on which function is
        // asked for — "any true" says whether a lamp is on, "all true" says whether the command
        // to turn them all on worked. Both are one read away from the same group.
        node.groupReaders = {};
        // Public: read a group with whichever function the caller wants, computed now. Returns
        // undefined for an unknown group, and a { value } that is undefined when the function
        // does not fit the members — which every consumer already treats as "no value".
        node.readGroup = function (groupId, fn) {
            const read = node.groupReaders[groupId];
            if (!read) { return undefined; }
            const out = read(fn);
            // A tracked record exists for every function the group's HAType can serve, so the
            // timestamps and provenance are the real ones rather than something derived at
            // read time — which could not be right for min, max or anyTrue.
            const rec = node.groupState[groupId + '|' + fn];
            if (rec) {
                out.laststate       = rec.laststate;
                out.last_update     = rec.last_update;
                out.last_change     = rec.last_change;
                out.source          = rec.source;
                out.last_changed_by = rec.last_changed_by;
            }
            return out;
        };

        // groupId -> { ratelimit, aggregate, name, haType, notes, tags } from the registry.
        function buildGroupDefs() {
            const defs = new Map();
            for (const g of node.groups) {
                if (!g || !g.id) continue;
                defs.set(g.id, {
                    ratelimit: Number(g.ratelimit) || 0,
                    // Derived, never configured: one choice could not serve every reader, so the
                    // readers choose and this is only what the group reports unasked. null for a
                    // HAType with no opinion, which is more honest than picking one for it.
                    aggregate: groupAggregate.defaultFunction(g.haType),
                    name: g.name || g.id,
                    haType: g.haType || '',
                    notes: g.notes || '',
                    tags: Array.isArray(g.tags) ? g.tags : []
                });
            }
            return defs;
        }

        function buildGroupMembers() {
            // groupId -> [{ thing, item }]
            const members = new Map();
            const add = function (groupId, thing, item) {
                if (!members.has(groupId)) members.set(groupId, []);
                members.get(groupId).push({ thing: thing, item: item });
            };
            // Membership is declared per item on each thing.
            RED.nodes.eachNode(function (cfg) {
                if (cfg.type !== 'hal2Thing') return;
                const thing = RED.nodes.getNode(cfg.id);
                if (!thing || !thing.eventHandler || thing.eventHandler.id !== node.id) return;
                if (!Array.isArray(thing.groups)) return;
                for (const m of thing.groups) {
                    if (m && m.group) add(m.group, thing.id, m.item);
                }
            });
            return members;
        }

        function unwireGroups() {
            for (const w of node.groupWirings) {
                node.unsubscribe(w.event, w.id, w.listener);
                if (w.throttle) { w.throttle.clear(); }
            }
            node.groupWirings = [];
        }

        // Collect the samples a group's value is computed from. A member contributes only if
        // its thing resolves, its item carries state, and the thing is alive — a device that
        // has dropped off the network must not keep voting with the value it had before it
        // went quiet. Members with no state yet are passed through as undefined and dropped
        // by the aggregation, so "nobody reporting" and "no members" are one case.
        function groupSamples(groupMembers) {
            const samples = [];
            let eligible = 0;
            for (const m of groupMembers) {
                const thing = RED.nodes.getNode(m.thing);
                if (!thing || !thing.thingType || !Array.isArray(thing.thingType.items)) continue;
                const item = thing.thingType.items.find(it => it.id === m.item);
                if (!item || !statusCapableItem(item)) continue;
                if (m.item === HEARTBEAT_ITEM) continue;   // liveness is a filter, not a value
                eligible += 1;
                if (!common.isThingAlive(thing)) continue;
                samples.push({
                    state: thing.state ? thing.state[m.item] : undefined,
                    updatedAt: (thing.heartbeat && thing.heartbeat[m.item]) || 0,
                    id: m.thing, name: thing.name,
                    item_id: m.item, item_name: item.name
                });
            }
            return { samples, eligible };
        }

        // Recompute one group's value and, unless we are priming at startup, announce it.
        //
        // The emission is a wake-up first and a value second. Consumers that brought their own
        // function compute it themselves from the same members — the engine never holds a value
        // per function — so a group with no derived default still has to emit, or a node reading
        // it its own way would never hear that anything moved.
        //
        // When there is a default, the record mirrors a thing item's: laststate and last_change
        // only move when the value actually changed, so hal2Event's change filters behave
        // identically whether they watch a thing or a group (core/thing.js:218-231).
        // The key a (group, function) record is kept under. The bare group id stays the
        // default's, so everything that already reads groupState[groupId] is untouched.
        function stateKey(groupId, fn) { return groupId + '|' + fn; }

        function trackedFunctions(def) {
            return groupAggregate.functionsForHaType(def.haType);
        }

        function recomputeGroup(groupId, def, groupMembers, trigger, hal2) {
            const { samples, eligible } = groupSamples(groupMembers);
            const now = Date.now();
            const who = s => s && { id: s.id, name: s.name,
                                    item_id: s.item_id, item_name: s.item_name };

            // Every function the group's HAType can serve gets its own record. Deriving
            // last_change from the members instead would be wrong for min, max and anyTrue —
            // a member can change without moving them — and a Gate comparing against a wrong
            // one fails silently, which is the worst way for a timestamp to be wrong.
            const write = (key, fn) => {
                const value = groupAggregate.aggregate(fn, samples);
                const step  = groupAggregate.nextRecord(node.groupState[key], value, now);
                const src   = groupAggregate.valueSource(fn, samples);
                const r = Object.assign({}, step, {
                    members: eligible, live: samples.length, fn: fn, name: def.name
                });
                delete r.changed;        // a transient of the step, not part of the record
                if (src) { r.source = who(src); }
                // Who moved it, kept only when this function's value actually changed —
                // otherwise it would name whoever reported last, which is a different claim.
                if (step.changed && trigger) { r.last_changed_by = trigger; }
                else if (node.groupState[key] && node.groupState[key].last_changed_by) {
                    r.last_changed_by = node.groupState[key].last_changed_by;
                }
                node.groupState[key] = r;
                return r;
            };

            let rec;
            for (const fn of trackedFunctions(def)) {
                const r = write(stateKey(groupId, fn), fn);
                if (fn === def.aggregate) { rec = Object.assign({}, r); }
            }
            if (def.aggregate) {
                node.groupState[groupId] = rec;   // the default keeps the bare key
            } else {
                // No standing value to keep, but the wake-up still carries who is worth hearing.
                rec = { state: undefined, laststate: undefined, members: eligible,
                        live: samples.length, fn: null, name: def.name,
                        last_update: now, last_change: null };
            }
            persistGroupState();

            if (!trigger) { return rec; }   // startup priming stays silent

            const eventmsg = {
                _msgid:    RED.util.generateId(),
                state:     rec.state,
                laststate: rec.laststate,
                payload:   rec.state,
                topic:     '',
                group: {
                    id: groupId, name: def.name, function: def.aggregate,
                    members: rec.members, live: rec.live,
                    last_update: rec.last_update, last_change: rec.last_change
                },
                // Which member moved the group. Kept because "the hall light is what turned
                // the group on" is exactly the context an event flow wants next.
                member: trigger && {
                    thing: { id: trigger.id, name: trigger.name,
                             ...(trigger.room ? { room: trigger.room } : {}) },
                    item:  { id: trigger.item_id,  name: trigger.item_name },
                    heartbeat: trigger.heartbeat
                },
                ...(hal2 ? { hal2 } : {})
            };
            node.debug('Group ' + def.name + ' (' + def.aggregate + ') = ' + JSON.stringify(rec.state));
            // Emitted straight onto the bus rather than through publishUpdate: a group's
            // value is derived, so it must not be written to the history database.
            node.emit('update_' + groupId, null, groupId, groupId, eventmsg);
            return rec;
        }

        // How many of a group's members carry state, and how many accept commands. The two
        // are different sets and either can be empty: a sensor group is readable and cannot be
        // commanded, a scene group the reverse. Everything the MCP tools say about a group
        // rests on keeping them apart.
        function memberCapabilities(groupMembers) {
            let stateMembers = 0, commandMembers = 0;
            for (const m of groupMembers) {
                const thing = RED.nodes.getNode(m.thing);
                if (!thing || !thing.thingType || !Array.isArray(thing.thingType.items)) continue;
                const item = thing.thingType.items.find(it => it.id === m.item);
                if (!item) continue;
                if (m.item !== HEARTBEAT_ITEM && statusCapableItem(item)) { stateMembers += 1; }
                if (commandCapableItem(item)) { commandMembers += 1; }
            }
            return { stateMembers, commandMembers };
        }

        function wireGroups() {
            unwireGroups();   // idempotent — safe to re-run on every flows:started
            const members = buildGroupMembers();
            const defs    = buildGroupDefs();
            const valueGroups = [];
            const info = [];
            node.groupCommanders = {};
            node.groupReaders = {};
            for (const [groupId, def] of defs) {
                const groupMembers = members.get(groupId) || [];
                const ratelimit    = def.ratelimit;

                const caps = memberCapabilities(groupMembers);
                info.push({
                    id: groupId, name: def.name, haType: def.haType, notes: def.notes,
                    tags: def.tags, aggregate: def.aggregate, ratelimit: ratelimit,
                    stateMembers: caps.stateMembers, commandMembers: caps.commandMembers
                });

                // Command: broadcast to all command-capable members, rate limited. The
                // throttle queue is persistent per group, so the pace holds across bursts —
                // two rapid group commands share one rate limit instead of racing.
                const throttle = common.createThrottledQueue(ratelimit,
                    m => node.publishCommand(m.thing, m.item, m.payload, { type: 'group', name: def.name, id: groupId, by: m.by }));
                // One implementation for both ways in — the bus listener below and the MCP
                // tool — so the count the tool reports is the queue that was actually built,
                // not an estimate from the member list. Members are resolved at send time
                // because a thing can have gone away since the last deploy.
                const runCommand = function (payload, source) {
                    const queue = [];
                    let skipped = 0;
                    for (const m of groupMembers) {
                        const thing = RED.nodes.getNode(m.thing);
                        if (!thing || !thing.thingType || !Array.isArray(thing.thingType.items)) { skipped += 1; continue; }
                        const item = thing.thingType.items.find(it => it.id === m.item);
                        if (!item || !commandCapableItem(item)) { skipped += 1; continue; }
                        queue.push({ thing: m.thing, item: m.item, payload: payload, by: source });
                    }
                    if (queue.length) { throttle.push(queue); }
                    return { queued: queue.length, skipped: skipped };
                };
                node.groupCommanders[groupId] = runCommand;
                node.groupReaders[groupId] = function (fn) {
                    const { samples, eligible } = groupSamples(groupMembers);
                    return {
                        value    : groupAggregate.aggregate(fn, samples),
                        live     : samples.length,
                        members  : eligible,
                        used     : groupAggregate.usableCount(fn, samples),
                        kinds    : groupAggregate.sampleKinds(samples),
                        suitable : groupAggregate.suitableFunctions(samples)
                    };
                };

                const commandListener = function (itemid, payload, source) { runCommand(payload, source); };
                node.subscribe('command', groupId, commandListener);
                node.groupWirings.push({ event: 'command', id: groupId, listener: commandListener, throttle: throttle });

                // Update: maintain the group's own value and emit it. A group with no
                // state-capable member has nothing to observe at all; one that merely has no
                // derived default still emits, because a consumer can bring its own function.
                if (caps.stateMembers === 0) { continue; }

                const updateListener = function (thingtypeid, thingid, itemid, payload) {
                    const isMember = groupMembers.some(m => m.thing === thingid && m.item === itemid);
                    // A heartbeat is not a member item, but it decides whether that thing's
                    // members count at all — so it has to recompute too, or a group would keep
                    // counting a device for as long as it stayed silent.
                    if (!isMember && itemid !== HEARTBEAT_ITEM) return;
                    const trigger = {
                        id: thingid, name: (payload && payload.thing && payload.thing.name) || thingid,
                        // Carried through from the Thing's own message rather than resolved again.
                        // "The hall light turned the group on" is the context this exists for, and
                        // two members may legitimately share a name once the room left it.
                        room: (payload && payload.thing && payload.thing.room) || '',
                        item_id:  itemid,  item_name:  (payload && payload.item  && payload.item.name)  || itemid,
                        heartbeat: !isMember
                    };
                    recomputeGroup(groupId, def, groupMembers, trigger, payload && payload.hal2);
                };
                const uniqueThings = [...new Set(groupMembers.map(m => m.thing))];
                for (const t of uniqueThings) {
                    node.subscribe('update', t, updateListener);
                    node.groupWirings.push({ event: 'update', id: t, listener: updateListener });
                }

                // Prime the value so the group can be read before any member moves. Only
                // meaningful where there is a default to keep.
                if (def.aggregate) {
                    recomputeGroup(groupId, def, groupMembers, null);
                    valueGroups.push(def.name + ' (' + def.aggregate + ')');
                }
            }
            // Drop records for groups that no longer exist or lost their aggregation, so a
            // stale value cannot be read from a deleted group after a redeploy.
            for (const key of Object.keys(node.groupState)) {
                const sep = key.lastIndexOf('|');
                const id  = sep === -1 ? key : key.slice(0, sep);
                const fn  = sep === -1 ? null : key.slice(sep + 1);
                if (!defs.has(id)) { delete node.groupState[key]; continue; }
                const def = defs.get(id);
                // A bare key is the default's; a composite one survives only while its
                // function still fits the group's HAType.
                if (fn === null ? !def.aggregate : trackedFunctions(def).indexOf(fn) === -1) {
                    delete node.groupState[key];
                }
            }
            persistGroupState();
            node.groupInfo = info;
            node.debug('Group engine wired ' + defs.size + ' group(s)');
            if (valueGroups.length) {
                node.log('Group values: ' + valueGroups.join(', '));
            }
        }

        // Wire after every (re)start, once all things have registered so membership
        // can be resolved. on() (not once) keeps groups correct across redeploys where
        // this config node instance survives but member things changed.
        RED.events.on('flows:started', wireGroups);

        node.on('close', function () {
            RED.events.removeListener('flows:started', wireGroups);
            unwireGroups();
        });

        // ── MCP ───────────────────────────────────────────────────────────────

        const mcpPrefix = (config.httpPathPrefix || '').replace(/\/$/, '');

        node.log('MCP enabled: ' + !!config.mcpEnabled + ', prefix: "' + mcpPrefix + '", location: "' + (config.locationName || '') + '"');

            const mcpServerUrl  = (config.mcpServerUrl || '').replace(/\/$/, '');
            // Public base URL for everything this node serves. The routes are registered
            // under mcpPrefix, so every advertised discovery URL must include it too —
            // otherwise clients get 404 on the well-known documents when a prefix is set.
            const publicBase    = mcpServerUrl + mcpPrefix;
            // The RFC 9728 resource identifier: the MCP endpoint a client actually connects
            // to. Named once here because both the protected-resource metadata and the token
            // audience check have to mean the same string by it.
            const resourceUrl   = publicBase + '/mcp';
            // Optional Host-header filtering. Lets several EventHandlers share the same paths
            // (e.g. /mcp) on one Node-RED instance, split by the hostname in each node's MCP
            // server URL. Off by default so single-server setups — and anyone behind a proxy
            // that rewrites Host — keep matching on path alone. Fails open (filtering disabled,
            // with a warning) if enabled without a parseable URL, so a typo can't 404 everyone.
            let expectedHost = '';
            if (config.mcpFilterHost) {
                try {
                    expectedHost = new URL(mcpServerUrl).host;
                } catch {
                    node.warn('MCP hostname filtering enabled but MCP server URL "' + mcpServerUrl +
                              '" is not a valid URL — filtering disabled, matching on path only');
                }
            }
            // Each well-known document is reachable both at the concatenated path
            // (<prefix>/.well-known/<name>, what most MCP clients request) and at the
            // RFC 8414 form (/.well-known/<name><prefix>). No prefix → one route.
            const wellKnownPaths = name => mcpPrefix
                ? [mcpPrefix + '/.well-known/' + name, '/.well-known/' + name + mcpPrefix]
                : ['/.well-known/' + name];
            // The protected resource is the MCP endpoint itself (<publicBase>/mcp). RFC 9728
            // clients derive its metadata URL by inserting /.well-known/... before the resource's
            // full path — including the /mcp segment — so that form must be served as well.
            const resourceMetadataPaths = [
                ...wellKnownPaths('oauth-protected-resource'),
                '/.well-known/oauth-protected-resource' + mcpPrefix + '/mcp'
            ];
            // Identity provider (OIDC issuer) base URL. Stored under the legacy key `pocketidUrl`
            // for backward compatibility, but it can point at any OIDC provider — its real
            // endpoints are auto-discovered (see getOidcConfig below).
            const issuerUrl     = (config.pocketidUrl || '').replace(/\/$/, '');
            const mcpServerName = config.mcpServerName || 'hal2-mcp';
            node.log('MCP init: serverUrl=' + mcpServerUrl + ', issuer=' + issuerUrl);
            const tokenTTL      = Number(config.tokenCacheTTL || 300) * 1000;
            // Audience enforcement. Empty means the resource identifier is required instead —
            // which is what MCP mandates a client asks for (RFC 8707) and what a provider puts
            // in `aud` for an API, so the field is only needed by a provider that uses something
            // else. The issuer is always enforced regardless (see validateToken).
            const tokenAudience = (config.mcpAudience || '').trim();
            // 3.x offered get_flow/deploy_flow from here. 4.0.0 leaves administering Node-RED to
            // node-red-contrib-mcp-server's MCP Admin node; said once, rather than left for a
            // caller to discover.
            if (config.adminToolsEnabled === true) {
                node.warn('Admin tools are no longer part of hal2. Administer Node-RED over MCP with the '
                    + 'MCP Admin node of @frtnbach/node-red-contrib-mcp-server.');
            }
            // A fixed base plus whatever the provider needs to release the claim the gate reads.
            // `openid` is not negotiable — without it the flow is not OIDC at all — and `profile`
            // earns its place because providers commonly attach custom claims to it. The rest of
            // the advertised set is derived from the gate, so there is nothing to keep in sync.
            const BASE_SCOPES   = ['openid', 'profile', 'email'];
            const extraScopes   = (config.mcpExtraScopes || '').trim().split(/\s+/).filter(Boolean);
            const mcpScopesArr  = BASE_SCOPES.concat(extraScopes).filter((v, i, a) => a.indexOf(v) === i);
            // The one claim every gate here matches against. `sub` by default: the one claim every
            // JWT access token carries (RFC 9068 §2.2), where `groups` exists only if the provider
            // puts it there. Saved as adminRequiredClaim before 4.0.0, which is still read.
            const gateClaim     = ((config.accessClaim !== undefined ? config.accessClaim : config.adminRequiredClaim) || 'sub').trim();
            // Read and write default to empty — no constraint — so an existing install
            // behaves exactly as before until the fields are filled in.
            const readValue     = (config.readRequiredValue  || '').trim();
            const writeValue    = (config.writeRequiredValue || '').trim();
            // The client axis, independent of the user axis above. The claim it reads is not
            // configurable — see tokenScopes. Empty required scopes mean no constraint, so an
            // install that never fills these in behaves exactly as it did before they existed.
            const readScope     = (config.readRequiredScope  || '').trim();
            const writeScope    = (config.writeRequiredScope || '').trim();
            // Named in the 401 challenge so a client asks for exactly what the gate will
            // require, and folded into what this server advertises so a client that never reads
            // the challenge is told the same thing (see advertisedScopes). Nothing to keep in
            // sync by hand, and no way to require a scope no client is told to ask for.
            const requiredScopes = requiredScopeChallenge([readScope, writeScope]);
            const advertisedArr  = advertisedScopes(mcpScopesArr, requiredScopes);
            const advertisedStr  = advertisedArr.join(' ');

            // Read/write authorization for the MCP surface. Built once per request from
            // verified claims and handed to callTool in opts — deliberately not derived from
            // `claims` inside callTool, because hal2Api supplies unverified msg.claims and
            // must not be able to self-grant. No opts.gate means no read/write gating, which
            // is exactly the local-flow case.
            function buildGate(claims) {
                const gate = createToolGate({ claims, claimName: gateClaim, serverValue: readValue,
                                              serverScope: readScope });
                return {
                    // Every tool must clear the read list; writes must clear both.
                    allows(toolName) {
                        if (!gate.serverGranted) { return false; }
                        return toolClass(toolName) === 'write'
                            ? gate.allows(writeValue, writeScope) : true;
                    },
                    // Flow-defined tools carry a class of their own and a list on top of it.
                    allowsEntry: entry => entry.access === 'read'
                        ? gate.allows(entry.requiredValue)
                        : gate.allows(entry.requiredValue) && gate.allows(writeValue, writeScope)
                };
            }

            // ── MCP auth (OIDC discovery, JWKS, token validation, Bearer middleware) ──
            // See core/mcp-auth.js. External deps injected so the module stays testable.
            // Values of the access claim granted to the local debug token (comma-separated), so the
            // gates can be tested without an identity provider. None unless written in: the token
            // replaces OAuth on every MCP route, public ones included, so it carries nothing it was
            // not given.
            const localDebugToken  = (node.credentials && node.credentials.localDebugToken) || '';
            const localDebugGroups = (config.localDebugGroups || '')
                .split(',').map(s => s.trim()).filter(Boolean);
            // Named at every start, so a token left behind after debugging is visible in the log
            // rather than only in a password field nobody opens.
            if (localDebugToken) {
                node.warn('Local debug token is set — OAuth is bypassed on every MCP route of this '
                    + 'event handler, public ones included, with ' + gateClaim + '=' + JSON.stringify(localDebugGroups)
                    + '. Clear the field when OAuth is available.');
            }

            const auth = createMcpAuth({
                issuerUrl, tokenTTL, tokenAudience, mcpServerUrl: publicBase, resourceUrl,
                advertisedScopes: advertisedStr,
                gateClaim,
                // Asked per token, not fixed here: each flow-defined tool's own list reads the same
                // claim, and those tools register after this runs. Checking only the read and write
                // lists let a token without the claim hide them without a word.
                gateClaimRequired: () => gateReadsClaim({
                    serverValue: readValue + ',' + writeValue, tools: node.mcpRegisteredTools
                }),
                localDebugToken,
                localDebugGroups,
                httpGet,
                log:  msg => node.log(msg),
                warn: msg => node.warn(msg)
            });
            const { requireBearer, getOidcConfig } = auth;
            if (issuerUrl) { getOidcConfig().catch(() => {}); }   // warm the cache (non-blocking)

            // ── Device state helpers ───────────────────────────────────────────

            // Normalise a name for attribute key matching: lowercase + remove spaces/hyphens
            function normalise(str) {
                return (str || '').toLowerCase().replace(/[\s\-_]+/g, '');
            }

            // Build attribute name→value map for a thing
            // What each item on THIS Thing was declared to drive. Lives per Thing because the
            // answer is a fact about the wiring, not about the type: the same Matter Metered
            // Plug drives a coffee machine here and a ceiling lamp there.
            function resolveDeviceClasses(thing) {
                const map = {};
                if (!Array.isArray(thing.itemFacts)) return map;
                for (const f of thing.itemFacts) {
                    if (f && f.kind === 'device_class' && f.item && f.value) {
                        map[f.item] = String(f.value).toLowerCase();
                    }
                }
                return map;
            }

            function resolveAttributes(thing) {
                const map = {};
                if (!Array.isArray(thing.thingType.attributes)) return map;
                for (const attrDef of thing.thingType.attributes) {
                    if (!Array.isArray(thing.attributes)) break;
                    for (const a of thing.attributes) {
                        if (a.id === attrDef.id) {
                            map[normalise(attrDef.name)] = a.val;
                            break;
                        }
                    }
                }
                return map;
            }

            function msToIso(ms) {
                return (typeof ms === 'number' && ms > 0) ? new Date(ms).toISOString() : null;
            }

            function getAllStates() {
                const devices = [];
                const rooms = roomNames();
                RED.nodes.eachNode(function (cfg) {
                    if (cfg.type !== 'hal2Thing') return;
                    const thing = RED.nodes.getNode(cfg.id);
                    if (!thing || !thing.eventHandler || thing.eventHandler.id !== node.id) return;
                    const tt = thing.thingType;
                    if (!tt || !tt.items) return;

                    const attrMap = resolveAttributes(thing);
                    const classMap = resolveDeviceClasses(thing);
                    const lastChange = thing.last_change || {};

                    const items = [];
                    for (const i in tt.items) {
                        const itm = tt.items[i];
                        const ha_type = itm.id === '1' ? 'binary_sensor' : (itm.haType || '');
                        if (!ha_type) continue;
                        const label = attrMap[normalise(itm.name)] || null;
                        const entry = {
                            item_id     : itm.id,
                            item_name   : itm.name,
                            ha_type,
                            value       : (thing.state[itm.id] !== undefined) ? thing.state[itm.id] : 'no value',
                            last_change : msToIso(lastChange[itm.id])
                        };
                        if (label) entry.label = label;
                        // Only the declared class is carried. What the ha_type already implies is
                        // left to effectiveDeviceClass() at the point of use — repeating it here
                        // would make every light item look as though someone had classified it.
                        if (classMap[itm.id]) entry.device_class = classMap[itm.id];
                        if (itm.history) entry.history = true;
                        if (itm.notes) entry.notes = itm.notes;
                        if (Array.isArray(itm.tags) && itm.tags.length) entry.tags = itm.tags;
                        items.push(entry);
                    }

                    const deviceEntry = {
                        id    : thing.id,
                        name  : thing.name,
                        type_id     : tt.id,
                        type_name   : tt.name,
                        alive       : common.isThingAlive(thing),
                        last_change : msToIso(lastChange[thing.id]),
                        items
                    };
                    if (thing.notes) deviceEntry.notes = thing.notes;
                    if (Array.isArray(thing.tags) && thing.tags.length) deviceEntry.tags = thing.tags;
                    // Always present (empty object when the device has no metadata) so consumers
                    // can rely on the key existing.
                    // Only when the Thing has one. No room is a complete answer — a scene is
                    // nowhere — so an absent key says that rather than a null pretending to.
                    const roomName = thing.room ? rooms.get(thing.room) : '';
                    if (roomName) { deviceEntry.room = roomName; }
                    deviceEntry.metadata = (typeof thing.getMetadata === 'function') ? thing.getMetadata() : (thing.metadata || {});
                    const categories = deriveCategories(items);
                    if (categories.length) deviceEntry.categories = categories;
                    devices.push(deviceEntry);

                });
                return devices;
            }

            // Every group as the tools report it, newest registry state each call so a value
            // is never stale. Sorted by name to match how the device list reads.
            function listGroups(args) {
                const a = args || {};
                const infos = (typeof node.getGroups === 'function') ? node.getGroups() : [];
                return infos
                    .filter(info => groupTools.matchesFilters(info, a, expandHaTypeFilter))
                    .map(info => {
                        // A function asked for on this call is computed from the members now.
                        // It changes nothing: the configured function is what the flow nodes
                        // use and what the group keeps reporting.
                        let computed = null;
                        if (a.function && node.groupReaders[info.id]) {
                            computed = node.groupReaders[info.id](a.function);
                            computed.fn = a.function;
                            // A function that fits none of the members is not a value of
                            // false or zero — it is a question that does not apply here.
                            const bad = groupTools.functionMismatch(info, a.function, computed.kinds, computed.suitable);
                            if (bad) { return bad; }
                        }
                        return groupTools.groupEntry(info, node.getGroupState(info.id), msToIso, computed);
                    })
                    .sort((a2, b2) => String(a2.name || '').localeCompare(String(b2.name || '')));
            }

            function hasAnyHaType(req) {
                for (const thing of getAllStates()) {
                    for (const item of thing.items) {
                        if (itemSatisfies(item, req)) return true;
                    }
                }
                return false;
            }

            function getNotConfiguredError(toolName) {
                // The group tools are gated on configuration, not hardware: there is nothing to
                // advertise at a location that has no groups, and nothing to command at one
                // whose groups are all read-only.
                if (toolName === 'get_groups' || toolName === 'control_group') {
                    const infos = (typeof node.getGroups === 'function') ? node.getGroups() : [];
                    const ok = toolName === 'get_groups'
                        ? infos.some(g => g.stateMembers > 0)
                        : infos.some(g => g.commandMembers > 0);
                    if (ok) return null;
                    return {
                        error   : 'not_configured',
                        tool    : toolName,
                        message : toolName === 'get_groups'
                            ? 'No group at this location (' + (config.locationName || 'unnamed') +
                              ') has members that carry a state.'
                            : 'No group at this location (' + (config.locationName || 'unnamed') +
                              ') has members that accept commands.'
                    };
                }
                const reqs = TOOL_HARDWARE_REQUIREMENTS[toolName];
                if (!reqs) return null;
                if (hasAnyHaType(reqs)) return null;
                return {
                    error             : 'not_configured',
                    tool              : toolName,
                    required_ha_types : reqs.haTypes,
                    message           : 'No matching hardware is configured at this location (' +
                                        (config.locationName || 'unnamed') + ').'
                };
            }

            // Log the per-location effective tool list once flows are fully loaded,
            // so all hal2Thing nodes have registered and hasAnyHaType can see them.
            RED.events.once('flows:started', () => {
                const exposed = MCP_TOOLS.filter(t => !getNotConfiguredError(t.name)).map(t => t.name);
                node.log('MCP tools exposed @ ' + (config.locationName || 'unnamed') + ': ' + exposed.join(', '));
            });

            // Shared: compact item list for self-describing "available_items" in error responses,
            // so a failed thing/item lookup tells the caller what to pick (no full get_all_states dump).
            function thingItemsSummary(thing) {
                const items = (thing && thing.thingType && thing.thingType.items) || [];
                return items.map(it => {
                    const o = {
                        item_id  : it.id,
                        item_name: it.name,
                        ha_type  : it.haType || (it.id === '1' ? 'binary_sensor' : ''),
                        history  : !!it.history
                    };
                    if (it.type === 'status') o.read_only = true;
                    if (Array.isArray(it.tags) && it.tags.length) o.tags = it.tags;   // disambiguate same-ha_type items
                    return o;
                });
            }

            // The on/off controls of a thing that a caller may write.
            function switchesOf(id) {
                const thing = RED.nodes.getNode(id);
                return ((thing && thing.thingType && thing.thingType.items) || [])
                    .filter(i => i.type !== 'status' && ['switch', 'light'].includes((i.haType || '').toLowerCase()));
            }

            // Whether control_device names this one: something to switch that set_light does not.
            function switchable(d) {
                const own = switchesOf(d.id).map(i => i.id);
                return d.items.some(i => own.includes(i.item_id) && !writesOnOff(i));
            }

            // Waits until pending() is empty or the time is up. Answers what is still pending.
            async function settled(pending) {
                const giveUp = Date.now() + CONFIRM_MS;
                while (pending().length && Date.now() < giveUp) {
                    await new Promise(resolve => setTimeout(resolve, CONFIRM_POLL_MS));
                }
                return pending();
            }

            // A loopback item echoes the command as its state, which confirms nothing.
            const reportsBack = (thing, itemId) =>
                ['both', 'status'].includes((thing.thingType.items.find(i => i.id === itemId) || {}).type);

            // args: id, or name (with room), and either on, or item_id with value (or on).
            // A room alone is refused: "off in the cellar" must not reach the one frost guard there.
            async function controlDevice(args, opts) {
                node.debug('controlDevice: ' + JSON.stringify(args));
                const onOff = { true: true, on: true, false: false, off: false };
                const said  = String(args.value).toLowerCase();
                const on    = args.on !== undefined ? args.on : (args.item_id || !(said in onOff) ? undefined : onOff[said]);
                const value = args.item_id && args.value !== undefined ? args.value : on;
                if (!args.id && !args.name) {
                    return { error: 'Say which device: give name (with room if several share it) or id. Nothing was sent.' };
                }
                if (value === undefined) {
                    return { error: 'Say what to do: on, or item_id and value. Nothing was sent.' };
                }

                let thingId = args.id;
                if (!thingId) {
                    const states = getAllStates();
                    const accepts = args.item_id ? undefined : d => switchesOf(d.id).length > 0;
                    const found = resolveByName(states, args, { accepts });
                    if (found.error) { return found.error; }
                    if (!found.devices.length) {
                        return { error: 'No matching device found', available: states.filter(switchable).map(placed) };
                    }
                    thingId = found.devices[0].id;
                }
                const thing = RED.nodes.getNode(thingId);
                if (!thing || thing.type !== 'hal2Thing') {
                    return { error: 'Thing not found: ' + thingId };
                }
                if (!thing.eventHandler || thing.eventHandler.id !== node.id) {
                    return { error: 'Thing not connected to this event handler' };
                }

                let itemId = args.item_id;
                if (!itemId) {
                    const switches = switchesOf(thingId);
                    if (switches.length !== 1) {
                        const all = thingItemsSummary(thing);
                        return { error: (switches.length ? '"' + thing.name + '" has ' + switches.length + ' on/off controls: give item_id to pick one.'
                                                         : '"' + thing.name + '" has no on/off control: give item_id and value.') + ' Nothing was sent.',
                                 id: thingId, name: thing.name,
                                 available_items: switches.length ? all.filter(i => switches.some(s => s.id === i.item_id)) : all };
                    }
                    itemId = switches[0].id;
                }
                const item = (thing.thingType.items || []).find(i => i.id === itemId);
                if (!item) {
                    return { error: 'No item with id "' + itemId + '" in thing "' + thing.name + '" — pick a controllable item from available_items (item is the control within the device, not the device name).',
                             id: thingId, name: thing.name, available_items: thingItemsSummary(thing) };
                }
                if (item.type === 'status') {
                    return { error: 'Item "' + item.name + '" is read-only (status) and cannot be controlled.',
                             id: thingId, name: thing.name, available_items: thingItemsSummary(thing) };
                }
                node.publishCommand(thingId, itemId, value, senderOfCall('control_device', opts));

                const device = getAllStates().find(d => d.id === thingId) || {};
                const out = Object.assign({ success: true, name: thing.name }, device.room ? { room: device.room } : {}, { item_id: itemId, value });
                if (opts && opts.wait === false) { return out; }
                // What publishCommand puts on the bus, so "on" is recognised as true when it comes back.
                const wanted = said in onOff && value === args.value ? onOff[said] : value;
                if (!device.alive) {
                    out.note = 'Sent, but the device is offline.';
                } else if (!reportsBack(thing, itemId)) {
                    out.note = 'Sent. The device does not report back.';
                } else {
                    const left = await settled(() => (tookValue(thing.state[itemId], wanted) ? [] : [itemId]));
                    out.note = left.length ? 'Sent. The device has not said that it did it yet.' : 'Confirmed by the device, no need to read it back.';
                }
                return out;
            }

        // ── Shared tool dispatcher (used by the /mcp route and the hal2Api node) ──
        // Returns a uniform shape: { ok:true, text } | { ok:true, content } | { ok:false, code, message }
        // Tool-result shims — pure, shared by every dispatcher below.
        // See lib/tool-result.js: hal2Api reads this shape, so it is defined in one place.
        const { toolOk, respond, rpcErr, unknownTool } = toolResult;

        // Built-in tool handlers, grouped by concern. Each returns a tool result when it handles
        // the named tool, or undefined to let the next dispatcher try. node.callTool (below) is a
        // thin coordinator over these.
        async function dispatchReadTools(toolName, args, claims, opts) {
                    // get_all_states
                    if (toolName === 'get_all_states') {
                        let devices = getAllStates();

                        if (args.ha_type) {
                            const wanted = expandHaTypeFilter(args.ha_type);
                            devices = devices.filter(d => d.items.some(i => itemMatchesHaTypeFilter(i, wanted)));
                        }

                        if (args.room) {
                            // Exact, unlike the ha_type and tag filters: a room name comes from a
                            // list the caller can read, so there is nothing to guess at.
                            const want = String(args.room).toLowerCase();
                            devices = devices.filter(d => String(d.room || '').toLowerCase() === want);
                        }

                        if (args.tag) {
                            const wanted = args.tag.toLowerCase();
                            devices = devices.filter(d =>
                                (d.tags || []).some(t => t.toLowerCase() === wanted) ||
                                d.items.some(i => (i.tags || []).some(t => t.toLowerCase() === wanted))
                            );
                        }

                        const total  = devices.length;
                        const offset = parseInt(args.offset) || 0;
                        const limit  = args.limit ? parseInt(args.limit) : undefined;
                        let paged    = limit !== undefined ? devices.slice(offset, offset + limit) : devices.slice(offset);

                        // What each mode keeps lives in core/mcp-tools.js, where it can be
                        // tested; see projectDevices.
                        paged = projectDevices(paged, args.fields);

                        const result = { total, offset, devices: paged };
                        if (limit !== undefined) result.limit = limit;
                        // Groups alongside the devices, so orientation takes one call: without
                        // this a model can only find them by reading a description closely
                        // enough to call get_groups. Filtered by the same ha_type/tag as the
                        // devices, or a filtered call would answer with unfiltered groups.
                        // Not in an answer about one room: a group spans the house, and they were most
                        // of what such an answer weighed.
                        const groups = args.room ? [] : listGroups({ ha_type: args.ha_type, tag: args.tag });
                        if (groups.length) result.groups = groups;
                        if (config.locationName) result.location = config.locationName;
                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify(result));
                    }

                    // get_state
                    if (toolName === 'get_state') {
                        const all = getAllStates();
                        if (!args.id && !args.name) {
                            if (!args.room) { return toolOk(JSON.stringify({ error: 'Provide id, name or room' })); }
                            const there = all.filter(d => String(d.room || '').toLowerCase() === String(args.room).toLowerCase());
                            return toolOk(JSON.stringify(there.length
                                ? { room: there[0].room, devices: roomState(there) }
                                : unknownRoom([args.room], roomsOf(all))));
                        }
                        // Several matches is not a coin toss: say which ones, with their rooms, and
                        // let the caller pick — the same refusal every name-addressed tool gives.
                        const hit = resolveByName(all, args);
                        if (hit.error) { return toolOk(JSON.stringify(hit.error)); }
                        const device = hit.devices[0];
                        if (!device) {
                            return toolOk(JSON.stringify({ error: 'Device not found' }));
                        }
                        if (args.item_id) {
                            const item = device.items.find(i => i.item_id === args.item_id);
                            if (!item) return toolOk(JSON.stringify({
                                error          : 'No item with id "' + args.item_id + '" in thing "' + device.name + '" — pick from available_items (item is the measurement/control within the device, not the device name).',
                                id       : device.id,
                                name     : device.name,
                                available_items: device.items.map(i => ({
                                    item_id  : i.item_id,
                                    item_name: i.item_name,
                                    ha_type  : i.ha_type,
                                    ...(i.history ? { history: true } : {})
                                }))
                            }));
                            return toolOk(JSON.stringify({
                                id   : device.id,
                                name : device.name,
                                ...item
                            }));
                        }
                        return toolOk(JSON.stringify(device));
                    }

                    // get_groups
                    if (toolName === 'get_groups') {
                        if (args.function && !groupAggregate.isFunction(args.function)) {
                            return toolOk(JSON.stringify({
                                error     : 'Unknown function "' + args.function + '"',
                                functions : groupAggregate.FUNCTIONS.map(f => f.v)
                            }));
                        }
                        const groups = listGroups(args);
                        // Every match refused: the reply is the refusal, not a list containing
                        // one. This is the shape the single-group case deserves, and it is also
                        // the honest answer to "anyTrue across my sensors".
                        const refusals = groups.filter(g => g.error);
                        if (groups.length && refusals.length === groups.length) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(groups.length === 1 ? groups[0]
                                : { error: 'No matching group can answer "' + args.function + '"', groups }));
                        }
                        const result = { total: groups.length, groups };
                        if (config.locationName) result.location = config.locationName;
                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify(result));
                    }

                    // get_presence
                    if (toolName === 'get_presence') {
                        const nowMs = Date.now();
                        const minutesSinceIso = iso => iso ? Math.floor((nowMs - Date.parse(iso)) / 60000) : null;

                        const people = [];
                        for (const device of getAllStates()) {
                            const presenceItem = device.items.find(i => (i.ha_type || '').toLowerCase() === 'presence');
                            if (!presenceItem) continue;
                            const roomItem = device.items.find(i => (i.ha_type || '').toLowerCase() === 'room');
                            const home = presenceItem.value === true || presenceItem.value === 'true';

                            const entry = {
                                name             : device.name,
                                home,
                                id         : device.id,
                                presence_item_id : presenceItem.item_id
                            };

                            const presenceChange = presenceItem.last_change || null;
                            if (home) {
                                entry.home_since       = presenceChange;
                                entry.home_for_minutes = minutesSinceIso(presenceChange);
                            } else {
                                entry.away_since       = presenceChange;
                                entry.away_for_minutes = minutesSinceIso(presenceChange);
                            }

                            // current_room, not room: this is a reading of where someone is right
                            // now, while `room` everywhere else is where a device was installed.
                            // One word for two meanings is the kind of thing an assistant gets
                            // wrong in exactly the situations that matter.
                            entry.current_room = (home && roomItem) ? roomItem.value : null;
                            if (home && roomItem) {
                                const roomChange = roomItem.last_change || null;
                                entry.current_room_since  = roomChange;
                                entry.in_room_for_minutes = minutesSinceIso(roomChange);
                                entry.current_room_item_id = roomItem.item_id;
                            }

                            Object.assign(entry, presenceIdentity(device, presenceItem));

                            people.push(entry);
                        }
                        people.sort((a, b) => (b.home ? 1 : 0) - (a.home ? 1 : 0));

                        const people_home = people.filter(p => p.home).map(p => p.name);
                        const people_away = people.filter(p => !p.home).map(p => p.name);
                        const summary = {
                            home_count  : people_home.length,
                            away_count  : people_away.length,
                            anyone_home : people_home.length > 0,
                            people_home,
                            people_away
                        };

                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ summary, people }));
                    }
                    return undefined;
        }

        // Which things a tool can act on, by the same rule that decides whether it is offered at all.
        const canControl = toolName => d => d.items.some(i => itemSatisfies(i, TOOL_HARDWARE_REQUIREMENTS[toolName]));
        // How a refusal lists a thing the caller could have meant.
        const placed = d => Object.assign({ id: d.id, name: d.name }, d.room ? { room: d.room } : {});

        // Who a tool call's commands come from. hal2Api says which node it is; on the MCP route the
        // login is named, and only there: `verified` is set by that route from the token it checked.
        function senderOfCall(toolName, opts) {
            if (opts && opts.sender) { return Object.assign({}, opts.sender, { tool: toolName }); }
            const sub = opts && opts.verified && opts.verified.sub;
            return Object.assign({ type: 'MCP tool', name: toolName }, sub ? { sub: String(sub) } : {});
        }

        async function dispatchControlTools(toolName, args, claims, opts) {
                    const sender = senderOfCall(toolName, opts);
                    // control_fan
                    if (toolName === 'control_fan') {
                        const allStates = getAllStates();
                        // One resolver for every tool that takes a name: an id, or a name narrowed
                        // by room, and a refusal when several match and nothing settles it. Fanning
                        // the command out to all of them is what made a short name unsafe.
                        const accepts = canControl('control_fan');
                        const found = resolveByName(allStates, args, { accepts });
                        if (found.error) {
                            node.status({ fill: 'red', shape: 'dot', text: 'ambiguous' });
                            return toolOk(JSON.stringify(found.error));
                        }
                        let matched = found.devices;

                        if (matched.length === 0) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify({ error: 'No matching fan found', available: allStates.filter(accepts).map(placed) }));
                        }

                        if (args.speed === undefined) {
                            return toolOk(JSON.stringify({ error: 'Provide speed (0–3)' }));
                        }

                        const speed = Math.max(0, Math.min(3, Math.round(args.speed)));
                        const results = [];
                        for (const device of matched) {
                            const sent = [];
                            for (const itm of device.items) {
                                const value = fanValue(itm, speed);
                                if (value === undefined) { continue; }
                                node.publishCommand(device.id, itm.item_id, value, sender);
                                sent.push({ item_name: itm.item_name, value: value });
                            }
                            results.push({ name: device.name, commands: sent });
                        }

                        if (!results.some(r => r.commands.length)) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(nothingToCommand(matched,
                                'A fan speed needs an item with ha_type "fan".')));
                        }

                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ success: true, results }));
                    }

                    // get_scenes
                    if (toolName === 'get_scenes') {
                        const needle = args.name ? args.name.toLowerCase() : null;
                        const scenes = [];
                        for (const device of getAllStates()) {
                            const sceneItem = device.items.find(i => (i.ha_type || '').toLowerCase() === 'scene');
                            if (!sceneItem) continue;
                            if (needle && !device.name.toLowerCase().includes(needle)) continue;
                            scenes.push({
                                id    : device.id,
                                name  : device.name,
                                active      : sceneItem.value === true || sceneItem.value === 'true',
                                last_change : sceneItem.last_change || null
                            });
                        }
                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ scenes }));
                    }

                    // activate_scene
                    if (toolName === 'activate_scene') {
                        const isScene = i => (i.ha_type || '').toLowerCase() === 'scene';
                        // Scenes only: aimed at anything else it used to answer success and do nothing.
                        const scenes = getAllStates().filter(d => d.items.some(isScene));
                        // One resolver for every tool that takes a name: an id, or a name narrowed
                        // by room, and a refusal when several match and nothing settles it. Fanning
                        // the command out to all of them is what made a short name unsafe.
                        const found = resolveByName(scenes, args);
                        if (found.error) {
                            node.status({ fill: 'red', shape: 'dot', text: 'ambiguous' });
                            return toolOk(JSON.stringify(found.error));
                        }
                        const matched = found.devices;

                        if (matched.length === 0) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify({ error: 'No matching scene found', available: scenes.map(d => ({ id: d.id, name: d.name })) }));
                        }

                        // Left out, active means activate: publishing the missing value sent the scene
                        // an undefined and reported success.
                        const active = args.active !== undefined ? args.active : true;
                        const results = [];
                        for (const device of matched) {
                            node.publishCommand(device.id, device.items.find(isScene).item_id, active, sender);
                            results.push({ name: device.name, active });
                        }

                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ success: true, results }));
                    }

                    // control_cover
                    if (toolName === 'control_cover') {
                        const allStates = getAllStates();
                        // One resolver for every tool that takes a name: an id, or a name narrowed
                        // by room, and a refusal when several match and nothing settles it. Fanning
                        // the command out to all of them is what made a short name unsafe.
                        const accepts = canControl('control_cover');
                        const found = resolveByName(allStates, args, { accepts });
                        if (found.error) {
                            node.status({ fill: 'red', shape: 'dot', text: 'ambiguous' });
                            return toolOk(JSON.stringify(found.error));
                        }
                        let matched = found.devices;

                        if (matched.length === 0) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify({ error: 'No matching cover found', available: allStates.filter(accepts).map(placed) }));
                        }

                        // Resolve target position
                        let position;
                        if (args.position !== undefined) {
                            position = Math.max(0, Math.min(100, args.position));
                        } else if (args.open !== undefined) {
                            position = args.open ? 100 : 0;
                        }

                        if (position === undefined) {
                            return toolOk(JSON.stringify({ error: 'Provide position (0–100) or open (true/false)' }));
                        }

                        const results = [];
                        for (const device of matched) {
                            const sent = [];
                            for (const itm of device.items) {
                                if ((itm.ha_type || '').toLowerCase() === 'cover') {
                                    node.publishCommand(device.id, itm.item_id, position, sender);
                                    sent.push({ item_name: itm.item_name, value: position });
                                }
                            }
                            results.push({ name: device.name, commands: sent });
                        }

                        if (!results.some(r => r.commands.length)) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(nothingToCommand(matched,
                                'A cover command needs an item with ha_type "cover".')));
                        }

                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ success: true, results }));
                    }

                    // control_spa
                    if (toolName === 'control_spa') {
                        const allStates = getAllStates();
                        // One resolver for every tool that takes a name: an id, or a name narrowed
                        // by room, and a refusal when several match and nothing settles it. Fanning
                        // the command out to all of them is what made a short name unsafe.
                        const accepts = canControl('control_spa');
                        const found = resolveByName(allStates, args, { accepts });
                        if (found.error) {
                            node.status({ fill: 'red', shape: 'dot', text: 'ambiguous' });
                            return toolOk(JSON.stringify(found.error));
                        }
                        let matched = found.devices;

                        if (matched.length === 0) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify({ error: 'No matching spa found', available: allStates.filter(accepts).map(placed) }));
                        }

                        const results = [];
                        for (const device of matched) {
                            const sent = [];
                            for (const itm of device.items) {
                                const ht = (itm.ha_type || '').toLowerCase();
                                if (ht === 'target temperature' && args.target_temp !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.target_temp, sender);
                                    sent.push({ item_name: itm.item_name, value: args.target_temp });
                                }
                                if (ht === 'heater' && args.heater !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.heater, sender);
                                    sent.push({ item_name: itm.item_name, value: args.heater });
                                }
                                if (ht === 'circulation pump' && args.pump !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.pump, sender);
                                    sent.push({ item_name: itm.item_name, value: args.pump });
                                }
                                if (ht === 'airjets' && args.airjets !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.airjets, sender);
                                    sent.push({ item_name: itm.item_name, value: args.airjets });
                                }
                            }
                            results.push({ name: device.name, commands: sent });
                        }

                        if (!results.some(r => r.commands.length)) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(nothingToCommand(matched,
                                'A spa command needs an item with ha_type "heater", "circulation pump" or "airjets".')));
                        }

                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ success: true, results }));
                    }

                    // control_climate
                    if (toolName === 'control_climate') {
                        const allStates = getAllStates();
                        // One resolver for every tool that takes a name: an id, or a name narrowed
                        // by room, and a refusal when several match and nothing settles it. Fanning
                        // the command out to all of them is what made a short name unsafe.
                        const accepts = canControl('control_climate');
                        const found = resolveByName(allStates, args, { accepts });
                        if (found.error) {
                            node.status({ fill: 'red', shape: 'dot', text: 'ambiguous' });
                            return toolOk(JSON.stringify(found.error));
                        }
                        let matched = found.devices;

                        if (matched.length === 0) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify({ error: 'No matching climate device found', available: allStates.filter(accepts).map(placed) }));
                        }

                        const results = [];
                        for (const device of matched) {
                            const sent = [];
                            for (const itm of device.items) {
                                const ht = (itm.ha_type || '').toLowerCase();
                                if (ht === 'ac mode' && args.mode !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.mode, sender);
                                    sent.push({ item_name: itm.item_name, value: args.mode });
                                }
                                if (ht === 'target temperature' && args.target_temp !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.target_temp, sender);
                                    sent.push({ item_name: itm.item_name, value: args.target_temp });
                                }
                                if (ht === 'fan mode' && args.fan_mode !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.fan_mode, sender);
                                    sent.push({ item_name: itm.item_name, value: args.fan_mode });
                                }
                                if (ht === 'swing mode' && args.swing_mode !== undefined) {
                                    node.publishCommand(device.id, itm.item_id, args.swing_mode, sender);
                                    sent.push({ item_name: itm.item_name, value: args.swing_mode });
                                }
                            }
                            results.push({ name: device.name, commands: sent });
                        }

                        if (!results.some(r => r.commands.length)) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(nothingToCommand(matched,
                                'A climate command needs an item with ha_type "ac mode", "target temperature", "fan mode" or "swing mode" — a heater on a plain switch has none of those, so use control_device.')));
                        }

                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ success: true, results }));
                    }

                    // get_alerts
                    if (toolName === 'get_alerts') {
                        const threshold = args.battery_threshold !== undefined ? Number(args.battery_threshold) : 20;
                        const sensors = [];
                        const low = [];
                        const offline = [];
                        for (const device of getAllStates()) {
                            if (!device.alive) {
                                const aliveItem = device.items.find(i => i.item_id === '1');
                                offline.push({
                                    id    : device.id,
                                    name  : device.name,
                                    type_name   : device.type_name,
                                    last_change : (aliveItem && aliveItem.last_change) || null
                                });
                            }
                            const waterItem = device.items.find(i => (i.ha_type || '').toLowerCase() === 'water leak');
                            if (waterItem) {
                                sensors.push({
                                    id    : device.id,
                                    name  : device.name,
                                    wet         : waterItem.value === true || waterItem.value === 'true',
                                    last_change : waterItem.last_change || null
                                });
                            }
                            for (const itm of device.items) {
                                if ((itm.ha_type || '').toLowerCase() === 'battery') {
                                    const level = Number(itm.value);
                                    if (!isNaN(level) && level < threshold) {
                                        low.push({
                                            id    : device.id,
                                            name  : device.name,
                                            item_id     : itm.item_id,
                                            item_name   : itm.item_name,
                                            battery     : level,
                                            last_change : itm.last_change || null
                                        });
                                    }
                                }
                            }
                        }
                        sensors.sort((a, b) => (b.wet ? 1 : 0) - (a.wet ? 1 : 0));
                        low.sort((a, b) => a.battery - b.battery);
                        const hasAlert = sensors.some(s => s.wet) || offline.length > 0;
                        node.status({ fill: hasAlert ? 'red' : 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({ water_sensors: sensors, any_wet: sensors.some(s => s.wet), low_battery_devices: low, battery_threshold: threshold, offline_devices: offline }));
                    }

                    // control_device
                    if (toolName === 'control_device') {
                        const result = await controlDevice(args, opts);
                        node.status({ fill: result.error ? 'red' : 'green', shape: 'dot', text: result.error ? 'error' : 'ready' });
                        return toolOk(JSON.stringify(result));
                    }

                    // control_group — one command, fanned out to every commandable member by
                    // the group engine's own throttle. The group's value is not written here:
                    // it is derived, and follows from what the members report back.
                    if (toolName === 'control_group') {
                        const groups = (typeof node.getGroups === 'function') ? node.getGroups() : [];
                        const found = groupTools.resolveGroup(groups, args);
                        if (found.error) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(found.error));
                        }
                        if (args.value === undefined) {
                            return toolOk(JSON.stringify({ error: 'Provide value' }));
                        }
                        const refusal = groupTools.commandRefusal(found.group, groups);
                        if (refusal) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(refusal));
                        }
                        const send = node.groupCommanders[found.group.id];
                        const sent = send ? send(args.value, sender)
                                          : { queued: 0, skipped: found.group.commandMembers };
                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        return toolOk(JSON.stringify({
                            ok        : true,
                            group_id  : found.group.id,
                            name      : found.group.name,
                            value     : args.value,
                            commanded : sent.queued,
                            skipped   : sent.skipped,
                            // Delivery is fire-and-forget onto the event bus and paced by the
                            // rate limit, so there is nothing to report per member — saying so
                            // is better than an empty failures list that looks like a promise.
                            delivery  : 'queued'
                                        + (found.group.ratelimit
                                           ? ', members paced ' + found.group.ratelimit + ' ms apart'
                                           : '')
                                        + '. No per-member result is available; read the group again to see the effect.'
                        }));
                    }

                    // set_light / control_light
                    if (toolName === 'set_light' || toolName === 'control_light') {
                        node.debug('set_light called, args=' + JSON.stringify(args));

                        if (!asksLightFor(args)) {
                            return toolOk(JSON.stringify({ error: 'Say what to do: on, brightness, color_temp or color' }));
                        }

                        // Use getAllStates() so search is consistent with what Claude sees
                        const allStates = getAllStates();

                        // matched = array of { device, items } where items may be one labelled channel
                        const found = resolveLights(allStates, args);
                        if (found.error) {
                            node.status({ fill: 'red', shape: 'dot', text: found.error.error === 'ambiguous_name' ? 'ambiguous' : 'error' });
                            return toolOk(JSON.stringify(found.error));
                        }
                        const matched = found.matches;

                        if (matched.length === 0) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            const available = allStates.filter(d => d.items.some(takesLightCommand)).map(d => {
                                const labels = d.items.filter(i => i.label).map(i => i.label);
                                return Object.assign(placed(d), labels.length ? { labels } : {});
                            });
                            return toolOk(JSON.stringify({ error: 'No matching light found', available }));
                        }

                        const out = { sent: [], offline: [], skipped: [], unconfirmed: [] };
                        const awaited = [];     // { who, thing, commands } for the lamps that can answer
                        for (const { device, items } of matched) {
                            const who = Object.assign(device.room ? { room: device.room } : {}, { name: device.name });
                            const { commands, did, lacks } = lightCommands(items, args);
                            for (const c of commands) { node.publishCommand(device.id, c.item_id, c.value, sender); }
                            // One channel of a double switch: say which, the thing's name does not.
                            const label = items.length < device.items.length ? { label: items.map(i => i.label).join(', ') } : {};
                            if (commands.length) { out.sent.push(Object.assign({}, who, label, did)); }
                            if (commands.length && !device.alive) {
                                out.offline.push(who);
                            } else if (commands.length && opts.wait !== false) {
                                const thing = RED.nodes.getNode(device.id);
                                const answering = commands.filter(c => reportsBack(thing, c.item_id));
                                if (answering.length) { awaited.push({ who: Object.assign({}, who, label), thing, commands: answering }); }
                                else { out.unconfirmed.push(Object.assign({}, who, label, { reason: 'does not report back' })); }
                            }
                            if (lacks.length) {
                                out.skipped.push(Object.assign({}, who, label,
                                    { reason: items.some(takesLightCommand) ? 'no ' + lacks.join(', no ') : 'not classed as a light' }));
                            }
                        }

                        if (!out.sent.length) {
                            node.status({ fill: 'red', shape: 'dot', text: 'error' });
                            return toolOk(JSON.stringify(nothingToCommand(matched.map(m => m.device),
                                'An on/off command needs an item that is a light: ha_type "light", or "switch" with device_class "light" — a switch with no device_class could be driving anything and is not written. Set the device class on the Thing, or use control_device to command the item directly.')));
                        }

                        const silent = () => awaited.filter(a => !a.commands.every(c => tookValue(a.thing.state[c.item_id], c.value)));
                        out.unconfirmed.push(...(await settled(silent)).map(a => Object.assign({}, a.who, { reason: 'no answer yet' })));

                        node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                        if (opts.wait === false) {
                            out.note = 'Sent, not confirmed by the lamps.';
                        } else if (out.unconfirmed.length) {
                            out.note = 'Sent. The lamps under unconfirmed have not said that they did it; the others have.';
                        } else if (out.offline.length) {
                            out.note = 'Confirmed by the lamps that are online, no need to read them back.';
                        } else {
                            out.note = 'Confirmed by the lamps, no need to read them back.';
                        }
                        if (!out.unconfirmed.length) { delete out.unconfirmed; }
                        if (!out.offline.length) { delete out.offline; }
                        if (!out.skipped.length) { delete out.skipped; }
                        return toolOk(JSON.stringify(out));
                    }
                    return undefined;
        }

        async function dispatchHistoryTools(toolName, args, claims, opts) {
                    // get_history
                    if (toolName === 'get_history') {
                        if (!historyDb) {
                            return toolOk(JSON.stringify({ error: 'History is not enabled on this event handler' }));
                        }
                        let targetThing = null;
                        if (args.id) {
                            targetThing = RED.nodes.getNode(args.id);
                            if (!targetThing || targetThing.type !== 'hal2Thing') {
                                return toolOk(JSON.stringify({ error: 'Thing not found: ' + args.id }));
                            }
                        } else if (args.name) {
                            // Resolve through getAllStates rather than walking the flow and taking
                            // whichever node came first — that silently answered for one of several
                            // and could never see a room. The state entry carries the id, which is
                            // what turns it back into the node.
                            const hit = resolveByName(getAllStates(), args);
                            if (hit.error) { return toolOk(JSON.stringify(hit.error)); }
                            if (!hit.devices.length) { return toolOk(JSON.stringify({ error: 'No thing matching: ' + args.name })); }
                            targetThing = RED.nodes.getNode(hit.devices[0].id);
                            if (!targetThing) { return toolOk(JSON.stringify({ error: 'No thing matching: ' + args.name })); }
                        } else {
                            return toolOk(JSON.stringify({ error: 'Provide id or name' }));
                        }

                        // itemFail returns the thing's items (shared thingItemsSummary helper), so a
                        // failed item lookup is self-describing — no full get_all_states dump needed.
                        const itemFail = (msg) => toolOk(JSON.stringify({
                            error          : msg,
                            id       : targetThing.id,
                            name     : targetThing.name,
                            available_items: thingItemsSummary(targetThing)
                        }));

                        const ttItems = targetThing.thingType.items || [];
                        let itemId = args.item_id;

                        // Resolve by ha_type and/or tag when the device is known but the exact item
                        // isn't (e.g. name="Lake Water" + ha_type="temperature", or a sauna
                        // sensor with two temperatures → ha_type="temperature" + tag="outdoor").
                        if (!itemId && !args.item_name && (args.ha_type || args.tag)) {
                            let matches = ttItems;
                            if (args.ha_type) {
                                const wanted = expandHaTypeFilter(args.ha_type);
                                matches = matches.filter(it => it.haType && wanted.has(it.haType.toLowerCase()));
                            }
                            if (args.tag) {
                                const t = String(args.tag).toLowerCase();
                                matches = matches.filter(it => Array.isArray(it.tags) && it.tags.some(x => String(x).toLowerCase() === t));
                            }
                            const crit = [
                                args.ha_type ? ('ha_type "' + args.ha_type + '"') : null,
                                args.tag     ? ('tag "' + args.tag + '"')         : null
                            ].filter(Boolean).join(' + ');
                            if (matches.length === 0) {
                                return itemFail('No item matching ' + crit + ' in thing "' + targetThing.name + '".');
                            }
                            const histMatches = matches.filter(it => it.history);
                            const pick = histMatches.length ? histMatches : matches;
                            if (pick.length > 1) {
                                return itemFail('Multiple items match ' + crit + ' — narrow it with a tag, or specify item_id from available_items.');
                            }
                            itemId = pick[0].id;
                        }

                        if (!itemId && args.item_name) {
                            const needle = args.item_name.toLowerCase();
                            const found  = ttItems.find(i => i.name.toLowerCase().includes(needle));
                            if (!found) {
                                return itemFail('No item matching "' + args.item_name + '" in thing "' + targetThing.name + '". Note: thing and item are separate namespaces — the device is "' + targetThing.name + '"; pick an item from available_items (or pass ha_type).');
                            }
                            if (!found.history) return itemFail('History not enabled for item "' + found.name + '".');
                            itemId = found.id;
                        }

                        if (itemId) {
                            const found = ttItems.find(i => i.id === itemId);
                            if (!found)         return itemFail('No item with id "' + itemId + '" in thing "' + targetThing.name + '".');
                            if (!found.history) return itemFail('History not enabled for item "' + found.name + '".');
                        } else {
                            return itemFail('Provide item_id, item_name, or ha_type. See available_items for this thing.');
                        }

                        function parseTimeArg(v) {
                            if (!v) return null;
                            const n = Number(v);
                            return isNaN(n) ? new Date(v).getTime() : n;
                        }

                        const nowMs  = Date.now();
                        const atMs   = parseTimeArg(args.at);
                        const fromMs = atMs ? null : (parseTimeArg(args.from) ?? (nowMs - (Number(args.hours) || 24) * 3600000));
                        const toMs   = atMs ? null : (parseTimeArg(args.to)   ?? nowMs);

                        if ((fromMs !== null && isNaN(fromMs)) || (toMs !== null && isNaN(toMs)) || (atMs !== null && isNaN(atMs))) {
                            return toolOk(JSON.stringify({ error: 'Invalid date/time value in from, to, or at' }));
                        }

                        // Optional server-side downsampling: aggregate numeric values into time buckets.
                        const numericPrecision = Math.max(0, Math.min(6, Number(args.numeric_precision) || 2));
                        const bucketSeconds = (Number(args.bucket_seconds) > 0) ? Math.floor(Number(args.bucket_seconds)) : null;
                        const bucketMode = bucketSeconds ? 'seconds' : String(args.bucket || 'raw').toLowerCase();
                        if (['raw', 'minute', 'hour', 'day', 'seconds'].indexOf(bucketMode) === -1) {
                            return toolOk(JSON.stringify({ error: 'Invalid bucket. Use "raw", "minute", "hour", "day", or bucket_seconds.' }));
                        }

                        try {
                            const docs = await new Promise((resolve, reject) => {
                                node.queryHistory(targetThing.id, itemId, atMs ? 0 : fromMs, atMs ?? toMs, (err, d) => err ? reject(err) : resolve(d));
                            });
                            node.status({ fill: 'green', shape: 'dot', text: 'ready' });

                            if (atMs !== null) {
                                const record = docs.length ? docs[docs.length - 1] : null;
                                return toolOk(JSON.stringify({
                                    id  : targetThing.id,
                                    name: targetThing.name,
                                    item_id   : itemId,
                                    at        : new Date(atMs).toISOString(),
                                    record    : record ? { timestamp: msToIso(record.ts), state: record.state, cause: causeOf(record.origin) } : null
                                }));
                            }

                            // Bucketed aggregation (numeric items) — done server-side so the caller
                            // gets compact per-interval stats instead of all raw samples.
                            if (bucketMode !== 'raw') {
                                // Bucket start, aligned to local time (TZ-aware via Date) for minute/hour/day;
                                // epoch-aligned for an explicit bucket_seconds.
                                const bucketStartMs = (ts) => {
                                    if (bucketSeconds) { const w = bucketSeconds * 1000; return Math.floor(ts / w) * w; }
                                    const d = new Date(ts);
                                    if (bucketMode === 'minute')      d.setSeconds(0, 0);
                                    else if (bucketMode === 'hour')   d.setMinutes(0, 0, 0);
                                    else if (bucketMode === 'day')     d.setHours(0, 0, 0, 0);
                                    return d.getTime();
                                };
                                // Local ISO with offset, so a "day" bucket reads as local midnight (e.g. ...T00:00:00+02:00).
                                const localIso = (ms) => {
                                    const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
                                    const off = -d.getTimezoneOffset(), sg = off >= 0 ? '+' : '-', a = Math.abs(off);
                                    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' +
                                           p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
                                           sg + p(Math.floor(a / 60)) + ':' + p(a % 60);
                                };

                                const buckets = new Map();
                                let numericTotal = 0;
                                for (const d of docs) {
                                    if (typeof d.state !== 'number' || !isFinite(d.state)) continue;
                                    numericTotal++;
                                    const key = bucketStartMs(d.ts);
                                    let b = buckets.get(key);
                                    if (!b) { b = { count: 0, sum: 0, min: Infinity, max: -Infinity }; buckets.set(key, b); }
                                    b.count++; b.sum += d.state;
                                    if (d.state < b.min) b.min = d.state;
                                    if (d.state > b.max) b.max = d.state;
                                }

                                if (numericTotal === 0) {
                                    return toolOk(JSON.stringify({ error: 'Aggregation supports numeric items only — use bucket="raw" for non-numeric items.' }));
                                }
                                if (buckets.size > 5000) {
                                    return toolOk(JSON.stringify({ error: 'Too many buckets (' + buckets.size + '). Use a coarser bucket (hour/day) or a shorter range.' }));
                                }

                                const f = Math.pow(10, numericPrecision);
                                const round = (v) => Math.round(v * f) / f;
                                const out = [...buckets.entries()].sort((x, y) => x[0] - y[0]).map(([startMs, b]) => ({
                                    start: localIso(startMs),
                                    count: b.count,
                                    avg  : round(b.sum / b.count),
                                    min  : round(b.min),
                                    max  : round(b.max)
                                }));
                                return toolOk(JSON.stringify({
                                    id     : targetThing.id,
                                    name   : targetThing.name,
                                    item_id      : itemId,
                                    from         : new Date(fromMs).toISOString(),
                                    to           : new Date(toMs).toISOString(),
                                    bucket       : bucketSeconds ? (bucketSeconds + 's') : bucketMode,
                                    numeric      : true,
                                    total_buckets: out.length,
                                    buckets      : out
                                }));
                            }

                            const offset = parseInt(args.offset) || 0;
                            const limit  = parseInt(args.limit)  || 500;
                            const page   = docs.slice(offset, offset + limit);
                            return toolOk(JSON.stringify({
                                id  : targetThing.id,
                                name: targetThing.name,
                                item_id   : itemId,
                                from      : new Date(fromMs).toISOString(),
                                to        : new Date(toMs).toISOString(),
                                total     : docs.length,
                                offset,
                                limit,
                                data      : page.map(d => ({ timestamp: msToIso(d.ts), state: d.state, cause: causeOf(d.origin) }))
                            }));
                        } catch (e) {
                            return toolOk(JSON.stringify({ error: 'History query failed: ' + e.message }));
                        }
                    }

                    // analyze_patterns
                    if (toolName === 'analyze_patterns') {
                        if (!historyDb) {
                            return toolOk(JSON.stringify({ error: 'History is not enabled on this event handler' }));
                        }
                        const days           = Math.max(1, Math.min(365, Number(args.days)            || 90));
                        const windowMinutes  = Math.max(5, Math.min(120, Number(args.window_minutes)  || 30));
                        const threshold      = Math.max(0, Math.min(1,   Number(args.threshold)       || 0.7));
                        const minOccurrences = Math.max(1,               Number(args.min_occurrences) || 5);
                        const numericPrecision = Math.max(1, Math.min(6, Number(args.numeric_precision) || 2));
                        const fromMs         = Date.now() - days * 24 * 3600000;

                        const states = getAllStates();
                        const options = {
                            windowMinutes, threshold, minOccurrences, numericPrecision,
                            includeSensors : args.include_sensors === true,
                            includeInternal: args.include_internal === true,
                            persons        : analyzePatterns.personsOf(states),
                            personFlows    : String(config.historyPersonFlows || '').split(',')
                        };
                        const thingNameMap = new Map();
                        const pairs = [];
                        for (const d of states) {
                            const itemMap = new Map();
                            const type = RED.nodes.getNode(d.type_id);
                            const reports = new Set(((type && type.items) || []).filter(i => i.type === 'status').map(i => i.id));
                            for (const itm of d.items) {
                                itemMap.set(itm.item_id, { item_name: itm.item_name, ha_type: itm.ha_type, commandable: !reports.has(itm.item_id) });
                                if (analyzePatterns.isAnalyzed(d.id, itm.item_id, itm.ha_type, options)) { pairs.push([d.id, itm.item_id]); }
                            }
                            thingNameMap.set(d.id, { name: d.name, room: d.room, items: itemMap });
                        }

                        try {
                            const docs = await node.queryHistoryChanges(pairs, fromMs, Date.now(),
                                options.includeSensors ? 0 : analyzePatterns.MAX_STATES);
                            const result = analyzePatterns(docs, thingNameMap, options);
                            result.lookback_days = days;
                            node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                            return toolOk(JSON.stringify(result));
                        } catch (e) {
                            return toolOk(JSON.stringify({ error: 'Pattern analysis failed: ' + e.message }));
                        }
                    }
                    return undefined;
        }

        // The built-in tools as this house offers them: those it has something for, with its rooms,
        // scenes and groups named, and the everyday ones marked when the node says so.
        function houseTools() {
            const states = getAllStates();
            const house = {
                rooms  : Object.fromEntries([['set_light', d => d.items.some(takesLightCommand)],
                    ['control_cover', canControl('control_cover')], ['control_fan', canControl('control_fan')]]
                    .map(([name, able]) => [name, roomsOf(states.filter(able))])),
                devices: states.filter(switchable).map(d => d.name + (d.room ? ' (' + d.room + ')' : '')).sort((a, b) => a.localeCompare(b)),
                scenes : states.filter(canControl('activate_scene')).map(d => d.name).sort((a, b) => a.localeCompare(b)),
                groups : ((typeof node.getGroups === 'function') ? node.getGroups() : [])
                    .filter(g => g.commandMembers > 0).map(g => g.name).sort((a, b) => a.localeCompare(b))
            };
            const tools = MCP_TOOLS.filter(t => !getNotConfiguredError(t.name)).map(t => describeForHouse(t, house));
            return config.mcpLoadUpfront ? tools.map(markUpfront) : tools;
        }

        // What this endpoint offers, in the shape tools/list uses: the built-in catalogue plus
        // everything flow-defined tools added. The gate allows everything because the flow path
        // does — listing less than hal2Api can call would be a lie.
        // opts.meta is for a flow-side consumer choosing tools (an agent's MCP Client in
        // node-red-contrib-agents): each tool says whether it only reads, and built-in tools this
        // location has nothing for are left out, as tools/list does — offered, they would only
        // answer not_configured.
        // A flow-defined tool's readOnlyHint follows its gate: only "read" counts as reading.
        const annotated = t => Object.assign({}, t, { annotations: { readOnlyHint: node.mcpRegisteredTools[t.name].access === 'read' } });
        node.listTools = function (opts) {
            const flowTools = visibleTools(node.mcpRegisteredTools, { allows: () => true }).map(annotated);
            if (!(opts && opts.meta)) {
                return MCP_TOOLS.concat(flowTools);
            }
            const builtin = houseTools()
                .map(t => Object.assign({}, t, { readOnly: toolClass(t.name) === 'read', openWorld: false }));
            return builtin.concat(flowTools.map(t => Object.assign({}, t, { readOnly: t.annotations.readOnlyHint })));
        };

        node.callTool = async function (toolName, args, claims, opts) {
            args = args || {};
            opts = opts || {};

            // Read/write gating, only when the caller supplied a gate — i.e. the MCP route,
            // where the claims behind it were actually verified. Checked before the
            // not_configured answer, or a caller without the read claim could still map out
            // which hardware categories (and location name) exist by probing control tools.
            const dynamic = node.mcpRegisteredTools[toolName];
            if (opts.gate) {
                const allowed = dynamic ? opts.gate.allowsEntry(dynamic) : opts.gate.allows(toolName);
                if (!allowed) {
                    node.status({ fill: 'red', shape: 'ring', text: 'forbidden' });
                    return rpcErr(-32000, 'Access denied: the "' + toolName + '" tool requires a permission '
                        + 'your token does not have. This is a permission restriction, not a tool error.');
                }
            }

            // Arguments from the MCP route are the caller's: checked against the tool's schema
            // before anything is built from them. Flows (hal2Api) are trusted and not checked.
            if (opts.validate) {
                const schema = dynamic ? (dynamic.validate !== false ? dynamic.schema : null) : BUILTIN_SCHEMAS.get(toolName);
                const problems = schema ? validateArgs(schema, args) : [];
                if (problems.length) {
                    node.status({ fill: 'red', shape: 'ring', text: 'invalid arguments' });
                    return rpcErr(-32602, 'Invalid arguments for "' + toolName + '": ' + problems.join('; ')
                        + '. Check the tool\'s input schema and call again.');
                }
                if (schema) { args = withoutNulls(schema, args); }
            }

            const notConfigured = getNotConfiguredError(toolName);
            if (notConfigured) {
                node.debug('tools/call: ' + toolName + ' not_configured at ' + (config.locationName || ''));
                return toolOk(JSON.stringify(notConfigured));
            }

            let r;
            r = await dispatchReadTools(toolName, args, claims, opts);    if (r !== undefined) return r;
            r = await dispatchControlTools(toolName, args, claims, opts); if (r !== undefined) return r;
            r = await dispatchHistoryTools(toolName, args, claims, opts); if (r !== undefined) return r;

            // Dynamically registered tools (hal2MCPIn/Out)
            if (node.mcpRegisteredTools[toolName]) {
                try {
                    const callId     = crypto.randomBytes(16).toString('hex');
                    const timeoutMs  = node.mcpRegisteredTools[toolName].timeoutMs || 30000;
                    const result = await new Promise((resolve, reject) => {
                        const timer = setTimeout(() => {
                            delete node.mcpPendingCalls[callId];
                            reject(new Error('timeout'));
                        }, timeoutMs);
                        node.mcpPendingCalls[callId] = { resolve, reject, timer };
                        node.emit('mcp_tool_' + toolName, { args, _mcpCallId: callId, _mcpClaims: claims });
                    });
                    node.status({ fill: 'green', shape: 'dot', text: 'ready' });
                    return Array.isArray(result)
                        ? respond({ content: result })
                        : toolOk(result);
                } catch (e) {
                    node.status({ fill: 'red', shape: 'dot', text: 'timeout' });
                    return toolOk(JSON.stringify({ error: e.message === 'timeout' ? 'Tool timed out: ' + toolName : e.message }));
                }
            }

            return unknownTool(toolName);
        };

            if (config.mcpEnabled) {

            // ── HTTP hardening middleware ──────────────────────────────────────
            // The MCP routes live on RED.httpNode, exposed to the internet behind a proxy.
            // Per-IP rate limiting and a Content-Length cap blunt brute-force, DCR spam and
            // oversized-payload abuse. See lib/httpGuards.js; warns once if the proxy's client IPs
            // aren't trusted.
            const { rateLimit, maxBody, jsonBody } = createHttpGuards({ warn: msg => node.warn(msg) });

            // One guard for every route this node registers, tagged so the close handler can
            // remove exactly these — several EventHandlers may share the same paths when Host
            // filtering splits them, and a path-only removal would strip the siblings too. The
            // registry (shared with node-red-contrib-mcp-server's servers) makes a filtered route
            // win its hostname whatever order the routes were registered in; an unfiltered one
            // steps aside for a hostname a filtered sibling has claimed.
            const registry = hostRegistry(RED.httpNode);
            const guard = hostFilter(expectedHost, registry);
            guard._mcpOwner = node.id;
            registry.claim(node.id, expectedHost,
                resourceMetadataPaths.map(p => ['GET', p]).concat([['POST', mcpPrefix + '/mcp']]));

            // ── OAuth: /.well-known/oauth-protected-resource ───────────────────

            const protectedResourceHandler = (_req, res) => {
                // RFC 9728: the resource must equal the URL the client connects to — the MCP
                // endpoint, not the bare server base.
                res.status(200).json(oauthDiscovery.buildProtectedResourceMetadata({
                    resourceUrl   : resourceUrl,
                    resourceName  : mcpServerName,
                    authServerUrl : issuerUrl || publicBase,
                    scopes        : advertisedArr
                }));
            };
            for (const p of resourceMetadataPaths) {
                node.log('MCP registering route: GET ' + p);
                RED.httpNode.get(p, guard, rateLimit('wk', 120), protectedResourceHandler);
            }

            // ── MCP: /mcp ─────────────────────────────────────────────────────

            node.log('MCP registering route: POST ' + mcpPrefix + '/mcp');
            RED.httpNode.post(mcpPrefix + '/mcp', guard, rateLimit('mcp', 300), maxBody(1024 * 1024),
                jsonBody(1024 * 1024), async (req, res) => {
                // Bearer token validation
                const claims = await requireBearer(req, res);
                if (!claims) return;

                // One authorization decision per request, from claims this route verified.
                const gate = buildGate(claims);

                const body   = req.body || {};
                const id     = body.id     !== undefined ? body.id : null;
                const method = body.method || null;
                const params = body.params || {};

                const respond = result => res.status(200).json({ jsonrpc: '2.0', id, result });
                const rpcErr  = (c, m)  => res.status(200).json({ jsonrpc: '2.0', id, error: { code: c, message: m } });
                const toolOk  = text    => respond({ content: [{ type: 'text', text }] });

                // ── initialize ────────────────────────────────────────────────
                if (method === 'initialize') {
                    node.status({ fill: 'green', shape: 'dot', text: 'connected' });
                    res.set('Cache-Control', 'no-store');
                    return respond({
                        protocolVersion : '2024-11-05',
                        capabilities    : { tools: {} },
                        serverInfo      : { name: mcpServerName, version: '1.0.0' },
                        instructions    : serverInstructions(config.locationName)
                    });
                }

                if (method === 'notifications/initialized') {
                    return res.status(204).send('');
                }

                // ── tools/list ────────────────────────────────────────────────
                if (method === 'tools/list') {
                    // Filtered rather than listed-then-refused: a tool the caller cannot use
                    // should not appear, or the model wastes turns discovering it is barred.
                    const tools = houseTools().filter(t => gate.allows(t.name));
                    for (const [name, t] of Object.entries(node.mcpRegisteredTools)) {
                        if (!gate.allowsEntry(t)) { continue; }
                        const s = t.schema;
                        const inputSchema = (s && s.type === 'object')
                            ? s
                            : { type: 'object', properties: s || {} };
                        tools.push({ name, description: t.description, inputSchema,
                            annotations: { readOnlyHint: t.access === 'read' } });
                    }
                    return respond({ tools });
                }

                // ── tools/call ────────────────────────────────────────────────
                if (method === 'tools/call') {
                    node.status({ fill: 'blue', shape: 'dot', text: params.name });
                    const out = await node.callTool(params.name, params.arguments || {}, claims,
                        { gate: gate, validate: true, verified: claims });
                    node.status({ fill: out.ok ? 'green' : 'red', shape: 'dot', text: out.ok ? 'ready' : 'error' });
                    if (out.ok && out.content) return respond({ content: out.content });
                    if (out.ok)                return toolOk(out.text);
                    // Tool-level failures (permission denied, bad args, unknown tool) are surfaced as
                    // an isError tool result so the message reaches the model. A JSON-RPC error here
                    // gets swallowed by MCP clients into a generic "tool execution failed".
                    return respond({ content: [{ type: 'text', text: out.message || 'Tool call failed' }], isError: true });
                }

                return rpcErr(-32601, 'Unknown method: ' + (method || 'null'));
            });

            node.status({ fill: 'green', shape: 'dot', text: 'ready' });
        }

        // ── Close ─────────────────────────────────────────────────────────────

        node.on('close', function () {
            // Stop the heartbeat timers so a redeploy doesn't leave them running.
            if (node.hbTimeout)  { clearTimeout(node.hbTimeout);   node.hbTimeout  = null; }
            if (node.hbInterval) { clearInterval(node.hbInterval); node.hbInterval = null; }

            // Reject any pending dynamic tool calls
            for (const [, pending] of Object.entries(node.mcpPendingCalls)) {
                clearTimeout(pending.timer);
                pending.reject(new Error('Event handler closing'));
            }
            node.mcpPendingCalls = {};

            node.log('MCP close: mcpEnabled=' + !!config.mcpEnabled);
            if (config.mcpEnabled) {
                auth.clearCache();
                node.log('MCP removing routes with prefix: "' + mcpPrefix + '"');
                const router = RED.httpNode && RED.httpNode._router;
                for (const p of resourceMetadataPaths)                        { removeOwnedRoutes(router, 'get', p, node.id); }
                removeOwnedRoutes(router, 'post', mcpPrefix + '/mcp', node.id);
                hostRegistry(RED.httpNode).release(node.id);
            }
        });
    }

    RED.nodes.registerType("hal2EventHandler", hal2EventHandler, {
        credentials: {
            localDebugToken      : { type: 'password' }
        }
    });
};
