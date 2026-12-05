// 测试共用的假对象。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTemplate, TABLE_KEYS } from '../lib/config.js';
import { main } from '../lib/cli.js';

/**
 * 按命令路由的假 lark runner：route(args) 返回 data；记录所有调用。
 * 返回 Error 实例时抛出。
 */
export function fakeLark(route) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    const out = await route(args);
    if (out instanceof Error) throw out;
    return out;
  };
  return { run, calls };
}

/** 取某个 flag 的值。 */
export function flag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

/** 字段 ID 统一为 fld_<表>_<逻辑名>，表 ID 为 tbl_<表>。 */
export function sampleConfig(overrides = {}) {
  const template = loadTemplate();
  const tables = {};
  for (const key of TABLE_KEYS) {
    tables[key] = {
      table_id: `tbl_${key}`,
      fields: Object.fromEntries(Object.keys(template.tables[key].fields).map((f) => [f, `fld_${key}_${f}`])),
    };
  }
  return { base_token: 'bascn_x', url: 'https://x.feishu.cn/base/bascn_x', open_id: 'ou_me', tables, settings: {}, ...overrides };
}

/** 写一份临时配置，返回 env。 */
export function tempEnv(config = sampleConfig()) {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-inbox-'));
  const path = join(dir, 'config.json');
  if (config) writeFileSync(path, JSON.stringify(config));
  return { FEISHU_INBOX_CONFIG: path };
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

/** 一页 record-list 输出：rows 为 {record_id, cells: {字段ID: 值}}。 */
export function recordPage(rows, { hasMore = false } = {}) {
  const fieldIds = [...new Set(rows.flatMap((r) => Object.keys(r.cells)))];
  return {
    data: rows.map((r) => fieldIds.map((f) => r.cells[f] ?? null)),
    field_id_list: fieldIds,
    record_id_list: rows.map((r) => r.record_id),
    has_more: hasMore,
  };
}

/** 一条原始消息。 */
export function rawMessage(id, createTime, overrides = {}) {
  return {
    message_id: id,
    create_time: String(createTime),
    msg_type: 'text',
    sender: { id: 'ou_a', sender_type: 'user' },
    body: { content: JSON.stringify({ text: `消息 ${id}` }) },
    ...overrides,
  };
}
