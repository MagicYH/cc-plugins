import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, bigramJaccard, fragments, scoreCandidate, rankCandidates } from '../lib/resolve.js';

test('normalize：NFKC 全角转半角、转小写、去空白和标点', () => {
  assert.equal(normalize('Payment.Core.API'), 'paymentcoreapi');
  assert.equal(normalize('ＰＡＹＭＥＮＴ．ｃｏｒｅ'), 'paymentcore');
  assert.equal(normalize(' mysql:payment_db - v2 '), 'mysqlpaymentdbv2');
  assert.equal(normalize('风控网关（服务）。'), '风控网关服务');
  assert.equal(normalize('「风控」、网关，服务！'), '风控网关服务');
  assert.equal(normalize(''), '');
  assert.equal(normalize(null), '');
  assert.equal(normalize(undefined), '');
});

test('bigramJaccard：设计文档例子', () => {
  assert.equal(bigramJaccard('paymentcore', 'paymentcoreapi'), 10 / 13);
  assert.ok(Math.abs(bigramJaccard('paymentcore', 'paymentcoreapi') - 0.77) < 0.005);
  assert.equal(bigramJaccard('风控网关', '风控网关服务'), 0.6);
});

test('bigramJaccard：对称、相同为 1、无交集为 0', () => {
  assert.equal(bigramJaccard('abc', 'abc'), 1);
  assert.equal(bigramJaccard('abc', 'xyz'), 0);
  assert.equal(bigramJaccard('paymentcoreapi', 'paymentcore'), bigramJaccard('paymentcore', 'paymentcoreapi'));
});

test('bigramJaccard：长度 <2 按整串相等', () => {
  assert.equal(bigramJaccard('a', 'a'), 1);
  assert.equal(bigramJaccard('a', 'ab'), 0);
  assert.equal(bigramJaccard('', ''), 1);
  assert.equal(bigramJaccard('', 'ab'), 0);
  assert.equal(bigramJaccard('风', '风'), 1);
});

test('fragments：按 . : / - _ 空白切分，归一化、≥2、去重', () => {
  assert.deepEqual(fragments('payment.core.api'), ['payment', 'core', 'api']);
  assert.deepEqual(fragments('mysql:payment_db'), ['mysql', 'payment', 'db']);
  assert.deepEqual(fragments('Core.core.CORE'), ['core']);
  assert.deepEqual(fragments('svc/Risk-Gateway_v2 api'), ['svc', 'risk', 'gateway', 'v2', 'api']);
  assert.deepEqual(fragments('ＰＡＹ．x'), ['pay']);
});

test('fragments：切不出可用片段时退回整名，否则空', () => {
  assert.deepEqual(fragments('风控网关服务'), ['风控网关服务']);
  assert.deepEqual(fragments('a.b.c'), ['abc']);
  assert.deepEqual(fragments('a'), []);
  assert.deepEqual(fragments(''), []);
  assert.deepEqual(fragments('...'), []);
  assert.deepEqual(fragments(null), []);
});

test('scoreCandidate：归一化后名称或别名完全相等得 1', () => {
  assert.equal(scoreCandidate({ name: 'Payment.Core.API' }, { name: 'payment-core-api' }), 1);
  assert.equal(scoreCandidate({ name: 'payment.core' }, { name: 'payment.core.api', aliases: ['PAYMENT.CORE'] }), 1);
  assert.equal(scoreCandidate({ name: 'xx', aliases: ['ｐａｙｍｅｎｔ　ｃｏｒｅ'] }, { name: 'payment.core' }), 1);
});

test('scoreCandidate：否则取所有组合 Jaccard 最大值', () => {
  assert.equal(scoreCandidate({ name: 'payment.core' }, { name: 'payment.core.api' }), 10 / 13);
  assert.equal(scoreCandidate({ name: '风控网关' }, { name: '风控网关服务' }), 0.6);
  assert.equal(scoreCandidate({ name: 'zzz', aliases: ['payment.core'] }, { name: 'qqq', aliases: ['payment.core.api'] }), 10 / 13);
  assert.equal(scoreCandidate({ name: 'abc' }, { name: 'xyz' }), 0);
});

test('scoreCandidate：空输入为 0，空串不互相匹配', () => {
  assert.equal(scoreCandidate({ name: '' }, { name: '' }), 0);
  assert.equal(scoreCandidate({ name: '...' }, { name: '---' }), 0);
  assert.equal(scoreCandidate({}, { name: 'abc' }), 0);
  assert.equal(scoreCandidate({ name: 'abc', aliases: [] }, { name: 'abc', aliases: undefined }), 1);
});

test('rankCandidates：降序、过滤 <0.6、标记 exact', () => {
  const records = [
    { id: 1, name: 'billing.ledger.rpc' },
    { id: 2, name: 'payment.core.api' },
    { id: 3, name: 'x', aliases: ['Payment.Core'] },
  ];
  const out = rankCandidates({ name: 'payment.core' }, records);
  assert.deepEqual(out.map((c) => c.record.id), [3, 2]);
  assert.deepEqual(out.map((c) => c.exact), [true, false]);
  assert.equal(out[0].score, 1);
  assert.equal(out[1].score, 10 / 13);
});

test('rankCandidates：阈值边界包含 0.6，可自定义 min', () => {
  const records = [{ name: '风控网关服务' }];
  assert.equal(rankCandidates({ name: '风控网关' }, records).length, 1);
  assert.equal(rankCandidates({ name: '风控网关' }, records, { min: 0.61 }).length, 0);
  assert.equal(rankCandidates({ name: 'abc' }, [{ name: 'xyz' }], { min: 0 }).length, 1);
});

test('rankCandidates：top 截断，默认 5', () => {
  const records = Array.from({ length: 8 }, (_, i) => ({ name: `payment.core.${'a'.repeat(i + 1)}` }));
  const out = rankCandidates({ name: 'payment.core' }, records);
  assert.equal(out.length, 5);
  for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].score >= out[i].score);
  assert.equal(rankCandidates({ name: 'payment.core' }, records, { top: 2 }).length, 2);
});

test('rankCandidates：空输入返回 []', () => {
  assert.deepEqual(rankCandidates({ name: 'abc' }, []), []);
  assert.deepEqual(rankCandidates({ name: 'abc' }, undefined), []);
  assert.deepEqual(rankCandidates({ name: '' }, [{ name: '' }, { name: 'abc' }]), []);
});
