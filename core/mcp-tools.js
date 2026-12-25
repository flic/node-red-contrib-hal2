'use strict';
// Single source of truth for the hal2 tool catalog.
// Consumed by core/eventhandler.js (MCP route + node.callTool) and by
// scripts/gen-api-docs.js (auto-generated docs/API.md).

// ── MCP tool definitions ──────────────────────────────────────────────────────

const MCP_TOOLS = [
    {
        name        : 'get_all_states',
        description : 'Returns the devices (things) at this location with their state, and the groups. For one device or one room use get_state; to control something call its tool directly, no lookup is needed first. ' +
                      'fields="summary" (default): id, name, room, type_name, alive, categories. fields="items": the item index, for finding an item_id. fields="full": every item with its value; large, so filter it. ' +
                      'Every device carries room when it has one, the room it was installed in; scenes, people and phones have none, and several things may share a name in different rooms. ' +
                      'alive false means the device is offline. last_change is when a value last changed (ISO 8601 UTC, null if not since startup): it answers "when did X happen?" without get_history. ' +
                      'notes and tags, on things and items, say what a device really measures or controls. categories says what it can be controlled as: climate, spa, light, fan, cover, scene. ' +
                      'Filters: room (exact), tag, and ha_type, which takes an item type ("temperature") or a category ("climate"). With a room the groups are left out. Page with offset and limit; total is always given.',
        inputSchema : {
            type       : 'object',
            properties : {
                fields  : { type: 'string', enum: ['summary', 'items', 'full'], description: 'Level of detail — "summary" (default): id, name, type_name, alive; "items": compact item index (item_id, item_name, ha_type, history) for cheap id lookup; "full": includes all items with values + metadata' },
                ha_type : { type: 'string', description: 'Filter to devices that have at least one item with this ha_type (e.g. "light", "scene", "cover")' },
                tag     : { type: 'string', description: 'Filter to devices/items tagged with this value (case-insensitive, exact match)' },
                room    : { type: 'string', description: 'Filter to devices in this room (exact, case-insensitive). Rooms are configured on the event handler; a device may have none, which is normal for scenes and people.' },
                offset  : { type: 'integer', description: 'Number of devices to skip (default: 0)' },
                limit   : { type: 'integer', description: 'Max devices to return (default: all)' }
            }
        }
    },
    {
        name        : 'get_state',
        description : 'Returns the current state of one device, or of everything in a room. Give id, or name (partial, case-insensitive) with room if several share it; room alone gives every device in it in short form. ' +
                      'Items carry item_id, value and last_change (ISO 8601 UTC, when the value last changed), with notes and tags where configured. ' +
                      'Give item_id for a single value: an item is a measurement or control within the device. If it is wrong the error lists available_items.',
        inputSchema : {
            type       : 'object',
            properties : {
                id   : { type: 'string', description: 'Exact thing node ID' },
                name : { type: 'string', description: 'Partial, case-insensitive name match (alternative to id)' },
                room       : { type: 'string', description: 'Room name. Alone: everything in the room. With name, picks between things that share it.' },
                item_id    : { type: 'string', description: 'If provided, returns only this item within the device' }
            }
        }
    },
    {
        name        : 'get_history',
        description : 'Returns logged values of one device item over time: trends, statistics, graphs, how often or when something happened. ' +
                      'Name the device with id or name, and the item with ha_type (e.g. "temperature"), item_name or item_id; add tag when several items share a type (e.g. "outdoor"). A device\'s name is not an item\'s name. If the item cannot be settled the error lists available_items, so no lookup is needed first. ' +
                      'Time window: hours back from now (default 24); from and to; from alone, until now; or at, the latest record at or before that moment. ' +
                      'Raw records come oldest first with ISO 8601 UTC timestamps, paged with offset and limit (default 500); total says how many there are. ' +
                      'cause says what in the house made the change, e.g. "flow Motion / Light up, set off by PIR = true": use it to answer why something happened. Without cause it was a switch, another app, the device itself, or from before causes were kept. ' +
                      'For a long range of a NUMERIC item set bucket to "minute", "hour" or "day" (or bucket_seconds): the server returns { start, count, avg, min, max } per local-time bucket, empty ones omitted. Prefer that to averaging raw data. On/off and mode items have raw records only.',
        inputSchema : {
            type       : 'object',
            properties : {
                id   : { type: 'string',  description: 'Exact thing node ID (from get_all_states)' },
                name : { type: 'string',  description: 'Partial, case-insensitive name match (alternative to id)' },
                room       : { type: 'string', description: 'Room name, to pick between things that share a name.' },
                item_id    : { type: 'string',  description: 'Item ID (from get_all_states). The item is the measurement within the thing — NOT the thing/device name.' },
                item_name  : { type: 'string',  description: 'Item name, partial case-insensitive match (alternative to item_id). Must be an item name (e.g. "Temperature"), not the device name.' },
                ha_type    : { type: 'string',  description: 'Resolve the item by its ha_type within the thing (e.g. "temperature", "humidity", "power"). Convenient when you know the device but not the item name. Aliases like "climate"/"light" expand.' },
                tag        : { type: 'string',  description: 'Disambiguate items of the same ha_type within the thing by tag (e.g. ha_type="temperature" + tag="outdoor"). Can also be used alone. Item tags appear in available_items.' },
                hours      : { type: 'number',  description: 'Hours back from now (default: 24), fractions too. Ignored if from/to/at are provided.', exclusiveMinimum: 0 },
                from       : { type: ['string', 'number'], description: 'Start of time window — ISO datetime string (e.g. "2026-05-01T06:00:00") or epoch ms' },
                to         : { type: ['string', 'number'], description: 'End of time window — ISO datetime string or epoch ms. Defaults to now if omitted.' },
                at         : { type: ['string', 'number'], description: 'Point-in-time lookup — ISO datetime string or epoch ms. Returns the single most recent record at or before this moment.' },
                bucket     : { type: 'string',  enum: ['raw', 'minute', 'hour', 'day'], description: 'Downsampling resolution. "raw" (default) returns individual records; "minute"/"hour"/"day" return server-aggregated avg/min/max/count per local-time bucket (numeric items only).' },
                bucket_seconds   : { type: 'integer', description: 'Custom bucket size in seconds (epoch-aligned). Overrides bucket. Numeric items only.', minimum: 1 },
                numeric_precision: { type: 'integer', description: 'Decimal places for avg/min/max when bucketing (default 2).', minimum: 0, maximum: 6 },
                offset     : { type: 'integer', description: 'Number of records to skip (default: 0). Not applicable when using at or bucketing.' },
                limit      : { type: 'integer', description: 'Max records to return (default: 500). Not applicable when using at or bucketing.' }
            }
        }
    },
    {
        name        : 'control_device',
        description : 'Turn a device on or off, or set one value on it: what is not a light, cover, fan, climate unit, scene or group, which have tools of their own. ' +
                      'For on/off give name and on. Call it directly; no lookup is needed first. A name several devices share is refused with the candidates, and nothing is sent. ' +
                      'For any other value give item_id and value, with ids from get_state; the item is the control within the device, and a wrong one is answered with available_items. ' +
                      'It waits briefly for the device and says whether it confirmed: do not read it back. ' +
                      'To switch a device use this, not a scene with a similar name.',
        inputSchema : {
            type       : 'object',
            properties : {
                name    : { type: 'string', description: 'Partial, case-insensitive name match' },
                room    : { type: 'string', description: 'Room name, to pick between things that share a name. Not enough on its own.' },
                on      : { type: 'boolean', description: 'true = on, false = off' },
                id      : { type: 'string', description: 'Exact thing node ID, instead of name' },
                item_id : { type: 'string', description: 'Item within the device, when it is not its one on/off control' },
                value   : { description: 'Value for item_id (e.g. a number or a mode)' }
            }
        }
    },
    {
        name        : 'control_fan',
        description : 'Control a fan. Give room when it has one fan, or name (partial, case-insensitive), or id. ' +
                      'Speed 0 = off, 1 = low, 2 = medium, 3 = high; a fan with one speed is on for anything above 0.',
        inputSchema : {
            type       : 'object',
            properties : {
                id   : { type: 'string',  description: 'Exact thing node ID (from get_all_states)' },
                name : { type: 'string',  description: 'Partial, case-insensitive name match' },
                room       : { type: 'string', description: 'Room name. Enough on its own when only one thing there fits; with name, picks between things that share it.' },
                speed      : { type: 'number',  description: '0 = off, 1 = low, 2 = medium, 3 = high', minimum: 0, maximum: 3 }
            }
        }
    },
    {
        name        : 'get_scenes',
        description : 'Returns all scenes with their current status (active/inactive) and last_change (ISO 8601 UTC) — ' +
                      'when the scene was last activated or deactivated. ' +
                      'Use this to answer "is scene X active?", "which scenes are active right now?" or "when was scene Y last activated?".',
        inputSchema : {
            type       : 'object',
            properties : {
                name : { type: 'string', description: 'Optional partial, case-insensitive filter on scene name' }
            }
        }
    },
    {
        name        : 'activate_scene',
        description : 'Activate a scene by name (partial, case-insensitive) or id; active false deactivates it. Call it directly.',
        inputSchema : {
            type       : 'object',
            properties : {
                id   : { type: 'string',  description: 'Exact thing node ID (from get_scenes)' },
                name : { type: 'string',  description: 'Partial, case-insensitive name match' },
                room       : { type: 'string', description: 'Room name, to pick between things that share a name.' },
                active     : { type: 'boolean', description: 'true (default) = activate, false = deactivate' }
            }
        }
    },
    {
        name        : 'control_cover',
        description : 'Control curtains, blinds or shutters. Give room when it has one, or name (partial, case-insensitive), or id. ' +
                      'Use position for an exact opening, or open true/false.',
        inputSchema : {
            type       : 'object',
            properties : {
                id   : { type: 'string',  description: 'Exact thing node ID (from get_all_states)' },
                name : { type: 'string',  description: 'Partial, case-insensitive name match' },
                room       : { type: 'string', description: 'Room name. Enough on its own when only one thing there fits; with name, picks between things that share it.' },
                position   : { type: 'number',  description: 'Position 0–100 where 0 = fully closed, 100 = fully open', minimum: 0, maximum: 100 },
                open       : { type: 'boolean', description: 'true = fully open (100), false = fully closed (0). Overridden by position if both are given.' }
            }
        }
    },
    {
        name        : 'control_spa',
        description : 'Control a spa or hot tub. Give room when it has one, or name (partial, case-insensitive), or id. Only the parameters given are sent.',
        inputSchema : {
            type       : 'object',
            properties : {
                id    : { type: 'string',  description: 'Exact thing node ID (from get_all_states)' },
                name  : { type: 'string',  description: 'Partial, case-insensitive name match' },
                room       : { type: 'string', description: 'Room name. Enough on its own when only one thing there fits; with name, picks between things that share it.' },
                target_temp : { type: 'number',  description: 'Desired water temperature in °C' },
                heater      : { type: 'boolean', description: 'true = turn heater on, false = turn off' },
                pump        : { type: 'boolean', description: 'true = turn circulation pump on, false = turn off' },
                airjets     : { type: 'boolean', description: 'true = turn airjets on, false = turn off' }
            }
        }
    },
    {
        name        : 'control_climate',
        description : 'Control a heat pump, AC or thermostat. Give room when it has one, or name (partial, case-insensitive), or id. Only the parameters given are sent.',
        inputSchema : {
            type       : 'object',
            properties : {
                id   : { type: 'string', description: 'Exact thing node ID (from get_all_states)' },
                name : { type: 'string', description: 'Partial, case-insensitive name match' },
                room       : { type: 'string', description: 'Room name. Enough on its own when only one thing there fits; with name, picks between things that share it.' },
                mode       : { type: 'string', enum: ['off','cool','heat','fan_only','dry','heat_cool'], description: 'HVAC mode' },
                target_temp: { type: 'number', description: 'Target temperature in °C' },
                fan_mode   : { type: 'string', enum: ['auto','diffuse','low','medium','middle','high'], description: 'Fan speed/mode' },
                swing_mode : { type: 'string', enum: ['off','vertical'], description: 'Swing direction' }
            }
        }
    },
    {
        name        : 'get_presence',
        description : 'Returns presence information for all people/persons tracked in the system. ' +
                      'Shows who is home, who is away, and which room each person is in. ' +
                      'Use this to answer questions like "is anyone home?", "where is Alice?", ' +
                      '"who is home right now?", "when did Bob come home?", "how long has Alice been away?". ' +
                      'Each person includes home_since/away_since (ISO timestamp of last change) and ' +
                      'home_for_minutes/away_for_minutes (duration in current state). When home, also includes ' +
                      'current_room, current_room_since and in_room_for_minutes. current_room is where the ' +
                      'person is now, which is not the same thing as the room a device was installed in. ' +
                      'id and item ids are included so follow-up ' +
                      'tools (get_history, set_light, etc.) can be called without an extra lookup. ' +
                      'Entries carry the notes and tags of the thing they describe — this is how a tracked ' +
                      'phone is told apart from the person carrying it, so read them before treating an ' +
                      'entry as a person. A summary block provides aggregated counts and name lists.',
        inputSchema : { type: 'object', properties: {} }
    },
    {
        name        : 'get_alerts',
        description : 'Returns water leak sensor status, devices with low battery, and offline devices in one call. ' +
                      'Use this to answer "is there a water leak?", "which sensors have low battery?", ' +
                      '"are any devices offline?", "what needs attention?" or similar questions about sensor alerts. ' +
                      'Each entry always includes last_change (ISO 8601 UTC, null if unknown) — for water sensors this is when the wet/dry state changed, ' +
                      'for low-battery items when the level last changed, and for offline devices when they went offline.',
        inputSchema : {
            type       : 'object',
            properties : {
                battery_threshold : { type: 'number', description: 'Battery level threshold in percent (default: 20)', minimum: 0, maximum: 100 }
            }
        }
    },
    {
        name        : 'get_groups',
        description : 'Returns the groups at this location with their current value. A group is a named set of items from several devices, not a device: it has no item_id and is not in get_state. ' +
                      'Use one when the user speaks of a set as one thing: "is any lamp on?", "how warm is it indoors?", "which room is coldest?". ' +
                      'The value is computed from the members by function. Pass another function to compute it differently for this call: "count true" for how many are on, "all true" for whether all are, min for the coldest. One that does not fit the members is refused with suitable_functions. ' +
                      'Members that are offline are left out: live against members shows how many. used appears when a function covered only part of the group. source names the member that owns a latest, min or max. ' +
                      'controllable says whether control_group can command it. Read notes and tags for what the group covers; the name may not say.',
        inputSchema : {
            type       : 'object',
            properties : {
                group_id   : { type: 'string', description: 'Exact group ID — returns just that group, for re-reading one you already know' },
                function   : { type: 'string', description: 'Compute this function instead of the group\'s configured one, for this call only: latest, min, max, average, median, sum, range, anyTrue, allTrue, anyFalse, allFalse, countTrue, countFalse, percentTrue',
                               enum: ['latest', 'min', 'max', 'average', 'median', 'sum', 'range', 'anyTrue', 'allTrue', 'anyFalse', 'allFalse', 'countTrue', 'countFalse', 'percentTrue'] },
                group_name : { type: 'string', description: 'Optional partial, case-insensitive filter on group name' },
                ha_type    : { type: 'string', description: 'Filter to groups of this ha_type. Accepts the same category aliases as get_all_states (climate, spa, light, fan, cover, scene), so ha_type="light" also matches dimmer groups' },
                tag        : { type: 'string', description: 'Filter to groups tagged with this value (case-insensitive, exact match)' }
            }
        }
    },
    {
        name        : 'control_group',
        description : 'Send one command to every member of a group that takes commands, e.g. all lamps in the house. For a room\'s lamps use set_light with room. ' +
                      'value must suit the group: on/off for lights and switches, 0-100 for dimmers and covers, a number for setpoints. ' +
                      'The members are commanded one after another at the group\'s own pace. commanded in the answer is how many were queued, not confirmed: read the group with get_groups if the user asks whether it worked, and do not send it again.',
        inputSchema : {
            type       : 'object',
            required   : ['value'],
            properties : {
                group_id   : { type: 'string', description: 'Exact group ID (from get_groups)' },
                group_name : { type: 'string', description: 'Partial, case-insensitive name match (alternative to group_id)' },
                value      : { description: 'Value to send to every commandable member — "on"/"off", true/false, or a number' }
            }
        }
    },
    {
        name        : 'set_light',
        description : 'Turn lights on or off, or set brightness or colour. Give room alone for every light in it (a list for several rooms), room and name for one lamp, or name alone when only one lamp has it. ' +
                      'Call it directly; no lookup is needed first. Several settings can go in one call. ' +
                      'name is a partial, case-insensitive match on the lamp\'s name, or on the label of one channel of a double switch. A name several lamps share is refused with the candidates, and nothing is sent. ' +
                      'It waits briefly for the lamps and says whether they confirmed: do not read them back. The answer also lists lamps that are offline and what a lamp could not do.',
        inputSchema : {
            type       : 'object',
            properties : {
                id   : { type: 'string',  description: 'Exact thing node ID. Takes priority over name and room.' },
                name : { type: 'string',  description: 'Lamp name or channel label, partial match. "Kontor Taklampa" is accepted too.' },
                room       : { type: ['string', 'array'], items: { type: 'string' }, description: 'Room name, or a list of them. Alone it means every light there; with name, the matching lamps there.' },
                on         : { type: 'boolean', description: 'true = turn on, false = turn off' },
                brightness : { type: 'number',  description: 'Brightness 0–100 (percent)', minimum: 0, maximum: 100 },
                color_temp : { type: 'number',  description: 'Color temperature in Kelvin (e.g. 2700 = warm white, 4000 = neutral, 6500 = cool wide)' },
                color      : { type: 'string',  description: 'Color as HSB string "H,S,B" where H=0-360 (hue), S=0-100 (saturation), B=0-100 (brightness). E.g. "0,100,100"=red, "120,100,100"=green, "240,100,100"=blue.' }
            }
        }
    },
    {
        name        : 'analyze_patterns',
        description : 'Finds habits in the history: a device that changes, or a person who leaves or comes home, at about the ' +
                      'same time on most days, e.g. "Anna leaves at 08:10 on weekdays". Changes hal2 made itself, and their ' +
                      'echoes, are left out, so existing automations are not suggested again; what a person asked an assistant for counts. ' +
                      'Devices hal2 can command are judged from causes_known_since only: few habits of theirs show until some weeks after it, so say that rather than that there are none. ' +
                      'days is all, weekdays or weekend. consistency is the share of the days with that change within three ' +
                      'hours of the time where it came within the window; coverage is the share of all such days. holds is true ' +
                      'when it also held in the last third of the period, which it was not found in: trust those, and say so ' +
                      'when it is false. clockwork true means it comes on the minute, so most likely another system\'s timer. ' +
                      'Also lists items silent for 30 days or more. Requires history on the event handler. ' +
                      'Use when the user asks about routines, habits or what to automate.',
        inputSchema : {
            type       : 'object',
            properties : {
                days             : { type: 'number',  description: 'Lookback period in days (default: 90, max: 365). A new habit needs a shorter one, e.g. 21.', minimum: 1, maximum: 365 },
                window_minutes   : { type: 'number',  description: 'Width of the time window in minutes (default: 30)', minimum: 5, maximum: 120 },
                threshold        : { type: 'number',  description: 'Lowest consistency 0–1 to include (default: 0.7)', minimum: 0, maximum: 1 },
                min_occurrences  : { type: 'integer', description: 'Fewest days it must have happened on (default: 5)', minimum: 1 },
                include_sensors  : { type: 'boolean', description: 'If true, include what is measured rather than done: motion, temperature, humidity, power and the like (default: false). Slow over a long period.' },
                include_internal : { type: 'boolean', description: 'If true, include state changes caused by hal2 itself (default: false). Useful for debugging or verifying that automations actually run.' },
                numeric_precision: { type: 'integer', description: 'Significant figures used to quantize numeric values before detecting transitions, suppressing micro-noise (e.g. lux 287/289/294 → 290). Default: 2. Range 1–6.', minimum: 1, maximum: 6 }
            }
        }
    }
];

