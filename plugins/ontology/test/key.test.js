import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CELL } from '../lib/table.js';
import { readRow } from '../lib/objects.js';
import { loadSystemTemplate, loadExampleSchema } from '../lib/config.js';
import { validateSchema } from '../lib/schema.js';
import { normalizeKey, computeKey, parseTemplate, keySpecOf, splitTypedKey } from '../lib/key.js';
import { initBase, writeTemp, PEOPLE } from './helpers.js';

const SYSTEM = loadSystemTemplate();
const SCHEMA = loadExampleSchema();
const OK = ['有效'];

test('标识归一化：lower 保留符号、url 去掉 query/fragment/末尾斜杠、ID 加前缀', () => {
  assert.equal(normalizeKey({ normalize: 'lower' }, ' Payment.Core.API '), 'payment.core.api');
  assert.equal(normalizeKey({ normalize: 'lower' }, 'ＭｙＳＱＬ:payment_db'), 'mysql:payment_db', 'NFKC 全角转半角');
  const url = { normalize: 'url', id_prefix: 'id:' };
  assert.equal(normalizeKey(url, 'https://Deploy.Example/pipelines/123/?tab=1#log'), 'https://deploy.example/pipelines/123');
  assert.equal(normalizeKey(url, '123'), 'id:123');
  assert.equal(normalizeKey(url, 'id:123'), 'id:123');
  assert.equal(normalizeKey(url, '支付 线上流水线'), null, '既不是链接也不是 ID');
  assert.equal(normalizeKey({ normalize: 'lower' }, '  '), null);
});

test('按模板算标识：属性优先，缺属性时从名称拆；拆不开算不出', () => {
  const spec = keySpecOf(SCHEMA, 'Resource');
  assert.deepEqual(computeKey(spec, { name: 'x', properties: { kind: 'MySQL', identifier: 'payment_db' } }), { key: 'mysql:payment_db' });
  assert.deepEqual(computeKey(spec, { name: 'MySQL:payment_db' }), { key: 'mysql:payment_db', parsed: { kind: 'MySQL', identifier: 'payment_db' } });
  assert.deepEqual(computeKey(spec, { name: 'payment_db' }).key, null);
  assert.deepEqual(parseTemplate('{kind}:{identifier}', 'tcc:payment.core.api:cfg'), { kind: 'tcc', identifier: 'payment.core.api:cfg' });
  assert.equal(keySpecOf(SCHEMA, 'Todo'), null, '待办没有天然标识');
  assert.deepEqual(splitTypedKey('Resource:mysql:payment_db'), { type: 'Resource', raw: 'mysql:payment_db' });
  assert.equal(splitTypedKey('Resource'), null);
});

test('schema 校验 key 声明', () => {
  const bad = structuredClone(SCHEMA);
  bad.types.PSM.key = { from: 'nope', normalize: 'upper' };
  bad.types.Resource.key = { template: '{kind}:{zone}' };
  bad.types.Person.key = { from: 'title', resolve: 'feishu_user_search' };
  bad.types.Todo.key = { none: true, dedupe: { same_link: 'owns', min: 2 } };
  assert.throws(() => validateSchema(bad, SYSTEM), (e) => {
    for (const s of ['from「nope」', 'normalize 只能是', '「zone」不是 Resource 的属性', 'resolve 需要 from 指向单人的人员属性', 'dedupe.min', 'same_link「owns」']) assert.ok(e.message.includes(s), s);
    return true;
  });
  assert.doesNotThrow(() => validateSchema(SCHEMA, SYSTEM));
});

async function setup() {
  const c = await initBase();
  c.base.state.people.push(...PEOPLE, { open_id: 'ou_li2', localized_name: '李雷', department: '电商', enterprise_email: 'lilei2@example.com' });
  const [pay] = await c.T.PSM.batchCreate([{ 'sys.name': 'payment.core.api', 'sys.oid': 'psm_00000001', 'sys.key': 'payment.core.api', 'sys.state': OK }]);
  const [han] = await c.T.Person.batchCreate([{ 'sys.name': '韩梅梅', 'sys.oid': 'per_00000001', 'sys.key': 'ou_han', 'prop.feishu_user': [{ id: 'ou_han' }], 'sys.state': OK }]);
  c.ids = { pay, han };
  c.ingest = (input, ...extra) => c.cli('ingest', '--file', writeTemp(c.env, `in-${Math.random()}.json`, input), ...extra);
  c.rows = async (key) => (await c.S[key].list()).map((r) => ({ record_id: r.record_id, ...readRow(SYSTEM.tables[key].fields, r) }));
  c.objects = async (type) => (await c.T[type].list()).map((r) => r.cells);
  return c;
}

