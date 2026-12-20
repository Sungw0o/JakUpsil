import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultStrengths, normalizeSettings, routingSavings, ruleJudgment } from '../orchestrator.mjs';

test('온톨로지의 능력 관계에서 기존 강점표가 그대로 나오고, 조사는 가장 싼 단계로 고정된다', () => {
  assert.deepEqual(defaultStrengths, {
    ui: ['antigravity', 'claude', 'codex'], docs: ['claude', 'codex', 'antigravity'], fix: ['codex', 'claude', 'antigravity'],
    feature: ['codex', 'claude', 'antigravity'], refactor: ['claude', 'codex', 'antigravity'], debug: ['codex', 'claude', 'antigravity'],
    research: ['claude', 'codex', 'antigravity']
  });
  assert.equal(ruleJudgment({ request: '경쟁 도구 벤치마킹 정리', criteria: '' }).tier, 'light');
});

test('라우팅 절감은 실패한 낮은 단계 실행까지 실제 비용에 넣어 보수적으로 잰다', () => {
  const run = (tier, tokens) => ({ tier, finishedAt: 'x', usage: { input: tokens, output: 0 } });
  const tasks = [
    { runs: [run('light', 100)] },                         // 실제 100, heavy만 500
    { runs: [run('light', 100), run('standard', 100)] },   // 실패 뒤 상향: 실제 400, heavy만 500
    { runs: [{ finishedAt: 'x', usage: { input: 999, output: 0 } }] } // 직접 고른 모델은 세지 않는다
  ];
  assert.deepEqual(routingSavings(tasks), { tasks: 2, routed: 500, heavyOnly: 1000, saved: 0.5 });
  assert.equal(Math.round(routingSavings([{ runs: [run('light', 100), run('heavy', 100)] }]).saved * 100), -20, '재시도가 많으면 손해도 그대로 보인다');
  assert.equal(normalizeSettings({ tierCost: { heavy: 15, light: -1 } }).tierCost.heavy, 15);
  assert.equal(normalizeSettings({ tierCost: { light: -1 } }).tierCost.light, 1);
});