// The vocabulary lives in resources/device-class.js because the editor loads the same file over
// HTTP — one definition, so the classes a Thing can be given cannot drift from the ones the tools
// resolve against. See that file for what the two concepts mean.
const {
    HA_TYPE_GROUPS, DEVICE_CLASSES, deviceClassFromHaType, effectiveDeviceClass
} = require('../resources/device-class');

// Maps tool name → what must exist at this location for the tool to be exposed. `haTypes` is
// the item types it writes to; `classes` names the device_class values that also count, which
// is only ever the ones the tool has been taught to act on.
//
// The distinction matters: set_light writes to a switch declared `light` (see writesOnOff), so
// such an item should expose it. control_fan writes a speed to an `ha_type: fan` item and can do
// nothing with a relay declared `fan`, so that declaration must NOT advertise it — a tool
// offered but unable to act is worse than one absent.
const TOOL_HARDWARE_REQUIREMENTS = {
    control_fan     : { haTypes: HA_TYPE_GROUPS.fan,     classes: ['fan'] },
    control_cover   : { haTypes: HA_TYPE_GROUPS.cover,   classes: [] },
    control_spa     : { haTypes: HA_TYPE_GROUPS.spa,     classes: [] },
    control_climate : { haTypes: HA_TYPE_GROUPS.climate, classes: [] },
    set_light       : { haTypes: HA_TYPE_GROUPS.light,   classes: ['light'] },
    activate_scene  : { haTypes: HA_TYPE_GROUPS.scene,   classes: [] },
    get_scenes      : { haTypes: HA_TYPE_GROUPS.scene,   classes: [] }
};

