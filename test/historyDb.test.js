'use strict';
// The history on disk, against the SQLite built into Node. Nothing here is skipped: a history that
// cannot be opened is what these tests are for.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const createHistoryDb = require('../core/historyDb');

describe('core/historyDb', function () {
    let dir, file, db;
    const open = () => (db = createHistoryDb(file));
    const read = (thing, item) => {
        let out;
        db.queryHistory(thing, item, 0, 9e15, (err, rows) => { if (err) { throw err; } out = rows; });
        return out;
    };
    beforeEach(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hal2-'));
        file = path.join(dir, 'h.sqlite');
        db = null;
    });
    afterEach(function () {
        if (db) { db.close(); }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('gives back values, source and origin as they were written', function () {
        open();
        const origin = { kind: 'flow', name: 'Light up' };
        [true, 21.5, 'å', { a: 1 }].forEach((state, i) => db.insert({ thing_id: 'a', item_id: 'b', state, ts: 1700000000000 + i, source: 'hal2', origin }));
        const rows = read('a', 'b');
        assert.deepStrictEqual(rows.map(r => r.state), [true, 21.5, 'å', { a: 1 }]);
        assert.strictEqual(rows[0].ts, 1700000000000);
        assert.strictEqual(rows[0].source, 'hal2');
        assert.deepStrictEqual(rows[0].origin, origin);
    });

    it('keeps a value that is missing as null', function () {
        open();
        db.insert({ thing_id: 'a', item_id: 'b', state: undefined, ts: 1 });
        const [row] = read('a', 'b');
        assert.strictEqual(row.state, null);
        assert.strictEqual(row.source, 'external');
        assert.strictEqual(row.origin, null);
    });

    it('waits for a lock held by another process', async function () {
        this.timeout(10000);
        open();
        // Another process, since SQLite's locks are not seen within one.
        const child = spawn(process.execPath, ['-e', `
            const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
            db.exec('BEGIN IMMEDIATE');
            console.log('held');
            setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 500);`, file], { stdio: ['ignore', 'pipe', 'ignore'] });
        const ended = new Promise(resolve => child.on('exit', resolve));
        await new Promise((resolve, reject) => {
            child.stdout.once('data', resolve);
            child.once('exit', code => reject(new Error('the other process ended with ' + code)));
        });
        try {
            db.insert({ thing_id: 'a', item_id: 'b', state: true, ts: 1 });
        } finally {
            await ended;
        }
        assert.strictEqual(read('a', 'b').length, 1);
    });

    it('opens a file from before source and origin, and leaves its rows as they were', function () {
        const old = new DatabaseSync(file);
        old.exec(`CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, thing_id TEXT NOT NULL, item_id TEXT NOT NULL,
            state TEXT, ts INTEGER NOT NULL);
            INSERT INTO history (thing_id, item_id, state, ts) VALUES ('a', 'b', '21.5', 1700000000000)`);
        old.close();
        open();
        const [row] = read('a', 'b');
        assert.deepStrictEqual({ ...row }, { thing_id: 'a', item_id: 'b', state: 21.5, ts: 1700000000000, source: 'external', origin: null });
    });

    it('can be read again after a reading that stopped early', function () {
        open();
        for (let i = 1; i <= 5; i++) { db.insert({ thing_id: 'a', item_id: 'b', state: i, ts: i }); }
        for (let n = 0; n < 2; n++) {
            assert.deepStrictEqual(db.queryChanges('a', 'b', 0, 10, 2).map(r => r.state), [5]);
        }
        db.insert({ thing_id: 'a', item_id: 'b', state: 6, ts: 6 });
        assert.strictEqual(db.queryChanges('a', 'b', 0, 10).length, 6);
    });

    it('answers whole records from both readings, though the ids are not read back', function () {
        open();
        const origin = { kind: 'flow', name: 'Light up' };
        db.insert({ thing_id: 'a', item_id: 'b', state: true, ts: 1, source: 'hal2', origin });
        db.insert({ thing_id: 'a', item_id: 'b', state: 21.5, ts: 2 });
        const whole = [{ thing_id: 'a', item_id: 'b', state: true, ts: 1, source: 'hal2', origin },
            { thing_id: 'a', item_id: 'b', state: 21.5, ts: 2, source: 'external', origin: null }];
        assert.deepStrictEqual(read('a', 'b').map(r => ({ ...r })), whole);
        assert.deepStrictEqual(db.queryChanges('a', 'b', 0, 10).map(r => ({ ...r })), whole);
        const [latest] = db.queryChanges('a', 'b', 0, 10, 1);
        assert.deepStrictEqual([latest.thing_id, latest.item_id, latest.state, latest.ts, latest.source], ['a', 'b', 21.5, 2, 'external']);
    });

    it('prune answers how many it removed', function () {
        open();
        for (const ts of [1, 2, 10]) { db.insert({ thing_id: 'a', item_id: 'b', state: ts, ts }); }
        assert.strictEqual(db.prune(5), 2);
        assert.deepStrictEqual(read('a', 'b').map(r => r.ts), [10]);
    });
});
