import { readFileSync } from 'node:fs';
import { OntologyError, ErrorCode } from './errors.js';

/** 不带取值的开关参数，出现即为 'true'。 */
const SWITCHES = ['help', 'provenance', 'dry-run', 'stale', 'rebuild-verified', 'backfill-keys'];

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
      throw new OntologyError(ErrorCode.INVALID_ARGS, `参数 ${arg} 缺少取值`);
    }
    flags[arg.slice(2)] = next;
    i++;
  }
  return { positionals, flags };
}

export function requireFlag(flags, name) {
  const value = flags[name];
  if (value === undefined || value === '') {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `缺少参数 --${name}`);
  }
  return value;
}

export function requirePositional(positionals, index, label) {
  const value = positionals[index];
  if (value === undefined || value === '') {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `缺少参数 <${label}>`);
  }
  return value;
}

/** 可选的非负整数参数；缺省时返回 fallback。 */
export function intFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const n = Number(flags[name]);
  if (!Number.isInteger(n) || n < 0) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `--${name} 需要非负整数，收到：${flags[name]}`);
  }
  return n;
}

/** 读 --json 或 --file 里的 JSON。 */
export function readJsonInput(flags, label) {
  let text = flags.json;
  if (text === undefined && flags.file !== undefined) {
    try {
      text = readFileSync(flags.file, 'utf8');
    } catch (e) {
      throw new OntologyError(ErrorCode.INVALID_ARGS, `读不了 ${flags.file}：${e.message}`);
    }
  }
  if (text === undefined) throw new OntologyError(ErrorCode.INVALID_ARGS, `缺少参数 --json 或 --file（${label}）`);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new OntologyError(ErrorCode.INVALID_ARGS, `${label} 不是合法 JSON：${e.message}`);
  }
}