// Whether one item satisfies a tool's requirement — its ha_type is one the tool writes to, or
// its declared class is one the tool knows how to act on.
function itemSatisfies(item, req) {
    if (!req) { return true; }
    const ht = String((item && item.ha_type) || '').toLowerCase();
    if ((req.haTypes || []).some(t => t.toLowerCase() === ht)) { return true; }
    const cls = String((item && item.device_class) || '').toLowerCase();
    return !!cls && (req.classes || []).some(c => c.toLowerCase() === cls);
}

// What an item may be declared to drive. The category names above, because every
// consumer already understands them, plus 'appliance' for "explicitly none of these"
// — a plug on the coffee machine says so rather than staying silent, which is the
// difference between "not classified yet" and "classified, and not a light".



function expandHaTypeFilter(input) {
    const key = (input || '').toLowerCase();
    if (HA_TYPE_GROUPS[key]) {
        return new Set([key, ...HA_TYPE_GROUPS[key].map(s => s.toLowerCase())]);
    }
    return new Set([key]);
}

// An ha_type filter has to see a declared class too, or a relay-driven lamp stays invisible
// to `get_all_states(ha_type: "light")` — which is most of what this feature is for. The
// category name is itself in the expanded set, so matching the class against it is enough.
function itemMatchesHaTypeFilter(item, wanted) {
    return wanted.has(String((item && item.ha_type) || '').toLowerCase())
        || wanted.has(String((item && item.device_class) || '').toLowerCase());
}

