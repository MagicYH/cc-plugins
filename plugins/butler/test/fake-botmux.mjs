#!/usr/bin/env node
// 可执行的假 botmux，端到端测试用。建的群写进 FAKE_LARK_STATE（和假 lark-cli 共用），
// 发出的消息、定时任务、授权请求也记在那里：{sent, schedules, scopes}。
import { readFileSync, writeFileSync } from 'node:fs';
import { flag } from './helpers.js';

const args = process.argv.slice(2);
const path = process.env.FAKE_LARK_STATE;
const state = JSON.parse(readFileSync(path, 'utf8'));
let out = '';

switch (args.slice(0, args[0] === 'auth' || args[0] === 'schedule' ? 2 : 1).join(' ')) {
  case 'create-group': {
    const chatId = flag(args, '--name') === '[管家后台]' ? 'oc_backstage' : `oc_shadow${state.chats.length}`;
    state.chats.push({ chat_id: chatId, name: flag(args, '--name') });
    state.members[chatId] = { users: [{ member_id: 'ou_me' }], bots: [{ app_id: flag(args, '--bot') }], truncations: [] };
    out = `${chatId}\n${JSON.stringify({ ok: true, chatId })}`;
    break;
  }
  case 'auth check':
    process.exitCode = state.scopes === flag(args, '--scope') ? 0 : 1;
    break;
  case 'auth request':
    state.scopes = flag(args, '--scope');
    out = JSON.stringify({ requestId: 'req_1', delivery: 'inline' });
    break;
  case 'schedule add':
    (state.schedules ??= []).push({ cron: args[2], prompt: args[3], chat: flag(args, '--chat-id') ?? process.env.BOTMUX_CHAT_ID });
    break;
  case 'schedule list':
    out = (state.schedules ?? []).map((s) => `${s.chat.slice(0, 12)} ${s.cron} ${s.prompt}`).join('\n') || '暂无定时任务。';
    break;
  case 'send':
    (state.sent ??= []).push(readFileSync(flag(args, '--content-file'), 'utf8'));
    break;
  default: throw new Error(`fake-botmux 没有实现 ${args.join(' ')}`);
}
writeFileSync(path, JSON.stringify(state));
if (out) console.log(out);
