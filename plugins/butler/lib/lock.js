// 本机文件锁，跨进程互斥。
//
// 取锁：先把 {pid, token, at} 写进临时文件，再用硬链接放到锁路径。硬链接在目标已存在时失败，
// 所以锁文件一出现内容就是完整的，不会有「建好了还没写进程号」的空档。
//
// 接管：持有者已退出时，不能「看到它死了就删」——两个等待者会先后删除，后删的可能删掉前一个刚拿到的新锁。
// 每把锁的 token 都是唯一的，要删 token 为 T 的锁，必须先用同样的方式拿到「T 的接管权」文件；
// 拿到后重读锁文件，仍是 T 才删。接管者自己中途退出时，接管权文件也是一把死锁，用同一个办法接着往下接管。
//
// 判断持有者死活：主机名和进程命名空间（botmux 沙盒会隔离进程号）都和自己相同时，看进程号；
// 不同时进程号没有可比性，改看心跳——持有者每 HEARTBEAT_MS 更新一次锁文件的修改时间，等待者在自己
// 持续轮询的过程中累计 STALE_MS 没见它变化才接管。只累计轮询时间，所以电脑休眠或两边时钟不一致不会误判。
//
// 同进程可重入：withLock 的回调里再次对同一把锁调用 withLock，直接执行。靠 AsyncLocalStorage 识别调用链，
// 同进程里互不相干的两个异步任务仍然互斥。

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { ButlerError, ErrorCode } from './errors.js';

export const LOCK_TIMEOUT_MS = 30_000;
const POLL_MS = 50;
/** 进程号可能被别的程序复用，持有者看起来活着时，每隔这么久核对一次它的启动时间。 */
const REUSE_CHECK_MS = 2_000;
const HEARTBEAT_MS = 2_000;
const STALE_MS = 20_000;

const HOST = hostname();
/** 进程命名空间，如 `pid:[4026531836]`；非 Linux 没有，为空。 */
const PID_NS = (() => {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return '';
  }
})();

/** 当前调用链持有的锁：路径 → {active}。 */
const held = new AsyncLocalStorage();

/** 原子地创建锁文件；已存在时返回 null。 */
function tryCreate(path) {
  const token = randomBytes(12).toString('hex');
  const tmp = `${path}.${token}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, host: HOST, ns: PID_NS, token, at: Date.now() }), { mode: 0o600 });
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

/** 锁里的进程号能不能在本进程里查。Linux 上读不到命名空间时，无法确认相同，按不能处理。 */
function sameNamespace(lock) {
  return lock.host === HOST && lock.ns === PID_NS && (PID_NS !== '' || process.platform !== 'linux');
}

/** 锁文件最近一次心跳；文件不存在时返回 null。 */
function heartbeatOf(path) {
  return statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;
}

/**
 * 心跳观察者：每次轮询调用一次，某把锁的心跳在观察期间累计 staleMs 没变化时返回 true。
 * 两次调用间隔太久（自己被挂起）时，只按 1 秒计。
 */
function createWatcher(staleMs) {
  const byToken = new Map();
  return (path, lock) => {
    const beat = heartbeatOf(path);
    const now = performance.now();
    const last = byToken.get(lock.token);
    const idle = last?.beat === beat ? last.idle + Math.min(now - last.seenAt, 1_000) : 0;
    byToken.set(lock.token, { beat, idle, seenAt: now });
    return idle >= staleMs;
  };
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

/**
 * 清掉持有者已退出的锁。只有拿到该锁接管权的进程会删除它，删除前重新确认锁没换、心跳也没恢复。
 * @param {number|null} beat 判定持有者已退出时的心跳
 * @param {ReturnType<typeof createWatcher>} watch 接管者在别的命名空间时，用来判断它的死活
 */
function removeDead(path, lock, beat, watch) {
  const claimPath = `${path}.${lock.token}.takeover`;
  const claim = tryCreate(claimPath);
  if (!claim) {
    const other = readLock(claimPath);
    const claimBeat = heartbeatOf(claimPath);
    if (other && (sameNamespace(other) ? !pidExists(other.pid) : watch(claimPath, other))) removeDead(claimPath, other, claimBeat, watch);
    return;
  }
  try {
    if (readLock(path)?.token === lock.token && heartbeatOf(path) === beat) rmSync(path);
  } finally {
    rmSync(claimPath, { force: true });
  }
}

/**
 * 持有锁执行 fn，返回它的结果；fn 抛错也会释放锁。
 * @param {string} path 锁文件路径
 * @param {() => any} fn
 */
export async function withLock(path, fn, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = STALE_MS, heartbeatMs = HEARTBEAT_MS } = {}) {
  const chain = held.getStore();
  if (chain?.get(path)?.active) return fn();

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const start = Date.now();
  let nextReuseCheck = start + REUSE_CHECK_MS;
  const watch = createWatcher(staleMs);
  let token;
  while (!(token = tryCreate(path))) {
    const lock = readLock(path);
    if (!lock) continue;
    const local = sameNamespace(lock);
    const beat = heartbeatOf(path);
    let dead = local ? !pidExists(lock.pid) : watch(path, lock);
    if (!dead && local && Date.now() >= nextReuseCheck) {
      dead = pidReused(lock);
      nextReuseCheck = Date.now() + REUSE_CHECK_MS;
    }
    if (dead) {
      removeDead(path, lock, beat, watch);
      if (readLock(path)?.token !== lock.token) continue;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new ButlerError(ErrorCode.LOCK_TIMEOUT, `${timeoutMs / 1000} 秒没拿到锁 ${path}，进程 ${lock.pid} 正在使用，请稍后重试`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  const mark = { active: true };
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch { /* 锁已被接管并删除 */ }
  }, heartbeatMs);
  heartbeat.unref();
  try {
    return await held.run(new Map([...(chain ?? []), [path, mark]]), fn);
  } finally {
    mark.active = false;
    clearInterval(heartbeat);
    if (readLock(path)?.token === token) rmSync(path);
  }
}
