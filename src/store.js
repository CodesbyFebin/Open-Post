'use strict';
/**
 * Persistence layer. Order of preference:
 *   1. node:sqlite (built into Node >= 22.5)
 *   2. better-sqlite3 (optional dependency)
 *   3. JSON file (atomic write) — zero-dependency fallback
 * Every backend stores documents as JSON rows keyed by (collection, id),
 * so the API layer is identical regardless of the engine.
 */
const fs = require('fs');
const path = require('path');

function openSqlite(file) {
  let db = null;
  let kind = null;
  const candidates = [
    ['node:sqlite', () => new (require('node:sqlite').DatabaseSync)(file)],
    ['better-sqlite3', () => new (require('better-sqlite3'))(file)],
  ];
  for (const [name, open] of candidates) {
    try { db = open(); kind = name; break; } catch (_) { /* try next engine */ }
  }
  if (!db) return null;
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS docs (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (collection, id)
    );`);
  const q = {
    all: db.prepare('SELECT data FROM docs WHERE collection = ?'),
    get: db.prepare('SELECT data FROM docs WHERE collection = ? AND id = ?'),
    put: db.prepare(`INSERT INTO docs (collection, id, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    del: db.prepare('DELETE FROM docs WHERE collection = ? AND id = ?'),
  };
  return {
    kind,
    all: (c) => q.all.all(c).map((r) => JSON.parse(r.data)),
    get: (c, id) => { const r = q.get.get(c, id); return r ? JSON.parse(r.data) : null; },
    put: (c, doc) => { q.put.run(c, doc.id, JSON.stringify(doc), new Date().toISOString()); return doc; },
    // Read-modify-write in one write transaction, so two processes cannot both claim the same document.
    update: (c, id, fn) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = q.get.get(c, id);
        const next = fn(r ? JSON.parse(r.data) : null);
        if (next) q.put.run(c, id, JSON.stringify(next), new Date().toISOString());
        db.exec('COMMIT');
        return next || null;
      } catch (err) { try { db.exec('ROLLBACK'); } catch (_) { /* already rolled back */ } throw err; }
    },
    del: (c, id) => Number(q.del.run(c, id).changes) > 0,
    close: () => db.close(),
  };
}

/**
 * JSON fallback store. Two processes (e.g. the server and `cli.js tick`) may open the same file,
 * so writes take an exclusive lock file, re-read what is on disk, and readers reload when the
 * file changed (OP-18). One writer at a time; no lost updates between processes.
 */
function openJson(file) {
  const lockFile = `${file}.lock`;
  const STALE_LOCK_MS = 10000; // a lock older than this belonged to a process that died
  const LOCK_WAIT_MS = 5000;
  let data = {};
  let stamp = null;

  const load = () => {
    if (!fs.existsSync(file)) { data = {}; stamp = null; return data; }
    const st = fs.statSync(file);
    const key = `${st.mtimeMs}:${st.size}`;
    if (key !== stamp) {
      try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
        throw new Error(`Corrupt JSON store at ${file}: ${err.message}`, { cause: err });
      }
      stamp = key;
    }
    return data;
  };
  const flush = () => {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
    const st = fs.statSync(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  };
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const lock = () => {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, 'wx');
        try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
        return;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try { if (Date.now() - fs.statSync(lockFile).mtimeMs > STALE_LOCK_MS) { fs.unlinkSync(lockFile); continue; } } catch (_) { continue; }
        if (Date.now() > deadline) throw new Error(`Timed out waiting for the JSON store lock (${lockFile})`, { cause: err });
        sleep(10);
      }
    }
  };
  const unlock = () => { try { fs.unlinkSync(lockFile); } catch (_) { /* already gone */ } };
  const write = (fn) => {
    lock();
    try { load(); const out = fn(); flush(); return out; } finally { unlock(); }
  };
  const col = (c) => (data[c] = data[c] || {});
  load();
  return {
    kind: 'json',
    all: (c) => { load(); return Object.values(col(c)).map((d) => structuredClone(d)); },
    get: (c, id) => { load(); return col(c)[id] ? structuredClone(col(c)[id]) : null; },
    put: (c, doc) => write(() => { col(c)[doc.id] = structuredClone(doc); return doc; }),
    update: (c, id, fn) => write(() => {
      const cur = col(c)[id] ? structuredClone(col(c)[id]) : null;
      const next = fn(cur);
      if (!next) return null;
      col(c)[id] = structuredClone(next);
      return structuredClone(next);
    }),
    del: (c, id) => write(() => { const had = id in col(c); delete col(c)[id]; return had; }),
    close: () => {},
  };
}

function openStore({ dataDir, driver = process.env.STORE_DRIVER || 'auto' } = {}) {
  const dir = dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data');
  if (dir !== ':memory:') fs.mkdirSync(dir, { recursive: true });
  // `dir` is exposed so the media vault stores files next to the database.
  const where = dir === ':memory:' ? undefined : dir;
  if (driver === 'auto' || driver === 'sqlite') {
    const s = openSqlite(dir === ':memory:' ? ':memory:' : path.join(dir, 'open-post.db'));
    if (s) { if (where) s.dir = where; return s; }
    if (driver === 'sqlite') throw new Error('STORE_DRIVER=sqlite but neither node:sqlite nor better-sqlite3 is available');
  }
  const j = openJson(path.join(dir, 'open-post.json'));
  if (where) j.dir = where;
  return j;
}

module.exports = { openStore };
