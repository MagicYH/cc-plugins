// 测试环境：每个测试文件用独立的临时 HOME 和 TOOLSTAT_HOME。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function setupEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolstat-test-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  process.env.TOOLSTAT_USER_HOME = home;
  process.env.TOOLSTAT_HOME = path.join(root, 'stat');
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.TOOLSTAT_CLAUDE_JSON;
  return { root, home, claude: path.join(home, '.claude'), project: path.join(root, 'proj') };
}

export function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

export const skillMd = (name, desc = 'd') => `---\nname: ${name}\ndescription: ${desc}\n---\n正文\n`;