test('同一资源换两种说法提取两次只有一个对象；算不出标识进候选（缺唯一标识）', async () => {
  const c = await setup();
  const first = await c.ingest({ objects: [{ ref: 'r', type: 'Resource', name: 'MySQL:payment_db', match: 'new', confidence: 0.9 }] });
  const [created] = first.out.data.written.objects;
  assert.equal(created.created, true);
  const [row] = await c.objects('Resource');
  assert.equal(row['sys.key'], 'mysql:payment_db');
  assert.deepEqual(row['prop.kind'], ['MySQL'], '从名称拆出的资源类型补进空属性');
  assert.equal(row['prop.identifier'], 'payment_db');

  const second = await c.ingest({ objects: [{ ref: 'r', type: 'Resource', name: 'mysql 的 payment_db', match: 'new', properties: { kind: 'MySQL', identifier: 'payment_db' }, confidence: 0.9 }] });
  const hit = [...second.out.data.written.objects, ...second.out.data.unchanged][0];
  assert.deepEqual([hit.oid, hit.match_by], [created.oid, 'key'], 'Claude 标了 new，按标识命中已有对象');
  assert.equal((await c.objects('Resource')).length, 1);
  assert.match((await c.objects('Resource'))[0]['sys.aliases'], /mysql 的 payment_db/, '新说法并入别名');
  assert.deepEqual((await c.rows('provenance')).map((p) => p.op), ['新建', '设属性'], '标识命中不补记新建溯源');

  const third = await c.ingest({ objects: [{ ref: 'r', type: 'Resource', name: 'payment_db', match: 'new', confidence: 0.9 }] });
  assert.deepEqual(third.out.data.candidates.map((x) => x.reason), ['缺唯一标识']);
  assert.equal((await c.objects('Resource')).length, 1);
});

test('同一输入里两项算出同一个标识只建一个；标识命中时不再按名称打分', async () => {
  const c = await setup();
  c.base.calls.length = 0;
  const { out } = await c.ingest({
    objects: [
      { ref: 'a', type: 'Resource', name: 'MySQL:risk_db', match: 'new', confidence: 0.9 },
      { ref: 'b', type: 'Resource', name: 'risk 库', match: 'new', properties: { kind: 'MySQL', identifier: 'risk_db' }, confidence: 0.9 },
      { ref: 'c', type: 'PSM', name: 'PAYMENT.core.api', match: 'new', confidence: 0.9 },
    ],
  });
  assert.deepEqual(out.data.written.objects.map((o) => [o.ref, o.created]), [['a', true], ['b', false]]);
  assert.equal(out.data.written.objects[1].oid, out.data.written.objects[0].oid);
  assert.equal((await c.objects('Resource')).length, 1);
  assert.equal((await c.objects('PSM')).length, 1);
  assert.deepEqual(out.data.unchanged.map((o) => [o.ref, o.oid, o.match_by]), [['c', 'psm_00000001', 'key']]);
  const psm = c.config.types.PSM.table_id;
  const fuzzy = c.base.calls.filter((a) => a[1] === '+record-list' && a.includes(psm) && (a[a.indexOf('--filter-json') + 1] ?? '').includes('"or"'));
  assert.deepEqual(fuzzy, [], 'c 按标识命中，没有按名称片段粗筛');
});

test('标识冲突：match 指向的对象标识不同，进候选；人工采纳时按 match 写入、标识不变', async () => {
  const c = await setup();
  const { out } = await c.ingest({ objects: [{ ref: 'p', type: 'PSM', name: 'risk.gateway.api', match: 'psm_00000001', properties: { kind: 'RPC' }, confidence: 0.9 }] });
  assert.deepEqual(out.data.candidates.map((x) => [x.reason, x.suspect]), [['标识冲突', 'psm_00000001']]);
  const [cand] = await c.rows('candidates');
  assert.deepEqual(JSON.parse(cand.content).existing_key, 'payment.core.api');
  assert.equal((await c.objects('PSM'))[0]['prop.kind'] ?? null, null, '没写');
  const acc = await c.cli('accept', cand.record_id);
  assert.equal(acc.out.data.results[0].accepted, true);
  const [row] = await c.objects('PSM');
  assert.deepEqual(row['prop.kind'], ['RPC']);
  assert.equal(row['sys.key'], 'payment.core.api');
});

