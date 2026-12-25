import { readFileSync } from 'node:fs';
import { ButlerError, ErrorCode } from './errors.js';

/** 不带取值的开关参数，出现即为 'true'。 */
const SWITCHES = ['help', 'create', 'backstage', 'tidy', 'open', 'due', 'here', 'by-me'];

/**
 * 解析命令行参数。`--key value` 和 `--key=value` 都支持；SWITCHES 里的参数不带取值；其余是位置参数。
 * @param {string[]} argv 不含 node 和脚本路径
 * @returns {{positionals: string[], flags: Record<string,string>}}
 */
export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    if (SWITCHES.includes(arg.slice(2))) {
      flags[arg.slice(2)] = 'true';
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new ButlerError(ErrorCode.INVALID_ARGS, `参数 ${arg} 缺少取值`);
    }
    flags[arg.slice(2)] = next;
    i++;
  }
  return { positionals, flags };
}

/** 出现 allowed 之外的参数就报错，避免拼错的参数被悄悄忽略。 */
export function checkFlags(flags, allowed) {
  const unknown = Object.keys(flags).filter((name) => !allowed.includes(name));
  if (unknown.length) {
    throw new ButlerError(ErrorCode.INVALID_ARGS, `不认识的参数 ${unknown.map((n) => `--${n}`).join('、')}，可用：${allowed.map((n) => `--${n}`).join('、')}`);
  }
}

export function requireFlag(flags, name) {
  const value = flags[name];
  if (value === undefined || value === '') {
    throw new ButlerError(ErrorCode.INVALID_ARGS, `缺少参数 --${name}`);
  }
  return value;
}

export function requirePositional(positionals, index, label) {
  const value = positionals[index];
  if (value === undefined || value === '') {
    throw new ButlerError(ErrorCode.INVALID_ARGS, `缺少参数 <${label}>`);
  }
  return value;
}

/** 文本参数；以 @ 开头时读文件。缺省时返回 undefined。 */
export function textFlag(flags, name) {
  const raw = flags[name];
  if (raw === undefined || !raw.startsWith('@')) return raw;
  try {
    return readFileSync(raw.slice(1), 'utf8');
  } catch (e) {
    throw new ButlerError(ErrorCode.INVALID_ARGS, `--${name} 指定的文件读不了：${e.message}`);
  }
}

/** 必填的 JSON 参数；以 @ 开头时读文件。 */
export function jsonFlag(flags, name = 'json') {
  requireFlag(flags, name);
  try {
    return JSON.parse(textFlag(flags, name));
  } catch (e) {
    if (e instanceof ButlerError) throw e;
    throw new ButlerError(ErrorCode.INVALID_ARGS, `--${name} 不是合法 JSON：${e.message}`);
  }
}
