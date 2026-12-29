// 调用 botmux 的触发接口，让某个群里的管家会话开工。请求和错误的形状按 botmux v3.96.0 核对，成功返回由真机实测。
//
// 触发凭证在 <本机目录>/trigger-token，由我在本机终端生成。它的内容不进任何输出、错误和日志。

import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { ButlerError, ErrorCode } from './errors.js';

const TIMEOUT_MS = 15_000;

const tokenPath = (home) => join(home, 'trigger-token');

const howTo = (path) => `请在本机终端执行（会话里不能生成）：(umask 077; botmux token create --name butler --scopes trigger --ttl 365d --json | grep -oE 'bmx_[A-Za-z0-9_-]+' | head -1 > ${path})`;

const failed = (message) => new ButlerError(ErrorCode.TRIGGER_FAILED, message);

/** 读触发凭证；缺失、权限过宽、内容不对时抛 trigger_failed，说明里不带内容。 */
export function readToken(home) {
  const path = tokenPath(home);
  let mode;
  let token;
  try {
    ({ mode } = statSync(path));
    token = readFileSync(path, 'utf8').trim();
  } catch (e) {
    throw failed(e.code === 'ENOENT' ? `还没有触发凭证 ${path}，不能派活。${howTo(path)}` : `触发凭证 ${path} 读不了：${e.code}`);
  }
  if (process.platform !== 'win32' && mode & 0o077) throw failed(`触发凭证 ${path} 别的用户也能读，请执行：chmod 600 ${path}`);
  if (!/^bmx_[\w-]+$/.test(token)) throw failed(`触发凭证 ${path} 的内容不对，请重新生成。${howTo(path)}`);
  return token;
}

/**
 * 发一次请求。agent: false 让它每次新建连接，也不走环境变量里的代理：请求发往本机。
 * @returns {Promise<{status: number, body: any, text: string}>}
 */
function request(ctx, token, method, path, payload) {
  const url = new URL(path, ctx.config.botmux_url);
  const body = payload && JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method,
      agent: false,
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) },
      signal: AbortSignal.timeout(ctx.triggerTimeoutMs ?? TIMEOUT_MS),
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch { /* 不是 JSON，下面按原文处理 */ }
        resolve({ status: res.statusCode, body: parsed, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** 连都没连上，请求肯定没送到。 */
const NOT_SENT = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'];
const badToken = (home) => `botmux 不接受触发凭证，可能已过期、被吊销或没有 trigger 权限。${howTo(tokenPath(home))}`;

/** 群里的会话收到的指令。butler 不在 PATH 里，怎么执行由技能说明。 */
const instructionOf = (id) => `按 butler-work 技能处理管家待办 ${id}。先看它现在该不该由本群办，不该办就直接停止。用 botmux send 发消息时，不 @ 谁就要带 --no-mention。`;

/**
 * 让群里的管家会话处理一条待办。
 * @returns {Promise<{trigger_id: string|null}|{not_in_chat: true}>} not_in_chat 表示管家不在这个群
 *   明确没送到抛 trigger_failed；不知道有没有送到抛 trigger_unknown。
 */
export async function triggerTurn(ctx, chatId, todoId) {
  const token = readToken(ctx.home);
  let res;
  try {
    res = await request(ctx, token, 'POST', '/api/trigger', {
      source: { type: 'webhook' },
      target: { kind: 'turn', botId: ctx.config.app_id, chatId },
      instruction: instructionOf(todoId),
      envelope: { format: 'json', sourceName: 'butler', trusted: false },
      options: { suppressFinalOutput: true },
    });
  } catch (e) {
    const reason = e.code ?? e.name;
    if (NOT_SENT.includes(e.code)) throw failed(`连不上 botmux（${ctx.config.botmux_url}，${reason}），没有派出去。请确认 botmux 在运行`);
    throw new ButlerError(ErrorCode.TRIGGER_UNKNOWN, `触发 ${todoId} 没有等到回应（${reason}），不知道有没有送到`);
  }
  const { status, body, text } = res;
  // 新会话返回 queued，已有会话返回 delivered，都算送到
  if (status === 200 && body?.ok === true) return { trigger_id: body.triggerId ?? null };
  const code = body?.errorCode ?? body?.error ?? '';
  if (status === 403 && [code, body?.error, body?.detail].includes('bot_not_in_chat')) return { not_in_chat: true };
  // 回应里万一带回了请求头，去掉凭证
  const detail = `HTTP ${status} ${(body?.error ?? text).toString().slice(0, 300)}`.replaceAll(token, '***');
  if (status === 401 || status === 403) throw failed(`${badToken(ctx.home)}（${detail}）`);
  // 503 是没有可用的会话进程；其他 5xx 可能是转交之后才断的
  if (status >= 500 && status !== 503) throw new ButlerError(ErrorCode.TRIGGER_UNKNOWN, `触发 ${todoId} 时 botmux 出错，不知道有没有送到：${detail}`);
  throw failed(`触发 ${todoId} 失败：${detail}`);
}

/**
 * 能不能派活：凭证文件正常，botmux 在运行并且接受它。查的是一个不存在的会话，不会触发任何事。
 * @returns {Promise<string|undefined>} 有问题时返回说明
 */
export async function checkTrigger(ctx) {
  try {
    const token = readToken(ctx.home);
    const { status } = await request(ctx, token, 'GET', '/api/sessions/butler-check/trigger-result');
    return status === 401 || status === 403 ? badToken(ctx.home) : undefined;
  } catch (e) {
    return e instanceof ButlerError ? e.message : `连不上 botmux（${ctx.config.botmux_url}，${e.code ?? e.name}），请确认它在运行`;
  }
}