test('人员：唯一同名写 open_id；同名多人、搜不到、搜索失败都进「人员未消歧」；accept --open-id 按选定的人写入', async () => {
  const c = await setup();
  const { out } = await c.ingest({
    objects: [
      { ref: 'w', type: 'Person', name: '王五', match: 'new', confidence: 0.9 },
      { ref: 'l', type: 'Person', name: '李雷', match: 'new', confidence: 0.9 },
      { ref: 'z', type: 'Person', name: '赵六', match: 'new', confidence: 0.9 },
      { ref: 'h', type: 'Person', name: '韩梅梅', match: 'new', confidence: 0.9 },
    ],
  });
  const searches = c.base.calls.filter((a) => a[1] === '+search-user');
  assert.equal(searches.length, 1, '一次批量搜索');
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason]), [['l', '人员未消歧'], ['z', '人员未消歧']]);
  assert.deepEqual(out.data.unchanged.map((o) => [o.ref, o.oid, o.match_by]), [['h', 'per_00000001', 'key']], '韩梅梅的 open_id 命中已有人员');
  const wang = (await c.objects('Person')).find((r) => r['sys.name'] === '王五');
  assert.equal(wang['sys.key'], 'ou_wang');
  assert.deepEqual(wang['prop.feishu_user'], [{ id: 'ou_wang' }]);

  const cands = await c.rows('candidates');
  const li = cands.find((x) => x.summary.includes('李雷'));
  assert.match(li.summary, /同名 2 人/);
  assert.deepEqual(JSON.parse(li.content).people.hits.map((h) => [h.open_id, h.email_prefix]), [['ou_li', 'lilei'], ['ou_li2', 'lilei2']]);
  assert.match(cands.find((x) => x.summary.includes('赵六')).summary, /搜不到/);

  const noPick = await c.cli('accept', li.record_id);
  assert.match(noPick.out.data.results[0].error, /--open-id.*ou_li.*ou_li2/);
  const picked = await c.cli('accept', li.record_id, '--open-id', 'ou_li2');
  assert.equal(picked.out.data.results[0].accepted, true);
  const liRow = (await c.objects('Person')).find((r) => r['sys.name'] === '李雷');
  assert.equal(liRow['sys.key'], 'ou_li2');
  assert.deepEqual(liRow['prop.feishu_user'], [{ id: 'ou_li2' }]);
  const notPerson = await c.cli('accept', cands.find((x) => x.summary.includes('赵六')).record_id, '--open-id', 'bad');
  assert.match(notPerson.out.data.results[0].error, /ou_ 开头/);

  c.base.state.peopleError = 'missing required scope(s): contact:user:search';
  const failed = await c.ingest({ objects: [{ ref: 'q', type: 'Person', name: '钱七', match: 'new', confidence: 0.9 }] });
  assert.deepEqual(failed.out.data.candidates.map((x) => x.reason), ['人员未消歧']);
  assert.match(failed.out.data.candidates[0].summary, /人员搜索失败：.*contact:user:search/);
});

test('流水线：链接归一化后作标识；只给名字时进候选', async () => {
  const c = await setup();
  const { out } = await c.ingest({
    objects: [
      { ref: 'a', type: 'Pipeline', name: 'payment 线上', match: 'new', properties: { url: 'https://deploy.example/p/42/?tab=log' }, confidence: 0.9 },
      { ref: 'b', type: 'Pipeline', name: 'https://deploy.example/p/42', match: 'new', confidence: 0.9 },
      { ref: 'c', type: 'Pipeline', name: '支付流水线', match: 'new', confidence: 0.9 },
    ],
  });
  const pipes = await c.objects('Pipeline');
  assert.deepEqual(pipes.map((r) => r['sys.key']), ['https://deploy.example/p/42']);
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason]), [['c', '缺唯一标识']]);
});