// Which of a Thing's items set_light may touch at all: anything not declared to be something
// other than a light. A socket declared `appliance` is never a target, however it is reached —
// that is what stops a set_light aimed at a dual relay cutting the socket beside the lamp.
// Which of the survivors actually take an on/off command is writesOnOff's question.
function lightTargets(candidates) {
    return (candidates || []).filter(i => {
        const explicit = String((i && i.device_class) || '').toLowerCase();
        return !explicit || explicit === 'light';
    });
}

// Whether set_light may switch this item on or off.
//
// An ha_type of `light` says so on its own. A `switch` says only that something can be turned
// on and off — the load could be a lamp or a coffee machine, which is the question device_class
// exists to settle, so an undeclared one is not written. Before device_class there was no way to
// tell them apart and every switch was treated as a light; that guess is what this replaces.
// A dimmer is left to the brightness branch, as before.
function writesOnOff(item) {
    const ht = String((item && item.ha_type) || '').toLowerCase();
    if (ht !== 'light' && ht !== 'switch') { return false; }
    return effectiveDeviceClass(item) === 'light';
}

// The answer when a command matched a thing and then wrote to nothing on it.
//
// Reporting `success: true` with an empty command list has always been this family's habit, and
// it leaves the caller believing something changed: a brightness aimed at an undimmable lamp, an
// on/off aimed at a switch with no device_class, a target temperature aimed at a radiator on a
// relay. Naming the items instead is what makes the answer actionable — it shows whether the tool
// was wrong for the device or a declaration is missing.
function nothingToCommand(devices, need) {
    return {
        error   : 'nothing_to_command',
        message : 'No item on the matched thing(s) takes this command. ' + need,
        things  : (devices || []).map(d => ({
            id   : d.id,
            name : d.name,
            items      : (d.items || []).map(i => ({
                item_id      : i.item_id,
                item_name    : i.item_name,
                ha_type      : i.ha_type,
                device_class : i.device_class || null
            }))
        }))
    };
}

