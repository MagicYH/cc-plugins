// 统计查询。
const DAY = 86400000;

export function sinceOf(days, now = Date.now()) {
  return days > 0 ? now - days * DAY : 0;
}

export function summary(db, { days } = {}) {
  const since = sinceOf(days);
  const range = db.prepare('SELECT COUNT(*) AS total, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM events').get();
  const inWindow = db.prepare('SELECT COUNT(*) AS total FROM events WHERE ts >= ?').get(since);
  const byKind = db.prepare(`SELECT kind, COUNT(*) AS count, COUNT(DISTINCT name) AS distinct_names
    FROM events WHERE ts >= ? GROUP BY kind`).all(since);
  return { total: inWindow.total, allTime: range.total, firstTs: range.first_ts, lastTs: range.last_ts, byKind };
}

export function ranking(db, { days, kind, limit } = {}) {
  const since = sinceOf(days);
  const where = ['ts >= ?'];
  const params = [since];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  let sql = `SELECT kind, name, COUNT(*) AS count, SUM(failed) AS failed, MAX(ts) AS last_ts
    FROM events WHERE ${where.join(' AND ')} GROUP BY kind, name ORDER BY count DESC, name`;
  if (limit) sql += ` LIMIT ${Number(limit)}`;
  return db.prepare(sql).all(...params);
}

export function mcpServers(db, { days } = {}) {
  return db.prepare(`SELECT server, COUNT(*) AS count, MAX(ts) AS last_ts FROM events
    WHERE kind = 'mcp' AND ts >= ? GROUP BY server ORDER BY count DESC`).all(sinceOf(days));
}

export function daily(db, { days } = {}) {
  return db.prepare(`SELECT date(ts / 1000, 'unixepoch', 'localtime') AS day, kind, COUNT(*) AS count
    FROM events WHERE ts >= ? GROUP BY day, kind ORDER BY day`).all(sinceOf(days));
}

// 每个 (kind, name) 在窗口内的调用次数和历史最后调用时间，供清理候选使用。
export function usageIndex(db, { days } = {}) {
  const rows = db.prepare(`SELECT kind, name,
      SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS recent, COUNT(*) AS total, MAX(ts) AS last_ts
    FROM events WHERE kind IN ('skill', 'subagent') GROUP BY kind, name`).all(sinceOf(days));
  const map = new Map();
  for (const r of rows) map.set(`${r.kind}:${r.name}`, r);
  return map;
}

export function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
