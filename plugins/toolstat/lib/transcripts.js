// 从 Claude Code 会话记录（~/.claude/projects/**/*.jsonl）补历史调用。
import fs from 'node:fs';
import path from 'node:path';
import { classifyTool } from './classify.js';
import { claudeDir } from './paths.js';
import { insertEvents } from './db.js';

// 内置斜杠命令，不是 skill，导入时跳过。
const BUILTIN_COMMANDS = new Set(('add-dir agents artifacts bug clear compact config context cost doctor exit export '
  + 'fast feedback help hooks ide init install-github-app login logout mcp memory model output-style permissions '
  + 'plugin plugins privacy-settings release-notes resume rewind sandbox skills status statusline tasks '
  + 'terminal-setup theme todos upgrade usage vim workflows remote-control').split(' '));

const CMD_RE = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
  return '';
}

// 解析一个会话记录文件，返回事件列表（纯函数，便于测试）。
export function parseTranscript(text) {
  const tools = [];
  const commands = [];
  const failedIds = new Set();
  const localCommandParents = new Set();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const content = o?.message?.content;
    if (o.type === 'system' && o.subtype === 'local_command' && o.parentUuid) localCommandParents.add(o.parentUuid);
    if (o.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_use' || !b.id) continue;
        tools.push({
          id: b.id, ts: Date.parse(o.timestamp) || 0, session_id: o.sessionId, cwd: o.cwd,
          ...classifyTool(b.name, b.input), failed: 0, source: 'import',
        });
      }
    }
    if (o.type === 'user') {
      if (Array.isArray(content)) {
        for (const b of content) if (b?.type === 'tool_result' && b.is_error && b.tool_use_id) failedIds.add(b.tool_use_id);
      }
      const m = CMD_RE.exec(textOf(content));
      if (m && o.uuid) {
        commands.push({
          uuid: o.uuid, id: `cmd:${o.uuid}`, ts: Date.parse(o.timestamp) || 0, session_id: o.sessionId, cwd: o.cwd,
          kind: 'skill', name: m[1], failed: 0, source: 'import',
        });
      }
    }
  }
  for (const t of tools) if (failedIds.has(t.id)) t.failed = 1;
  const cmds = commands
    .filter((c) => !localCommandParents.has(c.uuid) && !BUILTIN_COMMANDS.has(c.name))
    .map(({ uuid, ...rest }) => rest);
  return [...tools, ...cmds];
}

function* walkJsonl(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkJsonl(p);
    else if (e.isFile() && e.name.endsWith('.jsonl')) yield p;
  }
}

// 导入全部会话记录。hook 已记录过的同一次斜杠命令（同会话、同名、2 分钟内）不重复计。
export function importTranscripts(db, root = path.join(claudeDir(), 'projects')) {
  const dupCheck = db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND kind = ? AND name = ?
    AND source = 'hook' AND id LIKE 'exp:%' AND ABS(ts - ?) < 120000 LIMIT 1`);
  const before = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  let files = 0;
  let parsed = 0;
  for (const file of walkJsonl(root)) {
    files += 1;
    let events;
    try { events = parseTranscript(fs.readFileSync(file, 'utf8')); } catch { continue; }
    events = events.filter((e) => !e.id.startsWith('cmd:') || !dupCheck.get(e.session_id ?? null, e.kind, e.name, e.ts));
    parsed += events.length;
    insertEvents(db, events);
  }
  const after = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  return { files, parsed, added: after - before };
}
