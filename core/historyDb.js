'use strict';

module.exports = function createHistoryDb(dbPath) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    // Node's default is not to wait at all for a lock, and an insert that throws costs the flows their event.
    // The cache (16 MB) and the short rows below win back some of what node:sqlite is slower at than better-sqlite3 was.
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA cache_size = -16000');

    db.exec(`
        CREATE TABLE IF NOT EXISTS history (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            thing_id TEXT    NOT NULL,
            item_id  TEXT    NOT NULL,
            state    TEXT,
            ts       INTEGER NOT NULL,
            source   TEXT    NOT NULL DEFAULT 'external',
            origin   TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_history_ts    ON history(ts);
        CREATE INDEX IF NOT EXISTS idx_history_thing ON history(thing_id, item_id, ts);
    `);

    const cols = db.prepare('PRAGMA table_info(history)').all();
    if (!cols.some(c => c.name === 'source')) {
        db.exec("ALTER TABLE history ADD COLUMN source TEXT NOT NULL DEFAULT 'external'");
        console.log('[hal2EventHandler] history: migrated schema — added source column');
    }
    // Nullable and without a default, so SQLite only changes the schema and rewrites no rows.
    if (!cols.some(c => c.name === 'origin')) {
        db.exec('ALTER TABLE history ADD COLUMN origin TEXT');
        console.log('[hal2EventHandler] history: migrated schema — added origin column');
    }

    const stmtInsert    = db.prepare('INSERT INTO history (thing_id, item_id, state, ts, source, origin) VALUES (?, ?, ?, ?, ?, ?)');
    const stmtQuery     = db.prepare('SELECT state, ts, source, origin FROM history WHERE thing_id=? AND item_id=? AND ts>=? AND ts<=? ORDER BY ts ASC');
    const stmtChanges   = db.prepare('SELECT state, ts, source, origin FROM history WHERE thing_id=? AND item_id=? AND ts>=? AND ts<=? ORDER BY ts ASC');
    const stmtLatest    = db.prepare('SELECT state, ts, source FROM history WHERE thing_id=? AND item_id=? AND ts>=? AND ts<=? ORDER BY ts DESC LIMIT 1');
    const stmtPrune     = db.prepare('DELETE FROM history WHERE ts < ?');

    // The record of a row. The caller knows whose it is, so the ids are not read from every row.
    function record(thing_id, item_id, row) {
        let state = row.state, origin = row.origin;
        try   { state = JSON.parse(state); }
        catch { /* leave as string */ }
        if (origin) {
            try   { origin = JSON.parse(origin); }
            catch { origin = null; }
        }
        return { thing_id, item_id, state, ts: row.ts, source: row.source, origin };
    }

    return {
        insert(rec) {
            // A missing value is stringified to undefined, which node:sqlite does not take.
            stmtInsert.run(rec.thing_id, rec.item_id, JSON.stringify(rec.state) ?? null, rec.ts, rec.source || 'external',
                rec.origin ? JSON.stringify(rec.origin) : null);
        },
        queryHistory(thingId, itemId, fromMs, toMs, cb) {
            try   { cb(null, stmtQuery.all(thingId, itemId, fromMs, toMs).map(row => record(thingId, itemId, row))); }
            catch (e) { cb(e); }
        },
        // What analyze_patterns needs of one item: its changes, and every record hal2 caused, since a repeated
        // command still explains what follows it. Row by row, because a sensor-heavy period has millions.
        // With maxStates, an item that takes more values than that is a measurement whatever its type says:
        // reading stops there, and only its latest record is returned, which tells when it was last heard.
        queryChanges(thingId, itemId, fromMs, toMs, maxStates) {
            const out = [];
            const states = new Set();
            let last;
            for (const row of stmtChanges.iterate(thingId, itemId, fromMs, toMs)) {
                if (maxStates && states.size <= maxStates && states.add(row.state).size > maxStates) {
                    out.length = 0;
                    break;
                }
                if (row.state !== last || row.source === 'hal2') { last = row.state; out.push(record(thingId, itemId, row)); }
            }
            if (maxStates && states.size > maxStates) { return [record(thingId, itemId, stmtLatest.get(thingId, itemId, fromMs, toMs))]; }
            return out;
        },
        prune(beforeMs) {
            return stmtPrune.run(beforeMs).changes;
        },
        close() {
            db.close();
        }
    };
};
