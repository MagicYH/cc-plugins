// threads --out <目录>：读未结束待办所在话题的新回复，每个群写一个文件；标准输出只给统计，不带消息原文。
// threads --done <文件>：这个文件里的回复处理完了，下一轮不再给。

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ButlerError, ErrorCode } from '../errors.js';
import { checkFlags, requireFlag } from '../args.js';
import { writeJsonFile } from '../files.js';
import { markSeen, readThreads } from '../threads.js';

function readFile(path) {
  const bad = (why) => new ButlerError(ErrorCode.INVALID_ARGS, `--done 指定的文件 ${path} ${why}`);
  let read;
  try {
    read = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw bad(`读不了：${e.message}`);
  }
  const valid = (t) => typeof t?.source_id === 'string' && typeof t.thread_id === 'string' && Number.isFinite(t.seen_ms);
  if (!Array.isArray(read?.threads) || !read.threads.every(valid)) throw bad('不是 butler threads --out 的输出');
  return read;
}

export async function run(ctx, _positionals, flags) {
  checkFlags(flags, ['out', 'done']);
  if (flags.done !== undefined) {
    if (flags.out !== undefined) throw new ButlerError(ErrorCode.INVALID_ARGS, '--out 和 --done 只能带一个');
    const { chat_id: chatId, threads } = readFile(requireFlag(flags, 'done'));
    await markSeen(ctx, threads);
    return { chat_id: chatId, threads: threads.length };
  }
  const dir = resolve(requireFlag(flags, 'out'));
  const { chats, ...rest } = await readThreads(ctx);
  return {
    chats: chats.map((chat) => {
      const out = join(dir, `${chat.chat_id}-threads.json`);
      writeJsonFile(out, chat);
      return { chat_id: chat.chat_id, chat_name: chat.chat_name, replies: chat.threads.reduce((n, t) => n + t.messages.length, 0), out };
    }),
    ...rest,
  };
}
