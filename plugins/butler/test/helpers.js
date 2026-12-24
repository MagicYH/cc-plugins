// 测试共用的假对象。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTemplate } from '../lib/config.js';
import { normalizeRow, normalizeWhere } from '../lib/table.js';
import { main } from '../lib/cli.js';

/**
 * 假 lark：route(args, as) 返回 data（返回 Error 实例时抛出），calls 记录 {as, args}。
 * whoami 默认返回管家应用下可用的我（ou_me）。
 */
export function fakeLark(route = () => ({}), { whoami } = {}) {
  const calls = [];
  const runner = (as) => async (args) => {
    calls.push({ as, args });
    const out = await route(args, as);
    if (out instanceof Error) throw out;
    return out;
  };
  return {
    calls,
    user: runner('user'),
    bot: runner('bot'),
    whoami: async (as) => whoami ?? { appId: 'cli_butler', available: true, identity: as, onBehalfOf: { openId: 'ou_me' } },
  };
}

/** 取某个 flag 的值。 */
export function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

/** 完整配置。字段 ID 统一为 fld_<表>_<英文名>，表 ID 为 tbl_<表>。 */
export function sampleConfig(overrides = {}) {
  const tables = Object.fromEntries(Object.entries(loadTemplate().tables).map(([key, def]) => [key, {
    table_id: `tbl_${key}`,
    fields: Object.fromEntries(Object.keys(def.fields).map((f) => [f, `fld_${key}_${f}`])),
  }]));
  return {
    app_id: 'cli_butler',
    open_id: 'ou_me',
    base_token: 'bascnX',
    url: 'https://x.feishu.cn/base/bascnX',
    p2p_chat_id: 'oc_p2p',
    backstage_chat_id: 'oc_back',
    botmux_url: 'http://127.0.0.1:7891',
    settings: {},
    tables,
    ...overrides,
  };
}

/** 临时 BUTLER_HOME，写入给定配置（null 表示没有配置），返回 env。 */
export function tempEnv(config = sampleConfig(), extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'butler-'));
  if (config) writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  return { BUTLER_HOME: home, ...extra };
}

function matches(row, [key, op, value]) {
  const v = row[key];
  switch (op) {
    case '==': return v === value;
    case '!=': return v !== value;
    case '>': return v !== null && v > value;
    case '>=': return v !== null && v >= value;
    case '<': return v !== null && v < value;
    case '<=': return v !== null && v <= value;
    case 'contains': return v !== null && v.includes(value);
    case 'in': return value.includes(v);
    case 'not_in': return !value.includes(v);
    case 'empty': return v === null;
    case 'non_empty': return v !== null;
    default: throw new Error(`未实现的操作 ${op}`);
  }
}

/**
 * 内存版表格仓库，接口和校验同 lib/table.js 的 createTables，另有 `rows`（当前所有行）。
 * @param {Record<string, object[]>} seed 表 → 初始行（只写关心的字段）
 * @param {{onWrite?: (table: string, op: string, values: object) => void}} [options]
 *   onWrite 在每条写入生效前调用，抛错可模拟在这一步崩溃
 */
