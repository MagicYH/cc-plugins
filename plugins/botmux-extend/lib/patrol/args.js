import { parseArgs } from '../args.js';

/** patrol 子命令里不带取值的开关。lib/args.js 的开关表是固定的，这里先把它们改写成 --x=true 再解析。 */
const PATROL_SWITCHES = ['attention', 'help'];

/**
 * @param {string[]} argv patrol 之后的参数，第一个是子命令
 * @returns {{command: string|undefined, positionals: string[], flags: Record<string,string>}}
 */
export function parsePatrolArgs(argv) {
  const normalized = argv.map((arg, i) => {
    const name = arg.startsWith('--') ? arg.slice(2) : null;
    if (!name || !PATROL_SWITCHES.includes(name)) return arg;
    const next = argv[i + 1];
    // update 的 --attention 不带值；其余情况保持原样（--attention=xxx 不经过这里）
    return next === undefined || next.startsWith('--') || name === 'attention' ? `--${name}=true` : arg;
  });
  return parseArgs(normalized);
}
