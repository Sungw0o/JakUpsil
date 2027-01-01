// 확인 방식을 정하지 않은 폴더에서 바뀐 곳의 테스트를 찾아 돌리는지 본다. 실제 Git 저장소와 가짜 워커로 돌린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesk } from '../server.mjs';
import { findTests, ranSpring, ranTests, testKey } from '../verification.mjs';

// 폴더마다 count-<폴더>.log에 돈 횟수를 남긴다. 테스트는 워커가 쓰는 파일을 보고 통과·실패를 정한다.
const suite = (name, body = '') => `require('node:test')('${name}',()=>{const fs=require('node:fs'),path=require('node:path'),root=${JSON.stringify('ROOT')};fs.appendFileSync(path.join(root,'count-${name}.log'),'x');const runs=fs.readFileSync(path.join(root,'count-${name}.log'),'utf8').length;${body}});`;
// 워커는 요청에 적힌 파일(쓰기:<경로>,<경로>)만 쓴다.
async function desk(t, { suites = { '': suite('root') }, kind = 'fix', fullAccess = true, timeoutMs = 20_000, sandbox } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-desk-find-')), project = join(root, 'project');
  for (const [dir, body] of Object.entries(suites)) {
    mkdirSync(join(project, dir, 'test'), { recursive: true });
    writeFileSync(join(project, dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    writeFileSync(join(project, dir, 'test', 'a.test.cjs'), body.replace(JSON.stringify('ROOT'), JSON.stringify(project)));
  }
  writeFileSync(join(project, '.gitignore'), 'count-*.log\n');
  const git = (...args) => assert.equal(spawnSync('git', ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { windowsHide: true }).status, 0);
  git('init'); git('config', 'core.autocrlf', 'false'); git('add', '.'); git('commit', '-m', 'base');
  const worker = join(root, 'worker.cjs');
  writeFileSync(worker, `let text='';process.stdin.setEncoding('utf8').on('data',d=>text+=d).on('end',()=>{const fs=require('node:fs');const file=[...text.matchAll(/쓰기:(\\S+)/g)].at(-1)?.[1];for(const one of file?.split(',')||[])fs.appendFileSync(one,'// x\\n');console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'끝'}}));});`);
  const command = () => [process.execPath, [worker, '-']];
  const server = createDesk({ dataDir: join(root, 'data'), codexHome: join(root, 'codex'), workerCommand: command, agyCommand: command, clCommand: command, timeoutMs, sandbox, quackUrl: '', qmd: null, limits: { cpu: 101, memory: 101, minFreeGb: 0 }, difficulty: async () => ({ kind, tier: 'light', reason: '테스트' }) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  const api = async (path, data, method = data === undefined ? 'GET' : 'POST') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, { method, headers: { 'content-type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: res.status, data: await res.json() };
  };
  assert.equal((await api('orchestrator', { fullAccess }, 'PATCH')).status, 200);
  const find = async (id, ok) => { for (let i = 0; i < 600; i++) { const task = (await api('tasks')).data.find(item => item.id === id); if (ok(task)) return task; await delay(25); } throw Error('시간 초과'); };
  const start = async (file, extra = {}) => {
    const made = await api('tasks', { title: '작업', project, request: file ? `쓰기:${file}` : '읽기만', criteria: '바뀜', check: 'project', ...extra });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    assert.equal((await api(`tasks/${made.data.id}/run`, {})).status, 202);
    return made.data;
  };
  const ended = task => ['completed', 'review', 'failed', 'stopped'].includes(task.status);
  const run = async (file, extra) => find((await start(file, extra)).id, ended);
  const again = async (task, instruction) => { assert.equal((await api(`tasks/${task.id}/enqueue`, { resume: true, followUp: instruction })).status, 202); return find(task.id, item => item.runs.length > task.runs.length && ended(item)); };
  const profile = async () => (await api(`verification?project=${encodeURIComponent(project)}`)).data;
  const count = (name = 'root') => existsSync(join(project, `count-${name}.log`)) ? readFileSync(join(project, `count-${name}.log`), 'utf8').length : 0;
  return { api, find, start, run, again, profile, project, count };
}

test('작업이 끝나면 바뀐 폴더의 테스트만 돌리고, 통과한 것을 배정이 배우는 기록으로 남긴다', async t => {
  const f = await desk(t, { suites: { back: suite('back'), front: suite('front') } });
  const first = await f.run('back/a.js');
  assert.equal(first.status, 'completed', first.logs); assert.equal(first.check, 'tests');
  assert.equal(first.runs[0].verifiedOutcome, true); assert.match(first.runs[0].testNote, /back Node 테스트 통과/);
  assert.deepEqual([f.count('back'), f.count('front')], [1, 0]);
  assert.deepEqual((await f.profile()).tests, ['back|node']);
  for (const [file, note] of [['back/설명.md', /바뀐 코드가 없어/], ['', /바뀐 코드가 없어/], ['other.js', /돌릴 테스트가 없어/]]) {
    const task = await f.run(file);
    assert.equal(task.status, 'completed', task.logs); assert.match(task.runs[0].testNote, note); assert.equal(task.runs[0].verifiedOutcome, undefined);
  }
  // 복사본에는 node_modules가 없어 멀쩡한 작업도 실패할 수 있다.
  assert.equal((await f.run('back/b.js', { isolate: true })).check, 'diff');
  assert.deepEqual([f.count('back'), f.count('front')], [1, 0]);
});

test('처음 돌린 테스트가 깨지면 AI의 실패로 세지 않고, 이어서 고치면 다시 돌려 확인한다', async t => {
  const f = await desk(t, { suites: { '': suite('root', "if(!fs.existsSync(path.join(root,'fixed.js')))throw Error('깨짐')") } });
  const first = await f.run('a.js');
  assert.equal(first.status, 'review', first.logs); assert.equal(first.runs.length, 1); assert.equal(first.runs[0].verifiedOutcome, undefined);
  assert.equal(f.count(), 2, '한 번 더 확인한다');
  const other = await f.run('b.js');
  assert.equal(other.status, 'completed'); assert.match(other.runs[0].testNote, /전부터 실패하던/); assert.equal(f.count(), 2);
  const fixed = await f.again(first, '쓰기:fixed.js');
  assert.equal(fixed.status, 'completed', fixed.logs); assert.equal(f.count(), 3); assert.deepEqual((await f.profile()).tests, ['node']);
});

test('통과하던 테스트가 깨지면 실패로, 다시 돌려 통과하면 흔들린 테스트로 남긴다', async t => {
  const f = await desk(t, { suites: { '': suite('root', "if(runs===2||fs.existsSync(path.join(root,'bad.js')))throw Error('깨짐')") } });
  assert.equal((await f.run('a.js')).runs[0].verifiedOutcome, true);
  const flaky = await f.run('b.js');
  assert.equal(flaky.status, 'completed', flaky.logs); assert.equal(flaky.runs[0].flaky, true); assert.equal(flaky.runs[0].verifiedOutcome, undefined, '흔들린 결과로 AI를 평가하지 않는다');
  assert.equal(f.count(), 3);
  const bad = await f.run('bad.js');
  assert.equal(bad.status, 'failed'); assert.equal(bad.runs[0].verifiedOutcome, true); assert.equal(f.count(), 5);
});

test('직접 저장한 방식은 그대로 쓰고, 자동으로 되돌리면 다시 찾는다', async t => {
  const f = await desk(t);
  await f.api('verification', { project: f.project, check: 'diff', health: '' }, 'PUT');
  assert.equal((await f.run('a.js')).check, 'diff'); assert.equal(f.count(), 0);
  await f.api('verification', { project: f.project, check: 'tests', health: '' }, 'PUT');
  assert.equal((await f.run('b.js')).check, 'tests'); assert.equal(f.count(), 1);
});

test('모든 권한 승인이 꺼져 있으면 AI가 고친 테스트를 저절로 실행하지 않고, 폴더에 자동을 직접 저장했을 때만 돌린다', async t => {
  const f = await desk(t, { fullAccess: false });
  const first = await f.run('test/a.test.cjs');
  assert.equal(first.status, 'completed', first.logs); assert.equal(f.count(), 0);
  assert.match(first.runs[0].testNote, /권한 승인'이 꺼져/); assert.equal(first.runs[0].noTests, true); assert.equal(first.runs[0].verifiedOutcome, undefined);
  assert.equal((await f.profile()).allowed, false);
  await f.api('verification', { project: f.project, check: 'tests', health: '' }, 'PUT');
  assert.equal((await f.profile()).allowed, true);
  await f.run('a.js'); await f.run('b.js'); assert.equal(f.count(), 2, '한 번 돌린 뒤에도 고른 것을 기억한다');
});

test('아래 폴더에 테스트가 있어도 루트 코드가 바뀌면 루트 npm 테스트를 돌린다', async t => {
  const f = await desk(t, { suites: { '': suite('root'), child: suite('child') } });
  writeFileSync(join(f.project, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test/a.test.cjs' } }));
  assert.match((await f.run('a.js')).runs[0].testNote, /npm run test/); assert.deepEqual([f.count(), f.count('child')], [1, 0]);
  await f.run('child/a.js'); assert.deepEqual([f.count(), f.count('child')], [1, 1], '아래 폴더만 바뀌면 루트 스크립트로 두 번 돌리지 않는다');
  writeFileSync(join(f.project, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  await f.run('child/b.js'); assert.deepEqual([f.count(), f.count('child')], [1, 2], '루트 node --test도 아래 폴더까지 훑으므로 마찬가지다');
});

test('한 폴더가 통과해도 다른 폴더가 시간을 넘기면 AI의 실패로 평가하지 않는다', async t => {
  const f = await desk(t, { timeoutMs: 8000, suites: { a: suite('a'), b: suite('b', "if(fs.existsSync(path.join(root,'b','slow.js')))return new Promise(done=>setTimeout(done,60000))") } });
  assert.equal((await f.run('a/x.js,b/x.js')).runs[0].verifiedOutcome, true);
  const slow = await f.run('a/y.js,b/slow.js');
  assert.equal(slow.status, 'failed', slow.logs); assert.match(slow.runs[0].testNote, /a Node 테스트 통과, b Node 테스트 시간 초과/); assert.equal(slow.runs[0].verifiedOutcome, undefined);
});

test('몇 개 돌았는지 알 수 없는 npm 스크립트는 통과해도 확인한 것으로 세지 않는다', async t => {
  const f = await desk(t);
  writeFileSync(join(f.project, 'package.json'), JSON.stringify({ scripts: { test: 'echo no tests executed' } }));
  const task = await f.run('a.js');
  assert.equal(task.status, 'completed', task.logs); assert.equal(task.runs[0].noTests, true); assert.equal(task.runs[0].verifiedOutcome, undefined);
  assert.deepEqual((await f.profile()).tests, []);
});

test('Spring은 돌린 개수를 확인했을 때만 확인한 것으로 세고, 0개면 세지 않는다', async t => {
  const f = await desk(t), xml = count => `<testsuite name="A" tests="${count}" skipped="0" failures="0">`;
  mkdirSync(join(f.project, 'src', 'test', 'resources'), { recursive: true }); writeFileSync(join(f.project, 'build.gradle'), "id 'org.springframework.boot'");
  writeFileSync(join(f.project, 'gradlew.bat'), '@echo ^> Task :test NO-SOURCE\r\n'); writeFileSync(join(f.project, 'gradlew'), 'echo "> Task :test NO-SOURCE"\n');
  const none = await f.run('a.js'); assert.equal(none.status, 'completed', none.logs); assert.equal(none.runs[0].verifiedOutcome, undefined); assert.equal(none.runs[0].noTests, true); assert.deepEqual((await f.profile()).tests, []);
  const results = join(f.project, 'build', 'test-results', 'test'); mkdirSync(results, { recursive: true }); writeFileSync(join(results, 'TEST-A.xml'), xml(2));
  const stale = await f.run('c.js'); assert.equal(stale.runs[0].noTests, true, '예전 실행이 남긴 결과는 세지 않는다'); assert.equal(stale.runs[0].verifiedOutcome, undefined);
  writeFileSync(join(f.project, 'write.cjs'), `if (process.argv[2] === 'cleanTest') require('node:fs').writeFileSync('build/test-results/test/TEST-A.xml', ${JSON.stringify(xml(2))});`);
  writeFileSync(join(f.project, 'gradlew.bat'), '@node write.cjs %1\r\n'); writeFileSync(join(f.project, 'gradlew'), 'node write.cjs "$1"\n');
  const some = await f.run('b.js'); assert.equal(some.runs[0].verifiedOutcome, true, some.logs); assert.deepEqual((await f.profile()).tests, ['spring']);
  for (const text of ['[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 1', 'Gradle 실행 테스트 3개']) assert.equal(ranSpring(text), true, text);
  for (const text of ['', 'BUILD SUCCESSFUL', 'Tests run: 2, Failures: 0, Errors: 0, Skipped: 2', 'Gradle 실행 테스트 0개']) assert.equal(ranSpring(text), false, text);
});

test('테스트 도구마다 다른 요약에서 하나라도 돌았는지 읽는다', () => {
  for (const text of ['# pass 3', 'ℹ fail 1', '\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m3 passed\u001b[39m\u001b[22m\u001b[90m (3)\u001b[39m', ' Tests  1 failed | 2 passed (3)', 'Tests:       1 skipped, 3 passed, 4 total', '  3 passing (10ms)', '  12 passed (4.2s)', '1 test passed', '===== 3 passed in 0.12s ====='])
    assert.equal(ranTests('빌드\n' + text + '\n'), true, text);
  for (const text of ['', '# tests 0\n# pass 0\n# fail 0', 'ℹ pass 0', 'no tests executed', 'No test files found, exiting with code 0', ' Tests  no tests', 'Tests:       0 total', '  0 passing (1ms)', 'Tests  2 skipped (2)', '> echo 10 files'])
    assert.equal(ranTests(text), false, text);
});

test('공용 파일에서 만든 테스트가 계속 실패하면 흔들린 테스트로 넘기지 않는다', async t => {
  const f = await desk(t);
  assert.equal((await f.run('a.js')).status, 'completed');
  mkdirSync(join(f.project, 'lib'));
  writeFileSync(join(f.project, 'lib', 'define.cjs'), "module.exports=()=>require('node:test')('공용',()=>{throw Error('깨짐')});");
  writeFileSync(join(f.project, 'test', 'b.test.cjs'), "require('../lib/define.cjs')();");
  const task = await f.run('b.js');
  assert.equal(task.status, 'failed', task.logs); assert.equal(task.runs[0].flaky, undefined);
});

test('컨테이너로 정한 폴더는 권한 승인이 꺼져 있어도 폴더별 테스트를 함께 돌리고, 준비하지 못하면 실패로 세지 않는다', async t => {
  let installed = false, now = 0, most = 0, act = async () => ({ passed: true, timedOut: false, output: '# pass 1\n' });
  const sandbox = { installed: async () => installed, run: async options => { most = Math.max(most, ++now); await delay(100); try { options.onText('줄\n'); return await act(options); } finally { now--; } } };
  const f = await desk(t, { fullAccess: false, sandbox, suites: { a: suite('a'), b: suite('b') } }), choose = () => f.api('verification', { project: f.project, check: 'container', health: '' }, 'PUT');
  assert.equal((await choose()).status, 400, 'docker가 없으면 저장하지 않는다'); installed = true; assert.equal((await choose()).status, 200);
  assert.deepEqual([(await f.profile()).container, (await f.profile()).allowed], [true, true]);
  const both = await f.run('a/x.js,b/x.js');
  assert.equal(both.status, 'completed', both.logs); assert.equal(most, 2, '두 폴더를 동시에 돌린다'); assert.equal(both.runs[0].verifiedOutcome, true);
  assert.equal(both.runs[0].testNote, '컨테이너에서 a Node 테스트 통과, b Node 테스트 통과'); assert.match(both.logs, /\[a\] 줄/); assert.deepEqual([f.count('a'), f.count('b')], [0, 0], '이 PC에서는 돌리지 않는다');
  act = async ({ test }) => ({ passed: test.dir !== 'b', timedOut: false, output: '# fail 1\n' });
  assert.equal((await f.run('a/y.js,b/y.js')).status, 'failed'); assert.equal((await f.profile()).container, true);
  act = async () => { throw Error('엔진이 꺼져 있습니다.'); };
  const off = await f.run('a/z.js');
  assert.equal(off.status, 'review', off.logs); assert.match(off.error, /엔진이 꺼져/); assert.equal(off.runs[0].verifiedOutcome, undefined);
  act = ({ signal }) => new Promise(done => { const end = () => done({ passed: false, timedOut: false, output: '' }); if (signal.aborted) end(); else signal.addEventListener('abort', end); });
  const { id } = await f.start('a/w.js'); for (let i = 0; i < 400 && !now; i++) await delay(25);
  await f.api(`tasks/${id}/stop`, {}); await f.find(id, item => item.status === 'stopped'); assert.equal(now, 0, '멈추면 컨테이너도 멈춘다');
});

test('테스트를 돌리는 중에 멈추면 중단으로 끝난다', async t => {
  const f = await desk(t, { suites: { '': suite('root', 'return new Promise(done=>setTimeout(done,15000))') } });
  const { id } = await f.start('a.js');
  for (let i = 0; i < 400 && !f.count(); i++) await delay(25);
  assert.equal((await f.api(`tasks/${id}/stop`, {})).status, 202);
  const task = await f.find(id, item => item.status === 'stopped');
  assert.equal(f.count(), 1, '다시 돌리지 않는다'); assert.deepEqual((await f.profile()).tests, []); assert.equal(task.runs[0].verifiedOutcome, undefined);
});

test('루트와 바로 아래 폴더에서 돌릴 수 있는 테스트를 찾는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-desk-tests-')), found = () => findTests(root).map(testKey);
  const scripts = (dir, value) => { mkdirSync(join(root, dir), { recursive: true }); writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ scripts: value })); };
  assert.deepEqual(found(), []);
  scripts('', { 'workspace:test': 'node --test scripts/a.test.mjs', build: 'x' }); assert.deepEqual(found(), ['npm|workspace:test']);
  scripts('', { 'a:test': 'x', 'b:test': 'x' }); assert.deepEqual(found(), [], '어느 것인지 모르면 고르지 않는다');
  scripts('', { test: 'npm --prefix web run test' }); scripts('web', { test: 'vitest run' }); scripts('node_modules/x', { test: 'node --test' });
  assert.deepEqual(found(), ['npm|test', 'web|npm|test']);
  scripts('', { posttest: 'x', test: 'node --test' }); assert.deepEqual(found(), ['npm|test', 'web|npm|test'], '앞뒤 스크립트까지 돌린다');
  scripts('', { test: 'node --test' }); assert.deepEqual(found(), ['node', 'web|npm|test']);
  scripts('web', { test: 'echo "Error: no test specified" && exit 1' }); assert.deepEqual(found(), ['node'], 'npm init이 넣은 문구는 테스트가 아니다'); scripts('web', { test: 'vitest run' });
  mkdirSync(join(root, 'api')); for (const name of ['gradlew', 'gradlew.bat']) writeFileSync(join(root, 'api', name), '');
  writeFileSync(join(root, 'api', 'build.gradle'), "plugins { id 'org.springframework.boot' }");
  assert.deepEqual(found(), ['node', 'web|npm|test'], '테스트가 없는 Spring은 통과해도 확인한 것이 없다');
  mkdirSync(join(root, 'api', 'src', 'test'), { recursive: true }); assert.deepEqual(found(), ['api|spring', 'node', 'web|npm|test'].sort((a, b) => (a !== 'node') - (b !== 'node')));
  writeFileSync(join(root, 'package.json'), '{'); assert.deepEqual(found(), ['api|spring', 'web|npm|test']);
  mkdirSync(join(root, 'app')); writeFileSync(join(root, 'app', 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '1' } }));
  rmSync(join(root, 'node_modules'), { recursive: true }); assert.equal(found().includes('app|npm|test'), false, '의존성을 설치하지 않은 폴더는 건너뛴다');
  mkdirSync(join(root, 'app', 'node_modules')); assert.equal(found().includes('app|npm|test'), true);
});
