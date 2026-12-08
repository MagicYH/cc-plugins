// 全局稳定 ID：类型前缀 + "_" + 8 位 base36，例如 psm_k3m9x2a7。创建后不变，CLI 一律以它为主键。

import { randomBytes } from 'node:crypto';
import { OntologyError, ErrorCode } from './errors.js';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const OID = /^([a-z]{2,8})_([0-9a-z]{8})$/;

/** @param {(n: number) => Uint8Array} random 测试里可替换 */
export function newOid(prefix, random = randomBytes) {
  const bytes = random(8);
  let tail = '';
  for (const b of bytes) tail += ALPHABET[b % 36];
  return `${prefix}_${tail}`;
}

/** 按前缀找 oid 所属类型；格式不对或前缀未定义时报 invalid_args。 */
export function typeOfOid(schema, oid) {
  const m = OID.exec(oid ?? '');
  const type = m && Object.keys(schema.types).find((t) => schema.types[t].prefix === m[1]);
  if (!type) {
    const prefixes = Object.entries(schema.types).map(([t, d]) => `${d.prefix}（${t}）`).join('、');
    throw new OntologyError(ErrorCode.INVALID_ARGS, `「${oid}」不是有效的 oid，格式为 <前缀>_<8 位字母数字>，前缀：${prefixes}`);
  }
  return type;
}
