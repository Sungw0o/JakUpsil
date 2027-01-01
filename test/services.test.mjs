// 계속 떠 있는 컨테이너의 자동 종료와 깨우기. 규칙은 가짜 docker로, 실제 동작은 시험용 컨테이너로 본다. 다른 컨테이너는 건드리지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { image } from '../containers.mjs';
import { createServices, readUse } from '../services.mjs';
import { createDesk } from '../server.mjs';

const minute = 60_000, snmp = opens => `Tcp: RtoAlgorithm ActiveOpens PassiveOpens\nTcp: 1 9 ${opens}\n`;
function temp(t) { const root = mkdtempSync(join(tmpdir(), 'agent-desk-services-')); t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })); return root; }
// 꽥(앱·DB), 다른 프로젝트, 테스트 컨테이너가 떠 있는 PC를 흉내 낸다.
function fake(t, options = {}) {
  const calls = [], up = new Set(['app', 'db', 'other', 'box']), opens = { app: 1, other: 1 }, time = { now: 0 }, root = temp(t), gone = new Set(), fail = new Map();
  const rows = { app: 'quack-app\tquack-app:latest\t127.0.0.1:8765->8080/tcp\tquack\t\t', db: 'quack-db\tpostgres:16\t127.0.0.1:15432->5432/tcp\tquack\t\t', other: 'other\tshop:1\t0.0.0.0:80->80/tcp\t\t\t', box: 'agent-desk-1\tnode:22\t\t\tagent-desk-1\tx' };
  const docker = async (args, { env } = {}) => {
    const ok = output => ({ code: 0, output });
    if (args[0] === 'ps' && args[1] === '-a') await options.list?.();
    if (args[0] === 'ps' && args[1] === '-a') return ok(Object.keys(rows).filter(id => !gone.has(id)).join('\n'));
    if (args[0] === 'ps' && args[1] === '-aq') return ok('app\ndb\n');
    if (args[0] === 'inspect' && args.at(-1).includes('PortBindings')) return ok(options.bindings || '{}\n{}\n');
    if (args[0] === 'ps') return options.off ? { code: 1, output: '' } : ok([...up].map(id => `${id}\t${rows[id]}\n`).join(''));
    if (args[0] === 'exec') return ok(snmp(opens[args[1]] ?? 5) + (options.attached?.() && args[1] === 'db' ? '  1: 00000000:1538 0100A8C0:9000 01' : ''));
    if (args[0] === 'inspect') return ok(args.join(' ').includes('Health') ? 'healthy\n' : '192.168.0.1 \n');
    if (args[0] === 'stats') return ok('app\t240.00%\t200MiB / 15GiB\ndb\t0.00%\t56MiB / 15GiB\nother\t0%\t1.5GiB / 15GiB\n');
    calls.push(args.join(' ') + (env ? ` ${JSON.stringify(env)}` : '')); await options.slow?.(args);
    if (fail.get(args.join(' ')) > 0) { fail.set(args.join(' '), fail.get(args.join(' ')) - 1); return { code: 1, output: '실패' }; }
    if (args[0] === 'stop') args.slice(1).forEach(id => up.delete(id)); if (args[0] === 'start') args.slice(1).forEach(id => up.add(id));
    return ok('');
  };
  const make = () => createServices({ file: join(root, 'containers.json'), tools: options.tools || [{ group: 'quack', name: '꽥', dir: root, url: 'http://localhost:8765/' }], docker, engine: async () => true, clock: () => time.now, alive: async url => up.has('app') && (!options.at || url === options.at), pause: async ms => { time.now += ms; }, pressed: options.pressed });
  return { calls, up, opens, rows, gone, fail, make, services: make(), after: async (services, minutes) => { time.now += minutes * minute; await services.tick(); } };
}

test('받은 연결 수와 이 PC에서 붙은 연결을 읽는다', () => {
  const line = (local, remote, state) => `  2: ${local} ${remote} ${state} 0`;
  assert.deepEqual(readUse(snmp(7), [8080], ['172.27.0.1']), { opens: 7, attached: false });
  assert.equal(readUse(`${snmp(7)}${line('0000000000000000FFFF000002001BAC:1F90', '0000000000000000FFFF000001001BAC:8F06', '01')}`, [8080], ['172.27.0.1']).attached, true);
  assert.equal(readUse(`${snmp(7)}${line('02001BAC:1538', '03001BAC:8F06', '01')}`, [5432], ['172.27.0.1']).attached, false, '같은 묶음의 앱이 붙은 것은 세지 않는다');
  assert.equal(readUse('', [8080], []), null);
});

