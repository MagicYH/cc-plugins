// toolstat 命令行入口。
import fs from 'node:fs';
import path from 'node:path';
import { openDb, ingestPending } from './db.js';
import { importTranscripts } from './transcripts.js';
import { summary, ranking, fmtTime } from './stats.js';
import { inventory, namesOf, SOURCE_LABEL } from './inventory.js';
import { candidates, planRemoval, applyRemoval, restore, listBatches } from './prune.js';
import { renderHtml } from './html.js';
import { KINDS, KIND_LABEL } from './classify.js';
import { statHome } from './paths.js';

const HELP = `用法：toolstat <命令> [选项]

  import                          从会话记录补历史调用（可重复执行，自动去重）
  report [--days N] [--kind K] [--json]
                                  调用量排行；K 为 skill|subagent|mcp|tool
  html [--days N] [--out 路径]    生成 HTML 报表，默认 ${path.join('~/.claude/toolstat', 'report.html')}
  inventory [--json]              列出可用的 skill、subagent、MCP
  prune-candidates [--days 30] [--max-calls 1] [--json]
                                  列出低频 skill、subagent（只读）
  remove <kind:名称>... [--confirm]
                                  移除或禁用；不带 --confirm 只预演
  restore [<批次ID>] [--list]     还原 remove 的操作，默认还原最近一批

通用选项：--project <目录>，默认当前目录（影响项目级 skill、agent、MCP）`;

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (['json', 'confirm', 'list', 'help'].includes(key)) out[key] = true;
      else if (next !== undefined && !next.startsWith('--')) { out[key] = next; i += 1; } else out[key] = true;
    } else out._.push(a);
  }
  return out;
}

const num = (v, d) => (v === undefined ? d : Number(v));

