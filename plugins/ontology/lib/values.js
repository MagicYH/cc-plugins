// 提取结果里的属性值：按 schema 校验、转成写入格式、和已有值比较。
//
// 写入格式（P0 / P2 实测）：单选写 ["选项"]（也接受字符串，统一用数组，和读回格式一致）；日期写毫秒时间戳；
// 人员写 [{"id": "ou_..."}]；文本写字符串；数字写数字。

const optionNames = (def) => (def.options ?? []).map((o) => (typeof o === 'string' ? o : o.name));

/** "2026-12-20" 按东八区零点；其余交给 Date.parse；数字视为毫秒。 */
function parseDate(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const s = String(v).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00+08:00`) : Date.parse(s);
}

/**
 * 校验一个属性值并转成写入格式。
 * @param {object} def schema 里的属性定义（type、options、multiple）
 * @returns {{ok: true, write: any, display: any} | {ok: false, message: string}} display 用于比较、展示和溯源
 */
export function coerceProperty(def, value) {
  const fail = (message) => ({ ok: false, message });
  if (value === null || value === undefined || value === '') return fail('值为空');
  switch (def.type) {
    case 'text': {
      if (typeof value !== 'string' && typeof value !== 'number') return fail('需要字符串');
      const s = String(value).trim();
      return s ? { ok: true, write: s, display: s } : fail('值为空');
    }
    case 'number': {
      const n = Number(value);
      return Number.isFinite(n) && value !== true && value !== false ? { ok: true, write: n, display: n } : fail(`需要数字，收到 ${JSON.stringify(value)}`);
    }
    case 'select': {
      const opts = optionNames(def);
      const vals = def.multiple ? (Array.isArray(value) ? value : [value]) : [value];
      const bad = vals.filter((v) => !opts.includes(v));
      if (bad.length || (!def.multiple && Array.isArray(value))) {
        return fail(`选项 ${JSON.stringify(bad.length ? bad : value)} 不在 ${JSON.stringify(opts)} 里`);
      }
      return { ok: true, write: vals, display: def.multiple ? vals : vals[0] };
    }
    case 'datetime': {
      const ms = parseDate(value);
      return Number.isNaN(ms) ? fail(`无法解析日期 ${JSON.stringify(value)}`) : { ok: true, write: ms, display: new Date(ms).toISOString() };
    }
    case 'user': {
      const ids = (Array.isArray(value) ? value : [value]).map((v) => (typeof v === 'string' ? v : v?.id));
      if (!ids.length || ids.some((id) => !/^ou_[A-Za-z0-9]+$/.test(id ?? '')) || (!def.multiple && ids.length > 1)) {
        return fail(`需要飞书 open_id（ou_ 开头）${def.multiple ? '' : '，只能一个'}`);
      }
      return { ok: true, write: ids.map((id) => ({ id })), display: def.multiple ? ids : ids[0] };
    }
    case 'checkbox':
      return typeof value === 'boolean' ? { ok: true, write: value, display: value } : fail('需要 true 或 false');
    default:
      return fail(`不支持的属性类型 ${def.type}`);
  }
}

/** 已有值（readValue 的结果）是否为空。复选框未勾选视为空。 */
export function isEmptyValue(v) {
  return v === null || v === undefined || v === '' || v === false || (Array.isArray(v) && v.length === 0);
}

/** 已有值转成和 coerceProperty 的 display 同一形式，便于比较和展示。 */
export function displayOf(def, v) {
  if (isEmptyValue(v)) return null;
  if (def.type === 'user') return Array.isArray(v) ? v.map((u) => u.id) : v.id;
  if (def.type === 'datetime') return new Date(Date.parse(v)).toISOString();
  if (def.type === 'text') return String(v).trim();
  return v;
}

/** 已有值和新值（coerceProperty 的 display）是否相同。 */
export function sameValue(def, existing, display) {
  const a = displayOf(def, existing);
  if (Array.isArray(a) && Array.isArray(display)) return a.length === display.length && [...a].sort().join('\n') === [...display].sort().join('\n');
  return a === display;
}

/**
 * 新值是否已被已有值覆盖：多选是子集即可（新提到的选项都已在里面，视为再确认），其余同 sameValue。
 */
export function coveredBy(def, existing, display) {
  if (def.type === 'select' && def.multiple) {
    const have = new Set(displayOf(def, existing) ?? []);
    return (Array.isArray(display) ? display : [display]).every((v) => have.has(v));
  }
  return sameValue(def, existing, display);
}

/** 多选的并集（已有值在前、去重）；其余类型原样返回新值。 */
export function unionValue(def, existing, display) {
  if (!(def.type === 'select' && def.multiple)) return display;
  return [...new Set([...(displayOf(def, existing) ?? []), ...(Array.isArray(display) ? display : [display])])];
}
