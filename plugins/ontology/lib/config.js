// 本地文件：ontology.json（用户的 schema）、config.json（表格位置和字段 ID）、插件自带的模板。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { OntologyError, ErrorCode } from './errors.js';
import { validateSchema, buildTemplates } from './schema.js';

/**
 * @typedef {Object} TableConfig
 * @property {string} table_id
 * @property {Record<string,string>} fields 字段 key → 字段 ID。对象表的 key 带前缀：sys.<系统字段>、prop.<属性>、link.<关系名>
 */

/**
 * @typedef {Object} OntologyConfig
 * @property {string} base_token
 * @property {string|null} url
 * @property {number} auto_accept_threshold
 * @property {Record<string, TableConfig>} types   类型 key → 对象表
 * @property {Record<string, TableConfig>} system  candidates / proposals / provenance / questions
 */

export const DEFAULT_THRESHOLD = 0.8;

const dir = () => join(homedir(), '.config', 'ontology');

/** 配置路径：ONTOLOGY_CONFIG 优先，默认 ~/.config/ontology/config.json。 */
export function configPath(env = process.env) {
  return env.ONTOLOGY_CONFIG || join(dir(), 'config.json');
}

/** schema 路径：ONTOLOGY_SCHEMA 优先，默认 ~/.config/ontology/ontology.json。 */
export function schemaPath(env = process.env) {
  return env.ONTOLOGY_SCHEMA || join(dir(), 'ontology.json');
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new OntologyError(ErrorCode.CONFIG_INCOMPLETE, `${label} ${path} 不是合法 JSON：${e.message}`);
  }
}

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

/** @returns {OntologyConfig|null} 文件不存在时返回 null */
export function readConfig(path) {
  return existsSync(path) ? readJson(path, '配置文件') : null;
}

/** 读用户 schema；不存在时返回 null。 */
function readSchema(path) {
  return existsSync(path) ? readJson(path, 'schema 文件') : null;
}

function pluginFile(name) {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../config/${name}`, import.meta.url)), 'utf8'));
}

export const loadExampleSchema = () => pluginFile('ontology.example.json');
export const loadSystemTemplate = () => pluginFile('system-tables.json');

/** 读取并校验用户 schema，派生表模板。 */
export function loadSchema(path, system) {
  const schema = readSchema(path);
  if (!schema) throw new OntologyError(ErrorCode.NOT_INITIALIZED, `找不到 schema ${path}，请先执行 ontology init`);
  validateSchema(schema, system);
  return { schema, templates: buildTemplates(schema, system) };
}

/**
 * 读取并校验配置：不存在报 not_initialized；缺表或缺字段（通常是 schema 改过还没 provision）报 config_incomplete。
 * @param {ReturnType<import('./schema.js').buildTemplates>} templates
 */
export function requireConfig(path, templates) {
  const config = readConfig(path);
  if (!config?.base_token) {
    throw new OntologyError(ErrorCode.NOT_INITIALIZED, `找不到配置 ${path}，请先执行 ontology init`);
  }
  const problems = [];
  const check = (group, key, keys) => {
    const table = config[group]?.[key];
    if (!table?.table_id) return problems.push(`${group}.${key}`);
    for (const k of keys) if (!table.fields?.[k]) problems.push(`${group}.${key}.${k}`);
  };
  for (const [type, t] of Object.entries(templates.objects)) check('types', type, t.keys);
  for (const [key, t] of Object.entries(templates.system)) check('system', key, Object.keys(t.fields));
  if (problems.length) {
    throw new OntologyError(ErrorCode.CONFIG_INCOMPLETE, `配置 ${path} 缺少：${problems.join('、')}。schema 改过后执行 ontology provision 补建`);
  }
  return config;
}
