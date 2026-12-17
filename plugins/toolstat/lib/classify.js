// 把一次工具调用归类为 skill / subagent / mcp / tool。

export function classifyTool(toolName, input = {}) {
  const name = String(toolName || '');
  if (name === 'Skill') {
    const skill = typeof input?.skill === 'string' && input.skill.trim() ? input.skill.trim() : '(unknown)';
    return { kind: 'skill', name: skill.replace(/^\//, '') };
  }
  if (name === 'Agent' || name === 'Task') {
    const type = typeof input?.subagent_type === 'string' && input.subagent_type.trim()
      ? input.subagent_type.trim() : 'general-purpose';
    return { kind: 'subagent', name: type };
  }
  if (name.startsWith('mcp__')) {
    const parts = name.slice(5).split('__');
    const server = parts[0] || '(unknown)';
    const tool = parts.slice(1).join('__') || '(unknown)';
    return { kind: 'mcp', name: `${server}/${tool}`, server, tool };
  }
  return { kind: 'tool', name: name || '(unknown)' };
}

// 用户直接输入的 /命令 展开（UserPromptExpansion）。
export function classifyExpansion(input = {}) {
  const cmd = String(input.command_name || '').replace(/^\//, '').trim();
  if (!cmd) return null;
  if (input.expansion_type === 'mcp_prompt') {
    const parts = cmd.replace(/^mcp__/, '').split(/__|:/);
    const server = parts[0] || '(unknown)';
    return { kind: 'mcp', name: `${server}/${parts.slice(1).join(':') || cmd}`, server, tool: parts.slice(1).join(':') };
  }
  return { kind: 'skill', name: cmd };
}

export const KINDS = ['skill', 'subagent', 'mcp', 'tool'];
export const KIND_LABEL = { skill: 'Skill', subagent: 'Subagent', mcp: 'MCP', tool: '内置工具' };
