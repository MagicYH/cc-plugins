// 本机文件锁，跨进程互斥。
//
// 取锁：先把 {pid, token, at} 写进临时文件，再用硬链接放到锁路径。硬链接在目标已存在时失败，
// 所以锁文件一出现内容就是完整的，不会有「建好了还没写进程号」的空档。
//
// 接管：持有者已退出时，不能「看到它死了就删」——两个等待者会先后删除，后删的可能删掉前一个刚拿到的新锁。
// 每把锁的 token 都是唯一的，要删 token 为 T 的锁，必须先用同样的方式拿到「T 的接管权」文件；
// 拿到后重读锁文件，仍是 T 才删。接管者自己中途退出时，接管权文件也是一把死锁，用同一个办法接着往下接管。
//
// 同进程可重入：withLock 的回调里再次对同一把锁调用 withLock，直接执行。靠 AsyncLocalStorage 识别调用链，
// 同进程里互不相干的两个异步任务仍然互斥。

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ButlerError, ErrorCode } from './errors.js';

export const LOCK_TIMEOUT_MS = 30_000;
const POLL_MS = 50;
/** 进程号可能被别的程序复用，持有者看起来活着时，每隔这么久核对一次它的启动时间。 */
const REUSE_CHECK_MS = 2_000;

/** 当前调用链持有的锁：路径 → {active}。 */
const held = new AsyncLocalStorage();

/** 原子地创建锁文件；已存在时返回 null。 */
function tryCreate(path) {
  const token = randomBytes(12).toString('hex');
  const tmp = `${path}.${token}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, token, at: Date.now() }), { mode: 0o600 });
  try {
    linkSync(tmp, path);
    return token;
  } catch (e) {
    if (e.code === 'EEXIST') return null;
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readLock(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new ButlerError(ErrorCode.LOCK_TIMEOUT, `锁文件 ${path} 内容损坏：${e.message}。确认没有 butler 命令在运行后删除它`);
  }
}

function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** 占着这个进程号的程序是不是在加锁之后才启动的，是就说明原持有者已退出。查不到时按仍存活处理。 */
function pidReused({ pid, at }) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return Date.parse(out.trim()) > at + 2_000;
  } catch {
    return false;
  }
}

/** 清掉持有者已退出的锁。只有拿到该锁接管权的进程会删除它。 */
function removeDead(path, lock) {
  const claimPath = `${path}.${lock.token}.takeover`;
  const claim = tryCreate(claimPath);
  if (!claim) {
    const other = readLock(claimPath);
    if (other && !pidExists(other.pid)) removeDead(claimPath, other);
    return;
  }
  try {
    if (readLock(path)?.token === lock.token) rmSync(path);
  } finally {
    rmSync(claimPath, { force: true });
  }
}

/**
 * 持有锁执行 fn，返回它的结果；fn 抛错也会释放锁。
 * @param {string} path 锁文件路径
 * @param {() => any} fn
 */
export async function withLock(path, fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const chain = held.getStore();
  if (chain?.get(path)?.active) return fn();

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const start = Date.now();
  let nextReuseCheck = start + REUSE_CHECK_MS;
  let token;
  while (!(token = tryCreate(path))) {
    const lock = readLock(path);
    if (!lock) continue;
    let dead = !pidExists(lock.pid);
    if (!dead && lock.pid !== process.pid && Date.now() >= nextReuseCheck) {
      dead = pidReused(lock);
      nextReuseCheck = Date.now() + REUSE_CHECK_MS;
    }
    if (dead) {
      removeDead(path, lock);
      if (readLock(path)?.token !== lock.token) continue;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new ButlerError(ErrorCode.LOCK_TIMEOUT, `${timeoutMs / 1000} 秒没拿到锁 ${path}，进程 ${lock.pid} 正在使用，请稍后重试`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  const mark = { active: true };
  try {
    return await held.run(new Map([...(chain ?? []), [path, mark]]), fn);
  } finally {
    mark.active = false;
    if (readLock(path)?.token === token) rmSync(path);
  }
}
