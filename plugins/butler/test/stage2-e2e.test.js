// 第二阶段端到端：派活、办事、决定、改派。和第一阶段一样，命令和 JSON 都从技能文档里取，只换示例里的编号和群 ID。
// 触发接口由一个独立进程里的假服务接收，因为执行命令时本进程是阻塞的。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const servers = [];
after(() => servers.forEach((s) => s.kill()));

/** 技能文档里的代码块：block 按包含的文字取一整块，line 按开头取一行，inline 确认正文里有这条命令。 */
function skill(name) {
  const text = readFileSync(at(`../skills/${name}/SKILL.md`), 'utf8').replace(/^> ?/gm, '');
  const blocks = [...text.matchAll(/^( *)```\w*\n([\s\S]*?)^ *```$/gm)].map(([, indent, body]) => body.replace(new RegExp(`^${indent}`, 'gm'), ''));
  const only = (found, what) => {
    assert.equal(found.length, 1, `${name} 里应当恰好有一处「${what}」，实际 ${found.length} 处`);
    return found[0];
  };
  return {
    block: (part) => only(blocks.filter((b) => b.includes(part)), part),
    line: (start) => only([...new Set(blocks.flatMap((b) => b.split('\n')).filter((l) => l.startsWith(start)))], start),
    inline: (command) => {
      assert.ok(text.includes(`\`${command}\``), `${name} 里没有「${command}」`);
      return command;
    },
  };
}
const setup = skill('butler-setup');
const scan = skill('butler-scan');
const route = skill('butler-route');
const work = skill('butler-work');

const PAY = 'oc_5ad11d72b830411d72b836c20';
const Q_REFUND = 'om_dc13264520392913993dd051dba21dcf';
/** 技能文档里的示例影子群。 */
const SHADOW = 'oc_c84d20e7f1a95b36';

const message = (id, text, minutesAgo, sender = 'ou_li', extra = {}) => ({
  message_id: id, chat_id: PAY, create_time: String(Date.now() - minutesAgo * 60_000), msg_type: 'text', message_position: 318,
  sender: { id: sender, sender_type: 'user' }, mentions: [{ key: '@_user_1', id: 'ou_me', name: '我' }],
  body: { content: JSON.stringify({ text }) }, ...extra,
});

