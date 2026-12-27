// PR 리뷰에서 찾은 문제의 재현 테스트와 파이프라인 이어 가기·자원 감시 테스트. 실제 Git 저장소와 가짜 워커로 돌린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesk } from '../server.mjs';
import { parseProcesses, processTree } from '../resources.mjs';
import { fingerprint, parsePlan, pipelineTemplates } from '../pipelines.mjs';

const report = `console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'끝'}}));`;
async function desk(t, script, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-desk-review-')), project = join(root, 'project'), dataDir = join(root, 'data');
  mkdirSync(project);
  const git = (...args) => assert.equal(spawnSync('git', ['-C', project, ...args], { windowsHide: true }).status, 0);
  git('init'); git('config', 'core.autocrlf', 'false');
  const worker = join(root, 'worker.cjs'), blocked = join(root, 'blocked.cjs');
  writeFileSync(worker, `let prompt='';process.stdin.setEncoding('utf8').on('data',d=>prompt+=d);process.stdin.on('end',()=>{const fs=require('node:fs');${script}});`);
  writeFileSync(blocked, 'process.exitCode=1;'); // 자동 배정이 다른 AI를 골라도 실제 CLI를 띄우지 않는다.
  const other = () => [process.execPath, [blocked]];
  const server = createDesk({ dataDir, codexHome: join(root, 'codex'), workerCommand: () => [process.execPath, [worker, '-']], agyCommand: other, clCommand: other, timeoutMs: 10_000, quackUrl: '', qmd: null, limits: { cpu: 101, memory: 101, minFreeGb: 0 }, ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (path, data, method = data === undefined ? 'GET' : 'POST') => {
    const res = await fetch(`${base}/api/${path}`, { method, headers: { 'content-type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: res.status, data: await res.json() };
  };
  const until = async (find, what) => { for (let i = 0; i < 400; i++) { const hit = find((await api('tasks')).data); if (hit) return hit; await delay(20); } throw Error(`시간 초과: ${what}`); };
  const ended = id => until(tasks => tasks.find(task => task.id === id && ['completed', 'review', 'failed', 'stopped'].includes(task.status)), '작업 종료');
  const run = async (body = {}) => {
    const { data } = await api('tasks', { title: '작업', project, request: '고치기', criteria: '바뀜', check: '', ...body });
    assert.equal((await api(`tasks/${data.id}/run`, {})).status, 202);
    return data.id;
  };
  return { api, until, ended, run, project, dataDir, root, base };
}
const auto = { difficulty: async () => ({ kind: 'docs', tier: 'light', reason: '테스트' }) };

test('하위 폴더 작업을 되돌려도 실행 중에 다른 폴더에서 바뀐 파일은 그대로 둔다', async t => {
  const f = await desk(t, `fs.writeFileSync('f.txt','AI\\n');const wait=setInterval(()=>{if(fs.existsSync('../go')){clearInterval(wait);${report}}},20);`);
  for (const dir of ['a', 'b']) { mkdirSync(join(f.project, dir)); writeFileSync(join(f.project, dir, 'f.txt'), 'before\n'); }
  const id = await f.run({ project: join(f.project, 'a') });
  for (let i = 0; i < 400 && readFileSync(join(f.project, 'a', 'f.txt'), 'utf8') !== 'AI\n'; i++) await delay(20);
  writeFileSync(join(f.project, 'b', 'f.txt'), '사용자\n'); writeFileSync(join(f.project, 'go'), '');
  assert.equal((await f.ended(id)).status, 'review');
  assert.equal((await f.api(`tasks/${id}/revert`, {})).status, 200);
  assert.equal(readFileSync(join(f.project, 'a', 'f.txt'), 'utf8'), 'before\n');
  assert.equal(readFileSync(join(f.project, 'b', 'f.txt'), 'utf8'), '사용자\n');
  assert.ok(existsSync(join(f.project, 'go')));
});

test('되돌리기는 비슷한 다른 곳을 고치지 않고, 같은 파일의 겹치지 않는 사용자 변경은 남긴다', async t => {
  const block = value => ['x1', 'x2', 'x3', value, 'y1', 'y2', 'y3'].join('\n'), gap = Array.from({ length: 20 }, (_, i) => `gap${i}`).join('\n');
  const file = (first, second, tail = '') => `${gap}\n${block(first)}\n${gap}\n${block(second)}\n${tail}`;
  const f = await desk(t, `fs.writeFileSync('f.txt',fs.readFileSync('f.txt','utf8').replace('OLD','NEW'));${report}`);
  const path = join(f.project, 'f.txt');
  writeFileSync(path, file('OLD', 'OLD'));
  const id = await f.run(); await f.ended(id);
  assert.equal(readFileSync(path, 'utf8'), file('NEW', 'OLD'));
  writeFileSync(path, file('USER', 'NEW'));
  assert.equal((await f.api(`tasks/${id}/revert`, {})).status, 409);
  assert.equal(readFileSync(path, 'utf8'), file('USER', 'NEW'), '거절하면 아무것도 바꾸지 않는다');
  writeFileSync(path, file('NEW', 'OLD', '사용자가 덧붙임\n'));
  assert.equal((await f.api(`tasks/${id}/revert`, {})).status, 200);
  assert.equal(readFileSync(path, 'utf8'), file('OLD', 'OLD', '사용자가 덧붙임\n'));
});

test('판단을 기다리는 사이 파이프라인을 멈추면 워커를 띄우지 않는다', async t => {
  let release, entered; const held = new Promise(done => { release = done; }), reached = new Promise(done => { entered = done; });
  const pipelines = { one: { name: '하나', summary: '작업', base: 'http://127.0.0.1', stages: [{ id: 'work', name: '작업', worker: 'codex', request: () => '작업', measure: () => 0, check: () => '' }] } };
  const f = await desk(t, `fs.writeFileSync('ran.txt','');${report}`, { pipelines, difficulty: async () => { entered(); await held; return { kind: 'docs', tier: 'light', reason: '테스트' }; } });
  const { data: { id } } = await f.api('pipelines', { template: 'one', project: f.project });
  await reached;
  await f.until(tasks => tasks.find(task => task.parent === id && task.status !== 'queued'), '단계 시작');
  assert.equal((await f.api(`tasks/${id}/stop`, {})).status, 202);
  release();
  const child = await f.until(tasks => tasks.find(task => task.parent === id && task.status === 'stopped'), '단계 멈춤');
  await delay(300);
  assert.equal(child.runs.length, 0); assert.ok(!existsSync(join(f.project, 'ran.txt')));
});

test('결과를 재는 사이 단계를 다시 실행하면 옛 측정값을 버리고 새 실행을 다시 잰다', async t => {
  let release, entered, calls = 0; const held = new Promise(done => { release = done; }), reached = new Promise(done => { entered = done; });
  const pipelines = { one: { name: '하나', summary: '작업', base: 'http://127.0.0.1', stages: [{ id: 'work', name: '작업', worker: 'codex', request: () => '작업',
    measure: async () => { const call = ++calls; if (call === 2) { entered(); await held; } return call; }, check: (before, after) => after >= 3 ? '' : '옛 실행의 값입니다.' }] } };
  const f = await desk(t, `fs.appendFileSync('n.txt','x');${report}`, { pipelines, ...auto });
  const { data: { id } } = await f.api('pipelines', { template: 'one', project: f.project });
  await reached;
  const child = (await f.api('tasks')).data.find(task => task.parent === id);
  assert.equal((await f.api(`tasks/${child.id}/resume`, {})).status, 202);
  await f.until(tasks => tasks.find(task => task.id === child.id && task.runs.length === 2 && task.runs[1].finishedAt && task.status === 'review'), '두 번째 실행');
  release();
  const parent = await f.until(tasks => tasks.find(task => task.id === id && task.status !== 'running'), '파이프라인 종료');
  assert.equal(parent.status, 'completed', parent.error); assert.equal(parent.pipeline.stages[0].checkedRun, 2);
});

test('확인 완료는 화면에서 본 실행이 최신일 때만 받는다', async t => {
  const f = await desk(t, report), id = await f.run(); await f.ended(id);
  assert.equal((await f.api(`tasks/${id}`, { archived: true, run: 0 }, 'PATCH')).status, 409);
  assert.equal((await f.api(`tasks/${id}`, { archived: true, run: 1 }, 'PATCH')).status, 200);
});

test('포트 충돌로 시작하지 못한 서버는 실행 중인 파이프라인 기록을 바꾸지 않는다', async t => {
  const pipelines = { one: { name: '하나', summary: '작업', stages: [{ id: 'work', name: '작업', worker: 'codex', approve: true, request: () => '작업', measure: () => 0, check: () => '' }] } };
  const f = await desk(t, report, { pipelines, ...auto });
  const { data: { id } } = await f.api('pipelines', { template: 'one', project: f.project });
  await f.until(tasks => tasks.find(task => task.id === id && /확인 완료/.test(task.pipeline.stages[0].note || '')), '확인 대기');
  const path = join(f.dataDir, 'tasks.json'), before = readFileSync(path, 'utf8');
  const second = createDesk({ dataDir: f.dataDir, quackUrl: '', qmd: null, pipelines }); second.listen(Number(new URL(f.base).port), '127.0.0.1');
  assert.equal((await once(second, 'error'))[0].code, 'EADDRINUSE'); await delay(100);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('직접 고른 AI로 돌린 작업도 검증 결과를 지표에 반영한다', async t => {
  const f = await desk(t, `fs.writeFileSync('f.txt',fs.existsSync('f.txt')?'x  \\n':'x\\n');${report}`);
  writeFileSync(join(f.project, 'f.txt'), 'a\n'); assert.equal(spawnSync('git', ['-C', f.project, 'add', '.'], { windowsHide: true }).status, 0);
  assert.equal((await f.ended(await f.run({ check: 'diff' }))).status, 'failed');
  assert.match(await (await fetch(`${f.base}/metrics`)).text(), /agent_desk_runs_total\{worker="codex",kind="",result="fail"\} 1/);
});

test('계획은 대소문자만 다른 같은 파일과 빈 선행 단계를 받지 않고, 파일이 너무 많으면 지문 대신 오류를 낸다', () => {
  const plan = steps => parsePlan('```json\n' + JSON.stringify({ steps }) + '\n```');
  const step = (id, files, after = []) => ({ id, name: id, request: id, files, after });
  assert.match(plan([step('a', ['src/API.js']), step('b', ['src/api.js'])]).error ?? '', /같은 파일/);
  assert.match(plan([step('a', [], [''])]).error ?? '', /앞에 나온 단계가 아닙니다/);
  const dir = mkdtempSync(join(tmpdir(), 'agent-desk-print-')); for (const name of ['a', 'b']) writeFileSync(join(dir, name), name);
  assert.throws(() => fingerprint(dir, ['.'], 2), /2개를 넘어/); assert.match(fingerprint(dir, ['.'], 3), /^[0-9a-f]{12}$/);
});

test('찍어낸 도구는 제목이 코드로 실행되지 않고, 이상한 주소에도 버티며, 주석이 아니라 실제 바인딩으로 확인한다', async () => {
  const [, , stamp, , final] = pipelineTemplates['new-tool'].stages, project = mkdtempSync(join(tmpdir(), 'agent-desk-tool-'));
  const look = { eyebrow: '도구', heading: '제목\u2028globalThis.injected=1//', description: '설명', cta: '실행', background: '#ffffff', accent: '#1d4ed8', layout: 'left' };
  const ctx = { project, id: 'abcdef12-0000', items: {}, results: { design: [JSON.stringify(look)] } }, file = join(project, 'tool-abcdef12', 'server.mjs');
  assert.equal(await stamp.verify(null, ctx), '');
  const source = readFileSync(file, 'utf8'); assert.doesNotMatch(source, /injected/);
  assert.equal(await stamp.verify(null, ctx), '', '찍은 뒤 멈춘 단계도 이어 갈 수 있다');
  writeFileSync(file, `${source}// 사용자 변경\n`); assert.match(await stamp.verify(null, ctx), /덮어쓰지 않습니다: server\.mjs/); writeFileSync(file, source);
  assert.match(readFileSync(join(project, 'tool-abcdef12', 'index.html'), 'utf8'), /focus-visible \{outline:2px solid #000000/);
  const { createTool } = await import(pathToFileURL(file).href), tool = createTool(); tool.listen(0, '127.0.0.1'); await once(tool, 'listening');
  const { request } = await import('node:http');
  const status = path => new Promise((done, fail) => request({ port: tool.address().port, host: '127.0.0.1', path }, res => { res.resume(); done(res.statusCode); }).on('error', fail).end());
  assert.deepEqual([await status('//'), await status('/api/health'), await status('http://127.0.0.1:4400/api/health')], [404, 200, 200]); await new Promise(done => tool.close(done));
  assert.equal(await final.verify(null, ctx), '');
  writeFileSync(file, `// listen(port, '127.0.0.1')\n${source.replace("listen(port, '127.0.0.1', ", 'listen(port, ')}`);
  assert.match(await final.verify(null, ctx), /127\.0\.0\.1이 아닌/);
});

test('빌드 ID는 서버가 불러오는 로컬 모듈을 모두 담는다', () => {
  const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), hashed = read('build-id.mjs');
  const modules = [...read('server.mjs').matchAll(/from '\.\/([\w-]+\.mjs)'/g)].map(match => match[1]).filter(file => file !== 'build-id.mjs');
  for (const file of new Set(modules)) assert.ok(hashed.includes(`'${file}'`), file);
});

const two = (measure, check) => ({ two: { name: '둘', summary: '작업', base: 'http://127.0.0.1', stages: [
  { id: 'first', name: '첫 단계', worker: 'codex', request: () => '첫 단계', measure: () => 0, check: () => '' },
  { id: 'second', name: '둘째 단계', worker: 'codex', after: ['first'], request: () => '둘째 단계', measure, check }] } });
const settled = (f, id) => f.until(tasks => tasks.find(task => task.id === id && task.status !== 'running'), '파이프라인 종료');

test('실패한 파이프라인은 통과한 단계를 다시 돌리지 않고, 막힌 단계만 실패 이유와 함께 이어 간다', async t => {
  let calls = 0;
  const f = await desk(t, `fs.writeFileSync('prompt.txt',prompt);${report}`, { ...auto, pipelines: two(() => ++calls, (before, after) => after >= 3 ? '' : '결과가 모자랍니다.') });
  const { data: { id } } = await f.api('pipelines', { template: 'two', project: f.project });
  assert.equal((await settled(f, id)).status, 'failed');
  assert.equal((await f.api(`tasks/${id}/enqueue`, { resume: true, fresh: false })).status, 202);
  const parent = await settled(f, id), children = (await f.api('tasks')).data.filter(task => task.parent === id);
  assert.equal(parent.status, 'completed', parent.error);
  assert.deepEqual(parent.pipeline.stages.map(stage => children.find(task => task.id === stage.taskId).runs.length), [1, 2]);
  assert.match(readFileSync(join(f.project, 'prompt.txt'), 'utf8'), /실패 원인을 없애는 것도 완료 조건입니다[\s\S]*실패 원인: 결과가 모자랍니다\./);
});

test('결과를 재지 못해 실패한 단계는 이어 갈 때 워커를 다시 부르지 않고 확인만 다시 한다', async t => {
  let calls = 0;
  const f = await desk(t, report, { ...auto, pipelines: two(() => { if (++calls === 2) throw Error('앱이 꺼져 있음'); return calls; }, () => '') });
  const { data: { id } } = await f.api('pipelines', { template: 'two', project: f.project });
  assert.match((await settled(f, id)).error, /확인하지 못했습니다/);
  assert.equal((await f.api(`tasks/${id}/resume`, {})).status, 202);
  assert.equal((await settled(f, id)).status, 'completed');
  assert.ok((await f.api('tasks')).data.filter(task => task.parent === id).every(task => task.runs.length === 1));
});

test('파이프라인은 토큰 한도에 닿으면 다음 단계를 열지 않고, 이어 가면 한도를 늘려 계속한다', async t => {
  const f = await desk(t, `${report}console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:90,output_tokens:20}}));`, { ...auto, pipelines: two(() => 0, () => ''), limits: { cpu: 101, memory: 101, minFreeGb: 0, pipelineTokens: 100 } });
  const { data: { id } } = await f.api('pipelines', { template: 'two', project: f.project });
  const held = await settled(f, id);
  assert.equal(held.status, 'stopped'); assert.match(held.error, /토큰 한도 100개/); assert.equal(held.pipeline.stages.length, 1);
  assert.equal((await f.api(`tasks/${id}/resume`, {})).status, 202);
  const done = await settled(f, id);
  assert.equal(done.status, 'completed', done.error); assert.equal(done.pipeline.tokenLimit, 210);
});

test('프로세스 목록을 읽어 자식까지 묶고, 재사용된 부모 PID는 자식으로 보지 않는다', () => {
  const list = parseProcesses('win32', '10\t1\t100\t5\t1000\tnode.exe\r\n11\t10\t200\t5\t1001\tjava.exe\r\n12\t11\t300\t5\t1002\tjava.exe\r\n13\t10\t400\t5\t900\t옛날.exe\r\n깨진 줄\r\n');
  assert.deepEqual(processTree(list, [10]).map(item => item.pid).sort(), [10, 11, 12]);
  assert.deepEqual(processTree(list, [99]), []);
  const mac = parseProcesses('darwin', '  501     1  2048   1-02:03:04 Sun Dec 27 20:26:41 2026 /usr/local/bin/node\n  502   501  1024   0:01.50 Sun Dec 27 20:26:42 2026 /bin/zsh\n');
  assert.deepEqual([mac.get(501).memory, mac.get(501).cpu, mac.get(502).cpu, mac.get(501).name], [2048 * 1024, 93_784_000, 1500, 'node']);
  assert.equal(processTree(mac, [501]).length, 2);
});

test('실행 중인 작업의 메모리를 자식까지 재고, 끝난 뒤 남은 프로세스를 알린다', async t => {
  const f = await desk(t, `const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{detached:true,stdio:'ignore'});child.unref();fs.writeFileSync('pid.txt',String(child.pid));const wait=setInterval(()=>{if(fs.existsSync('go')){clearInterval(wait);${report}}},20);`, { processMs: 300 });
  t.after(() => { try { process.kill(Number(readFileSync(join(f.project, 'pid.txt'), 'utf8'))); } catch {} });
  const see = async (find, what) => { for (let i = 0; i < 600; i++) { const hit = find((await f.api('system')).data); if (hit) return hit; await delay(50); } throw Error(`시간 초과: ${what}`); };
  const id = await f.run();
  const load = await see(system => system.workers.find(item => item.id === id && item.processes >= 2), '자식까지 잰 메모리');
  assert.ok(load.memory > 20 * 1024 ** 2, `${load.memory}`);
  assert.match(await (await fetch(`${f.base}/metrics`)).text(), /agent_desk_worker_memory_bytes\{worker="codex"\} [1-9]/);
  writeFileSync(join(f.project, 'go'), '');
  const finished = await f.ended(id), pid = Number(readFileSync(join(f.project, 'pid.txt'), 'utf8'));
  assert.ok(finished.runs[0].peakMemory >= load.memory);
  await see(system => system.leftovers.some(item => item.id === id && item.processes.some(process => process.pid === pid)), '남은 프로세스');
  process.kill(pid);
  await see(system => !system.leftovers.length, '남은 프로세스 정리');
});

test('마지막으로 잰 뒤에 생긴 프로세스도 부모가 끝난 뒤 남으면 알린다', async t => {
  let me = 0, ended = false; const item = (pid, ppid, started) => [pid, { pid, ppid, started, memory: 1024, cpu: 0, name: 'node.exe' }];
  const f = await desk(t, `fs.writeFileSync('me.txt',String(process.pid));const wait=setInterval(()=>{if(fs.existsSync('go')){clearInterval(wait);${report}}},20);`,
    { processMs: 50, processes: async () => new Map(ended ? [item(999_999, me, 2000)] : me ? [item(me, 1, 1000)] : [item(1, 0, 1)]) });
  const id = await f.run();
  for (let i = 0; i < 400 && !me; i++) { me = existsSync(join(f.project, 'me.txt')) ? Number(readFileSync(join(f.project, 'me.txt'), 'utf8')) : 0; await delay(20); }
  const system = async () => (await f.api('system')).data;
  for (let i = 0; i < 400 && !(await system()).workers.length; i++) await delay(20);
  writeFileSync(join(f.project, 'go'), ''); await f.ended(id); ended = true;
  for (let i = 0; i < 100 && (await system()).leftovers[0]?.processes[0].pid !== 999_999; i++) await delay(20);
  assert.deepEqual((await system()).leftovers.map(item => [item.id, item.processes[0].pid]), [[id, 999_999]]);
});
