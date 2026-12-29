// 测试共用的假对象。
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTemplate } from '../lib/config.js';
import { mirrorGroups, normalizeRow, normalizeWhere } from '../lib/table.js';
import { ButlerError } from '../lib/errors.js';
import { main } from '../lib/cli.js';
import { formatDay, parseTime } from '../lib/time.js';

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
    case 'since_day': return v !== null && v >= parseTime(formatDay(value));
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
 *   行里可以带群名（模板里的 label），相当于群组列读回来的名字
 *   onWrite 在每条写入生效前调用，抛错可模拟在这一步崩溃
 */
export function memoryTables(seed = {}, { onWrite = () => {} } = {}) {
  let next = 1;
  const names = {};
  return Object.fromEntries(Object.entries(loadTemplate().tables).map(([key, def]) => {
    const rows = [];
    const empty = Object.fromEntries(Object.entries(def.fields).map(([f, d]) => [f, d.type === 'checkbox' ? false : null]));
    const insert = (values) => {
      const cells = normalizeRow(def, values);
      const row = { record_id: `rec${next++}`, ...empty, ...cells, ...mirrorGroups(def, cells) };
      rows.push(row);
      return row.record_id;
    };
    const labels = Object.values(def.fields).filter((d) => d.label);
    for (const seeded of seed[key] ?? []) {
      const values = { ...seeded };
      for (const { label, mirror } of labels) {
        if (values[label]) names[values[mirror]] = values[label];
        delete values[label];
      }
      insert(values);
    }
    const withLabels = (row) => ({ ...row, ...Object.fromEntries(labels.map(({ label, mirror }) => [label, names[row[mirror]] ?? null])) });
    const table = {
      rows,
      async list(where = [], { sort = [], limit = Infinity } = {}) {
        const { logic, conditions } = normalizeWhere(def, where);
        const hit = (row) => conditions[logic === 'or' ? 'some' : 'every']((c) => matches(row, c));
        const found = conditions.length ? rows.filter(hit) : [...rows];
        for (const [f, dir] of [...sort].reverse()) {
          found.sort((a, b) => (a[f] === b[f] ? 0 : (a[f] ?? -Infinity) < (b[f] ?? -Infinity) ? -1 : 1) * (dir === 'desc' ? -1 : 1));
        }
        return found.slice(0, limit).map(withLabels);
      },
      listIn: (f, values) => table.list({ logic: 'or', conditions: [...new Set(values)].map((v) => [f, '==', v]) }),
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
        const cells = normalizeRow(def, values);
        Object.assign(row, cells, mirrorGroups(def, cells, row));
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
  process.stdout.write = (s, ...rest) => {
    // 测试框架自己的输出是 Buffer，命令等网络时它可能插进来，要放行
    if (typeof s !== 'string') return original.call(process.stdout, s, ...rest);
    chunks.push(s);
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

/** 单测里消息 om_N 的发送时间：2026-12-24 零点（北京时间）后第 N 分钟。 */
export const minuteOf = (id) => String(parseTime('2026-12-24') + (Number(id.slice(3)) || 0) * 60_000);

/** 查免打扰的接口：muted 是免打扰的群，left 是我已不在的群。 */
export function fakeMute(args, { muted = [], left = [] } = {}) {
  const { chat_ids: ids } = JSON.parse(flag(args, '--data'));
  if (!ids.length || ids.length > 100) throw new Error(`一次查 ${ids.length} 个群`);
  return {
    items: ids.filter((id) => !left.includes(id)).map((id) => ({ chat_id: id, is_muted: muted.includes(id) })),
    invalid_id_list: ids.filter((id) => left.includes(id)).map((id) => ({ id, msg: 'user is not in the chat' })),
  };
}

export const isMuteCall = (args) => args[2] === '/open-apis/im/v1/chat_user_setting/batch_get_mute_status';

/** 话题里的回复：有话题 ID 和话题内位置，读群时不返回。 */
const isReply = (m) => Boolean(m.thread_id) && m.thread_message_position !== undefined;

/**
 * 读群消息的原始接口：按秒筛选、排序和分页。messages 是一个群的原始消息，params 是 --params 的内容。
 * 读话题（container_id_type 为 thread）时返回第一条和全部回复，不支持按时间筛选。
 */
export function fakeMessages(messages, params) {
  if (params.container_id_type === 'thread') {
    if (params.start_time || params.end_time || params.only_thread_root_messages) throw new Error('话题不支持这些参数');
    messages = messages.filter((m) => m.thread_id === params.container_id);
  } else {
    if (params.only_thread_root_messages !== true) throw new Error('缺少 only_thread_root_messages');
    messages = messages.filter((m) => !isReply(m));
  }
  const sec = (m) => Math.floor(Number(m.create_time) / 1000);
  const dir = params.sort_type === 'ByCreateTimeAsc' ? 1 : -1;
  const all = messages.filter((m) => !params.start_time || sec(m) >= Number(params.start_time)).sort((a, b) => dir * (sec(a) - sec(b)));
  const from = Number(params.page_token ?? 0);
  const to = from + params.page_size;
  return { items: all.slice(from, to), has_more: to < all.length, page_token: to < all.length ? String(to) : '' };
}

/** 一个单元格是否满足 --filter-json 里的一个条件。 */
function cellMatches(cell, op, value) {
  const items = [cell ?? []].flat();
  const hit = () => [value].flat().some((v) => items.some((item) => (Array.isArray(cell) ? item === v : String(item).includes(v))));
  // 真实表格会丢掉 ExactDate 里的时分秒，`>` 包含当天，`<` 不包含当天
  const day = () => Date.parse(`${/^ExactDate\((\S+).*\)$/.exec(value)[1]}T00:00+08:00`);
  switch (op) {
    case '==': return cell === value;
    case 'intersects': return hit();
    case 'disjoint': return !hit();
    case 'empty': return !items.length;
    case 'non_empty': return items.length > 0;
    case '>': return items.length > 0 && cell >= day();
    case '<': return items.length > 0 && cell < day();
    default: throw new Error(`未实现的操作 ${op}`);
  }
}

/**
 * 模拟一个飞书多维表格（建表、补列、读写记录），给 fakeLark 当 route 用，也被可执行的假 lark-cli 复用。
 * state 是可序列化的普通对象：{base, tables: [{id, name, fields, records}], writes}。
 * state.names 是群名（群 ID → 名字），state.denied 是写不进群组列的群，state.views 是设置过的显示列（表名 → 列名）。
 * 设了 state.lagMs 时，记录的写入要过这么多毫秒才能被 +record-list 读到，之前读到的是旧值。
 */
export function fakeBase(state = {}, { now = Date.now } = {}) {
  Object.assign(state, { base: null, tables: [], writes: [], next: 1, names: {}, denied: [], views: {}, ...state });
  const table = (args) => state.tables.find((t) => t.id === flag(args, '--table-id'));
  const addFields = (t, defs) => defs.forEach((d) => t.fields.push({ id: `fld${state.next++}`, name: d.name, type: d.type }));
  const addTable = (name, defs) => {
    const t = { id: `tbl${state.next++}`, name, fields: [], records: [] };
    addFields(t, defs);
    state.tables.push(t);
  };
  const json = (args) => {
    const raw = flag(args, '--json');
    return JSON.parse(raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw);
  };
  /** 现在能读到的记录：第一次「还没生效的写入」之前的快照，都生效了就是当前值。 */
  const visible = (t) => {
    const snapshot = (state.history ?? []).find((h) => h.table === t.id && now() - h.at < state.lagMs);
    return snapshot ? snapshot.records : t.records;
  };
  const readCell = (v) => (Array.isArray(v) && v[0]?.id ? v.map(({ id }) => ({ id, name: state.names[id] ?? '' })) : v ?? null);
  const WRITES = ['+field-delete', '+view-set-visible-fields', '+base-create', '+table-create', '+field-create', '+record-upsert', '+record-delete', '+record-batch-create', '+record-batch-update'];
  const route = (args) => {
    if (args[0] !== 'base') return undefined;
    if (WRITES.includes(args[1])) state.writes.push(args[1]);
    if (state.lagMs && args[1].startsWith('+record-') && WRITES.includes(args[1])) {
      (state.history ??= []).push({ table: table(args).id, at: now(), records: structuredClone(table(args).records) });
    }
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
        addFields(table(args), json(args));
        return {};
      case '+field-delete': {
        if (!args.includes('--yes')) throw new Error('删列要带 --yes');
        const t = table(args);
        t.fields = t.fields.filter((f) => f.id !== flag(args, '--field-id'));
        return {};
      }
      case '+view-list':
        return { views: [{ id: `vew_${table(args).id}`, name: '表格', type: 'grid' }] };
      case '+view-set-visible-fields': {
        const t = table(args);
        state.views[t.name] = json(args).visible_fields.map((id) => t.fields.find((f) => f.id === id).name);
        return {};
      }
      case '+record-upsert': {
        const values = json(args);
        const t = table(args);
        const id = flag(args, '--record-id');
        if (id) Object.assign(t.records.find((r) => r.id === id).cells, values);
        else t.records.push({ id: `rec${state.next++}`, cells: values });
        return { record: { record_id_list: [id ?? t.records.at(-1).id] } };
      }
      case '+record-batch-create':
        return { record_id_list: json(args).create_records.map((cells) => {
          table(args).records.push({ id: `rec${state.next++}`, cells });
          return table(args).records.at(-1).id;
        }) };
      case '+record-batch-update':
        if (Object.values(json(args).update_records).some((cells) => Object.values(cells).some((v) => state.denied.includes(v?.[0]?.id)))) {
          throw new ButlerError('lark_error', '群组不可用', { type: 'api', subtype: 'unknown', code: 800030410 });
        }
        for (const [id, cells] of Object.entries(json(args).update_records)) {
          Object.assign(table(args).records.find((r) => r.id === id).cells, cells);
        }
        return {};
      case '+record-list': {
        const { logic = 'and', conditions = [] } = JSON.parse(flag(args, '--filter-json') ?? '{}');
        const ids = table(args).fields.map((f) => f.id);
        const rows = visible(table(args)).filter((r) => !conditions.length
          || conditions[logic === 'or' ? 'some' : 'every'](([id, op, value]) => cellMatches(r.cells[id], op, value)));
        for (const { field, desc } of JSON.parse(flag(args, '--sort-json') ?? '[]').reverse()) {
          rows.sort((a, b) => ((a.cells[field] ?? 0) - (b.cells[field] ?? 0)) * (desc ? -1 : 1));
        }
        const from = Number(flag(args, '--offset'));
        const page = rows.slice(from, from + Number(flag(args, '--limit')));
        return {
          field_id_list: ids, record_id_list: page.map((r) => r.id), data: page.map((r) => ids.map((id) => readCell(r.cells[id]))),
          has_more: from + page.length < rows.length,
        };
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
