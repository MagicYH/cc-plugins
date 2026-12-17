// 路径集中定义，测试时用环境变量重定向。
import os from 'node:os';
import path from 'node:path';

export function homeDir() {
  return process.env.TOOLSTAT_USER_HOME || os.homedir();
}

export function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(homeDir(), '.claude');
}

export function claudeJsonPath() {
  return process.env.TOOLSTAT_CLAUDE_JSON || path.join(homeDir(), '.claude.json');
}

export function statHome() {
  return process.env.TOOLSTAT_HOME || path.join(claudeDir(), 'toolstat');
}

export const dbPath = () => path.join(statHome(), 'toolstat.db');
export const pendingPath = () => path.join(statHome(), 'pending.jsonl');
export const trashDir = () => path.join(statHome(), 'trash');
export const userSettingsPath = () => path.join(claudeDir(), 'settings.json');