// What a fan item should receive for a requested speed.
//
// An `ha_type: fan` item takes the speed as given. A switch declared a fan is a fan with two
// settings instead of four — 0 is off, anything above it is on — so it gets a boolean. Treating
// the tool as unable to reach a relay was a gap, not a constraint: the fan is no less a fan for
// having one speed. Returns undefined when the item is not a fan control at all, which includes
// a switch declared something else.
function fanValue(item, speed) {
    const ht = String((item && item.ha_type) || '').toLowerCase();
    if (ht === 'fan') { return speed; }
    if (ht === 'switch' && effectiveDeviceClass(item) === 'fan') { return speed > 0; }
    return undefined;
}

// Who or what a presence entry is about.
//
// get_presence flattens a Thing and its presence item into one entry, so it has to choose whose
// notes and tags those of the entry are. It forwarded the item's, which come from the shared
// ThingType — identical for every phone, and describing how the item behaves ("true while any
// node still hears the phone") rather than what the entity is. The Thing's are the ones that tell
// a phone apart from the person carrying it: tags ['device'] against ['person'].
//
// So the Thing's notes identify the entry, tags are the union of both since both are labels on
// it, and the item's notes stay under a name that says they are about the item.
function presenceIdentity(device, presenceItem) {
    const out = {};
    const thingNotes = ((device && device.notes) || '').trim();
    if (thingNotes) { out.notes = thingNotes; }
    const tags = [...new Set([
        ...((device && device.tags) || []),
        ...((presenceItem && presenceItem.tags) || [])
    ])];
    if (tags.length) { out.tags = tags; }
    const itemNotes = ((presenceItem && presenceItem.notes) || '').trim();
    if (itemNotes) { out.presence_item_notes = itemNotes; }
    return out;
}

// The answer when a name matches more than one thing and nothing narrows it.
//
// Fanning the command out to every match is what the tools did, so "turn off Taklampa" reached
// every ceiling lamp in the house. That was survivable only because the room lived in the name;
// the moment a name is allowed to repeat it becomes the difference between one lamp and five.
// Refusing with the candidates and their rooms is what lets a name be short.
function ambiguousThing(matches, what, roomOnly) {
    return {
        error   : 'ambiguous_name',
        message : roomOnly
            ? 'Room "' + what + '" has ' + matches.length + ' things this could mean. Add name to pick one, or pass its id.'
            : 'The name "' + what + '" matches ' + matches.length + ' things. Add room to pick '
                + 'one, pass its id, or give the name as "Room Name".',
        matches : matches.map(d => ({ id: d.id, name: d.name, room: d.room || null }))
    };
}

