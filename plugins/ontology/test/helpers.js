// 测试共用的假对象：一个内存里的多维表格，按 lark-cli 的入参和返回结构模拟（P0 实测的行为）。
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../lib/cli.js';
import { loadExampleSchema } from '../lib/config.js';
import { createTable } from '../lib/table.js';

/** 假通讯录：飞书用户搜索按姓名子串命中。 */
export const PEOPLE = [
  { open_id: 'ou_li', localized_name: '李雷', department: '支付', enterprise_email: 'lilei@example.com', has_chatted: true },
  { open_id: 'ou_han', localized_name: '韩梅梅', department: '风控', enterprise_email: 'hanmeimei@example.com', has_chatted: true },
  { open_id: 'ou_wang', localized_name: '王五', department: '账务', enterprise_email: 'wangwu@example.com', has_chatted: false },
];

/** 取某个 flag 的值。 */
export function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

const textOf = (v) => (typeof v === 'string' ? v : '');

function matchCondition(cell, op, value) {
  if (op === '==') return cell === value;
  if (op === 'intersects') {
    if (typeof value === 'string') return textOf(cell).toLowerCase().includes(value.toLowerCase());
    const arr = Array.isArray(cell) ? cell : [];
    return value.some((v) => (typeof v === 'string' ? arr.includes(v) : arr.some((c) => c?.id === v.id)));
  }
  throw new Error(`fake base 不支持操作符 ${op}`);
}

/**
 * 内存多维表格。返回 {run, calls, state}；run 记录所有调用。
 * 关联字段：跨表双向时在目标表自动生成反向列并双向同步；同表时不生成反向列（P0 实测）。
 */
export function fakeBase() {
  const calls = [];
  // people：飞书用户搜索的假通讯录 [{open_id, localized_name, department, enterprise_email, has_chatted}]
  const state = { tables: [], fields: {}, records: {}, seq: 0, people: [], peopleError: null };
  const nextId = (p) => `${p}${++state.seq}`;
  const addTable = (name, defs) => {
    const id = nextId('tbl');
    state.tables.push({ id, name });
    state.fields[id] = [];
    state.records[id] = [];
    addFields(id, defs);
    return id;
  };
  function addFields(tid, defs) {
    for (const d of defs) {
      const f = { id: nextId('fld'), name: d.name, type: d.type };
      if (d.type === 'select') Object.assign(f, { multiple: !!d.multiple, options: d.options ?? [] });
      if (d.type === 'link') {
        f.link_table = d.link_table;
        f.bidirectional = !!d.bidirectional;
        if (d.bidirectional && d.link_table !== tid) {
          const back = { id: nextId('fld'), name: d.bidirectional_link_field_name, type: 'link', link_table: tid, bidirectional: true, pair: f.id };
          f.pair = back.id;
          state.fields[d.link_table].push(back);
        }
      }
      state.fields[tid].push(f);
    }
  }
  const fieldById = (tid, fid) => state.fields[tid].find((f) => f.id === fid);
  const findField = (fid) => Object.entries(state.fields).flatMap(([tid, fs]) => fs.map((f) => ({ tid, f }))).find((x) => x.f.id === fid);

  /** 写单元格；关联列写入后同步反向列。 */
  function writeCell(tid, rec, fid, value) {
    const f = fieldById(tid, fid);
    if (!f) throw new Error(`fake base: 表 ${tid} 没有字段 ${fid}`);
    if (f.type === 'link' && f.pair) {
      const target = findField(f.pair);
      const before = (rec.cells[fid] ?? []).map((x) => x.id);
      const after = (value ?? []).map((x) => x.id);
      for (const other of state.records[target.tid]) {
        const list = (other.cells[f.pair] ?? []).filter((x) => x.id !== rec.record_id);
        if (after.includes(other.record_id)) list.push({ id: rec.record_id });
        if (after.includes(other.record_id) || before.includes(other.record_id)) other.cells[f.pair] = list;
      }
    }
    rec.cells[fid] = value;
  }

  function matrix(tid, recs, extra = {}) {
    const fieldIds = state.fields[tid].map((f) => f.id);
    return {
      data: recs.map((r) => fieldIds.map((fid) => (r ? r.cells[fid] ?? null : null))),
      field_id_list: fieldIds,
      record_id_list: recs.map((r, i) => r?.record_id ?? extra.missingIds[i]),
      ...extra.more,
    };
  }

  const run = async (args) => {
    calls.push(args);
    const tid = flag(args, '--table-id');
    if (args[0] === 'contact' && args[1] === '+search-user') {
      if (state.peopleError) return new Error(state.peopleError);
      const queries = flag(args, '--queries').split(',');
      return {
        users: queries.flatMap((q) => state.people.filter((u) => u.localized_name.includes(q)).map((u) => ({ ...u, matched_query: q }))),
        queries: queries.map((q) => ({ query: q, has_more: false })),
      };
    }
    switch (args[1]) {
      case '+base-create':
        addTable(flag(args, '--table-name'), JSON.parse(flag(args, '--fields')));
        return { base: { base_token: 'bascnFake', url: 'https://x.feishu.cn/base/bascnFake' }, created: true };
      case '+table-create':
        addTable(flag(args, '--name'), JSON.parse(flag(args, '--fields')));
        return { table: {} };
      case '+table-list':
        return { tables: state.tables };
      case '+field-list':
        return { fields: state.fields[tid].map(({ pair: _pair, ...f }) => f) };
      case '+field-create':
        addFields(tid, JSON.parse(flag(args, '--json')));
        return {};
      case '+field-update': {
        const f = fieldById(tid, flag(args, '--field-id'));
        const def = JSON.parse(flag(args, '--json'));
        if (!f || f.type !== def.type) throw new Error('fake base: +field-update 只支持同类型更新');
        Object.assign(f, { name: def.name, multiple: !!def.multiple, options: def.options });
        return { field: f };
      }
      case '+record-list': {
        const filter = flag(args, '--filter-json') ? JSON.parse(flag(args, '--filter-json')) : null;
        let recs = state.records[tid];
        if (filter) {
          recs = recs.filter((r) => {
            const hits = filter.conditions.map(([fid, op, v]) => matchCondition(r.cells[fid], op, v));
            return filter.logic === 'or' ? hits.some(Boolean) : hits.every(Boolean);
          });
        }
        const offset = Number(flag(args, '--offset') ?? 0);
        const limit = Number(flag(args, '--limit') ?? 200);
        const page = recs.slice(offset, offset + limit);
        return matrix(tid, page, { more: { has_more: offset + limit < recs.length } });
      }
      case '+record-get': {
        const ids = JSON.parse(flag(args, '--json')).record_id_list;
        if (ids.length > 200) return new Error('too many');
        const recs = ids.map((id) => state.records[tid].find((r) => r.record_id === id) ?? null);
        return matrix(tid, recs, { missingIds: ids, more: { record_not_found: ids.filter((_, i) => !recs[i]) } });
      }
      case '+record-batch-create': {
        const ids = [];
        for (const cells of JSON.parse(flag(args, '--json')).create_records) {
          const rec = { record_id: nextId('rec'), cells: {} };
          state.records[tid].push(rec);
          for (const [fid, v] of Object.entries(cells)) writeCell(tid, rec, fid, v);
          ids.push(rec.record_id);
        }
        return { record_id_list: ids };
      }
      case '+record-batch-update': {
        const updates = JSON.parse(flag(args, '--json')).update_records;
        if (Object.keys(updates).length > 200) throw new Error('too many');
        for (const [id, cells] of Object.entries(updates)) {
          const rec = state.records[tid].find((r) => r.record_id === id);
          for (const [fid, v] of Object.entries(cells)) writeCell(tid, rec, fid, v);
        }
        return { record_id_list: Object.keys(updates) };
      }
      default:
        throw new Error(`unexpected ${args.join(' ')}`);
    }
  };
  const wrapped = async (args) => {
    const out = await run(args);
    if (out instanceof Error) throw out;
    return out;
  };
  return { run: wrapped, calls, state };
}

