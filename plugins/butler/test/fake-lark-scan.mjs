#!/usr/bin/env node
// 可执行的假 lark-cli，扫描端到端测试用：群列表、消息、成员、Bot 信息，以及能读写的表格。
// 状态在 FAKE_LARK_STATE 指向的 JSON 文件里：{chats: {user, bot}, messages: {群ID: [...]}, tables, fail, calls}。
// fail 是正则文本，命中「身份 命令行」的调用返回错误；failAuth 为 true 时返回授权过期。
import { readFileSync, writeFileSync } from 'node:fs';
import { flag } from './helpers.js';

const args = process.argv.slice(2);
const path = process.env.FAKE_LARK_STATE;
const state = JSON.parse(readFileSync(path, 'utf8'));
const as = flag(args, '--as');
const line = `${as} ${args.join(' ')}`;
state.calls.push(line);

const sec = (v) => Math.floor(Number(v) / 1000);

function records() {
  const t = state.tables[flag(args, '--table-id')];
  const upsert = (id, cells) => {
    const rec = t.find((r) => r.id === id);
    if (rec) Object.assign(rec.cells, cells);
    else t.push({ id: id ?? `rec${state.next++}`, cells });
    return id ?? t.at(-1).id;
  };
  const json = flag(args, '--json') && JSON.parse(flag(args, '--json'));
  switch (args[1]) {
    case '+record-upsert': return { record: { record_id_list: [upsert(flag(args, '--record-id'), json)] } };
    case '+record-batch-create': return { record_id_list: json.create_records.map((cells) => upsert(undefined, cells)) };
    case '+record-batch-update': Object.entries(json.update_records).forEach(([id, cells]) => upsert(id, cells)); return {};
    case '+record-list': {
      const { conditions = [] } = JSON.parse(flag(args, '--filter-json') ?? '{}');
      const hit = (r) => conditions.every(([f, op, v]) => (op === '==' ? r.cells[f] === v : String(r.cells[f] ?? '').includes(v)));
      const found = t.filter(hit);
      const fields = [...new Set(found.flatMap((r) => Object.keys(r.cells)))];
      return { field_id_list: fields, record_id_list: found.map((r) => r.id), data: found.map((r) => fields.map((f) => r.cells[f] ?? null)), has_more: false };
    }
    default: throw new Error(line);
  }
}

function messages() {
  const p = JSON.parse(flag(args, '--params'));
  if (p.only_thread_root_messages !== true) throw new Error('缺少 only_thread_root_messages');
  const dir = p.sort_type === 'ByCreateTimeAsc' ? 1 : -1;
  const all = (state.messages[p.container_id] ?? [])
    .filter((m) => !p.start_time || sec(m.create_time) >= Number(p.start_time))
    .sort((a, b) => dir * (sec(a.create_time) - sec(b.create_time)));
  const from = Number(p.page_token ?? 0);
  const to = from + p.page_size;
  return { items: all.slice(from, to), has_more: to < all.length, page_token: to < all.length ? String(to) : '' };
}

function data() {
  if (args[0] === 'base') return records();
  if (args[1] === '+chat-list') return { chats: state.chats[as], has_more: false };
  if (args[1] === '+chat-members-list') return { users: [{ member_id: 'ou_a', name: '李强' }], bots: [] };
  if (args[2] === '/open-apis/bot/v3/info') return { open_id: 'ou_butler' };
  if (args[2] === '/open-apis/im/v1/messages') return messages();
  throw new Error(line);
}

const failed = state.fail && new RegExp(state.fail).test(line);
const out = failed ? null : data();
writeFileSync(path, JSON.stringify(state));
if (failed) {
  const error = state.failAuth ? { type: 'authentication', subtype: 'token_expired', code: 99991677, message: 'expired' } : { type: 'network', subtype: 'timeout', message: 'request timeout' };
  process.stderr.write(JSON.stringify({ ok: false, identity: as, error }));
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ ok: true, identity: as, data: out }));
}
