import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeCommand, createDesk, pickModel } from './server.mjs';
import { workers } from './orchestrator.mjs';

const request = 'limit.mjs의 normalizeLimit(value, fallback = 20)를 구현하세요. value는 정수 또는 앞뒤 공백을 허용하는 10진수 정수 문자열만 유효합니다. 문자열에는 선택적 부호와 ASCII 숫자만 허용합니다. 유효하지 않으면 fallback을 반환하고, 유효하면 1 이상 100 이하로 제한합니다. limit.mjs만 편집하세요. 실행이 끝나면 별도로 채점하므로 셸 명령이나 테스트는 실행하지 마세요.';
const starter = 'export function normalizeLimit(value, fallback = 20) {\n  return fallback;\n}\n';
const verifier = `
  import assert from 'node:assert/strict';
  import { normalizeLimit } from './limit.mjs';
  const groups = {
    '잘못된 입력 타입': [[undefined, 20], [null, 20], [false, 20], [[], 20], [NaN, 20]],
    '정수와 소수': [[1, 1], [42, 42], [100, 100], [2.5, 20], [Infinity, 20]],
    '상한과 하한': [[0, 1], [-23, 1], [101, 100], [1000, 100]],
    '유효한 정수 문자열': [['  +047  ', 47], [' -99 ', 1], ['00150', 100], [' 9\\n', 9]],
    '잘못된 정수 문자열': [['', 20], ['  ', 20], ['6.0', 20], ['0x1f', 20], ['1e2', 20], ['12 34', 20], ['1\\n2', 20]],
    '사용자 지정 기본값': [[undefined, 7, 7], ['bad', 12, 12], ['23', 23, 8]],
  };
  const cases = Object.entries(groups).map(([group, inputs]) => {
    try {
      for (const [input, expected, fallback] of inputs) assert.equal(normalizeLimit(input, fallback), expected);
      return { group, passed: true };
    } catch { return { group, passed: false }; }
  });
  console.log(JSON.stringify({ cases }));
`;

const args = process.argv.slice(2);
const count = args.length === 0 ? 1 : Number(args[1]);
if (args.length && (args.length !== 2 || args[0] !== '--repeat' || !Number.isInteger(count) || count < 1 || count > 5)) {
  throw Error('사용법: npm run benchmark:models -- --repeat 1~5');
}
const reportDir = new URL('./output/model-benchmarks/', import.meta.url);
mkdirSync(reportDir, { recursive: true });
const date = new Date().toISOString();
const temp = realpathSync(tmpdir());
const root = mkdtempSync(join(temp, 'agent-desk-benchmark-'));
const desk = createDesk({
  dataDir: join(root, 'data'), timeoutMs: 180_000, limits: { minFreeGb: 0 },
  clCommand: () => {
    const [command, args] = claudeCommand();
    return [command, [...args, '--tools', 'Read,Edit', '--allowedTools', 'Edit(./limit.mjs)']];
  },
});
const finished = new Set(['review', 'completed', 'failed', 'stopped', 'interrupted']);
const rows = [];
try {
  desk.listen(0, '127.0.0.1');
  await once(desk, 'listening');
  const base = `http://127.0.0.1:${desk.address().port}/api`;
  const api = async (path, data) => {
    const response = await fetch(`${base}/${path}`, data === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const value = await response.json();
    if (!response.ok) throw Error(value.error);
    return value;
  };
  const models = await api('models');
  for (let round = 1; round <= count; round++) for (const worker of workers) {
    const choice = pickModel(worker, models[worker], 'standard');
    if (!choice) {
      rows.push({ round, worker, status: '모델 목록 조회 실패' });
      continue;
    }
    console.error(`${round}/${count} · ${worker} · ${choice.model} 평가 중`);
    const project = join(root, `${round}-${worker}`);
    mkdirSync(project);
    const git = spawnSync('git', ['init', '-q'], { cwd: project, windowsHide: true });
    if (git.status !== 0) throw Error('벤치마크용 Git 저장소를 만들지 못했습니다.');
    const target = join(project, 'limit.mjs');
    writeFileSync(target, starter);
    if (spawnSync('git', ['add', '--', 'limit.mjs'], { cwd: project, windowsHide: true }).status !== 0) {
      throw Error('벤치마크 샘플을 Git에 등록하지 못했습니다.');
    }
    // 워커 실행이 끝난 뒤 채점 코드를 전달해 세 워커 모두 같은 기준으로 평가한다.
    const task = await api('tasks', { title: '요청 한도 정규화', request, criteria: '요청 조건을 구현하고 완료를 보고한다.', project, worker, ...choice });
    await api(`tasks/${task.id}/run`, {});
    let result;
    do {
      await delay(250);
      result = (await api('tasks')).find(item => item.id === task.id);
    } while (!finished.has(result.status));
    const run = result.runs[0];
    const seconds = (Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000;
    const row = { round, worker, ...choice, seconds, status: '실행 실패' };
    if (result.status !== 'review') row.reason = result.error;
    else if (existsSync(target) && readFileSync(target, 'utf8') === starter) row.status = '변경 없음';
    else {
      const check = spawnSync(process.execPath, ['--experimental-permission', `--allow-fs-read=${target}`, '--input-type=module', '-'], {
        cwd: project, input: verifier, encoding: 'utf8', timeout: 5000, windowsHide: true,
      });
      const score = check.status === 0 ? check.stdout.trim().split(/\r?\n/).at(-1) : '';
      try {
        const { cases } = JSON.parse(score);
        if (!Array.isArray(cases) || cases.length !== 6 || cases.some(c => typeof c.group !== 'string' || typeof c.passed !== 'boolean')) throw Error('채점 결과 형식 오류');
        row.status = '채점됨';
        row.cases = cases;
        row.score = `${cases.filter(c => c.passed).length}/${cases.length}`;
      } catch {
        row.status = '채점 실패';
        row.reason = check.error?.message || check.stderr.trim().split(/\r?\n/).find(line => /^\w*Error/.test(line)) || '채점 코드를 실행하거나 결과를 해석하지 못했습니다.';
      }
    }
    rows.push(row);
  }
  console.table(rows.map(({cases, ...row}) => ({...row, failedCases: cases?.filter(c => !c.passed).map(c => c.group).join(', ')})));
  if (!rows.every(row => row.status === '채점됨')) process.exitCode = 1;
} finally {
  if (desk.listening) await new Promise(resolve => desk.close(resolve));
  if (dirname(root) === temp) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  if (rows.length) appendFileSync(new URL('results.jsonl', reportDir), JSON.stringify({ date, task: 'normalize-limit', rows }) + '\n', 'utf8');
}
