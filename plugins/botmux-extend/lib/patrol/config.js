// 巡检配置：用户配置记录巡检表、助理 bot 和巡检参数；插件自带的模板描述新建时的表结构。见设计第 2.3 节、附录 C。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MuxError } from '../errors.js';
import { PatrolErrorCode } from './errors.js';

/**
 * @typedef {Object} PatrolSettings
 * @property {number} scan_days            只看最近几天有消息的群
 * @property {number} quiet_minutes        最后一条别人的消息在这么多分钟内，不插话
 * @property {number} daily_push_limit     每群每天最多推进几次（东八区自然日）
 * @property {number} goal_first_batch     目标为空的群，第一批只读这么多条
 * @property {number} goal_ask_days        建群满几天仍无目标时问 owner
 * @property {number} batch_max_messages   每批最多条数
 * @property {number} batch_max_chars      每批最多字数
 * @property {number} max_batches_per_chat 每轮每群最多读几批（由 subagent 遵守）
 * @property {number} max_chats_per_round  每轮最多处理几个群
 * @property {number} concurrency          同时运行的 subagent 数（由主 agent 遵守）
 * @property {number} history_max_pages    统计推进/提醒记录时最多往回翻几页（每页 50 条），读不完时 push/escalate 报 history_truncated
 * @property {number} escalate_dedup_days  同一事项在这么多天内只提醒一次
 * @property {{hours: string, weekends: boolean}} dnd 免打扰时段（东八区），hours 形如 "22:00-08:00"，空串表示不按小时
 */

/**
 * @typedef {Object} PatrolConfig
 * @property {string} base_token
 * @property {string} table_id
 * @property {Record<string,string>} fields 字段逻辑名 → 字段 ID
 * @property {string|null} [url]
 * @property {string} assistant_app_id
 * @property {string} [owner_open_id] 可选：助理应用下 owner 的 open_id，优先于 BOTMUX_OWNER_OPEN_ID
 * @property {Partial<PatrolSettings>} [settings]
 */

/** @type {PatrolSettings} */
export const DEFAULT_SETTINGS = Object.freeze({
  scan_days: 7,
  quiet_minutes: 120,
  daily_push_limit: 2,
  goal_first_batch: 10,
  goal_ask_days: 3,
  batch_max_messages: 200,
  batch_max_chars: 30000,
  max_batches_per_chat: 5,
  max_chats_per_round: 20,
  concurrency: 3,
  history_max_pages: 40,
  escalate_dedup_days: 7,
  dnd: Object.freeze({ hours: '22:00-08:00', weekends: true }),
});

/** 用户配置路径：MUXBOARD_PATROL_CONFIG 优先，默认 ~/.config/muxboard/patrol.json。 */
export function patrolConfigPath(env = process.env) {
  return env.MUXBOARD_PATROL_CONFIG || join(homedir(), '.config', 'muxboard', 'patrol.json');
}

/** @returns {PatrolConfig|null} 文件不存在时返回 null */
export function readPatrolConfig(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** @param {PatrolConfig} config */
export function writePatrolConfig(path, config) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
}

export function loadPatrolTemplate() {
  const path = fileURLToPath(new URL('../../config/patrol.json', import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** 缺的参数用默认值补上；dnd 单独合并，owner 只写了一半也能用。 */
export function mergeSettings(settings = {}) {
  return { ...DEFAULT_SETTINGS, ...settings, dnd: { ...DEFAULT_SETTINGS.dnd, ...(settings.dnd ?? {}) } };
}

/** 本地检查配置是否完整：模板里的每个字段都有字段 ID，且记了助理 bot。 */
export function checkPatrolConfig(config, template, path) {
  const missing = Object.keys(template.fields).filter((key) => !config.fields?.[key]);
  const problems = [];
  if (missing.length) {
    problems.push(`缺少字段：${missing.map((k) => `${k}（「${template.fields[k].name}」，类型 ${template.fields[k].type}）`).join('、')}`);
  }
  if (!config.assistant_app_id) problems.push('缺少 assistant_app_id');
  if (!config.base_token || !config.table_id) problems.push('缺少 base_token 或 table_id');
  if (!problems.length) return;
  throw new MuxError(PatrolErrorCode.PATROL_CONFIG_INCOMPLETE,
    `巡检配置 ${path} 不完整：${problems.join('；')}。可以重新执行 muxboard patrol init 补齐`);
}
