// state.json：控制每天只问一次、只报一次，并记下最近一次扫描的时间和话题看到哪。
// 丢了最多多说一遍、少回看几天、话题重看一遍，所以读不出来就当空的。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonFile } from './files.js';

/**
 * @typedef {Object} ButlerState
 * @property {Record<string,string>} asked 编号 → 最近一次追问我的日期（YYYY-MM-DD）
 * @property {Record<string,string>} error_reported 「群 ID:错误码」或错误码 → 最近一次通知的日期
 * @property {number|null} last_scan_at 最近一次成功的扫描的开始时间；没有档案行的群从这里往前回看
 * @property {Record<string,number>} dispatch_failed 编号 → 最近一次没派出去的时间，派出去后删掉
 * @property {Record<string, {thread_id: string|null, seen_ms: number|null, checked_at: number}>} threads 来源消息 ID → 话题看到哪，见 threads.js
 */

/**
 * @param {string} home
 * @param {(fn: () => any) => Promise<any>} withLock 改写期间持有的锁
 */
export function createState(home, withLock) {
  const path = join(home, 'state.json');
  /** @returns {ButlerState} */
  const read = () => {
    let raw = {};
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch { /* 不存在或损坏 */ }
    return {
      asked: raw?.asked ?? {}, error_reported: raw?.error_reported ?? {}, last_scan_at: raw?.last_scan_at ?? null, threads: raw?.threads ?? {},
      dispatch_failed: raw?.dispatch_failed ?? {},
    };
  };
  return {
    read,
    /** 加锁读改写：fn 直接修改传入的对象。 */
    update: (fn) => withLock(() => {
      const state = read();
      fn(state);
      writeJsonFile(path, state);
      return state;
    }),
  };
}