const lower   = v => String(v === undefined || v === null ? '' : v).toLowerCase();
const inRoom  = (d, room) => lower(d.room) === lower(room);
// Rooms sorted the same way every time: they end up in tool descriptions, which a client caches.
const roomsOf = devices => [...new Set((devices || []).map(d => d.room).filter(Boolean))].sort((a, b) => a.localeCompare(b));

// The things a name can mean: a case-insensitive substring, which is what makes "taklampa" work.
function namedThings(devices, name) {
    const needle = lower(name);
    const hits = (devices || []).filter(d => d.name && lower(d.name).includes(needle));
    if (hits.length) { return hits; }

    // Nothing answered to the bare name. The editor writes a Thing as "[Kontor] Taklampa", and an
    // assistant that has read `name` and `room` separately may well put them back together — so a
    // needle spanning both is retried against the composed form, brackets and all. Strictly a
    // fallback: the bare name is tried first, so a name that resolves on its own still resolves
    // the same way, and an ambiguous one is still refused rather than quietly widened.
    const spanning = plainName(name);
    return (devices || []).filter(d => d.room && d.name && lower(d.room + ' ' + d.name).includes(spanning));
}
const plainName = name => lower(name).replace(/[[\]]/g, ' ').replace(/\s+/g, ' ').trim();

// A whole name wins over part of a longer one: "Scen helgdag" is a scene of its own, and with
// "Scen helgdag i morgon" beside it there was no name left that reached it. Several things with
// exactly that name are all kept, and refused by whoever needs one.
function preferWhole(hits, name) {
    if (hits.length < 2) { return hits; }
    const whole = hits.filter(d => lower(d.name) === lower(name)
        || (d.room && lower(d.room + ' ' + d.name) === plainName(name)));
    return whole.length ? whole : hits;
}

// Resolve the thing a command is aimed at: an exact id, or a name narrowed by room.
//
// Returns { devices } on success and { error } when a name matches several and no room settles it.
// Room is exact, because it comes from a list the caller can read.
//
// opts.accepts(device) says which things the tool can act on. They are tried first, so a name is
// only ambiguous between things that count, and a room alone is enough when one thing in it does.
// When none answers to the name the rest are tried, so the tool can say what it found and why it
// could do nothing with it.
function resolveByName(devices, args, opts) {
    const all = devices || [];
    if (opts && opts.accepts) {
        const able = all.filter(opts.accepts);
        if (!args.id && !args.name) {
            const there = args.room ? able.filter(d => inRoom(d, args.room)) : [];
            return there.length > 1 ? { error: ambiguousThing(there, args.room, true) } : { devices: there };
        }
        const found = resolveByName(able, args);
        return found.error || found.devices.length ? found : resolveByName(all, args);
    }
    if (args.id) { return { devices: all.filter(d => d.id === args.id).slice(0, 1) }; }
    if (!args.name) { return { devices: [] }; }

    let hits = namedThings(all, args.name);
    if (args.room) { hits = hits.filter(d => inRoom(d, args.room)); }
    hits = preferWhole(hits, args.name);
    return hits.length > 1 ? { error: ambiguousThing(hits, args.name) } : { devices: hits };
}

// The answer to a room that does not exist, or has nothing in it the tool can act on.
function unknownRoom(names, rooms) {
    return {
        error   : 'unknown_room',
        message : 'Nothing to act on in ' + names.map(n => '"' + n + '"').join(', ') + '. Nothing was sent. Use a name from rooms.',
        rooms
    };
}

// Whether set_light has anything to write to this item: on/off, or a level or colour of a light.
function takesLightCommand(item) {
    if (!lightTargets([item]).length) { return false; }
    return writesOnOff(item) || ['dimmer', 'color temperature', 'color'].includes(lower(item && item.ha_type));
}

// Resolve what set_light is aimed at, as { matches: [{ device, items }] } or { error }.
//
// Three ways to say it: an id, a name, or a room (or several), alone or with a name. A room alone
// is every light in it, and a name with a room is every match in it — asking for "Play" in a room
// with Play 1 and Play 2 means both. A name without a room must mean one lamp. Saying nothing is
// refused: an empty call must never be read as the whole house.
//
// Lights are asked first, so a name is only ambiguous between things set_light could switch. When
// no light answers, a label may: it names one channel of a double switch, and only that channel's
// items are kept. Last, the name is tried on everything else, so that a lamp nobody has classed
// gets an answer saying so rather than "not found".
//
// Any room that is unknown, or lacks the name, fails the whole call: half a command carried out is
// harder to put right than one refused.
function resolveLights(devices, args) {
    const all    = devices || [];
    const lights = all.filter(d => (d.items || []).some(takesLightCommand));
    const whole  = list => list.map(device => ({ device, items: device.items }));
    // Each room once, or its lamps would be commanded twice.
    const rooms  = [].concat(args.room === undefined || args.room === null ? [] : args.room)
        .filter((r, i, list) => String(r).trim() && list.findIndex(o => lower(o) === lower(r)) === i);

    if (args.id) { return { matches: whole(all.filter(d => d.id === args.id)) }; }
    if (!args.name && !rooms.length) { return { error: { error: 'Say which lights: give room, name or id' } }; }

    // With a name the room only has to exist; what is in it is the name's question.
    const known   = args.name ? all : lights;
    const missing = rooms.filter(r => !known.some(d => inRoom(d, r)));
    if (missing.length) { return { error: unknownRoom(missing, roomsOf(lights)) }; }

    if (!args.name) { return { matches: rooms.flatMap(r => whole(lights.filter(d => inRoom(d, r)))) }; }

    const named = (pool, room) => {
        const scope = list => room === undefined ? list : list.filter(d => inRoom(d, room));
        const byName = preferWhole(scope(namedThings(pool, args.name)), args.name);
        if (byName.length || pool === all) { return whole(byName); }
        return scope(pool)
            .map(device => ({ device, items: device.items.filter(i => i.label && lower(i.label).includes(lower(args.name))) }))
            .filter(m => m.items.length);
    };
    const find = room => { const m = named(lights, room); return m.length ? m : named(all, room); };

    if (!rooms.length) {
        const matches = find();
        return matches.length > 1 ? { error: ambiguousThing(matches.map(m => m.device), args.name) } : { matches };
    }
    const perRoom = rooms.map(find);
    return { matches: perRoom.every(m => m.length) ? perRoom.flat() : [] };
}

