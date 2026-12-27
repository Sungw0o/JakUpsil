import test from 'node:test';
import assert from 'node:assert/strict';
import { workerAdapters } from '../workers.mjs';
import { workers } from '../orchestrator.mjs';

// 실행 흐름은 이 모양만 쓴다. 새 워커를 붙이면 같은 모양을 갖췄는지 여기서 걸린다.
const shape = ['command', 'input', 'research', 'browserReady', 'browser', 'resume', 'model', 'effort', 'speedUp', 'grant', 'design', 'onEvent'];

test('모든 워커 어댑터가 실행 흐름이 쓰는 모양을 갖춘다', () => {
  assert.deepEqual(Object.keys(workerAdapters).sort(), [...workers].sort());
  for (const [id, adapter] of Object.entries(workerAdapters)) {
    assert.equal(typeof adapter.name, 'string', id);
    assert.equal(typeof adapter.expectsResult, 'boolean', id);
    assert.equal(typeof adapter.fast, 'boolean', id);
    for (const key of shape) assert.equal(typeof adapter[key], 'function', `${id}.${key}`);
  }
});

test('결과 이벤트를 내는 워커는 성공·실패를 out에 남긴다', () => {
  const run = {}, task = { report: '' }, logs = [];
  const out = { status: undefined, error: '', fail: text => { out.error += text; } };
  const ctx = { task, run, log: text => logs.push(text), useSkill: () => {}, settle: () => {}, out };
  workerAdapters.claude.onEvent({ type: 'result', subtype: 'success', is_error: false, result: ' 끝 ', usage: { input_tokens: 3, output_tokens: 2 } }, ctx);
  assert.equal(out.status, 'SUCCESS');
  assert.equal(task.report, '끝');
  assert.deepEqual(run.usage, { input: 3, output: 2 });
  workerAdapters.antigravity.onEvent({ event: 'result', result: { status: 'ERROR', error: '한도' } }, ctx);
  assert.equal(out.status, 'ERROR');
  assert.match(out.error, /한도/);
});
