// 第一阶段端到端：执行的命令和 JSON 全部从三份技能文档里取，只把示例的编号、运行 ID、临时目录换成实际值。
// 文档里没有的命令取不到，测试就失败，所以文档和代码对不上时这里会报错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));

/** 一份技能：block 取含有某段文字的整个代码块，line 取代码块里的一行，inline 取正文里反引号中的命令。 */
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

const PAY = 'oc_5ad11d72b830411d72b836c20';
const ORDER = 'oc_order';
const Q_REFUND = 'om_dc13264520392913993dd051dba21dcf';
const Q_DATE = 'om_4f0b7c2e91d84a53b6c1e7a0d9f32b18';

function message(chatId, id, text, minutesAgo, sender = 'ou_li') {
  return {
    message_id: id, chat_id: chatId, create_time: String(Date.now() - minutesAgo * 60_000), msg_type: 'text', message_position: 318,
    sender: { id: sender, sender_type: 'user' }, mentions: [{ key: '@_user_1', id: 'ou_me', name: '我' }],
    body: { content: JSON.stringify({ text }) },
  };
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'butler-stage1-'));
  const home = join(dir, '.config', 'butler');
  const statePath = join(dir, 'lark.json');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, target] of [['butler', '../bin/butler'], ['lark-cli', './fake-lark-cli.mjs'], ['botmux', './fake-botmux.mjs']]) {
    chmodSync(at(target), 0o755);
    symlinkSync(at(target), join(bin, name));
  }
  writeFileSync(statePath, JSON.stringify({
    chats: [{ chat_id: PAY, name: '支付重构' }],
    userChats: [{ chat_id: PAY, name: '支付重构' }, { chat_id: ORDER, name: '订单中台' }],
    members: Object.fromEntries([PAY, ORDER].map((id) => [id, { users: [{ member_id: 'ou_me', name: '我' }, { member_id: 'ou_li', name: '李强' }], bots: [] }])),
    messages: {
      [PAY]: [
        message(PAY, Q_REFUND, '@_user_1 昨天退款失败的 30 笔是什么原因？', 60),
        message(PAY, Q_DATE, '@_user_1 周五能给联调时间吗？', 50),
      ],
      [ORDER]: [message(ORDER, 'om_plan', '@_user_1 同意的话麻烦把退款方案改成 A 版', 40)],
    },
  }));

  const env = {
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, HOME: dir, BUTLER_HOME: home, FAKE_LARK_STATE: statePath,
    BOTMUX_CHAT_TYPE: 'p2p', BOTMUX_CHAT_ID: 'oc_p2p', BOTMUX_LARK_APP_ID: 'cli_butler',
  };
  /** 文档里的示例值 → 实际值；/tmp/butler 换成本测试的目录，不碰本机真正的扫描临时文件。 */
  const real = (text, ids = {}) => Object.entries({ '/tmp/butler': join(dir, 'round'), ...ids })
    .reduce((s, [from, to]) => s.replaceAll(from, to), text);
  /** 用 bash 执行文档里的命令，返回 {code, stdout}。 */
  const sh = (text, ids) => {
    const r = spawnSync('bash', ['-c', real(text, ids)], { encoding: 'utf8', env });
    assert.equal(r.stderr, '');
    return { code: r.status, stdout: r.stdout };
  };
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const setState = (change) => {
    const s = state();
    change(s);
    writeFileSync(statePath, JSON.stringify(s));
  };
  const config = () => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  return {
    sh, state, setState, config, home, real,
    ok: (text, ids) => {
      const out = JSON.parse(sh(text, ids).stdout);
      assert.equal(out.ok, true, JSON.stringify(out.error));
      return out.data;
    },
    fails: (text, code, ids) => assert.equal(JSON.parse(sh(text, ids).stdout).error.code, code),
    save: (path, text, ids) => writeFileSync(real(path, ids), real(text, ids)),
    /** 直接改表格，相当于我在飞书里手工改。 */
    editTable: (table, id, values) => setState((s) => {
      const { table_id: tableId, fields } = config().tables[table];
      const record = s.tables.find((t) => t.id === tableId).records.find((r) => r.cells[fields.id] === id);
      for (const [key, value] of Object.entries(values)) record.cells[fields[key]] = value;
    }),
    rows: (table) => {
      const { table_id: tableId, fields } = config().tables[table];
      return state().tables.find((t) => t.id === tableId).records
        .map(({ cells }) => Object.fromEntries(Object.entries(fields).map(([key, id]) => [key, [cells[id] ?? null].flat()[0]])));
    },
  };
}