export function memoryTables(seed = {}, { onWrite = () => {} } = {}) {
  let next = 1;
  return Object.fromEntries(Object.entries(loadTemplate().tables).map(([key, def]) => {
    const rows = [];
    const empty = Object.fromEntries(Object.entries(def.fields).map(([f, d]) => [f, d.type === 'checkbox' ? false : null]));
    const insert = (values) => {
      const row = { record_id: `rec${next++}`, ...empty, ...normalizeRow(def, values) };
      rows.push(row);
      return row.record_id;
    };
    (seed[key] ?? []).forEach(insert);
    const table = {
      rows,
      async list(where = [], { sort = [], limit = Infinity } = {}) {
        const { logic, conditions } = normalizeWhere(def, where);
        const hit = (row) => conditions[logic === 'or' ? 'some' : 'every']((c) => matches(row, c));
        const found = conditions.length ? rows.filter(hit) : [...rows];
        for (const [f, dir] of [...sort].reverse()) {
          found.sort((a, b) => (a[f] === b[f] ? 0 : (a[f] ?? -Infinity) < (b[f] ?? -Infinity) ? -1 : 1) * (dir === 'desc' ? -1 : 1));
        }
        return found.slice(0, limit).map((r) => ({ ...r }));
      },
      async create(values) {
        onWrite(key, 'create', values);
        return insert(values);
      },
      async createMany(list) {
        const ids = [];
        for (const values of list) ids.push(await table.create(values));
        return ids;
      },
      async update(recordId, values) {
        onWrite(key, 'update', values);
        const row = rows.find((r) => r.record_id === recordId);
        if (!row) throw new Error(`没有记录 ${recordId}`);
        Object.assign(row, normalizeRow(def, values));
      },
      async updateMany(updates) {
        for (const { record_id: id, ...values } of updates) await table.update(id, values);
      },
      async remove(recordId) {
        onWrite(key, 'remove', {});
        const i = rows.findIndex((r) => r.record_id === recordId);
        if (i !== -1) rows.splice(i, 1);
      },
    };
    return [key, table];
  }));
}

/**
 * 运行 CLI 并捕获 stdout，返回 {code, out}。
 * @param {{lark?: object, tables?: object, botmux?: Function, now?: () => number}} [deps]
 */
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
  try {
    return { code, out: JSON.parse(text) };
  } catch {
    return { code, out: text };
  }
}

/**
 * 模拟一个飞书多维表格（建表、补列、读写记录），给 fakeLark 当 route 用，也被可执行的假 lark-cli 复用。
 * state 是可序列化的普通对象：{base, tables: [{id, name, fields, records}], writes}。
 */
export function fakeBase(state = {}) {
  Object.assign(state, { base: null, tables: [], writes: [], next: 1, ...state });
  const table = (args) => state.tables.find((t) => t.id === flag(args, '--table-id'));
  const addFields = (t, defs) => defs.forEach((d) => t.fields.push({ id: `fld${state.next++}`, name: d.name, type: d.type }));
  const addTable = (name, defs) => {
    const t = { id: `tbl${state.next++}`, name, fields: [], records: [] };
    addFields(t, defs);
    state.tables.push(t);
  };
  const WRITES = ['+base-create', '+table-create', '+field-create', '+record-upsert', '+record-delete', '+record-batch-create', '+record-batch-update'];
  const route = (args) => {
    if (args[0] !== 'base') return undefined;
    if (WRITES.includes(args[1])) state.writes.push(args[1]);
    switch (args[1]) {
      case '+base-create':
        state.base = `bascnNew${state.next++}`;
        addTable(flag(args, '--table-name'), JSON.parse(flag(args, '--fields')));
        return { base: { base_token: state.base, url: `https://x.feishu.cn/base/${state.base}` }, created: true };
      case '+table-create':
        addTable(flag(args, '--name'), JSON.parse(flag(args, '--fields')));
        return {};
      case '+table-list':
        return { tables: state.tables.map(({ id, name }) => ({ id, name })) };
      case '+field-list':
        return { fields: table(args).fields };
      case '+field-create':
        addFields(table(args), JSON.parse(flag(args, '--json')));
        return {};
      case '+record-upsert': {
        const values = JSON.parse(flag(args, '--json'));
        const t = table(args);
        const id = flag(args, '--record-id');
        if (id) Object.assign(t.records.find((r) => r.id === id).cells, values);
        else t.records.push({ id: `rec${state.next++}`, cells: values });
        return { record: { record_id_list: [id ?? t.records.at(-1).id] } };
      }
      case '+record-delete':
        table(args).records = table(args).records.filter((r) => r.id !== flag(args, '--record-id'));
        return {};
      default:
        throw new Error(`fakeBase 没有实现 ${args.join(' ')}`);
    }
  };
  return { state, route };
}
