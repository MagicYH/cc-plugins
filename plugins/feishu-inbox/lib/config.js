// 用户配置（表格位置、字段 ID、我的 open_id、扫描参数）和插件自带的建表模板。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { InboxError, ErrorCode } from './errors.js';

/**
 * @typedef {Object} TableConfig
 * @property {string} table_id
 * @property {Record<string,string>} fields 字段逻辑名 → 字段 ID
 */

/**
 * @typedef {Object} InboxConfig
 * @property {string} base_token
 * @property {string|null} url
 * @property {string} open_id 当前用户的 open_id
 * @property {{chats: TableConfig, digests: TableConfig, todos: TableConfig, runs: TableConfig}} tables
 * @property {Partial<Settings>} [settings]
 */

/**
 * @typedef {Object} Settings
 * @property {number} max_chats      每轮最多处理的候选群数
 * @property {number} miss_limit     连续多少个群没有新消息就停止扫描
 * @property {number} lookback_days  新群首次回看天数
 * @property {number} max_messages   每群每轮最多读多少条消息
 * @property {number} max_todos      每轮最多写入多少条待办
 * @property {number} push_silence_minutes 同一个群两次推进的最小间隔（分钟）
 * @property {number} push_daily_limit     每个群每天（北京时间自然日）最多推进几次
 * @property {number} quiet_start_hour     免打扰开始（北京时间，整点，含）
 * @property {number} quiet_end_hour       免打扰结束（北京时间，整点，不含）
 * @property {boolean} quiet_weekends      周末全天免打扰
 */

/** @type {Settings} */
export const DEFAULT_SETTINGS = Object.freeze({
  max_chats: 30,
  miss_limit: 10,
  lookback_days: 7,
  max_messages: 500,
  max_todos: 20,
  push_silence_minutes: 30,
  push_daily_limit: 3,
  quiet_start_hour: 22,
  quiet_end_hour: 8,
  quiet_weekends: true,
});

export const TABLE_KEYS = Object.freeze(['chats', 'digests', 'todos', 'runs']);

/** 配置路径：FEISHU_INBOX_CONFIG 优先，默认 ~/.config/feishu-inbox/config.json。 */
export function configPath(env = process.env) {
  return env.FEISHU_INBOX_CONFIG || join(homedir(), '.config', 'feishu-inbox', 'config.json');
}

/** @returns {InboxConfig|null} 文件不存在时返回 null */
export function readConfig(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new InboxError(ErrorCode.CONFIG_INCOMPLETE, `配置文件 ${path} 不是合法 JSON：${e.message}`);
  }
}

/** @param {InboxConfig} config */
export function writeConfig(path, config) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
}

export function loadTemplate() {
  const path = fileURLToPath(new URL('../config/tables.json', import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function mergeSettings(settings = {}) {
  return { ...DEFAULT_SETTINGS, ...settings };
}

/** 读取并校验配置：不存在报 not_initialized，缺表或缺字段报 config_incomplete。 */
export function requireConfig(path, template = loadTemplate()) {
  const config = readConfig(path);
  if (!config) {
    throw new InboxError(ErrorCode.NOT_INITIALIZED, `找不到配置 ${path}，请先执行 feishu-inbox init`);
  }
  const problems = [];
  if (!config.base_token) problems.push('base_token');
  if (!config.open_id) problems.push('open_id');
  for (const key of TABLE_KEYS) {
    const table = config.tables?.[key];
    if (!table?.table_id) {
      problems.push(`tables.${key}.table_id`);
      continue;
    }
    for (const field of Object.keys(template.tables[key].fields)) {
      if (!table.fields?.[field]) problems.push(`tables.${key}.fields.${field}`);
    }
  }
  if (problems.length) {
    throw new InboxError(ErrorCode.CONFIG_INCOMPLETE, `配置 ${path} 缺少：${problems.join('、')}。重新执行 feishu-inbox init 即可补齐（复用原表格，缺的列按模板补建）`);
  }
  return config;
}
