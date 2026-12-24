// commit <群ID> --read <messages 的输出文件> [--summary @<文件>]：摘要、水位线、「待续读」在同一行一次写入。

import { readFileSync } from 'node:fs';
import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requireFlag, requirePositional, textFlag } from '../args.js';
import { chatLink, requireChatId } from '../chat.js';

// 摘要里的引用存成「消息ID 链接」：保留 ID，下一轮模型只写 ID 时还能从旧摘要里找回链接
const REFERENCE = /\b(om_[A-Za-z0-9]+)(?:\s+(https:\/\/applink\.feishu\.cn\/client\/(?:chat|thread)\/open\?[\w\-.~%&=+]+))?/g;

function readFile(path, chatId) {
  const bad = (why) => new ButlerError(ErrorCode.INVALID_ARGS, `--read 指定的文件 ${path} ${why}`);
  let read;
  try {
    read = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw bad(`读不了：${e.message}`);
  }
  if (read?.chat_id !== chatId) throw bad(`是群 ${read?.chat_id} 的，不是 ${chatId} 的`);
  if (!read.cursor) throw bad('没有 cursor：带 --around 读的消息不能提交');
  if (!Number.isFinite(read.cursor.watermark_ms) || typeof read.cursor.has_more !== 'boolean' || !Array.isArray(read.messages)) {
    throw bad('不是 butler messages 的输出');
  }
  return read;
}

/**
 * 摘要里的消息 ID 补上直达链接。只认本次读到的消息和旧摘要里已有链接的，其余 ID 原样留成文字，
 * 后面跟着的链接也去掉：那是模型编的。
 */
export function linkReferences(summary, oldSummary, messages, chatId) {
  const links = new Map();
  for (const [, id, link] of (oldSummary ?? '').matchAll(REFERENCE)) if (link) links.set(id, link);
  for (const m of messages) links.set(m.id, m.link ?? chatLink(chatId));
  return summary.replace(REFERENCE, (_, id) => (links.has(id) ? `${id} ${links.get(id)}` : id));
}

export async function run(ctx, positionals, flags) {
  const chatId = requireChatId(requirePositional(positionals, 0, '群ID'));
  checkFlags(flags, ['read', 'summary']);
  const { cursor, messages } = readFile(requireFlag(flags, 'read'), chatId);
  const summary = textFlag(flags, 'summary')?.trim();
  if (summary === '') throw new ButlerError(ErrorCode.INVALID_ARGS, '--summary 是空的；不更新摘要时不要带这个参数');

  return ctx.withWriteLock(async () => {
    const [row] = await ctx.tables.chats.list([['chat_id', '==', chatId]]);
    if (!row) throw new ButlerError(ErrorCode.NOT_FOUND, `群档案里没有群 ${chatId}，请先执行 butler scan`);
    // 这份文件比表里的旧：别的提交已经处理到更后面，摘要也更新，都不能用旧的盖掉
    if (row.watermark_ms !== null && cursor.watermark_ms < row.watermark_ms) {
      return { chat_id: chatId, watermark_ms: row.watermark_ms, unread: row.unread, summary_updated: false };
    }
    await ctx.tables.chats.update(row.record_id, {
      summary: summary && linkReferences(summary, row.summary, messages, chatId),
      watermark_ms: cursor.watermark_ms,
      unread: cursor.has_more,
      processed_at: ctx.now(),
    });
    return { chat_id: chatId, watermark_ms: cursor.watermark_ms, unread: cursor.has_more, summary_updated: Boolean(summary) };
  });
}