test('안 쓰는 도구는 앱부터 끄고, 깨우면 DB부터 켠다. 다른 프로젝트와 테스트 컨테이너는 두고 본다', async t => {
  const f = fake(t), { services } = f;
  await services.tick(); await f.after(services, 29); assert.deepEqual(f.calls, []);
  f.opens.app++; await f.after(services, 1); await f.after(services, 29); assert.deepEqual(f.calls, [], '그 사이 접속이 있으면 다시 센다');
  await f.after(services, 1); assert.deepEqual(f.calls, ['stop app', 'stop db']); assert.deepEqual([...f.up], ['other', 'box']);
  const asleep = (await services.view()).groups.find(item => item.group === 'quack'); assert.deepEqual([asleep.state, asleep.why], ['asleep', '30분 동안 쓰지 않아 끔']);
  const later = f.make(); await later.launch(); assert.equal(f.calls.length, 2, '다시 열어도 안 쓰던 것은 켜지 않는다');
  await Promise.all([later.wake('quack'), later.start('quack')]); assert.deepEqual(f.calls.slice(2), ['start db', 'start app']);
  assert.equal((await later.view()).groups.find(item => item.group === 'quack').state, 'running');
  await assert.rejects(later.stop('agent-desk'), /작업을 중단하면/);
});

test('고른 묶음만 자동으로 끄고, 메모리가 모자라면 더 빨리 끄며, 쓰는 중이거나 알 수 없으면 끄지 않는다', async t => {
  let tight = false, attached = true;
  const f = fake(t, { pressed: () => tight, attached: () => attached }), { services } = f;
  await services.tick(); await f.after(services, 90); assert.deepEqual(f.calls, [], 'DB에 직접 붙어 있으면 쓰는 중이다');
  attached = false; services.configure({ minutes: 0 }); await f.after(services, 90); assert.deepEqual(f.calls, []);
  services.configure({ minutes: 60, group: 'other', auto: true }); services.configure({ group: 'quack', auto: false }); await services.tick(); tight = true; await f.after(services, 5); assert.deepEqual(f.calls, ['stop other']);
  const view = await f.make().view(); assert.deepEqual([view.minutes, view.tight, view.groups.find(item => item.group === 'quack').memory, view.groups.find(item => item.group === 'quack').auto], [60, 5, 256 * 1024 ** 2, false]);
  const off = fake(t, { off: true }); await off.services.tick(); assert.equal((await off.services.view()).engine, false);
});

test('일부만 꺼지거나 켜져도 처음 끈 앱과 DB를 모두 다시 켤 수 있다', async t => {
  const f = fake(t, { tools: [] }), { services } = f; // 작업실에 등록하지 않은 묶음은 기록으로만 다시 켠다.
  f.fail.set('stop db', 1); await assert.rejects(services.stop('quack')); assert.deepEqual([...f.up], ['db', 'other', 'box']);
  services.configure({ group: 'other', auto: false }); services.configure({ group: 'quack', auto: true }); await services.tick();
  await services.stop('quack'); f.fail.set('start app', 1); await assert.rejects(services.start('quack')); assert.equal(f.up.has('db'), true); assert.equal(f.up.has('app'), false);
  await services.tick(); await services.start('quack'); assert.deepEqual(['app', 'db'].map(id => f.up.has(id)), [true, true]);
  // 다른 곳에서 지운 앱은 더 기다리지 않는다.
  await services.stop('quack'); f.up.add('db'); f.gone.add('app'); await services.tick(); await assert.rejects(services.start('quack'), /작업실이 멈춘/);
});

test('밖에서 앱만 켠 도구를 열면 함께 꺼 둔 DB까지 켜고, 켜지 못하면 기록을 남긴다', async t => {
  const f = fake(t), { services } = f; await services.stop('quack'); f.up.add('app'); f.calls.length = 0;
  f.fail.set('start db', 1); await assert.rejects(services.start('quack')); assert.equal(f.up.has('db'), false);
  await services.start('quack'); assert.equal(f.up.has('db'), true); assert.deepEqual(f.calls, ['start db', 'start db', 'start app']);
  f.calls.length = 0; await services.start('quack'); assert.deepEqual(f.calls, [], '다 켠 뒤에는 기록이 없다');
});

test('상태를 살피는 사이에 다시 끄면 새 기록을 지우지 않는다', async t => {
  let asked, free; const seen = new Promise(done => { asked = done; }), held = new Promise(done => { free = done; });
  const f = fake(t, { tools: [], list: () => asked && (asked(), asked = null, held) }), { services } = f; services.configure({ group: 'quack', auto: true });
  await services.stop('quack'); f.up.add('db'); f.gone.add('app');
  const ticking = services.tick(); await seen; await services.stop('quack'); free(); await ticking;
  assert.equal(f.up.has('db'), false); f.gone.clear(); await services.start('quack'); assert.equal(f.up.has('db'), true);
});