const DIR = '/tmp/butler/scan-20261224-1010';

/** 初始化：第 1、2、4、5、6、7 步。 */
function initialize(w) {
  w.fails(setup.line('butler init --backstage'), 'not_initialized');
  w.fails(setup.inline('butler init'), 'not_initialized');
  assert.equal(w.sh(setup.block('SCOPES=')).code, 0);
  assert.ok(w.state().scopes.includes('im:message.group_msg:get_as_user'));
  const created = w.ok(setup.line('butler init --app-id "$BOTMUX_LARK_APP_ID" --create'));
  assert.equal(created.action, 'created');
  assert.equal(w.ok(setup.line('butler init --app-id "$BOTMUX_LARK_APP_ID" --create')).action, 'reused');
  assert.equal(w.ok(setup.line('butler init --app-id "$BOTMUX_LARK_APP_ID" --bind'), { 'https://acme.feishu.cn/base/BascnQ3nLx8yVtK2': created.url }).action, 'bound');
  w.ok(setup.line('butler init --backstage'));
  const schedule = setup.block('BACKSTAGE=');
  assert.equal(w.sh(schedule).code, 0);
  const listed = w.sh(setup.inline('botmux schedule list')).stdout;
  assert.match(listed, /^oc_backstage 10 .*【管家扫描】.*\noc_p2p 40 .*【管家巡检】/);
  const checked = w.ok(setup.inline('butler init'));
  assert.equal(checked.action, 'checked');
  assert.deepEqual(checked.checks.filter((c) => !c.ok), []);
  assert.equal(w.state().writes.filter((x) => x === '+base-create').length, 1);
}

/** 开始一轮扫描，返回这一轮的编号替换表和群列表。 */
function startScan(w) {
  const data = w.ok(scan.line('butler scan'));
  const ids = { 'scan-20261224-1010': data.run_id };
  assert.equal(w.sh(scan.block('rm -rf /tmp/butler/scan-*'), ids).code, 0);
  return { ids, chats: data.chats.map((c) => c.chat_id), data };
}

/** 写日志并收尾：第 4、5 步。 */
function endScan(w, ids, counts) {
  const run = { ...JSON.parse(scan.block('"kind": "扫描"')), errors: [], ...counts };
  w.save(`${DIR}/run.json`, JSON.stringify(run), ids);
  assert.deepEqual(w.ok(scan.line('butler log --json'), ids), { run_id: ids['scan-20261224-1010'] });
  assert.equal(w.sh(scan.block(`rm -rf ${DIR}\n`), ids).code, 0);
  assert.ok(!existsSync(w.real(DIR, ids)));
}

const SUMMARY = `## 群用途与参与者\n支付重构项目协调群\n## 关键引用\n- 李强问退款失败原因 ${Q_REFUND}`;

