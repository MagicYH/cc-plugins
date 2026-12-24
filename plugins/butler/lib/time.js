// 时间一律以毫秒时间戳传递，按北京时间显示；表格的时区也固定为 Asia/Shanghai。

const OFFSET_MS = 8 * 3600 * 1000;

const beijingIso = (ms) => new Date(ms + OFFSET_MS).toISOString();

/** 毫秒 → 北京时间 `YYYY-MM-DD HH:mm`。 */
export const formatTime = (ms) => beijingIso(ms).slice(0, 16).replace('T', ' ');

/** 毫秒 → 北京时间 `YYYY-MM-DD`。 */
export const formatDay = (ms) => beijingIso(ms).slice(0, 10);

/** 毫秒 → 北京时间 `YYYY-MM-DD HH:mm:ss.SSS`，用于表格筛选。 */
export const formatExact = (ms) => beijingIso(ms).slice(0, 23).replace('T', ' ');

/**
 * 解析时间文本：带时区的按时区，不带的按北京时间；只有日期时取当天 0 点。
 * @returns {number|null} 毫秒；不是合法时间时返回 null
 */
export function parseTime(text) {
  const m = /^(\d{4})[-/](\d{2})[-/](\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})?)?$/.exec(String(text).trim());
  if (!m) return null;
  const [, y, mo, d, time = '00:00', zone = '+08:00'] = m;
  const ms = Date.parse(`${y}-${mo}-${d}T${time}${zone}`);
  // 2026-02-31 这类日期会被顺延到下个月，这里拒绝
  if (Number.isNaN(ms) || new Date(Date.UTC(+y, +mo - 1, +d)).getUTCDate() !== +d) return null;
  return ms;
}
