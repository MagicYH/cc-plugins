// SQLite 存储。用 Node 自带的 node:sqlite（Node >= 22.5），不装第三方依赖。
import fs from 'node:fs';
import path from 'node:path';
import { dbPath, pendingPath, statHome } from './paths.js';

let sqliteMod;

// node:sqlite 会打印 ExperimentalWarning，这里只屏蔽这一条。
async function loadSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  const orig = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (/SQLite is an experimental feature/i.test(String(msg))) return;
    return orig.call(process, warning, ...rest);
  };
  try {
    sqliteMod = await import('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  session_id TEXT,
  cwd TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  server TEXT,
  tool TEXT,
  failed INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_kind_name_ts ON events(kind, name, ts);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, kind, name);
`;

export async function openDb() {
  const mod = await loadSqlite();
  if (!mod) throw Object.assign(new Error('当前 Node 不支持 node:sqlite，需要 Node >= 22.5'), { code: 'no_sqlite' });
  fs.mkdirSync(statHome(), { recursive: true });
  const db = new mod.DatabaseSync(dbPath());
  db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);
  return db;
}

const INSERT_SQL = `
INSERT INTO events (id, ts, session_id, cwd, kind, name, server, tool, failed, source)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET failed = MAX(events.failed, excluded.failed)`;

function toRow(e) {
  return [String(e.id), Number(e.ts) || Date.now(), e.session_id ?? null, e.cwd ?? null, e.kind, e.name,
    e.server ?? null, e.tool ?? null, e.failed ? 1 : 0, e.source || 'hook'];
}

export function insertEvents(db, events) {
  const stmt = db.prepare(INSERT_SQL);
  db.exec('BEGIN');
  try {
    for (const e of events) stmt.run(...toRow(e));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// hook 入口：写库失败（Node 太旧、库被锁）时追加到 pending.jsonl，下次运行 CLI 时导入。
export async function recordEvent(event) {
  try {
    const db = await openDb();
    try { insertEvents(db, [event]); } finally { db.close(); }
  } catch {
    fs.mkdirSync(statHome(), { recursive: true });
    fs.appendFileSync(pendingPath(), JSON.stringify(event) + '\n');
  }
}

// 把 pending.jsonl 导入数据库，返回导入条数。
export function ingestPending(db) {
  const file = pendingPath();
  if (!fs.existsSync(file)) return 0;
  const tmp = path.join(statHome(), `pending.${process.pid}.${Date.now()}.jsonl`);
  fs.renameSync(file, tmp);
  const events = [];
  for (const line of fs.readFileSync(tmp, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* 跳过损坏行 */ }
  }
  insertEvents(db, events);
  fs.unlinkSync(tmp);
  return events.length;
}
