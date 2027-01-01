// 교차 검토가 테스트를 통과한 버그를 얼마나 찾고, 맞는 코드를 얼마나 잘못 지적하는지 잰다.
// 사용: npm run benchmark:review -- [--check] [--only 문제,문제] [--worker codex] [--model 모델]
// --check는 AI를 부르지 않고 문제와 정답만 확인한다. --model은 --worker로 AI 하나를 골랐을 때 작업실이 고른 모델 대신 쓴다.
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAskers, createDesk, pickModel } from './server.mjs';
import { parseReview, reviewPrompt, workers } from './orchestrator.mjs';
import { buggy, cases } from './fixtures/review-cases.mjs';

const args = process.argv.slice(2), option = name => args.includes(name) ? args[args.indexOf(name) + 1]?.split(',') ?? [] : null;
const only = option('--only'), asked = workers.filter(worker => option('--worker')?.includes(worker) ?? true);
const model = option('--model')?.[0];
if (model && asked.length !== 1) throw Error('--model은 --worker로 AI 하나를 고를 때만 쓸 수 있습니다.');
if (!asked.length) throw Error(`AI 이름을 확인하세요: ${workers.join(', ')}`);
const picked = cases.filter(item => !only || only.includes(item.id));
if (!picked.length) throw Error(`문제 이름을 확인하세요: ${cases.map(item => item.id).join(', ')}`);

const root = mkdtempSync(join(tmpdir(), 'agent-desk-review-'));
const run = (cwd, command, list, input) => spawnSync(command, list, { cwd, input, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
const git = (cwd, ...list) => {
  const result = run(cwd, 'git', ['-c', 'core.autocrlf=false', '-c', 'user.name=bench', '-c', 'user.email=bench@localhost', ...list]);
  if (result.status !== 0) throw Error(result.stderr || 'Git 실행 실패');
  return result.stdout;
};
const write = (cwd, files) => { for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text); };

// 문제마다 테스트는 둘 다 통과하고, 숨긴 확인은 맞는 변경만 통과해야 한다. 아니면 채점이 성립하지 않는다.
const prepare = item => ['good', 'bug'].map(version => {
  const cwd = join(root, `${item.id}-${version}`), passes = code => run(cwd, process.execPath, ['--input-type=module', '-'], `${item.shared || ''}\n${code}`);
  mkdirSync(cwd);
  write(cwd, item.before);
  git(cwd, 'init', '-q'); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', 'before');
  write(cwd, version === 'good' ? item.good : buggy(item));
  const test = passes(item.test), probe = passes(item.probe);
  if (test.status !== 0) throw Error(`${item.id}/${version}: 테스트를 통과해야 합니다.\n${test.stderr}`);
  if ((probe.status === 0) !== (version === 'good')) throw Error(`${item.id}/${version}: 숨긴 확인 결과가 정답과 다릅니다.\n${probe.stderr}`);
  if (version === 'bug' && !/AssertionError/.test(probe.stderr) && !item.outside) throw Error(`${item.id}: 버그가 아닌 이유로 실패했습니다.\n${probe.stderr}`);
  // server.mjs의 crossReview와 같은 diff 옵션이다.
  const patch = git(cwd, '--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--relative', '-U15');
  return { item, version, patch, files: git(cwd, 'diff', '--name-only').trim().split('\n') };
});

const catalog = async () => {
  const desk = createDesk({ dataDir: join(root, 'data'), limits: { minFreeGb: 0 } });
  desk.listen(0, '127.0.0.1');
  await once(desk, 'listening');
  try { return await (await fetch(`http://127.0.0.1:${desk.address().port}/api/models`)).json(); }
  finally { await new Promise(resolve => desk.close(resolve)); }
};

const rows = [];
try {
  const subjects = picked.flatMap(prepare);
  console.log(`문제 ${picked.length}개의 정답을 확인했습니다.`);
  if (!args.includes('--check')) {
    const models = await catalog(), askers = createAskers();
    await Promise.all(asked.map(async worker => {
      const base = pickModel(worker, models[worker], 'standard'), choice = base && model ? { ...base, model } : base, queue = [...subjects];
      if (!choice) { console.error(`${worker}: 모델 목록을 읽지 못해 건너뜁니다.`); return; }
      // Codex는 연달아 물으면 요청 한도(429)에 걸려 하나씩 쉬어 가며 묻는다. 메모리가 작은 PC에서는 나머지도 줄인다.
      await Promise.all(Array.from({ length: worker === 'codex' ? 1 : 3 }, async () => {
        for (let next; (next = queue.shift());) {
          const { item, version, patch, files } = next, started = Date.now();
          const answer = await askers[worker](reviewPrompt({ requests: [item.request], criteria: item.criteria, tests: '자동 확인 통과', patch }), { choice, limitMs: 5 * 60_000 }).catch(() => null);
          const findings = answer && parseReview(answer.text, files);
          rows.push({ worker, model: choice.model, id: item.id, version, outside: !!item.outside, seconds: Math.round((Date.now() - started) / 1000), usage: answer?.usage, findings, ...(answer && !findings ? { unread: answer.text } : {}),
            hit: version === 'bug' && !!findings?.some(found => item.hit.test(`${found.problem} ${found.when}`)) });
          if (worker === 'codex' && queue.length) await delay(15_000);
        }
      }));
    }));
    const order = row => workers.indexOf(row.worker) * 1000 + cases.findIndex(item => item.id === row.id) * 2 + (row.version === 'good');
    rows.sort((a, b) => order(a) - order(b));
    for (const row of rows) console.log(`\n[${row.worker}] ${row.id} / ${row.version === 'bug' ? `버그: ${cases.find(item => item.id === row.id).bugName} → ${row.hit ? '찾음' : '못 찾음'}` : '맞는 코드'}\n${!row.findings ? row.unread ? `  답을 읽지 못함: ${row.unread}` : '  답 없음' : row.findings.map(item => `  - ${item.file}: ${item.problem} (${item.when})`).join('\n') || '  문제 없음'}`);
    const sum = (list, value) => list.reduce((total, row) => total + (value(row) || 0), 0);
    console.table(asked.map(worker => {
      const mine = rows.filter(row => row.worker === worker && row.findings), of = (version, outside) => mine.filter(row => row.version === version && row.outside === outside);
      const ratio = (list, test) => `${list.filter(test).length}/${list.length}`;
      return { AI: worker, 모델: mine[0]?.model, '보이는 버그 찾음': ratio(of('bug', false), row => row.hit), '안 보이는 버그 찾음': ratio(of('bug', true), row => row.hit),
        '맞는 코드를 지적': ratio(mine.filter(row => row.version === 'good'), row => row.findings.length), '답 없음': rows.filter(row => row.worker === worker && !row.findings && !row.unread).length, '답을 읽지 못함': rows.filter(row => row.worker === worker && row.unread).length,
        '평균 초': Math.round(sum(mine, row => row.seconds) / mine.length), '평균 토큰(입력/출력)': `${Math.round(sum(mine, row => row.usage?.input) / mine.length)}/${Math.round(sum(mine, row => row.usage?.output) / mine.length)}` };
    }));
    const dir = new URL('./output/review-benchmarks/', import.meta.url);
    mkdirSync(dir, { recursive: true });
    appendFileSync(new URL('results.jsonl', dir), JSON.stringify({ date: new Date().toISOString(), rows }) + '\n');
  }
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