test('끄는 중에 깨우면 다 꺼진 뒤 다시 켜고, 물려받은 속성 이름의 묶음은 끄지 않는다', async t => {
  let free; const held = new Promise(done => { free = done; }), f = fake(t, { slow: args => args[0] === 'stop' ? held : undefined }), { services } = f;
  const stopping = services.stop('quack'); while (!f.calls.length) await new Promise(setImmediate);
  const woken = services.wake('quack'); free(); await Promise.all([stopping, woken]); assert.deepEqual(f.calls, ['stop app', 'stop db', 'start db', 'start app']);
  // 끄기가 기록을 남기기 전에 켜기까지 예약돼 있어도 다 켜진 뒤에 돌아온다.
  const queued = fake(t), all = [queued.services.stop('quack'), queued.services.start('quack')]; await queued.services.wake('quack');
  assert.deepEqual(['app', 'db'].map(id => queued.up.has(id)), [true, true]); assert.deepEqual(queued.calls, ['stop app', 'stop db', 'start db', 'start app']); await Promise.all(all);
  const odd = fake(t); odd.rows.other = odd.rows.other.replace('\t\t\t', '\tconstructor\t\t'); await odd.services.tick(); await odd.after(odd.services, 31); assert.equal(odd.up.has('other'), true); await assert.rejects(odd.services.start('constructor'), /작업실이 멈춘/);
});

test('포트도 compose도 없이 띄운 컨테이너가 있어도 목록을 읽고 자동으로 끈다', async t => {
  const f = fake(t); f.rows.bare = 'bare\tpostgres:17\t\t\t\t'; f.up.add('bare');
  await f.services.tick(); await f.after(f.services, 31); assert.deepEqual(f.calls, ['stop app', 'stop db']); assert.ok((await f.services.view()).groups.some(item => item.group === 'bare'));
});

test('다른 포트로 띄워 둔 도구는 그 주소로 확인하고, 다시 만들 때도 그 포트를 쓴다', async t => {
  const tools = [{ group: 'quack', name: '꽥', dir: '.', url: 'http://localhost:8082/', port: { env: 'APP_PORT', inside: 8080 } }], bindings = '{}\n{"16686/tcp":[{"HostPort":"16686"}],"8080/tcp":[{"HostIp":"","HostPort":"8081"}]}\n';
  const f = fake(t, { tools, bindings, at: 'http://localhost:8081/' }), { services } = f;
  await services.start('quack'); assert.deepEqual(f.calls, [], '떠 있으면 다시 만들지 않는다'); assert.deepEqual(await services.urls(), { quack: 'http://localhost:8081' });
  await services.stop('quack'); await services.wake('quack'); assert.deepEqual(f.calls.splice(0), ['stop app', 'stop db', 'start db', 'start app']);
  f.up.delete('app'); await assert.rejects(services.start('quack')); assert.equal(f.calls[0], 'compose up -d {"APP_PORT":"8081"}');
  const web = fake(t, { tools, bindings: '{"8080/tcp":[{"HostPort":"80"}]}' }); web.up.delete('app'); await assert.rejects(web.services.start('quack')); assert.equal(web.calls[0], 'compose up -d {"APP_PORT":"80"}', '80은 주소에서 생략된다');
  assert.deepEqual(await fake(t, { tools }).services.urls(), { quack: 'http://localhost:8082' }, '아직 없으면 기본 주소');
  for (const odd of ['{"8080/tcp":[{"HostPort":""}]}', '{"8080/tcp":[{"HostPort":"8081; x"}]}', 'null\n깨짐']) assert.deepEqual(await fake(t, { tools, bindings: odd }).services.urls(), { quack: 'http://localhost:8082' }, odd);
});

test('화면의 도구 주소와 보안 정책은 실제 포트 하나만 허용한다', async t => {
  const tools = [{ group: 'beanstack', name: 'BeanStack', dir: '.', url: 'http://localhost:8082/', port: { env: 'APP_PORT', inside: 8080 } }], f = fake(t, { tools, bindings: '{"8080/tcp":[{"HostPort":"8081"}]}' });
  const server = createDesk({ dataDir: temp(t), codexHome: temp(t), quackUrl: '', qmd: null, services: f.services }); server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  const at = `http://127.0.0.1:${server.address().port}`, page = await fetch(at), csp = page.headers.get('content-security-policy'), html = await page.text();
  assert.match(csp, /connect-src [^;]*http:\/\/localhost:8081;/); assert.match(csp, /frame-src [^;]*http:\/\/localhost:8081;/); assert.match(html, /url:'http:\/\/localhost:8081\/'/); assert.equal((csp + html).includes('localhost:8082'), false);
  assert.deepEqual(await (await fetch(`${at}/api/containers/urls`)).json(), { beanstack: 'http://localhost:8081' });
});