// Percent of warmth a colour temperature item takes: 100 = warmest (2700 K), 0 = coolest (6500 K).
const kelvinToPercent = k => Math.round(Math.max(0, Math.min(100, (6500 - k) / (6500 - 2700) * 100)));

// What set_light sends to one thing: { commands: [{ item_id, value }], did, lacks }. `did` holds the
// settings that reached an item, in the caller's terms, and `lacks` those no item of it takes.
const LIGHT_SETTINGS = {
    on         : { takes: writesOnOff, lacks: 'on/off' },
    brightness : { takes: i => lower(i.ha_type) === 'dimmer', lacks: 'brightness' },
    color_temp : { takes: i => lower(i.ha_type) === 'color temperature', lacks: 'color temperature', value: kelvinToPercent },
    color      : { takes: i => lower(i.ha_type) === 'color', lacks: 'color' }
};
function lightCommands(items, args) {
    const targets = lightTargets(items);
    const out = { commands: [], did: {}, lacks: [] };
    for (const [key, setting] of Object.entries(LIGHT_SETTINGS)) {
        if (args[key] === undefined) { continue; }
        const takers = targets.filter(setting.takes);
        if (!takers.length) { out.lacks.push(setting.lacks); continue; }
        out.did[key] = args[key];
        for (const i of takers) {
            out.commands.push({ item_id: i.item_id, value: setting.value ? setting.value(args[key]) : args[key] });
        }
    }
    return out;
}

// Whether an item's state is the value it was told to take. Numbers and colours may come back
// rounded, so they are compared with a little room; on/off is not.
function tookValue(state, value) {
    if (state === undefined || state === null) { return false; }
    if (typeof value === 'boolean' || typeof state === 'boolean') { return state === value; }
    const parts = v => String(v).split(',').map(x => (x.trim() === '' ? NaN : Number(x)));
    const a = parts(state), b = parts(value);
    if (a.concat(b).some(n => !Number.isFinite(n))) { return lower(state) === lower(value); }
    return a.length === b.length && a.every((n, i) => Math.abs(n - b[i]) <= 2);
}
const asksLightFor = args => Object.keys(LIGHT_SETTINGS).some(k => args[k] !== undefined);

// Everything in a room, short: what each thing is called and what its items say.
function roomState(devices) {
    return (devices || []).map(d => {
        const state = {};
        for (const i of d.items || []) {
            // Two items of one name would otherwise hide each other.
            state[i.item_name in state ? i.item_name + ' (' + i.item_id + ')' : i.item_name] = i.value;
        }
        return Object.assign({ id: d.id, name: d.name, alive: d.alive }, d.notes ? { notes: d.notes } : {}, { state });
    });
}

// ── What this house adds to the catalog ───────────────────────────────────────

// The server's instructions. They used to say "when in doubt, call get_all_states", which sent a
// model off on a lookup before every command.
function serverInstructions(locationName) {
    return (locationName ? 'This MCP server controls devices at location: ' + locationName + '. ' : '') +
        'To control something, call its tool directly with the room or name the user said: no lookup is needed first, ' +
        'and a name that does not settle it is refused with the candidates. ' +
        'To answer a question about a state, presence or a sensor value, always read it now: they change at any time, ' +
        'so never answer from an earlier result.';
}

// The everyday tools, for clients that hold the rest back until searched for.
const UPFRONT_TOOLS = ['set_light', 'control_device', 'activate_scene', 'control_cover', 'control_fan', 'get_state'];

// Claude Code cuts the description of a tool it loads upfront here.
const MAX_DESCRIPTION = 4096;

// A tool's description with this house's own names in it, so a model writes "Kök" rather than
// "köket" and need not look anything up. house: { rooms: { tool: [names] }, scenes, groups, devices }.
// Returns the tool itself when there is nothing to add; the catalog is never changed.
function describeForHouse(tool, house) {
    const rooms = (house.rooms || {})[tool.name];
    const lists = {
        set_light      : ['Rooms with lights: ', rooms],
        control_cover  : ['Rooms with covers: ', rooms],
        control_fan    : ['Rooms with fans: ', rooms],
        control_device : ['Devices it can switch: ', house.devices],
        activate_scene : ['Scenes: ', house.scenes],
        control_group  : ['Groups: ', house.groups]
    };
    const [label, names] = lists[tool.name] || [];
    if (!names || !names.length) { return tool; }

    const base = tool.description + ' ' + label;
    let shown = names.length;
    const text = () => base + names.slice(0, shown).join(', ')
        + (shown < names.length ? ' and ' + (names.length - shown) + ' more' : '') + '.';
    while (shown > 0 && text().length > MAX_DESCRIPTION) { shown--; }
    return Object.assign({}, tool, { description: text() });
}