/** 假的触发接口：请求逐行记进文件。 */
async function triggerServer(logPath) {
  const code = `const { appendFileSync } = require('node:fs');
    require('node:http').createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; }).on('end', () => {
        const ok = req.headers.authorization === 'Bearer bmx_test';
        if (ok && req.method === 'POST') appendFileSync(process.argv[1], body + '\\n');
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok ? { ok: true, triggerId: 'trg_1', action: 'queued' } : { ok: false, error: 'unauthorized' }));
      });
    }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`;
  const child = spawn(process.execPath, ['-e', code, logPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  servers.push(child);
  const [port] = await once(child.stdout, 'data');
  return `http://127.0.0.1:${String(port).trim()}`;
}

async function world({ people = [{ member_id: 'ou_li', name: '李强' }], bots = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'butler-stage2-'));
  const home = join(dir, '.config', 'butler');
  const statePath = join(dir, 'lark.json');
  const triggers = join(dir, 'triggers.jsonl');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, target] of [['butler', '../bin/butler'], ['lark-cli', './fake-lark-cli.mjs'], ['botmux', './fake-botmux.mjs']]) {
    chmodSync(at(target), 0o755);
    symlinkSync(at(target), join(bin, name));
  }
  writeFileSync(statePath, JSON.stringify({
    chats: [], userChats: [{ chat_id: PAY, name: '支付重构' }], names: { [PAY]: '支付重构' },
    members: { [PAY]: { users: [{ member_id: 'ou_me', name: '我' }, ...people], bots } },
    messages: { [PAY]: [message(Q_REFUND, '@_user_1 昨天退款失败的 30 笔是什么原因？', 60)] },
  }));
  const base = {
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, HOME: dir, BUTLER_HOME: home, FAKE_LARK_STATE: statePath,
    BOTMUX_LARK_APP_ID: 'cli_butler',
  };
  const real = (text, ids = {}) => Object.entries({ '/tmp/butler': join(dir, 'round'), ...ids }).reduce((s, [from, to]) => s.replaceAll(from, to), text);
  /** 某个群里的管家会话。 */
  const session = (chatId) => {
    const sh = (text, ids) => {
      const r = spawnSync('bash', ['-c', real(text, ids)], { encoding: 'utf8', env: { ...base, BOTMUX_CHAT_ID: chatId } });
      assert.equal(r.stderr, '');
      return r;
    };
    const run = (text, ids) => {
      const { stdout } = sh(text, ids);
      return JSON.parse(stdout.slice(stdout.search(/^\{/m)));
    };
    return {
      sh,
      ok: (text, ids) => {
        const out = run(text, ids);
        assert.equal(out.ok, true, JSON.stringify(out.error));
        return out.data;
      },
      fails: (text, code, ids) => assert.equal(run(text, ids).error?.code, code),
    };
  };
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const p2p = session('oc_p2p');
  p2p.ok(setup.line('butler init --app-id "$BOTMUX_LARK_APP_ID" --create'));
  const url = await triggerServer(triggers);
  const configPath = join(home, 'config.json');
  const config = () => JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...config(), botmux_url: url, p2p_chat_id: 'oc_p2p' }));
  writeFileSync(join(home, 'trigger-token'), 'bmx_test\n', { mode: 0o600 });
  const table = (name) => {
    const { table_id: id, fields } = config().tables[name];
    return { fields, records: (s) => s.tables.find((t) => t.id === id).records };
  };
  const edit = (change) => {
    const s = state();
    change(s);
    writeFileSync(statePath, JSON.stringify(s));
  };
  return {
    dir, real, session, p2p, state, edit,
    triggers: () => (existsSync(triggers) ? readFileSync(triggers, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    row: (name, id) => {
      const { fields, records } = table(name);
      const cells = records(state()).map((r) => r.cells).find((c) => c[fields.id] === id);
      return Object.fromEntries(Object.entries(fields).map(([key, f]) => [key, [cells[f] ?? null].flat()[0]]));
    },
    editRow: (name, id, values) => edit((s) => {
      const { fields, records } = table(name);
      const record = records(s).find((r) => r.cells[fields.id] === id);
      for (const [key, value] of Object.entries(values)) record.cells[fields[key]] = value;
    }),
  };
}

const patrol = (w) => {
  const fixed = w.p2p.ok(route.line('butler reconcile')).fixed;
  return { fixed, ...w.p2p.ok(route.line('butler todo list --due')) };
};

test('群消息的待办：巡检派活 → 影子群办 → 待决定 → 就地继续 → 待回复 → 自动关闭', async () => {
  const w = await world();
  const { p2p } = w;
  assert.equal(p2p.ok(setup.inline('butler init')).dispatch.ok, true);

  // 扫描记下待办
  const { run_id: runId } = p2p.ok(scan.line('butler scan'));
  const ids = { 'scan-20261224-1010': runId };
  assert.equal(p2p.sh(scan.block('rm -rf /tmp/butler/scan-*'), ids).status, 0);
  const DIR = '/tmp/butler/scan-20261224-1010';
  writeFileSync(w.real(`${DIR}/${PAY}-todo.json`, ids), scan.block('"title": "排查 12-23 退款失败的 30 笔",\n    "evidence"'));
  const [{ id }] = p2p.ok(scan.line('butler todo add'), ids).items;

  // 巡检：派出去，影子群自动建好
  const due = patrol(w);
  assert.deepEqual([due.todos.map((t) => t.id), due.deferred, due.fixed], [[id], 0, []]);
  const B = { 'B-7K2M': id };
  const sent = p2p.ok(route.line('butler dispatch B-7K2M'), B);
  assert.equal(sent.shadow_created, true);
  assert.match(sent.work_chat_name, /^\[影子\] 支付重构 836c20$/);
  const [trigger] = w.triggers();
  assert.deepEqual([trigger.target.chatId, trigger.options.suppressFinalOutput], [sent.work_chat_id, true]);
  assert.match(trigger.instruction, new RegExp(`butler-work.*${id}`));
  assert.deepEqual(patrol(w).todos, []);

  // 办事群：开工、看背景、记代码目录、写进展
  const at1 = { ...B, [SHADOW]: sent.work_chat_id };
  const shadow = w.session(sent.work_chat_id);
  assert.equal(shadow.ok(work.line('butler todo show'), at1).should_work, true);
  assert.equal(shadow.sh(work.block('start.md'), at1).status, 0);
  assert.match(w.state().sent.at(-1), new RegExp(`^【${id}】开始`));
  assert.equal(shadow.ok(work.block('--around'), at1).count, 1);
  assert.equal(shadow.ok(work.line('butler shadow update oc_c84d20e7f1a95b36 --code-dir'), at1).code_dir, '/data/code/pay-refund');
  shadow.ok(work.line('butler todo update B-7K2M --progress'), at1);
  const shown = shadow.ok(work.line('butler todo show'), at1);
  assert.deepEqual([shown.code_dir, shown.todo.dispatch_count ?? 0], ['/data/code/pay-refund', 0]);

  // 转待决定：停手，我在影子群里选了 A，就地继续，不再触发
  const { id: decision, todo_status: waiting } = shadow.ok(work.block('"kind": "待决定"'), at1);
  assert.equal(waiting, '等我处理');
  assert.equal(shadow.ok(work.line('butler todo show'), at1).should_work, false);
  assert.deepEqual(p2p.ok(route.line('butler report list')).new.map((m) => m.id), [decision]);
  const decided = work.block('--decision "选 A：请财务人工补退"').split('\n');
  assert.equal(shadow.ok(decided[0], { ...at1, 'M-4T9X': decision }).todo_status, '进行中');
  assert.equal(shadow.ok(decided[1], at1).trigger_id, null);
  const resumed = shadow.ok(work.line('butler todo show'), at1);
  assert.deepEqual([resumed.should_work, resumed.todo.decision], [true, '选 A：请财务人工补退']);
  assert.equal(w.triggers().length, 1);

  // 等别人 → 扫描看到材料，改回待派发 → 巡检再派，还是同一个群
  shadow.ok(work.line('butler todo update B-7K2M --status 等别人'), { ...at1, '2026-12-25 15:00': '2099-01-01 15:00' });
  assert.deepEqual(patrol(w).todos, []);
  w.edit((s) => s.messages[PAY].push(message('om_material', '对账单发你了', 10)));
  p2p.ok(scan.line('butler todo update'), { ...B, om_7a31c0de: 'om_material' });
  assert.deepEqual(patrol(w).todos.map((t) => t.id), [id]);
  const again = p2p.ok(route.line('butler dispatch B-7K2M'), B);
  assert.deepEqual([again.work_chat_id, again.shadow_created, again.previous_work_chat_id], [sent.work_chat_id, false, null]);

  // 待回复 → 我在群里引用回复 → 扫描关闭，两张表都结束
  const { id: reply } = shadow.ok(work.block('"kind": "待回复"'), at1);
  w.edit((s) => s.messages[PAY].push(message('om_7a31c0de', '30 笔都是渠道超时', 1, 'ou_me', { parent_id: Q_REFUND })));
  writeFileSync(w.real(`${DIR}/${PAY}-close-1.txt`, ids), '你已答复：都是渠道超时');
  assert.equal(p2p.ok(scan.line('butler mine update'), { ...ids, 'M-4T9X': reply }).todo_status, '已完成');
  assert.deepEqual([w.row('todos', id).status, w.row('mine', reply).status], ['已完成', '已完成']);
  assert.equal(shadow.ok(work.line('butler todo show'), at1).should_work, false);
  assert.deepEqual(p2p.ok(route.line('butler report list')).closed.map((c) => c.id), [id]);
  rmSync(w.dir, { recursive: true, force: true });
});

test('我直接派的：新建影子群、结果推到单聊、第二件选已有的群；改派后旧群停手；连派没进展转给我', async () => {
  const w = await world();
  const { p2p } = w;
  const direct = route.block('"source": "我直接派的"');
  const [{ id: first }] = p2p.ok(direct).items;
  p2p.fails(route.line('butler dispatch B-7K2M'), 'need_target', { 'B-7K2M': first });
  assert.deepEqual(p2p.ok(route.line('butler shadow list')).shadows, []);
  const made = p2p.ok(route.inline('butler dispatch B-9D4K --new "日志平台迁移" --purpose "日志平台迁移的排查和跟进"'), { 'B-9D4K': first });
  assert.equal(made.work_chat_name, `[影子] 日志平台迁移 ${first.slice(2)}`);

  // 办完：写结果，推到单聊，巡检不再重复报
  const logs = w.session(made.work_chat_id);
  logs.ok(work.block('result.md'), { 'B-9D4K': first });
  assert.ok(logs.ok(work.inline('butler report push B-9D4K'), { 'B-9D4K': first }).message_id);
  assert.deepEqual(p2p.ok(route.line('butler report list')).closed, []);

  // 影子群里就地接一件新任务
  const [{ id: extra }] = logs.ok(work.block('"source": "我直接派的"')).items;
  assert.equal(logs.ok(work.inline('butler dispatch B-2N8P --here'), { 'B-2N8P': extra }).work_chat_id, made.work_chat_id);
  assert.equal(logs.ok(work.line('butler todo show'), { 'B-7K2M': extra }).should_work, true);

  // 第二件派到已有的群，再改派到另一个群
  const task = (title) => p2p.ok(direct.replace('列出日志平台迁移还没完成的服务', title).replace('查下日志平台迁移还差哪些服务', title)).items[0].id;
  const second = task('核对网关超时配置');
  const other = p2p.ok(route.inline('butler dispatch B-9D4K --new "日志平台迁移" --purpose "日志平台迁移的排查和跟进"'), { 'B-9D4K': task('梳理支付网关告警'), 日志平台迁移: '支付网关' });
  assert.equal(p2p.ok(route.line('butler shadow list')).shadows.length, 2);
  const to = route.inline('butler dispatch B-9D4K --to oc_c84d20e7f1a95b36');
  assert.equal(p2p.ok(to, { 'B-9D4K': second, [SHADOW]: made.work_chat_id }).shadow_created, false);
  const moved = p2p.ok(route.inline('butler dispatch B-7K2M --to oc_c84d20e7f1a95b36'), { 'B-7K2M': second, [SHADOW]: other.work_chat_id });
  assert.equal(moved.previous_work_chat_id, made.work_chat_id);
  const notice = p2p.sh(route.block('已转走'), { oc_91be7d40c2f8a6e3: made.work_chat_id, 'B-7K2M': second });
  assert.equal(notice.status, 0);
  assert.equal(logs.ok(work.line('butler todo show'), { 'B-7K2M': second }).should_work, false);
  logs.fails(work.line('butler todo update B-7K2M --progress'), 'not_work_chat', { 'B-7K2M': second });

  // 已连派两次，第三次后仍没进展：转给我决定；选「再办一次」后又能派
  w.editRow('todos', second, { dispatch_count: 3 });
  const B = { 'B-7K2M': second };
  p2p.fails(route.line('butler dispatch B-7K2M'), 'dispatch_limit', B);
  const { id: ask } = p2p.ok(route.block('limit.json'), B);
  const answer = route.inline('butler mine update M-4T9X --status 已完成 --decision "选 A" --by-me');
  assert.equal(p2p.ok(answer, { 'M-4T9X': ask }).todo_status, '进行中');
  assert.equal(p2p.ok(route.line('butler dispatch B-7K2M'), B).work_chat_id, other.work_chat_id);
  rmSync(w.dir, { recursive: true, force: true });
});

test('只有我和 Bot 的群：管家自动进群 → 开工 → 待决定 → 群里拍板 → 追问其他 Bot → 下轮扫描不自记 → 完成', async () => {
  const w = await world({ people: [], bots: [{ member_id: 'ou_deploy', app_id: 'cli_deploy', name: '部署助手' }] });
  const { p2p } = w;
  const round = () => {
    const ids = { 'scan-20261224-1010': p2p.ok(scan.line('butler scan')).run_id };
    assert.equal(p2p.sh(scan.block('rm -rf /tmp/butler/scan-*'), ids).status, 0);
    return ids;
  };
  const DIR = '/tmp/butler/scan-20261224-1010';
  const ids = round();
  writeFileSync(w.real(`${DIR}/${PAY}-todo.json`, ids), scan.block('"title": "排查 12-23 退款失败的 30 笔",\n    "evidence"'));
  const [{ id }] = p2p.ok(scan.line('butler todo add'), ids).items;
  const B = { 'B-7K2M': id };

  // 派活：用我的身份拉管家进群，不建影子群；单聊告诉我一次
  assert.deepEqual(patrol(w).todos.map((t) => t.id), [id]);
  const sent = p2p.ok(route.line('butler dispatch B-7K2M'), B);
  assert.deepEqual([sent.work_chat_id, sent.shadow_created, sent.joined], [PAY, false, true]);
  assert.deepEqual(w.state().calls.filter((c) => c.args[1] === 'chat.members').map((c) => c.as), ['user']);
  assert.equal(w.triggers()[0].target.chatId, PAY);
  assert.deepEqual(p2p.ok(route.line('butler report list')).joined.map((j) => [j.chat_id, j.chat_name]), [[PAY, '支付重构']]);
  assert.equal(p2p.ok(`${route.inline('butler report done --joined')} ${PAY}`).joined, 1);
  assert.deepEqual(p2p.ok(route.line('butler report list')).joined, []);
  w.edit((s) => s.chats.push({ chat_id: PAY, name: '支付重构' }));

  // 群里开工、转我拍板、就地继续
  const group = w.session(PAY);
  const shown = group.ok(work.line('butler todo show'), B);
  assert.deepEqual([shown.should_work, shown.work_chat_type], [true, '只有 Bot 的群']);
  assert.equal(group.sh(work.block('start.md'), B).status, 0);
  const { id: decision } = group.ok(work.block('"kind": "待决定"'), B);
  const decided = work.block('--decision "选 A：请财务人工补退"').split('\n');
  group.ok(decided[0], { ...B, 'M-4T9X': decision });
  assert.equal(group.ok(decided[1], B).work_chat_id, PAY);

  // 问部署助手：没进展的次数由命令管着，复查满 2 次就不能再等，要转给我
  const ask = work.block('ask.md');
  const later = { ...B, '2026-12-25 15:00': '2099-01-01 15:00' };
  assert.equal(group.ok(ask, later).status, '等别人');
  w.editRow('todos', id, { review_at: Date.now() - 1000, review_count: 1 });
  assert.equal(p2p.ok(route.line('butler dispatch B-7K2M'), B).work_chat_id, PAY);
  group.fails(ask, 'review_limit', later);

  // 它有了实质回复：就地接着办，次数重新算
  const butler = { sender: { id: 'cli_butler', sender_type: 'app' }, mentions: [] };
  w.edit((s) => s.messages[PAY].push(
    message('om_ask', `【${id}】泳道部署到哪一步了`, 9, 'cli_butler', butler),
    message('om_reply', '部署好了', 8, 'cli_deploy', { sender: { id: 'cli_deploy', sender_type: 'app' }, parent_id: 'om_ask', mentions: [] }),
    message('om_mine', '选 A', 7, 'ou_me', { parent_id: 'om_ask', mentions: [] }),
  ));
  w.editRow('todos', id, { status: '等别人', review_at: Date.now() + 9e6 });
  const resume = work.block('--status 待派发 --evidence-message').split('\n');
  group.ok(resume[0], { ...B, om_7a31c0de: 'om_reply' });
  group.ok(resume[1], B);
  assert.deepEqual([w.row('todos', id).status, w.row('todos', id).review_count], ['进行中', 0]);

  // 下一轮扫描：管家的话有标记，也不能拿来关闭
  const next = round();
  assert.equal(p2p.ok(scan.line('butler messages'), next).substantive_count, 3);
  const { messages } = JSON.parse(readFileSync(w.real(`${DIR}/${PAY}.json`, next), 'utf8'));
  assert.deepEqual(messages.slice(-3).map((m) => [m.id, m.from_butler, m.reply_to]), [['om_ask', true, undefined], ['om_reply', undefined, 'om_ask'], ['om_mine', undefined, 'om_ask']]);
  p2p.fails(`butler todo update ${id} --status 已完成 --result 好了 --evidence-message om_ask`, 'invalid_args');

  group.ok(work.block('result.md'), { 'B-9D4K': id });
  assert.equal(w.row('todos', id).status, '已完成');
  // 有同事进群：改回源群的说话方式
  w.edit((s) => s.members[PAY].users.push({ member_id: 'ou_li', name: '李强' }));
  assert.equal(group.ok(work.inline('butler chat type')).type, '源群');
  rmSync(w.dir, { recursive: true, force: true });
});
