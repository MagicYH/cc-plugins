// 找出有新消息的群（设计文档第 8.1 节）。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ErrorCode } from './errors.js';
import { chatLink } from './chat.js';

const DAY_MS = 24 * 3600 * 1000;

/** 飞书错误码：无权进行本次操作。可能只是这一个群不让读，不代表整个授权失效。 */
const NO_PERMISSION = 230027;

/** 日志和返回值里的一条错误。原文可能很长，截断后再存。 */
export const errorEntry = (e, chatId) => ({
  code: e.code ?? ErrorCode.INTERNAL,
  ...(chatId && { chat_id: chatId }),
  message: e.message.slice(0, 500),
});

/** 影子群已建好、还没写进表格的记录。 */
function pendingShadows(home) {
  let text;
  try {
    text = readFileSync(join(home, 'pending-shadow.json'), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return Object.values(JSON.parse(text));
}

/** 从我的群列表里去掉管家后台群、影子群、外部群，并去重。 */
export async function sourceChats(ctx, listed) {
  const pending = pendingShadows(ctx.home);
  const ids = new Set([
    ctx.config.backstage_chat_id,
    ...(await ctx.tables.shadows.list()).map((s) => s.shadow_chat_id),
    ...pending.map((p) => p.shadow_chat_id),
  ]);
  // 不确定是否建成的影子群还没有群 ID，只能按群名排除
  const names = new Set(pending.filter((p) => !p.shadow_chat_id).map((p) => p.name));
  return [...new Map(listed.map((c) => [c.chat_id, c])).values()]
    .filter((c) => !ids.has(c.chat_id) && !names.has(c.name) && (ctx.settings.include_external || !c.external));
}

/**
 * 让每个群都有档案行和水位线，并刷新群名、「管家在群」。
 *
 * 新群的水位线在第一次看到它时就写成「当时往前 lookback_days 天」，之后不再重算：
 * 否则没处理成功的群每一轮的回看起点都会往后移，中间的消息就漏了。
 * @param {Set<string>|null} butlerIn 管家所在的群；null 表示这次没拿到，保留原值
 * @returns {Promise<object[]>} 没被忽略的群的档案行，顺序同 chats
 */
export async function syncProfiles(ctx, chats, butlerIn) {
  const { chats: table } = ctx.tables;
  const baseline = ctx.now() - ctx.settings.lookback_days * DAY_MS;
  return ctx.withWriteLock(async () => {
    const rows = new Map((await table.list()).reverse().map((row) => [row.chat_id, row]));
    const profiles = [];
    const updates = [];
    const creates = [];
    for (const { chat_id: chatId, name } of chats) {
      const row = rows.get(chatId);
      if (row?.ignored) continue;
      const wanted = {
        chat_name: name || row?.chat_name || null,
        watermark_ms: row?.watermark_ms ?? baseline,
        butler_in_chat: butlerIn ? butlerIn.has(chatId) : row?.butler_in_chat ?? false,
      };
      if (!row) {
        const created = { chat_id: chatId, chat_link: chatLink(chatId), unread: false, ...wanted };
        creates.push(created);
        profiles.push({ ...created });
        continue;
      }
      const changed = Object.entries(wanted).filter(([key, value]) => row[key] !== value);
      if (changed.length) updates.push({ record_id: row.record_id, ...Object.fromEntries(changed) });
      profiles.push({ ...row, ...wanted });
    }
    if (updates.length) await table.updateMany(updates);
    if (creates.length) {
      const ids = new Map((await table.createMany(creates)).map((id, i) => [creates[i].chat_id, id]));
      for (const profile of profiles) profile.record_id ??= ids.get(profile.chat_id);
    }
    return profiles;
  });
}

/**
 * 逐群探测。
 * @param {object[]} profiles 按活跃时间倒序
 * @param {(profile: object) => Promise<boolean>} probe 有没有新消息
 * @param {{maxChats: number, missLimit: number}} limits
 * @returns {Promise<{picked: object[], deferred: object[], failed: object[], read: object[], errors: object[]}>}
 *   deferred 有新消息但排不上；read 标着「待续读」，其实已经没有新消息
 */
export async function probeChats(profiles, probe, { maxChats, missLimit }) {
  const result = { picked: [], deferred: [], failed: [], read: [], errors: [] };
  let answered = 0;
  let denied = null;

  /** @returns {Promise<boolean|null>} null 表示探测失败 */
  async function visit(profile) {
    let hit;
    try {
      hit = await probe(profile);
    } catch (e) {
      if (e.code === ErrorCode.AUTH_REQUIRED) {
        if (e.lark?.code !== NO_PERMISSION) throw e;
        denied = e;
      }
      result.failed.push(profile);
      result.errors.push(errorEntry(e, profile.chat_id));
      return null;
    }
    answered++;
    if (hit) (result.picked.length < maxChats ? result.picked : result.deferred).push(profile);
    return hit;
  }

  // 欠着的群先处理；水位线最旧的在前，欠的群多于名额时每个群都能轮到
  for (const profile of profiles.filter((p) => p.unread).sort((a, b) => a.watermark_ms - b.watermark_ms)) {
    if (await visit(profile) === false) result.read.push(profile);
  }
  let misses = 0;
  for (const profile of profiles.filter((p) => !p.unread)) {
    const hit = await visit(profile);
    if (hit) misses = 0;
    else if (hit === false && ++misses >= missLimit) break;
  }
  // 一个群都读不到，就是我的授权本身有问题
  if (denied && !answered) throw denied;
  return result;
}