/** 临时目录里的 schema 和配置路径；schema 为 null 时不写 schema 文件。 */
export function tempEnv(schema = loadExampleSchema()) {
  const dir = mkdtempSync(join(tmpdir(), 'ontology-'));
  const env = { ONTOLOGY_SCHEMA: join(dir, 'ontology.json'), ONTOLOGY_CONFIG: join(dir, 'config.json') };
  if (schema) writeFileSync(env.ONTOLOGY_SCHEMA, JSON.stringify(schema));
  return env;
}

/** 运行 CLI 并捕获 stdout，返回 {code, out}。 */
export async function runCli(argv, env, deps) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (s) => {
    chunks.push(String(s));
    return true;
  };
  let code;
  try {
    code = await main(argv, env, deps);
  } finally {
    process.stdout.write = original;
  }
  const text = chunks.join('');
  let out;
  try {
    out = JSON.parse(text);
  } catch {
    out = text;
  }
  return { code, out };
}

/**
 * init 一个假 base，返回 {env, base, config, T, S, cli}：T 是对象表、S 是系统表（都按逻辑名读写），
 * cli(...argv) 运行命令。
 */
export async function initBase() {
  const env = tempEnv();
  const base = fakeBase();
  await runCli(['init'], env, { run: base.run });
  const config = JSON.parse(readFileSync(env.ONTOLOGY_CONFIG, 'utf8'));
  const T = Object.fromEntries(Object.keys(config.types).map((t) => [t, createTable(base.run, config.base_token, config.types[t])]));
  const S = Object.fromEntries(Object.keys(config.system).map((k) => [k, createTable(base.run, config.base_token, config.system[k])]));
  const cli = (...argv) => runCli(argv, env, { run: base.run });
  return { env, base, config, T, S, cli };
}

/** 把 JSON 写进临时文件，返回路径。 */
export function writeTemp(env, name, value) {
  const path = join(dirname(env.ONTOLOGY_CONFIG), name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}