test('컨테이너 API는 있는 묶음만 켜고 끄며 잘못된 값은 거절한다', async t => {
  const f = fake(t), server = createDesk({ dataDir: temp(t), codexHome: temp(t), quackUrl: '', qmd: null, services: f.services });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  const call = async (data, method = 'POST') => { const res = await fetch(`http://127.0.0.1:${server.address().port}/api/containers`, data ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : {}); return [res.status, await res.json()]; };
  assert.equal((await call())[1].groups.length, 3);
  for (const [data, method] of [[{ action: 'stop', group: '없음' }], [{ action: 'rm', group: 'quack' }], [{ action: 'stop', group: ['quack'] }], [{ minutes: 7 }, 'PATCH'], [{ group: 'quack', auto: 'yes' }, 'PATCH']]) assert.equal((await call(data, method))[0], 400, JSON.stringify(data));
  assert.equal((await call({ action: 'stop', group: 'agent-desk' }))[0], 409); assert.deepEqual(f.calls, []);
  assert.equal((await call({ action: 'stop', group: 'other' }))[0], 200); assert.deepEqual(f.calls, ['stop other']); assert.equal((await call({ action: 'start', group: 'other' }))[0], 200);
  assert.equal((await call({ minutes: 15 }, 'PATCH'))[0], 200); assert.equal((await call())[1].minutes, 15);
});

const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }), redis = 'redis:7-alpine';
const skip = [image, redis].every(name => docker('image', 'inspect', name).status === 0) ? false : '컨테이너 엔진이나 시험용 이미지가 없습니다.';
test('실제 컨테이너를 안 쓰면 끄고, 깨우면 데이터가 남은 채로 다시 응답한다', { skip }, async t => {
  const group = `agent-desk-test-${process.pid}`, mark = ['--label', `com.docker.compose.project=${group}`], made = [];
  t.after(() => docker('rm', '-f', '-v', ...made));
  const run = (...args) => { const result = docker('run', '-d', ...mark, ...args); assert.equal(result.status, 0, result.stderr); made.push(result.stdout.trim()); return result.stdout.trim(); };
  const db = run('--health-cmd', 'redis-cli ping', '--health-interval', '1s', redis), app = run('--init', '-p', '127.0.0.1::8080', image, 'node', '-e', "require('http').createServer((q,r)=>r.end('ok')).listen(8080)");
  docker('exec', db, 'redis-cli', 'set', '남길 값', '있음');
  // 포트는 다시 켤 때 바뀔 수 있어 매번 물어본다.
  const url = () => `http://${docker('port', app, '8080').stdout.trim().split('\n')[0]}`, alive = async () => { try { return (await fetch(url(), { signal: AbortSignal.timeout(1000), headers: { connection: 'close' } })).ok; } catch { return false; } };
  let now = Date.now(); const shift = minutes => { now += minutes * minute; };
  const services = createServices({ file: join(temp(t), 'c.json'), tools: [{ group, name: '시험', dir: temp(t), url: '' }], clock: () => now, alive, pause: async ms => { now += ms; await new Promise(done => setTimeout(done, 300)); } });
  for (let i = 0; i < 50 && !await alive(); i++) await new Promise(done => setTimeout(done, 200));
  const state = () => docker('inspect', '--format', '{{.State.Running}}', app, db).stdout.trim().split(/\s+/);
  await services.tick(); shift(29); await alive(); await services.tick(); shift(29); await services.tick(); assert.deepEqual(state(), ['true', 'true'], '짧은 접속 한 번도 놓치지 않는다');
  shift(2); await services.tick(); assert.deepEqual(state(), ['false', 'false']);
  await services.start(group); assert.deepEqual(state(), ['true', 'true']); assert.equal(await alive(), true); assert.equal(docker('exec', db, 'redis-cli', 'get', '남길 값').stdout.trim(), '있음');
  const [first, second] = [db, app].map(id => Date.parse(docker('inspect', '--format', '{{.State.StartedAt}}', id).stdout.trim())); assert.ok(first < second, 'DB를 먼저 켠다');
});
