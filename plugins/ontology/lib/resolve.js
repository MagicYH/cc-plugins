// 查重打分：归一化、字符二元组 Jaccard、粗筛片段、候选排序。纯函数，零依赖。

const STRIP = /[\s\p{P}]/gu;
const SPLIT = /[.:/\-_\s]+/u;

const chars = (s) => [...s];

export function normalize(str) {
  if (str == null) return '';
  return String(str).normalize('NFKC').toLowerCase().replace(STRIP, '');
}

function bigrams(s) {
  const cs = chars(s);
  const set = new Set();
  for (let i = 0; i < cs.length - 1; i++) set.add(cs[i] + cs[i + 1]);
  return set;
}

export function bigramJaccard(a, b) {
  if (chars(a).length < 2 || chars(b).length < 2) return a === b ? 1 : 0;
  const x = bigrams(a);
  const y = bigrams(b);
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / (x.size + y.size - inter);
}

export function fragments(name) {
  const out = new Set();
  for (const part of String(name ?? '').normalize('NFKC').split(SPLIT)) {
    const n = normalize(part);
    if (chars(n).length >= 2) out.add(n);
  }
  if (out.size > 0) return [...out];
  const whole = normalize(name);
  return chars(whole).length >= 2 ? [whole] : [];
}

const names = (o) => [o?.name, ...(o?.aliases ?? [])].map(normalize).filter((s) => s.length > 0);

function isExact(qs, rs) {
  return qs.some((q) => rs.includes(q));
}

export function scoreCandidate(query, record) {
  const qs = names(query);
  const rs = names(record);
  if (isExact(qs, rs)) return 1;
  let best = 0;
  for (const q of qs) for (const r of rs) best = Math.max(best, bigramJaccard(q, r));
  return best;
}

export function rankCandidates(query, records, { min = 0.6, top = 5 } = {}) {
  const qs = names(query);
  return (records ?? [])
    .map((record) => ({ record, score: scoreCandidate(query, record), exact: isExact(qs, names(record)) }))
    .filter((c) => c.score >= min)
    .sort((a, b) => b.score - a.score || Number(b.exact) - Number(a.exact))
    .slice(0, top);
}