test('待办：标题相似且关联同一个 PSM 才进疑似重复；关联别的 PSM 时新建', async () => {
  const c = await setup();
  const [other] = await c.T.PSM.batchCreate([{ 'sys.name': 'risk.gateway.api', 'sys.oid': 'psm_00000002', 'sys.key': 'risk.gateway.api', 'sys.state': OK }]);
  await c.T.Todo.batchCreate([{ 'sys.name': '修复 payment 超时告警', 'sys.oid': 'todo_00000001', 'sys.state': OK, 'link.concerns': CELL.writeLink([c.ids.pay]) }]);
  const { out } = await c.ingest({
    objects: [{ ref: 't', type: 'Todo', name: '修复payment超时告警!', match: 'new', confidence: 0.9 }, { ref: 'p', type: 'PSM', name: 'payment.core.api', match: 'psm_00000001', confidence: 0.9 }],
    links: [{ type: 'concerns', from: 't', to: 'p', confidence: 0.9 }],
  });
  assert.deepEqual(out.data.candidates.map((x) => [x.item, x.reason, x.suspect]), [['t', '疑似重复', 'todo_00000001'], ['links[0]', '端点未落地', undefined]]);

  const other2 = await c.ingest({
    objects: [{ ref: 't', type: 'Todo', name: '修复 payment 超时告警', match: 'new', confidence: 0.9 }],
    links: [{ type: 'psmTodos', from: 'psm_00000002', to: 't', confidence: 0.9 }],
  });
  assert.equal(other2.out.data.written.objects[0].created, true);
  const todo = (await c.objects('Todo')).at(-1);
  assert.deepEqual(CELL.readLink(todo['link.concerns']), [other]);
});

test('get --key 按唯一标识取；merge 把被合并对象的标识并入保留对象的别名', async () => {
  const c = await setup();
  await c.T.PSM.batchCreate([{ 'sys.name': 'payment.core.v1', 'sys.oid': 'psm_00000002', 'sys.key': 'payment.core.v1', 'sys.state': OK }]);
  const got = await c.cli('get', '--key', 'PSM: Payment.Core.API');
  assert.equal(got.out.data.oid, 'psm_00000001');
  assert.equal(got.out.data.key, 'payment.core.api');
  assert.equal((await c.cli('get', '--key', 'Todo:x')).out.error.code, 'invalid_args');
  assert.equal((await c.cli('get', '--key', 'PSM:nope.api')).out.error.code, 'not_found');

  const merged = await c.cli('merge', 'psm_00000002', '--into', 'psm_00000001');
  assert.deepEqual(merged.out.data.aliases_added, ['payment.core.v1']);
  const viaKey = await c.cli('get', '--key', 'PSM:payment.core.v1');
  assert.equal(viaKey.out.data.oid, 'psm_00000001', '标识命中已合并对象时跟随到保留对象');
});

test('resolve 先按标识精确查找，命中只返回它', async () => {
  const c = await setup();
  const { out } = await c.cli('resolve', '--json', JSON.stringify([
    { type: 'PSM', name: 'Payment.Core.Api' },
    { type: 'PSM', name: 'payment.core' },
    { type: 'Person', name: '韩梅梅', properties: { feishu_user: 'ou_han' } },
  ]));
  assert.deepEqual(out.data[0].candidates.map((x) => [x.oid, x.match_by]), [['psm_00000001', 'key']]);
  assert.equal(out.data[0].input.key, 'payment.core.api');
  assert.equal(out.data[1].candidates[0].match_by, undefined);
  assert.equal(out.data[1].candidates[0].key, 'payment.core.api', '模糊候选带上标识');
  assert.deepEqual(out.data[2].candidates.map((x) => x.oid), ['per_00000001']);
});

test('provision 补「唯一标识」字段和已有单选列缺的选项，已有取值不受影响', async () => {
  const c = await setup();
  const psm = c.config.types.PSM.table_id;
  const cand = c.config.system.candidates.table_id;
  // 模拟 P4a 之前建的表：没有「唯一标识」列，「原因」没有新选项
  c.base.state.fields[psm] = c.base.state.fields[psm].filter((f) => f.name !== '唯一标识');
  const reason = c.base.state.fields[cand].find((f) => f.name === '原因');
  reason.options = reason.options.filter((o) => !['标识冲突', '缺唯一标识', '人员未消歧', '变更待确认'].includes(o.name));
  await c.S.candidates.batchCreate([{ summary: 'x', reason: ['低置信'] }]);

  const { out } = await c.cli('provision');
  assert.deepEqual(out.data.created.fields, ['PSM.唯一标识']);
  assert.deepEqual(out.data.created.options, ['候选.原因: 标识冲突、缺唯一标识、人员未消歧、变更待确认']);
  const update = c.base.calls.find((a) => a[1] === '+field-update');
  assert.ok(update.includes('--yes'));
  assert.deepEqual(JSON.parse(update[update.indexOf('--json') + 1]).options.map((o) => o.name), ['低置信', '疑似重复', '属性冲突', '端点未落地', '标识冲突', '缺唯一标识', '人员未消歧', '变更待确认']);
  assert.deepEqual((await c.rows('candidates'))[0].reason, '低置信');

  const again = await c.cli('provision');
  assert.deepEqual(again.out.data.created, { tables: [], fields: [], options: [] });
});
