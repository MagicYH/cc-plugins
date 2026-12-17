import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTool, classifyExpansion } from '../lib/classify.js';
import { buildHookEvent } from '../lib/record.js';

test('工具分类', () => {
  assert.deepEqual(classifyTool('Skill', { skill: 'toolkit:tech-doc' }), { kind: 'skill', name: 'toolkit:tech-doc' });
  assert.deepEqual(classifyTool('Agent', { subagent_type: 'Explore' }), { kind: 'subagent', name: 'Explore' });
  assert.deepEqual(classifyTool('Task', {}), { kind: 'subagent', name: 'general-purpose' });
  assert.deepEqual(classifyTool('mcp__plugin_x_srv__do__it'), { kind: 'mcp', name: 'plugin_x_srv/do__it', server: 'plugin_x_srv', tool: 'do__it' });
  assert.deepEqual(classifyTool('Bash', { command: 'ls' }), { kind: 'tool', name: 'Bash' });
});

test('用户输入的斜杠命令', () => {
  assert.deepEqual(classifyExpansion({ command_name: '/toolkit:tech-doc', expansion_type: 'slash_command' }), { kind: 'skill', name: 'toolkit:tech-doc' });
  assert.equal(classifyExpansion({}), null);
  assert.equal(classifyExpansion({ command_name: 'srv:prompt', expansion_type: 'mcp_prompt' }).kind, 'mcp');
});

test('hook 事件：失败标记和稳定 ID', () => {
  const e = buildHookEvent('tool-failure', { tool_name: 'Bash', tool_use_id: 'toolu_1', session_id: 's' }, 1000);
  assert.equal(e.id, 'toolu_1');
  assert.equal(e.failed, 1);
  const a = buildHookEvent('expansion', { command_name: 'x', session_id: 's' }, 5);
  const b = buildHookEvent('expansion', { command_name: 'x', session_id: 's' }, 5);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^exp:/);
});
