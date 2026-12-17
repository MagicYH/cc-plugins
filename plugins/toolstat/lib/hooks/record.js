#!/usr/bin/env node
// 记录调用的 hook：PostToolUse / PostToolUseFailure / UserPromptExpansion。
// 以 async 方式运行，不输出任何内容，任何错误都静默退出，不影响 Claude Code。
import { buildHookEvent } from '../record.js';
import { recordEvent } from '../db.js';

const mode = process.argv[2] || 'tool';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('end', async () => {
  try {
    const event = buildHookEvent(mode, JSON.parse(raw || '{}'));
    if (event) await recordEvent(event);
  } catch { /* 静默 */ }
  process.exit(0);
});
