#!/usr/bin/env node
// 可执行的假 lark-cli，端到端测试用（BUTLER_LARK_BIN 指向它）。
// 状态存在 FAKE_LARK_STATE 指向的 JSON 文件里：fakeBase 的状态，加 {chats, members, botDenied, calls, pushed}，
// 读群时再加 {userChats, messages: {群ID: [原始消息]}}；没有 userChats 时两种身份看到的群一样。
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fakeBase, fakeMessages, fakeMute, flag, isMuteCall } from './helpers.js';

const argv = process.argv.slice(2);
// --profile 是全局参数，可以写在子命令前面
const args = argv[0] === '--profile' ? [...argv.slice(2), ...argv.slice(0, 2)] : argv;
const path = process.env.FAKE_LARK_STATE;
const state = JSON.parse(readFileSync(path, 'utf8'));
const as = flag(args, '--as');
const leaked = Object.keys(process.env).filter((k) => /^LARKSUITE_CLI_(APP_ID|APP_SECRET|USER_ACCESS_TOKEN|TENANT_ACCESS_TOKEN)$/.test(k));
(state.calls ??= []).push({ as, profile: flag(args, '--profile'), args, leaked });

function rawApi(url) {
  if (isMuteCall(args)) return fakeMute(args, state);
  if (url === '/open-apis/bot/v3/info') return { open_id: 'ou_butler' };
  if (url === '/open-apis/im/v1/messages') {
    const params = JSON.parse(flag(args, '--params'));
    return fakeMessages(params.container_id_type === 'thread' ? Object.values(state.messages).flat() : state.messages[params.container_id] ?? [], params);
  }
  const id = url.replace('/open-apis/im/v1/messages/', '');
  return { items: Object.values(state.messages).flat().filter((m) => m.message_id === id) };
}

function reply() {
  if (args[0] === 'whoami') return { appId: flag(args, '--profile'), available: true, onBehalfOf: { openId: 'ou_me' } };
  if (args[1] === '+chat-list') return { ok: true, data: { chats: (as === 'user' && state.userChats) || state.chats } };
  if (args[1] === '+chat-members-list') return { ok: true, data: state.members[flag(args, '--chat-id')] };
  if (args[1] === 'chat.members') {
    const { id_list: ids } = JSON.parse(flag(args, '--data'));
    state.members[flag(args, '--chat-id')].bots.push(...ids.map((id) => ({ member_id: `ou_${id}`, app_id: id })));
    return { ok: true, data: { invalid_id_list: [], not_existed_id_list: [], pending_approval_id_list: [] } };
  }
  if (args[1] === 'chats') return { ok: true, data: { name: state.names[flag(args, '--chat-id')], external: false, chat_mode: 'group', group_message_type: 'chat' } };
  if (args[1] === '+chat-search') return { ok: true, data: { chats: state.userChats.filter((c) => c.name.includes(flag(args, '--query'))) } };
  if (args[1] === '+messages-send') {
    (state.pushed ??= []).push({ as, to: flag(args, '--user-id'), text: flag(args, '--text') });
    return { ok: true, data: { message_id: `om_push${state.pushed.length}` } };
  }
  if (args[0] === 'api') return { ok: true, data: rawApi(args[2]) };
  if (args[0] === 'base' && as === 'bot' && state.botDenied) {
    return { ok: false, identity: as, error: { type: 'api', subtype: 'unknown', code: 1254302, message: 'The role has no permissions.' } };
  }
  return { ok: true, data: fakeBase(state).route(args) };
}

const out = reply();
// 换名写入：并行的另一个进程不会读到写了一半的文件
writeFileSync(`${path}.${process.pid}`, JSON.stringify(state));
renameSync(`${path}.${process.pid}`, path);
if (out.ok === false) {
  process.stderr.write(`botmux: 包装器提示\n${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify(out, null, 2));
}
