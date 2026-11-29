// 巡检测试共用的假对象。
import { mergeSettings } from '../lib/patrol/config.js';

export const SELF = 'cli_self';
export const OWNER = 'ou_owner';
/** 2026-11-30（周一）10:00 东八区。 */
export const NOW = Date.UTC(2026, 10, 30, 2, 0);
export const MIN = 60 * 1000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** 生成一条飞书原始消息。who: user（ou_）/ bot（cli_）/ self / system。 */
export function raw({ id, at, who = 'user', from, text = '', mentions = [], msg_type, content, deleted = false }) {
  const sender =
    who === 'system' ? { id: '', id_type: '', sender_type: '' }
    : who === 'self' ? { id: SELF, id_type: 'app_id', sender_type: 'app' }
    : who === 'bot' ? { id: from, id_type: 'app_id', sender_type: 'app' }
    : { id: from ?? 'ou_user', id_type: 'open_id', sender_type: 'user' };
  const type = msg_type ?? (who === 'system' ? 'system' : 'text');
  const body = content !== undefined ? content : JSON.stringify(type === 'system' ? { template: text } : { text });
  return {
    message_id: id ?? `om_${at}`, create_time: String(at), msg_type: type, deleted,
    sender, body: { content: body }, mentions,
  };
}

/**
 * 假的 lark runner：按参数路由。api GET messages 按 start_time/end_time/sort/page_size/page_token 模拟分页。
 * handlers 可覆盖其他命令：{ 'im chats get': (args) => data, ... }
 */
export function routerRun(items = [], handlers = {}) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[2] === '/open-apis/im/v1/messages') {
      const p = JSON.parse(args[args.indexOf('--params') + 1]);
      let list = items.filter((i) => {
        const sec = Math.floor(Number(i.create_time) / 1000);
        if (p.start_time && sec < Number(p.start_time)) return false;
        if (p.end_time && sec > Number(p.end_time)) return false;
        return true;
      });
      list.sort((a, b) => Number(a.create_time) - Number(b.create_time));
      if (p.sort_type === 'ByCreateTimeDesc') list.reverse();
      const start = p.page_token ? Number(p.page_token) : 0;
      const page = list.slice(start, start + p.page_size);
      const more = start + p.page_size < list.length;
      return { items: page, has_more: more, page_token: more ? String(start + p.page_size) : '' };
    }
    const key = Object.keys(handlers).find((k) => args.join(' ').startsWith(k));
    if (key) return handlers[key](args);
    throw new Error(`未预期的 lark-cli 调用：${args.join(' ')}`);
  };
  return { run, calls };
}

/** 内存里的假巡检表。 */
export function fakeTable(rows) {
  const updates = [];
  const created = [];
  return {
    updates,
    created,
    rows,
    listRows: async () => rows.map((r) => ({ ...r })),
    findByChat: async (chatId) => {
      const r = rows.find((x) => x.chat_id === chatId);
      return r ? { ...r } : null;
    },
    createRow: async (row) => (created.push(row), 'recNew'),
    updateRow: async (recordId, patch) => {
      if (!Object.keys(patch).length) return;
      updates.push({ recordId, patch });
      Object.assign(rows.find((r) => r.record_id === recordId), patch);
    },
  };
}

export function row(overrides = {}) {
  return {
    record_id: 'recA', title: '支付重构', chat_id: 'oc_a', chat_name: '支付重构群', goal: '这周完成支付回调重构',
    progress: '', attention: false, cursor_at: null, ...overrides,
  };
}

export const MEMBERS = {
  users: [{ open_id: OWNER, name: '老板' }, { open_id: 'ou_user', name: '张三' }],
  bots: [
    { app_id: SELF, open_id: 'ou_self_bot', name: '巡检助理' },
    { app_id: 'cli_beta', open_id: 'ou_beta', name: 'Beta' },
  ],
};

/** 组装命令 ctx。 */
export function patrolCtx({ rows = [row()], items = [], members = MEMBERS, chatInfo, settings = {}, env = {}, whoamiId = SELF, handlers = {} } = {}) {
  const { run, calls } = routerRun(items, handlers);
  const table = fakeTable(rows);
  const sent = [];
  const dms = [];
  return {
    sent, dms, calls, table,
    ctx: {
      config: { base_token: 'basX', table_id: 'tblX', fields: {}, url: 'https://x.feishu.cn/base/basX', assistant_app_id: SELF },
      settings: mergeSettings({ dnd: { hours: '', weekends: false }, ...settings }),
      template: { fields: {} },
      run,
      table,
      chat: {
        listMembers: async () => members,
        send: async (chatId, text) => (sent.push({ chatId, text }), `om_sent${sent.length}`),
      },
      im: {
        getChatInfo: async (chatId) => {
          const info = typeof chatInfo === 'function' ? chatInfo(chatId) : chatInfo;
          if (info instanceof Error) throw info;
          return { name: '支付重构群', description: '', chat_mode: 'group', group_message_type: 'chat', ...(info ?? {}) };
        },
        sendToUser: async (openId, text) => (dms.push({ openId, text }), 'om_dm'),
      },
      whoami: async () => whoamiId,
      listProfiles: async () => [{ name: SELF, app_id: SELF }],
      writeConfig: () => {},
      env: { appId: SELF, chatId: 'oc_p2p', ownerOpenId: OWNER, managed: true, ...env },
      now: () => new Date(NOW),
    },
  };
}
