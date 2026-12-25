// state.json：控制每天只问一次、只报一次。丢了最多多说一遍，所以读不出来就当空的。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonFile } from './files.js';

/**
 * @typedef {Object} ButlerState
 * @property {Record<string,string>} asked 编号 → 最近一次追问我的日期（YYYY-MM-DD）
 * @property {Record<string,string>} error_reported 「群 ID:错误码」或错误码 → 最近一次通知的日期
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
    return { asked: raw?.asked ?? {}, error_reported: raw?.error_reported ?? {} };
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