function table(rows, cols) {
  const width = (s) => [...String(s)].reduce((w, c) => w + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  const pad = (s, w, right) => {
    const g = ' '.repeat(Math.max(0, w - width(s)));
    return right ? g + s : s + g;
  };
  const ws = cols.map((c) => Math.max(width(c.title), ...rows.map((r) => width(c.get(r)))));
  const line = (vals) => '  ' + vals.map((v, i) => pad(v, ws[i], cols[i].right)).join('  ').trimEnd();
  return [line(cols.map((c) => c.title)), ...rows.map((r) => line(cols.map((c) => String(c.get(r)))))].join('\n');
}

function withDb(fn) {
  return openDb().then((db) => {
    try { ingestPending(db); return fn(db); } finally { db.close(); }
  });
}

async function cmdReport(o, log) {
  const days = num(o.days, 0);
  const kind = o.kind;
  if (kind && !KINDS.includes(kind)) throw Object.assign(new Error(`--kind 只能是 ${KINDS.join('|')}`), { code: 'bad_args' });
  await withDb((db) => {
    const s = summary(db, { days });
    const rows = ranking(db, { days, kind });
    if (o.json) return log(JSON.stringify({ days: days || null, summary: s, rows }, null, 2));
    log(`统计范围：${days ? `最近 ${days} 天` : '全部时间'}（数据起始 ${fmtTime(s.firstTs)}）`);
    log(`总调用 ${s.total} 次`);
    if (!s.allTime) log('还没有数据。先运行 toolstat import 从会话记录补历史。');
    for (const k of kind ? [kind] : KINDS) {
      const list = rows.filter((r) => r.kind === k);
      if (!list.length) continue;
      log(`\n[${KIND_LABEL[k]}] ${list.length} 项 · ${list.reduce((a, r) => a + r.count, 0)} 次`);
      log(table(list, [
        { title: '名称', get: (r) => r.name },
        { title: '次数', get: (r) => r.count, right: true },
        { title: '失败', get: (r) => r.failed || 0, right: true },
        { title: '最近调用', get: (r) => fmtTime(r.last_ts) },
      ]));
    }
  });
}

async function cmdInventory(o, log) {
  const items = inventory({ project: o.project });
  let unknown = [];
  try {
    await withDb((db) => {
      const known = new Set(items.flatMap((i) => namesOf(i).map((n) => `${i.kind}:${n}`)));
      unknown = ranking(db, {}).filter((r) => (r.kind === 'skill' || r.kind === 'subagent') && !known.has(`${r.kind}:${r.name}`));
    });
  } catch { /* 没有数据库时只列磁盘清单 */ }
  if (o.json) return log(JSON.stringify({ items, seenNotOnDisk: unknown }, null, 2));
  for (const k of ['skill', 'subagent', 'mcp']) {
    const list = items.filter((i) => i.kind === k);
    log(`\n[${KIND_LABEL[k]}] ${list.length} 项`);
    if (list.length) {
      log(table(list, [
        { title: '名称', get: (i) => i.name },
        { title: '来源', get: (i) => (SOURCE_LABEL[i.source] || i.source) + (i.plugin ? ` ${i.plugin}` : '') },
        { title: '状态', get: (i) => i.state },
      ]));
    }
  }
  if (unknown.length) {
    log('\n[调用过但不在磁盘清单里] 可能是 Claude Code 内置、云端同步或已卸载的项');
    log(table(unknown, [
      { title: '类型', get: (r) => KIND_LABEL[r.kind] },
      { title: '名称', get: (r) => r.name },
      { title: '次数', get: (r) => r.count, right: true },
    ]));
  }
  log('\n注：内置的 skill、subagent 不在磁盘上，无法列出。');
}

async function cmdCandidates(o, log) {
  const days = num(o.days, 30);
  const maxCalls = num(o['max-calls'], 1);
  await withDb((db) => {
    const r = candidates(db, { days, maxCalls, project: o.project });
    if (o.json) return log(JSON.stringify(r, null, 2));
    log(`低频候选：最近 ${days} 天调用不超过 ${maxCalls} 次的 skill、subagent，共 ${r.items.length} 项`);
    if (r.insufficient) log(`注意：数据只覆盖了 ${r.coveredDays} 天，不足 ${days} 天，结论可能偏差。先运行 toolstat import 补历史。`);
    if (r.items.length) {
      log(table(r.items, [
        { title: '目标', get: (i) => `${i.kind}:${i.name}` },
        { title: '来源', get: (i) => (SOURCE_LABEL[i.source] || i.source) + (i.plugin ? ` ${i.plugin}` : '') },
        { title: '近期', get: (i) => i.recent, right: true },
        { title: '累计', get: (i) => i.total, right: true },
        { title: '最近调用', get: (i) => fmtTime(i.last_ts) },
      ]));
    }
    log('\n本命令只列出，不做任何修改。移除需用户确认后执行 toolstat remove <目标>... --confirm。');
  });
}

async function cmdRemove(o, log) {
  if (!o._.length) throw Object.assign(new Error('请指定目标，如 toolstat remove skill:foo subagent:bar'), { code: 'bad_args' });
  const plan = planRemoval(o._, { project: o.project });
  if (!o.confirm) {
    log('预演（未做任何修改）：');
    for (const a of plan) log(`  - ${a.desc}`);
    log('\n用户确认后，加 --confirm 执行。之后可用 toolstat restore 还原。');
    return;
  }
  const m = applyRemoval(plan);
  log(`已执行，批次 ${m.id}：`);
  for (const a of m.actions) log(`  - ${a.desc}${a.type === 'deny' && !a.added ? '（规则已存在）' : ''}`);
  if (m.actions.some((a) => a.type === 'deny')) log('deny 规则在新会话中生效。');
  log(`还原：toolstat restore ${m.id}`);
}

async function cmdRestore(o, log) {
  if (o.list) {
    const list = listBatches();
    if (!list.length) return log('没有移除记录。');
    for (const b of list) log(`${b.id}  ${b.restored ? '已还原' : '未还原'}  ${b.actions.map((a) => `${a.kind}:${a.name}`).join(', ')}`);
    return;
  }
  const r = restore(o._[0]);
  log(`已还原批次 ${r.id}：`);
  for (const x of r.results) log(`  - ${x.desc}`);
}

export async function main(argv, log = console.log) {
  const o = parseArgs(argv);
  const cmd = o._.shift();
  if (!cmd || o.help || cmd === 'help') return log(HELP);
  switch (cmd) {
    case 'import':
      return withDb((db) => {
        const r = importTranscripts(db);
        log(`已扫描 ${r.files} 个会话记录，新增 ${r.added} 条调用记录。`);
      });
    case 'report': return cmdReport(o, log);
    case 'html': {
      const days = num(o.days, 0);
      const out = path.resolve(o.out || path.join(statHome(), 'report.html'));
      await withDb((db) => {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, renderHtml(db, { days, project: o.project }));
      });
      return log(`已生成：${out}`);
    }
    case 'inventory': return cmdInventory(o, log);
    case 'prune-candidates': return cmdCandidates(o, log);
    case 'remove': return cmdRemove(o, log);
    case 'restore': return cmdRestore(o, log);
    default:
      throw Object.assign(new Error(`未知命令：${cmd}\n\n${HELP}`), { code: 'bad_args' });
  }
}
