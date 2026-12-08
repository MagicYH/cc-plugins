// 人员消歧（设计 12.1）：用飞书用户搜索把人名换成 open_id。
//
// `lark-cli contact +search-user --queries "李雷,韩梅梅" --exclude-external-users --page-size 30 --format json`
// （需要 contact:user:search；2026-12-08 实测）：
// - --queries 一次最多 20 个名字；data.users[] 每条带 matched_query、open_id、localized_name、department、
//   enterprise_email、has_chatted；data.queries[] 每个名字一条 {query, has_more, error?}。
// - 搜索是关键词模糊匹配：搜「陈浩」会返回很多姓名含「陈浩」的人，所以只认 localized_name 和名字完全相同的；
//   该名字 has_more 为 true 时可能还有同名的人没返回，按「不唯一」处理。
// - 不自动挑人：恰好 1 个同名且 has_more 为 false 才算唯一，否则把命中的人列出来交给用户选。

import { chunk } from './table.js';

const QUERY_LIMIT = 20;
const same = (a, b) => String(a ?? '').normalize('NFKC').trim().toLowerCase() === String(b ?? '').normalize('NFKC').trim().toLowerCase();

/** 命中的人 → 候选里展示的摘要。 */
const brief = (u) => ({
  open_id: u.open_id,
  name: u.localized_name,
  department: u.department || null,
  email_prefix: (u.enterprise_email || u.email || '').split('@')[0] || null,
  has_chatted: !!u.has_chatted,
});

/**
 * @param {import('./lark.js').LarkRunner} run
 * @param {string[]} names
 * @returns {Promise<Map<string, {open_id: string|null, hits: object[], more: boolean, error?: string}>>}
 *   open_id 只在唯一命中时有值；hits 是同名的人；more 表示可能还有没返回的同名者。
 */
export async function searchPeople(run, names) {
  const out = new Map();
  const unique = [...new Set(names.map((n) => String(n).trim()).filter(Boolean))];
  for (const part of chunk(unique, QUERY_LIMIT)) {
    let data;
    try {
      data = await run(['contact', '+search-user', '--queries', part.join(','), '--exclude-external-users', '--page-size', '30', '--format', 'json']);
    } catch (e) {
      for (const n of part) out.set(n, { open_id: null, hits: [], more: false, error: e.message });
      continue;
    }
    const users = data?.users ?? [];
    for (const n of part) {
      const q = (data?.queries ?? []).find((x) => same(x.query, n)) ?? {};
      const hits = users.filter((u) => same(u.matched_query, n) && same(u.localized_name, n)).map(brief);
      const more = !!q.has_more;
      out.set(n, { open_id: hits.length === 1 && !more ? hits[0].open_id : null, hits, more, ...(q.error ? { error: q.error } : {}) });
    }
  }
  return out;
}
