#!/usr/bin/env node
// 可执行的假 lark-cli，端到端测试用（BUTLER_LARK_BIN 指向它）。
// 状态存在 FAKE_LARK_STATE 指向的 JSON 文件里：fakeBase 的状态，加 {chats, members, botDenied, calls}。
import { readFileSync, writeFileSync } from 'node:fs';
import { fakeBase, flag } from './helpers.js';

const args = process.argv.slice(2);
const path = process.env.FAKE_LARK_STATE;
const state = JSON.parse(readFileSync(path, 'utf8'));
const as = flag(args, '--as');
const leaked = Object.keys(process.env).filter((k) => /^LARKSUITE_CLI_(APP_ID|APP_SECRET|USER_ACCESS_TOKEN|TENANT_ACCESS_TOKEN)$/.test(k));
(state.calls ??= []).push({ as, profile: flag(args, '--profile'), args, leaked });

function reply() {
  if (args[0] === 'whoami') return { appId: flag(args, '--profile'), available: true, onBehalfOf: { openId: 'ou_me' } };
  if (args[1] === '+chat-list') return { ok: true, data: { chats: state.chats } };
  if (args[1] === '+chat-members-list') return { ok: true, data: state.members[flag(args, '--chat-id')] };
  if (args[0] === 'base' && as === 'bot' && state.botDenied) {
    return { ok: false, identity: as, error: { type: 'api', subtype: 'unknown', code: 1254302, message: 'The role has no permissions.' } };
  }
  return { ok: true, data: fakeBase(state).route(args) };
}

const out = reply();
writeFileSync(path, JSON.stringify(state));
if (out.ok === false) {
  process.stderr.write(`botmux: 包装器提示\n${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify(out, null, 2));
}