// The mark a client loading tools on demand reads as "always load this one" (Claude Code; the
// MCP Client of node-red-contrib-agents checks Always for it).
function markUpfront(tool) {
    return UPFRONT_TOOLS.includes(tool.name)
        ? Object.assign({}, tool, { _meta: { 'anthropic/alwaysLoad': true } }) : tool;
}

// What each `fields` mode keeps of a device entry.
//
// Lifted out of the get_all_states dispatch so it can be tested at all — the same reason
// lib/group-tools.js exists. It matters because the modes are not simply "more" and "less" of one
// another: summary and items each choose what a caller needs to tell two devices apart, and a
// field that survives full but not summary is invisible in the mode almost every call uses.
// `room` shipped that way once: present in full, dropped from the default.
//
// Returns a new object per device; the input entries are not touched.
function projectDevices(devices, fields) {
    const mode = String(fields || 'summary').toLowerCase();

    if (mode === 'summary') {
        return (devices || []).map(d => {
            const o = {
                id          : d.id,
                name        : d.name,
                type_name   : d.type_name,
                alive       : d.alive,
                last_change : d.last_change || null
            };
            // Summary is the orientation mode, so it carries what tells two devices apart. That is
            // the whole job of room now that the room has left the name: five things called
            // "Golvspot" are one indistinguishable list without it.
            if (d.room)       o.room       = d.room;
            if (d.notes)      o.notes      = d.notes;
            if (d.tags)       o.tags       = d.tags;
            if (d.categories) o.categories = d.categories;
            return o;
        });
    }

    if (mode === 'items') {
        // Compact item index for cheap id lookup — no values, metadata, notes or tags.
        return (devices || []).map(d => ({
            id  : d.id,
            name: d.name,
            type_name : d.type_name,
            // Notes and tags are stripped here on purpose; room is not one of them. This mode
            // exists to pick an id out of a list of names, and the room is what makes two
            // identical names pickable.
            ...(d.room ? { room: d.room } : {}),
            items     : (d.items || []).map(i => ({
                item_id  : i.item_id,
                item_name: i.item_name,
                ha_type  : i.ha_type,
                // Which of two switches is the lamp, and which the coffee machine.
                ...(i.device_class ? { device_class: i.device_class } : {}),
                ...(i.history ? { history: true } : {})
            }))
        }));
    }

    return devices || [];
}

function deriveCategories(items) {
    const present = new Set();
    for (const i of items) {
        const cls = effectiveDeviceClass(i);
        if (cls) { present.add(cls); }
    }
    // Iterate the vocabulary, not the items, so category order stays stable regardless of
    // how the items happen to be ordered — existing consumers compare these lists.
    return Object.keys(HA_TYPE_GROUPS).filter(c => present.has(c));
}

// Which built-in tools only observe, and which change the house. The split cannot be
// derived from the dispatch functions in eventhandler.js — get_scenes and get_alerts are
// read-only but are handled inside dispatchControlTools — so it has to be stated here.
const MCP_READ_TOOL_NAMES = new Set([
    'get_all_states', 'get_state', 'get_history',
    'get_scenes', 'get_presence', 'get_alerts', 'analyze_patterns', 'get_groups'
]);

const MCP_WRITE_TOOL_NAMES = new Set([
    'set_light',
    // control_light is an undocumented alias of set_light accepted by the dispatcher but
    // absent from MCP_TOOLS. Leaving it out would be a clean bypass of the write gate.
    'control_light',
    'control_device', 'control_fan', 'control_cover', 'control_spa', 'control_climate',
    'activate_scene', 'control_group'
]);

// Which gate a built-in tool answers to. Anything unclassified counts as a write, so a tool
// added to the catalog without being classified is held to the stricter gate rather than
// slipping through ungated; test/mcp-tools.test.js turns the omission into a build failure.
function toolClass(name) {
    return MCP_READ_TOOL_NAMES.has(name) ? 'read' : 'write';
}

// MCP's readOnlyHint, from the same classification the gates use, so a client over HTTP — an agent
// choosing which calls need a person's approval — knows which tools only read.
// openWorldHint false: the built-in tools answer from this house's own system, never with text
// others wrote, so a client need not treat the answers as untrusted (MCP's default is the open world).
for (const t of MCP_TOOLS) t.annotations = { readOnlyHint: toolClass(t.name) === 'read', openWorldHint: false };

module.exports = {
    MCP_TOOLS,
    MCP_READ_TOOL_NAMES,
    MCP_WRITE_TOOL_NAMES,
    toolClass,
    TOOL_HARDWARE_REQUIREMENTS,
    HA_TYPE_GROUPS,
    DEVICE_CLASSES,
    deviceClassFromHaType,
    effectiveDeviceClass,
    expandHaTypeFilter,
    itemMatchesHaTypeFilter,
    lightTargets,
    writesOnOff,
    nothingToCommand,
    ambiguousThing,
    resolveByName,
    takesLightCommand,
    resolveLights,
    lightCommands,
    tookValue,
    asksLightFor,
    unknownRoom,
    roomsOf,
    roomState,
    serverInstructions,
    describeForHouse,
    markUpfront,
    itemSatisfies,
    fanValue,
    presenceIdentity,
    deriveCategories,
    projectDevices
};
