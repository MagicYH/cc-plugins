// 生成不依赖外部资源的 HTML 报表。
import { KINDS, KIND_LABEL } from './classify.js';
import { summary, ranking, daily, mcpServers, fmtTime } from './stats.js';
import { inventory, namesOf, SOURCE_LABEL } from './inventory.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SERIES = { skill: 1, subagent: 2, mcp: 3, tool: 4 };

function dayList(rows, days) {
  const today = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const key = (d) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  let n = days;
  if (!n) {
    const first = rows[0]?.day;
    n = first ? Math.min(180, Math.ceil((today - new Date(first + 'T00:00:00')) / 86400000) + 1) : 30;
  }
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) out.push(key(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)));
  return out;
}

function trendSvg(rows, days) {
  const list = dayList(rows, days);
  const by = new Map(list.map((d) => [d, { skill: 0, subagent: 0, mcp: 0, tool: 0 }]));
  for (const r of rows) if (by.has(r.day)) by.get(r.day)[r.kind] = r.count;
  const totals = list.map((d) => KINDS.reduce((s, k) => s + by.get(d)[k], 0));
  const max = Math.max(1, ...totals);
  const W = 960; const H = 240; const L = 44; const B = 24; const T = 8;
  const plotW = W - L - 8; const plotH = H - B - T;
  const slot = plotW / list.length;
  const bw = Math.max(2, Math.min(24, slot - 2));
  const ticks = [0, Math.round(max / 2), max];
  let g = ticks.map((t) => {
    const y = T + plotH - (t / max) * plotH;
    return `<line class="grid" x1="${L}" x2="${W - 8}" y1="${y}" y2="${y}"/><text class="axis" x="${L - 6}" y="${y + 4}" text-anchor="end">${t}</text>`;
  }).join('');
  list.forEach((d, i) => {
    const x = L + i * slot + (slot - bw) / 2;
    let y = T + plotH;
    const v = by.get(d);
    const tip = `${d}  共 ${totals[i]}\n` + KINDS.map((k) => `${KIND_LABEL[k]}: ${v[k]}`).join('\n');
    const segs = KINDS.filter((k) => v[k] > 0);
    segs.forEach((k, j) => {
      const h = (v[k] / max) * plotH;
      y -= h;
      const top = j === segs.length - 1;
      const hh = Math.max(0, h - (j > 0 ? 2 : 0));
      g += top && hh > 4
        ? `<path class="s${SERIES[k]}" d="M${x},${y + hh} V${y + 4} q0,-4 4,-4 H${x + bw - 4} q4,0 4,4 V${y + hh} Z"/>`
        : `<rect class="s${SERIES[k]}" x="${x}" y="${y}" width="${bw}" height="${hh}"/>`;
    });
    g += `<rect class="hit" x="${L + i * slot}" y="${T}" width="${slot}" height="${plotH}" data-tip="${esc(tip)}"/>`;
    const every = Math.ceil(list.length / 10);
    if (i % every === 0 || i === list.length - 1) g += `<text class="axis" x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${d.slice(5)}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="每日调用量趋势">${g}</svg>`;
}

function rankTable(rows, kind) {
  if (!rows.length) return '<p class="empty">暂无数据</p>';
  const max = rows[0].count;
  return `<table><thead><tr><th>名称</th><th class="num">次数</th><th class="bar-col"></th><th class="num">失败</th><th>最近调用</th></tr></thead><tbody>${rows.map((r) => `
<tr><td class="name">${esc(r.name)}</td><td class="num">${r.count}</td>
<td class="bar-col"><span class="bar s${SERIES[kind]}" style="width:${Math.max(2, (r.count / max) * 100)}%"></span></td>
<td class="num">${r.failed || ''}</td><td class="muted">${fmtTime(r.last_ts).slice(5)}</td></tr>`).join('')}</tbody></table>`;
}

export function renderHtml(db, { days, project, now = Date.now() } = {}) {
  const s = summary(db, { days });
  const daysRows = daily(db, { days });
  const kindCount = Object.fromEntries(KINDS.map((k) => [k, 0]));
  for (const r of s.byKind) kindCount[r.kind] = r.count;
  const allRank = ranking(db, {});
  const used = new Set(allRank.map((r) => `${r.kind}:${r.name}`));
  const usedServers = new Set(mcpServers(db, {}).map((r) => r.server));
  const inv = inventory({ project });
  const never = inv.filter((i) => {
    if (i.kind === 'mcp') return !usedServers.has(i.server);
    return !namesOf(i).some((n) => used.has(`${i.kind}:${n}`));
  });
  const windowLabel = days ? `最近 ${days} 天` : '全部时间';
  const sections = KINDS.map((k) => `
<section class="card"><h2><span class="dot s${SERIES[k]}"></span>${KIND_LABEL[k]} 排行 <small>前 30</small></h2>
${rankTable(ranking(db, { days, kind: k, limit: 30 }), k)}</section>`).join('');
  const srv = mcpServers(db, { days });
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Toolstat 调用统计</title>
<style>
:root{color-scheme:light;--bg:#f6f6f4;--surface:#ffffff;--text:#191919;--text2:#666666;--line:#e4e4e0;--grid:#ececec;
--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--bg:#111111;--surface:#191919;--text:#efefef;--text2:#9c9c9c;--line:#2c2c2c;--grid:#262626;
--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#111111;--surface:#191919;--text:#efefef;--text2:#9c9c9c;--line:#2c2c2c;--grid:#262626;
--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 16px 48px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:0 0 12px;display:flex;align-items:center;gap:8px}
h2 small{color:var(--text2);font-weight:400}.sub{color:var(--text2);margin:0 0 20px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:16px}
.kpi,.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px 16px}.card{margin-bottom:16px;overflow-x:auto}
.kpi .v{font-size:26px;font-weight:600;font-variant-numeric:tabular-nums}.kpi .l{color:var(--text2);font-size:12px;display:flex;align-items:center;gap:6px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,480px),1fr));gap:16px}.grid2 .card{margin-bottom:0}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);white-space:nowrap}
th{color:var(--text2);font-weight:500;font-size:12px}td.name{max-width:260px;overflow:hidden;text-overflow:ellipsis}.num{text-align:right}.muted{color:var(--text2)}
.bar-col{width:30%;min-width:60px}.bar{display:block;height:8px;border-radius:0 4px 4px 0}
.dot{width:10px;height:10px;border-radius:50%;display:inline-block}.s1{background:var(--s1);fill:var(--s1)}.s2{background:var(--s2);fill:var(--s2)}.s3{background:var(--s3);fill:var(--s3)}.s4{background:var(--s4);fill:var(--s4)}
svg{width:100%;height:auto;display:block}.grid{stroke:var(--grid);stroke-width:1}.axis{fill:var(--text2);font-size:11px}.hit{fill:transparent}.hit:hover{fill:var(--text);fill-opacity:.06}
.legend{display:flex;gap:16px;flex-wrap:wrap;color:var(--text2);font-size:12px;margin-bottom:8px}.legend span{display:flex;align-items:center;gap:6px}
#tip{position:fixed;pointer-events:none;background:var(--surface);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font-size:12px;white-space:pre;box-shadow:0 4px 16px rgba(0,0,0,.15);display:none;z-index:9}
@media (max-width:600px){.bar-col{display:none}}
.empty{color:var(--text2)}details summary{cursor:pointer;color:var(--text2);margin-top:8px}.note{color:var(--text2);font-size:12px}
</style></head><body><main>
<h1>Claude Code 调用统计</h1>
<p class="sub">${windowLabel} · 数据起始 ${fmtTime(s.firstTs)} · 生成于 ${fmtTime(now)}</p>
<div class="kpis">
<div class="kpi"><div class="l">总调用</div><div class="v">${s.total}</div></div>
${KINDS.map((k) => `<div class="kpi"><div class="l"><span class="dot s${SERIES[k]}"></span>${KIND_LABEL[k]}</div><div class="v">${kindCount[k]}</div></div>`).join('')}
</div>
<section class="card"><h2>每日调用量</h2>
<div class="legend">${KINDS.map((k) => `<span><span class="dot s${SERIES[k]}"></span>${KIND_LABEL[k]}</span>`).join('')}</div>
${trendSvg(daysRows, days)}
<details><summary>表格视图</summary><table><thead><tr><th>日期</th>${KINDS.map((k) => `<th class="num">${KIND_LABEL[k]}</th>`).join('')}</tr></thead><tbody>
${[...new Set(daysRows.map((r) => r.day))].reverse().map((d) => `<tr><td>${d}</td>${KINDS.map((k) => `<td class="num">${daysRows.find((r) => r.day === d && r.kind === k)?.count || 0}</td>`).join('')}</tr>`).join('')}
</tbody></table></details></section>
<div class="grid2">${sections}</div>
<section class="card" style="margin-top:16px"><h2>MCP 服务器汇总</h2>
${srv.length ? `<table><thead><tr><th>服务器</th><th class="num">次数</th><th>最近调用</th></tr></thead><tbody>${srv.map((r) => `<tr><td class="name">${esc(r.server)}</td><td class="num">${r.count}</td><td class="muted">${fmtTime(r.last_ts)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">暂无数据</p>'}
</section>
<section class="card"><h2>可用但从未调用 <small>${never.length} 项</small></h2>
${never.length ? `<table><thead><tr><th>类型</th><th>名称</th><th>来源</th><th>状态</th></tr></thead><tbody>${never.map((i) => `<tr><td>${KIND_LABEL[i.kind]}</td><td class="name">${esc(i.name)}</td><td class="muted">${esc(SOURCE_LABEL[i.source] || i.source)}${i.plugin ? ' · ' + esc(i.plugin) : ''}</td><td class="muted">${esc(i.state)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">没有</p>'}
<p class="note">清单来自磁盘和配置文件，不含 Claude Code 内置的 skill 和 subagent。</p></section>
</main><div id="tip"></div>
<script>
const tip=document.getElementById('tip');
document.querySelectorAll('[data-tip]').forEach(el=>{
el.addEventListener('mousemove',e=>{tip.textContent=el.dataset.tip;tip.style.display='block';
const x=Math.min(e.clientX+12,innerWidth-tip.offsetWidth-8);tip.style.left=x+'px';tip.style.top=(e.clientY+12)+'px';});
el.addEventListener('mouseleave',()=>{tip.style.display='none';});});
</script></body></html>`;
}
