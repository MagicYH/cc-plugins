import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { configPath, readConfig, writeConfig, requireConfig, mergeSettings, DEFAULT_SETTINGS } from '../lib/config.js';
import { sampleConfig } from './helpers.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'feishu-inbox-cfg-')), 'sub', 'config.json');

test('配置路径：FEISHU_INBOX_CONFIG 优先，默认在 ~/.config/feishu-inbox', () => {
  assert.equal(configPath({ FEISHU_INBOX_CONFIG: '/x/c.json' }), '/x/c.json');
  assert.equal(configPath({}), join(homedir(), '.config', 'feishu-inbox', 'config.json'));
});

test('写入后能读回；不存在时返回 null', () => {
  const path = tmp();
  assert.equal(readConfig(path), null);
  writeConfig(path, sampleConfig());
  assert.deepEqual(readConfig(path), sampleConfig());
});

test('requireConfig：不存在报 not_initialized，缺字段报 config_incomplete', () => {
  const path = tmp();
  assert.throws(() => requireConfig(path), { code: 'not_initialized' });
  const config = sampleConfig();
  delete config.tables.todos.fields.todo_id;
  delete config.open_id;
  writeConfig(path, config);
  assert.throws(() => requireConfig(path), (e) => {
    assert.equal(e.code, 'config_incomplete');
    assert.match(e.message, /open_id/);
    assert.match(e.message, /tables\.todos\.fields\.todo_id/);
    return true;
  });
});

test('requireConfig：非法 JSON 报 config_incomplete', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'feishu-inbox-cfg-')), 'c.json');
  writeFileSync(path, '{');
  assert.throws(() => requireConfig(path), { code: 'config_incomplete' });
});

test('mergeSettings 用默认值补齐', () => {
  assert.deepEqual(mergeSettings({ max_chats: 5 }), { ...DEFAULT_SETTINGS, max_chats: 5 });
});