test('三份技能里的命令原样走一遍：初始化 → 扫描 → 巡检 → 用户答复 → 重跑不重复 → 自动关闭 → 忽略群', () => {
  const w = world();
  initialize(w);

  // ---------- 扫描两个群 ----------
  const first = startScan(w);
  assert.deepEqual([first.chats, first.data.deferred, first.data.errors], [[PAY, ORDER], 0, []]);
  const { ids } = first;
  const inOrder = { ...ids, [PAY]: ORDER };
  const read = scan.line('butler messages');
  const listTodos = scan.line('butler todo list --open --chat-id');
  const listMine = scan.line('butler mine list --open --chat-id');
  const addTodo = scan.line('butler todo add');
  const addMine = scan.line('butler mine add');
  const commit = scan.line('butler commit');
  const todoJson = scan.block('"title": "排查 12-23 退款失败的 30 笔",\n    "evidence"');
  const mineJson = scan.block('"kind": "待回复"');

  const stats = w.ok(read, ids);
  assert.deepEqual([stats.count, stats.substantive_count, stats.has_more], [2, 2, false]);
  const [refund] = JSON.parse(readFileSync(w.real(`${DIR}/${PAY}.json`, ids), 'utf8')).messages;
  assert.deepEqual([refund.sender, refund.mentions_me, refund.text], ['李强', true, JSON.parse(todoJson)[0].evidence]);
  assert.deepEqual([w.ok(listTodos, ids).todos, w.ok(listMine, ids).items], [[], []]);
  w.save(`${DIR}/${PAY}-todo.json`, todoJson, ids);
  const [{ result, id: refundTodo }] = w.ok(addTodo, ids).items;
  assert.equal(result, 'created');
  w.save(`${DIR}/${PAY}-mine-1.json`, mineJson, ids);
  const { id: reply } = w.ok(addMine, ids);
  w.save(`${DIR}/${PAY}-summary.md`, SUMMARY, ids);
  const committed = w.ok(commit, ids);
  assert.deepEqual([committed.unread, committed.summary_updated], [false, true]);
  assert.ok(w.rows('chats')[0].summary.endsWith(`${Q_REFUND} https://applink.feishu.cn/client/chat/open?openChatId=${PAY}&position=318`));

  // 第二个群：要我表态，后面还有活
  w.ok(read, inOrder);
  const [example] = JSON.parse(todoJson);
  w.save(`${DIR}/${PAY}-todo.json`, JSON.stringify([{ ...example, message_id: 'om_plan', title: '把退款方案改成 A 版' }]), inOrder);
  const planTodo = w.ok(addTodo, inOrder).items[0].id;
  w.save(`${DIR}/${PAY}-mine-1.json`, scan.block('"kind": "待决定"'), { ...inOrder, 'B-7K2M': planTodo });
  const decision = w.ok(addMine, inOrder);
  assert.deepEqual([decision.result, decision.todo_status], ['created', '等我处理']);
  assert.equal(w.ok(addMine, inOrder).result, 'existed');
  w.save(`${DIR}/${PAY}-summary.md`, '## 群用途与参与者\n订单中台', inOrder);
  w.ok(commit, inOrder);
  endScan(w, ids, { chats: 2, messages: 3, todos_added: 2, mine_added: 2 });
  assert.ok(w.rows('runs')[0].finished_at);

  // ---------- 巡检 ----------
  const report = () => w.ok(route.line('butler report list'));
  const done = route.line('butler report done --new');
  const found = report();
  assert.deepEqual(found.new.map((m) => [m.id, m.kind]), [[reply, '待回复'], [decision.id, '待决定']]);
  assert.deepEqual([found.closed, found.ask, found.errors], [[], [], []]);
  const details = w.ok(route.line('butler mine list --open')).items.find((m) => m.id === reply);
  assert.ok(details.draft && details.reason && details.link.endsWith('position=318'));
  assert.equal(w.ok(route.line('butler todo list --open')).todos.length, 2);
  assert.equal(w.sh(route.block('notice.md')).code, 0);
  assert.match(w.state().sent[0], /^要你处理 2 件：\n/);
  const newIds = { 'M-4T9X': reply, 'M-9C3D': decision.id };
  assert.deepEqual(w.ok(done.replace(' --closed M-2F8H,B-9D4K', ''), newIds), { new: 2, closed: 0, ask: 0, joined: 0, errors: 0 });
  assert.equal(w.ok(route.block('"kind": "巡检"')).run_id, 'patrol-20261224-1040');
  assert.deepEqual(report(), { new: [], closed: [], ask: [], joined: [], errors: [] });

  // 我直接在表格里关掉：结束的报一次；待决定没写结论的要问我
  w.editTable('mine', reply, { status: ['已完成'] });
  w.editTable('mine', decision.id, { status: ['已完成'] });
  const closed = report();
  assert.deepEqual(closed.closed.map((m) => m.id), [reply]);
  assert.deepEqual(closed.ask.map((m) => Object.keys(m)), [['id', 'title', 'message']]);
  assert.equal(closed.ask[0].id, decision.id);
  const marked = w.ok(`${done.replace('--new M-4T9X,M-9C3D ', '').replace(',B-9D4K', '')} --ask M-9C3D`, { 'M-2F8H': reply, 'M-9C3D': decision.id });
  assert.deepEqual(marked, { new: 0, closed: 1, ask: 1, joined: 0, errors: 0 });

  // ---------- 用户在单聊里说 ----------
  const say = (command, map) => w.ok(route.inline(command), map);
  const onReply = { 'M-4T9X': reply };
  const answered = say('butler mine update M-9C3D --status 已完成 --decision "选 A：唯一索引" --by-me', { 'M-9C3D': decision.id });
  assert.equal(answered.todo_status, '进行中');
  assert.equal(say('butler mine reopen M-4T9X --reason "用户说还没解决"', onReply).id, reply);
  assert.equal(say('butler mine update M-4T9X --status 已完成 --by-me', onReply).status, '已完成');
  say('butler mine reopen M-4T9X --reason "用户说还没解决"', onReply);
  assert.equal(say('butler mine update M-4T9X --status 已取消 --reason "用户说不用处理了" --by-me', onReply).status, '已取消');

  const again = say('butler mine reopen M-4T9X --reason "用户说还没解决"', { 'M-4T9X': decision.id });
  assert.deepEqual([again.reopened_from, again.todo_status], [decision.id, '等我处理']);
  assert.notEqual(again.id, decision.id);
  assert.equal(say('butler mine update M-4T9X --status 已完成 --decision "选 A" --by-me', { 'M-4T9X': again.id }).todo_status, '进行中');
  const third = say('butler mine reopen M-4T9X --reason "用户说还没解决"', { 'M-4T9X': again.id });
  const onPlan = { 'B-7K2M': planTodo };
  assert.deepEqual(say('butler todo update B-7K2M --status 已取消 --by-me', onPlan), { id: planTodo, status: '已取消', closed_mine: third.id });
  assert.equal(say('butler todo update B-7K2M --status 进行中 --reason "用户说还没解决"', onPlan).status, '进行中');
  say('butler todo update B-7K2M --status 已完成 --result "你已自己处理" --by-me', { 'B-7K2M': refundTodo });
  // 都是我亲口说的，巡检不再报
  assert.deepEqual(report(), { new: [], closed: [], ask: [], joined: [], errors: [] });

  // 收任务：同一件事再说一遍不会多记
  const direct = route.block('"source": "我直接派的"');
  assert.deepEqual(w.ok(route.inline('butler todo list --open --source 我直接派的')).todos, []);
  const [task] = w.ok(direct).items;
  assert.equal(task.result, 'created');
  assert.deepEqual(w.ok(direct).items[0].existing.map((t) => t.id), [task.id]);

  // ---------- 重跑扫描不重复 ----------
  assert.deepEqual(startScan(w).chats, []);
  const count = () => ['chats', 'todos', 'mine'].map((t) => w.rows(t).length);
  const before = count();
  w.setState((s) => s.messages[PAY].push(message(PAY, 'om_again', '@_user_1 退款那个查到了吗', 5)));
  // 待办写完、提交前中断，下一轮从同一位置重读
  const newTodo = JSON.stringify([{ ...example, message_id: 'om_again', title: '答复退款进展' }]);
  const broken = startScan(w);
  assert.deepEqual(broken.chats, [PAY]);
  w.ok(read, broken.ids);
  w.save(`${DIR}/${PAY}-todo.json`, newTodo, broken.ids);
  const followUp = w.ok(addTodo, broken.ids).items[0].id;
  const retry = startScan(w);
  assert.deepEqual(retry.chats, [PAY]);
  assert.equal(w.ok(read, retry.ids).count, 1);
  w.save(`${DIR}/${PAY}-todo.json`, newTodo, retry.ids);
  assert.deepEqual(w.ok(addTodo, retry.ids).items[0], { result: 'similar', id: null, existing: [{ id: followUp, title: '答复退款进展', status: '待派发' }] });
  w.save(`${DIR}/${PAY}-todo.json`, JSON.stringify([{ ...JSON.parse(newTodo)[0], merge_into: followUp }]), retry.ids);
  assert.equal(w.ok(addTodo, retry.ids).items[0].result, 'merged');
  assert.deepEqual(count(), [before[0], before[1] + 1, before[2]]);
  // 已经结束的同一件事：返回 similar；硬要并入会报错，同一批里的另一项也不写
  w.save(`${DIR}/${PAY}-todo.json`, todoJson, retry.ids);
  assert.deepEqual(w.ok(addTodo, retry.ids).items[0].existing.map((t) => [t.id, t.status]), [[refundTodo, '已完成']]);
  w.save(`${DIR}/${PAY}-todo.json`, JSON.stringify([{ ...example, merge_into: refundTodo }, { ...example, message_id: Q_DATE }]), retry.ids);
  w.fails(addTodo, 'invalid_transition', retry.ids);
  // 消息 ID 抄错的整批不写
  w.save(`${DIR}/${PAY}-todo.json`, JSON.stringify([{ ...example, message_id: 'om_typo' }]), retry.ids);
  w.fails(addTodo, 'invalid_args', retry.ids);
  assert.deepEqual(count(), [before[0], before[1] + 1, before[2]]);
  // 旧摘要里的「消息ID 链接」原样带过来，提交后不变
  const oldSummary = w.rows('chats')[0].summary;
  w.save(`${DIR}/${PAY}-summary.md`, oldSummary, retry.ids);
  w.ok(commit, retry.ids);
  assert.equal(w.rows('chats')[0].summary, oldSummary);
  endScan(w, retry.ids, { chats: 1, messages: 1, todos_added: 0, mine_added: 0 });

  // ---------- 自动关闭：群里引用回复；没有新消息的群，看话题 ----------
  const threadsOut = scan.line('butler threads --out');
  const threadsDone = scan.line('butler threads --done');
  const closeLine = scan.line('butler mine update');
  const closeTodo = (id, evidence) => `butler todo update ${id} --status 已完成 --result 你已答复 --evidence-message ${evidence}`;
  // PAY：followUp 转成待回复，我在群里引用原消息答复
  w.save('/tmp/butler/mine.json', JSON.stringify({ kind: '待回复', title: '答复退款进展', reason: '要你回话', draft: '查到了', from_todo: followUp }));
  const { id: waitingReply } = w.ok('butler mine add --json @/tmp/butler/mine.json');
  // ORDER：没有新消息，我在原消息的话题里答复
  w.setState((s) => {
    s.messages[PAY].push({ ...message(PAY, 'om_7a31c0de', '查到了，都是渠道超时', 2, 'ou_me'), parent_id: 'om_again' });
    s.messages[ORDER].push(
      { ...message(ORDER, 'om_ddl', '@_user_1 DDL 审批下', 45), thread_id: 'omt_ddl' },
      { ...message(ORDER, 'om_approved', '已审批', 3, 'ou_me'), thread_id: 'omt_ddl', thread_message_position: 1 },
    );
  });
  w.save('/tmp/butler/ddl.json', JSON.stringify([{ ...example, chat_id: ORDER, message_id: 'om_ddl', title: '审批 DDL' }]));
  const ddl = w.ok('butler todo add --json @/tmp/butler/ddl.json').items[0].id;

  const closing = startScan(w);
  assert.deepEqual(closing.chats, [PAY]);
  const threads = w.ok(threadsOut, closing.ids);
  assert.deepEqual([threads.chats.map((c) => [c.chat_id, c.replies]), threads.errors], [[[ORDER, 1]], []]);
  assert.equal(w.ok(read, closing.ids).count, 1);
  w.save(`${DIR}/${PAY}-close-1.txt`, '你已答复：都是渠道超时', closing.ids);
  const onWaiting = { ...closing.ids, 'M-4T9X': waitingReply };
  assert.equal(w.ok(closeLine, onWaiting).todo_status, '已完成');
  // 提交前中断后重跑：同一条依据再关一次也算成功
  assert.equal(w.ok(closeLine, onWaiting).todo_status, '已完成');
  w.ok(commit.replace(/ --summary.*/, ''), closing.ids);
  const inThread = { ...closing.ids, [PAY]: ORDER };
  const [thread] = JSON.parse(readFileSync(w.real(`${DIR}/${PAY}-threads.json`, inThread), 'utf8')).threads;
  assert.deepEqual([thread.todos, thread.messages.map((m) => [m.id, m.from_me])], [[ddl], [['om_approved', true]]]);
  w.ok(closeTodo(ddl, 'om_approved'));
  w.ok(threadsDone, inThread);
  endScan(w, closing.ids, { chats: 1, messages: 1, todos_added: 0, mine_added: 0, closed: 2 });

  const autoClosed = report().closed;
  assert.deepEqual(autoClosed.map((c) => [c.id, c.result]), [[followUp, '你已答复：都是渠道超时'], [ddl, '你已答复']]);
  assert.match(autoClosed[0].evidence_link, /openChatId=oc_5ad11d72b830411d72b836c20&position=318$/);
  assert.match(autoClosed[1].evidence_link, /thread_position=1$/);
  assert.equal(w.ok(done.replace('--new M-4T9X,M-9C3D ', ''), { 'M-2F8H': followUp, 'B-9D4K': ddl }).closed, 2);

  // 重开后再扫：看过的不再给；看到哪的记录丢了会再给一遍，但不能用同一条关掉
  say('butler todo update B-7K2M --status 进行中 --reason "用户说还没解决"', { 'B-7K2M': ddl });
  const reopened = startScan(w);
  assert.deepEqual([reopened.chats, w.ok(threadsOut, reopened.ids).chats], [[], []]);
  const statePath = join(w.home, 'state.json');
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), threads: {} }));
  assert.deepEqual(w.ok(threadsOut, reopened.ids).chats.map((c) => c.chat_id), [ORDER]);
  w.fails(closeTodo(ddl, 'om_approved'), 'invalid_args');
  assert.equal(w.rows('todos').find((t) => t.id === ddl).status, '进行中');

  // ---------- 忽略群 ----------
  const search = JSON.parse(w.sh(route.block('+chat-search')).stdout);
  assert.deepEqual(search.data.chats.map((c) => c.chat_id), [PAY]);
  const ignore = 'butler chat set oc_5ad11d72b830411d72b836c20 --ignore true';
  assert.deepEqual(w.ok(route.inline(ignore), { [PAY]: ORDER }), { chat_id: ORDER, ignored: true });
  w.setState((s) => {
    s.messages[ORDER].push(message(ORDER, 'om_hidden', '@_user_1 在吗', 1));
    s.messages[PAY].push(message(PAY, 'om_now', '@_user_1 刚发的', -5));
  });
  const last = startScan(w);
  assert.deepEqual(last.chats, [PAY]);
  w.fails(read, 'chat_ignored', { ...last.ids, [PAY]: ORDER });

  // 最近 5 秒的消息留到下一轮：has_more 为 true，照常提交，下一轮仍会列出
  assert.deepEqual([w.ok(read, last.ids)].map((d) => [d.count, d.substantive_count, d.has_more]), [[0, 0, true]]);
  assert.equal(w.ok(commit.replace(/ --summary.*/, ''), last.ids).unread, true);
  endScan(w, last.ids, { chats: 1, messages: 0, todos_added: 0, mine_added: 0 });
  assert.deepEqual(startScan(w).chats, [PAY]);
  assert.equal(w.rows('chats').length, 2);
});
