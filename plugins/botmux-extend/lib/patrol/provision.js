// 巡检表的新建、绑定、校验和授权。新建复用 lib/provision.js（巡检表没有关联字段，正好适用）。
// 命令同 lib/provision.js 顶部说明：base +field-list / +field-create / +base-get、drive +member-add。
// 实测：bot 建表后 lark-cli 会自动给当前登录用户加 full_access；授权 owner 仍显式执行一次。

import { provisionBoard } from '../provision.js';
import { MuxError } from '../errors.js';
import { PatrolErrorCode } from './errors.js';

export { provisionBoard as createPatrolBase };

/** 从表格链接或 token 里取 base token。 */
export function parseBaseToken(input) {
  const m = /\/base\/([A-Za-z0-9]+)/.exec(input ?? '');
  if (m) return m[1];
  if (/^[A-Za-z0-9]+$/.test(input ?? '')) return input;
  throw new MuxError(PatrolErrorCode.INVALID_ARGS, `--bind 需要多维表格链接或 token，收到：${input}`);
}

async function listFields(run, baseToken, tableId) {
  const { fields = [] } = await run(['base', '+field-list', '--base-token', baseToken, '--table-id', tableId]);
  return fields;
}

/**
 * 纯函数：按列名把模板字段对到已有字段。
 * @returns {{fields: Record<string,string>, missing: string[], conflicts: string[]}}
 */
export function matchFields(template, existing) {
  const byName = new Map(existing.map((f) => [f.name, f]));
  const fields = {};
  const missing = [];
  const conflicts = [];
  for (const [key, def] of Object.entries(template.fields)) {
    const found = byName.get(def.name);
    if (!found) missing.push(key);
    else if (typeof found.type === 'string' && found.type !== def.type) {
      conflicts.push(`「${def.name}」应为 ${def.type}，实际是 ${found.type}`);
    } else fields[key] = found.id;
  }
  return { fields, missing, conflicts };
}

/** 绑定已有表：不改已有列，缺的列补建，同名但类型不对时报错。 */
export async function bindPatrolTable(run, template, baseToken, tableId) {
  const first = matchFields(template, await listFields(run, baseToken, tableId));
  if (first.conflicts.length) {
    throw new MuxError(PatrolErrorCode.PATROL_CONFIG_INCOMPLETE, `表里的列类型不对：${first.conflicts.join('；')}。请在表里改名或删掉这些列后重试`);
  }
  let { fields } = first;
  if (first.missing.length) {
    const defs = first.missing.map((key) => template.fields[key]);
    await run(['base', '+field-create', '--base-token', baseToken, '--table-id', tableId, '--json', JSON.stringify(defs)]);
    const second = matchFields(template, await listFields(run, baseToken, tableId));
    if (second.missing.length) {
      throw new MuxError(PatrolErrorCode.PATROL_CONFIG_INCOMPLETE, `补建后仍缺字段：${second.missing.map((k) => template.fields[k].name).join('、')}`);
    }
    fields = second.fields;
  }
  const info = await run(['base', '+base-get', '--base-token', baseToken]);
  return { base_token: baseToken, table_id: tableId, fields, url: info?.base?.url ?? null };
}

/** 已有配置：确认配置里的字段 ID 还在表里。 */
export async function verifyPatrolTable(run, config, template) {
  const ids = new Set((await listFields(run, config.base_token, config.table_id)).map((f) => f.id));
  const gone = Object.keys(template.fields).filter((key) => !ids.has(config.fields[key]));
  if (gone.length) {
    throw new MuxError(PatrolErrorCode.PATROL_CONFIG_INCOMPLETE,
      `巡检表里找不到这些列：${gone.map((k) => template.fields[k].name).join('、')}。可删除配置后执行 muxboard patrol init --bind 重新绑定`);
  }
}

export async function grantOwner(run, baseToken, ownerOpenId) {
  await run([
    'drive', '+member-add', '--token', baseToken, '--type', 'bitable',
    '--member-type', 'openid', '--member-id', ownerOpenId, '--perm', 'full_access', '--yes',
  ]);
}

/** 飞书报错是否是缺权限（错误码 99991672/99991679 或消息里有 scope/permission）。 */
export function isPermissionError(err) {
  return err instanceof MuxError && /99991672|99991679|scope|permission|权限/i.test(err.message);
}
