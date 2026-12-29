// 本机配置（表格位置、字段 ID、我的 open_id、参数）和插件自带的建表模板。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ButlerError, ErrorCode } from './errors.js';
import { writeJsonFile } from './files.js';

/**
 * @typedef {Object} TableConfig
 * @property {string} table_id
 * @property {Record<string,string>} fields 英文名 → 字段 ID
 */

/**
 * @typedef {Object} ButlerConfig
 * @property {string} app_id 管家 Bot 的 App ID，同时是 lark-cli 的 --profile
 * @property {string} open_id 我在管家应用下的 open_id
 * @property {string} base_token
 * @property {string|null} url
 * @property {string} [p2p_chat_id] 管家单聊
 * @property {string} [backstage_chat_id] 管家后台群
 * @property {string} botmux_url
 * @property {string[]} [views_set] 已经设置过显示列的表。0.2.0 之前建的表格没有这一项，由 init --tidy 设置
 * @property {Record<'chats'|'shadows'|'todos'|'mine'|'runs', TableConfig>} tables
 * @property {Partial<typeof DEFAULT_SETTINGS>} settings
 */

/** 各项含义见设计文档第 7.1 节。 */
export const DEFAULT_SETTINGS = Object.freeze({
  max_chats: 30,
  miss_limit: 10,
  lookback_days: 3,
  include_external: false,
  scan_overdue_hours: 3,
  stale_hours: 4,
  max_dispatch: 3,
  due_limit: 3,
  max_review: 2,
});

export const DEFAULT_BOTMUX_URL = 'http://127.0.0.1:7891';

/** 本机目录：BUTLER_HOME 优先，默认 ~/.config/butler。 */
export function butlerHome(env = process.env) {
  return env.BUTLER_HOME || join(homedir(), '.config', 'butler');
}

export const configPath = (home) => join(home, 'config.json');

/** @returns {ButlerConfig|null} 文件不存在时返回 null；内容可能不完整，见 configProblems */
export function readConfig(home) {
  const path = configPath(home);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ButlerError(ErrorCode.NOT_INITIALIZED, `配置文件 ${path} 不是合法 JSON：${e.message}。修好它，或删除后用 butler init --bind 重新绑定`);
  }
}

/** @param {ButlerConfig} config */
export function writeConfig(home, config) {
  writeJsonFile(configPath(home), config);
}

export function loadTemplate() {
  const path = fileURLToPath(new URL('../config/tables.json', import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function mergeSettings(settings = {}) {
  return { ...DEFAULT_SETTINGS, ...settings };
}

/** 表格里还没有的群组列，「表.列」的中文名。0.2.0 之前建的表没有，缺了照常使用，只是不写群组。 */
export function missingGroupFields(config, template) {
  return Object.entries(template.tables).flatMap(([key, def]) => Object.entries(def.fields)
    .filter(([name, field]) => field.mirror && !config.tables[key].fields[name])
    .map(([, field]) => `${def.name}.${field.name}`));
}

/** 列出配置里缺的项；空数组表示完整。缺群组列不算，见 missingGroupFields。 */
export function configProblems(config, template) {
  const problems = ['app_id', 'open_id', 'base_token'].filter((key) => !config[key]);
  for (const [key, def] of Object.entries(template.tables)) {
    const table = config.tables?.[key];
    if (!table?.table_id) {
      problems.push(`tables.${key}`);
      continue;
    }
    for (const [field, { mirror }] of Object.entries(def.fields)) {
      if (!mirror && !table.fields?.[field]) problems.push(`tables.${key}.fields.${field}`);
    }
  }
  return problems;
}

/** 读取并校验配置：不存在或不完整都报 not_initialized。 */
export function requireConfig(home, template) {
  const config = readConfig(home);
  if (!config) {
    throw new ButlerError(ErrorCode.NOT_INITIALIZED, `找不到配置 ${configPath(home)}，请在管家单聊里说「初始化管家」`);
  }
  const problems = configProblems(config, template);
  if (problems.length) {
    throw new ButlerError(ErrorCode.NOT_INITIALIZED, `配置 ${configPath(home)} 缺少：${problems.join('、')}。执行 butler init --create 可补齐，不会另建表格`);
  }
  return config;
}
