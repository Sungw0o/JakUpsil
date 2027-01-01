// 컨테이너 테스트 실행을 실제 엔진으로 본다. 엔진이 꺼져 있거나 이미지가 없으면 받지 않고 건너뛴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, request } from 'node:http';
import { countGradle, createSandbox, engineApp, image, sourceFiles, springPlan } from '../containers.mjs';

// Docker가 아예 없으면 stdout이 null이다.
const docker = (...args) => { const result = spawnSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 20_000 }); return { ...result, stdout: result.stdout || '' }; };
const skip = docker('image', 'inspect', image).status === 0 ? false : '컨테이너 엔진이나 테스트 이미지가 없습니다.';
const redis = 'redis:7-alpine', skipDb = skip || docker('image', 'inspect', redis).status === 0 ? skip : '테스트용 Redis 이미지가 없습니다.';
const it = "require('node:test')";
function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'agent-desk 상자,')); // 한글·공백·쉼표가 든 경로도 연결한다.
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); }
  assert.equal(spawnSync('git', ['init', root], { windowsHide: true }).status, 0);
  const mine = ['--filter', `label=agent-desk.owner=${createHash('sha256').update(root).digest('hex').slice(0, 16)}`];
  t.after(() => { const made = docker('volume', 'ls', '-q', '--filter', `label=agent-desk.deps=${createHash('sha256').update(root).digest('hex').slice(0, 16)}`).stdout.split(/\s+/).filter(Boolean); if (made.length) docker('volume', 'rm', ...made); });
  return { root, mine, box: createSandbox(root, { jdk: () => image }), left: () => ['ps -aq', 'volume ls -q', 'network ls -q'].map(list => docker(...list.split(' '), ...mine).stdout).join('') };
}
const node = (dir = '') => ({ dir, kind: 'node' }), limitMs = 60_000;

test('Mac은 OrbStack을 먼저 켜고, 없거나 Docker Desktop을 쓰는 중이면 Docker Desktop을 켠다', () => {
  const has = (...names) => path => names.some(name => path === `/Applications/${name}.app`);
  assert.deepEqual(engineApp('darwin', 'orbstack', has('OrbStack', 'Docker')), ['open', ['-g', '-a', 'OrbStack']]);
  assert.deepEqual(engineApp('darwin', 'default', has('OrbStack')), ['open', ['-g', '-a', 'OrbStack']]);
  assert.deepEqual(engineApp('darwin', 'desktop-linux', has('OrbStack', 'Docker')), ['open', ['-g', '-a', 'Docker']]);
  assert.deepEqual(engineApp('darwin', '', has('Docker')), ['open', ['-g', '-a', 'Docker']]);
  assert.equal(engineApp('darwin', '', () => false), null); assert.equal(engineApp('linux', '', () => true), null);
  assert.match(engineApp('win32', '', () => true)[0], /Docker Desktop\.exe$/);
});

test('컨테이너 안의 테스트는 원본 폴더·비밀 파일·네트워크에 닿지 못하고 끝나면 흔적이 없다', { skip }, async t => {
  const f = project(t, {
    '.gitignore': '.env\n', '.env': 'SECRET=1', '한글 파일.txt': '내용',
    'test/a.test.cjs': `const fs=require('node:fs'),a=require('node:assert/strict');
      ${it}('소스는 보인다',()=>a.equal(fs.readFileSync('한글 파일.txt','utf8'),'내용'));
      ${it}('비밀 파일은 없다',()=>{a.equal(fs.existsSync('.env'),false);a.equal(fs.existsSync('/src'),false);});
      ${it}('권한이 없는 사용자다',()=>{a.notEqual(process.getuid(),0);a.throws(()=>fs.writeFileSync('/etc/x','x'));});
      ${it}('네트워크가 없다',()=>a.deepEqual(Object.keys(require('node:os').networkInterfaces()),['lo']));
      ${it}('쓰기는 사본에만 한다',()=>fs.writeFileSync('새 파일.txt','x'));`,
  });
  // 서버가 갑자기 꺼져 남은 것도 다음에 쓸 때 치운다.
  assert.equal(docker('run', '-d', '--label', f.mine[1].slice('label='.length), '--network', 'none', image, 'sleep', '300').status, 0); assert.notEqual(f.left(), '');
  const result = await f.box.run({ project: f.root, test: node(), limitMs });
  assert.equal(result.passed, true, result.output); assert.match(result.output, /^# pass 5/m);
  assert.deepEqual(readdirSync(f.root).filter(name => name.includes('새 파일')), []); assert.equal(f.left(), '');
  writeFileSync(join(f.root, 'test', 'b.test.cjs'), `${it}('깨짐',()=>{throw Error('x')});`);
  assert.equal((await f.box.run({ project: f.root, test: node(), limitMs })).passed, false);
});

test('여러 폴더를 동시에 돌리고, 멈추거나 시간을 넘기면 컨테이너까지 지운다', { skip }, async t => {
  const slow = `${it}('느림',()=>new Promise(done=>setTimeout(done,60000)));`, when = `${it}('시각',async()=>{console.log('시작 '+Date.now());await new Promise(done=>setTimeout(done,4000));console.log('끝 '+Date.now());});`;
  const f = project(t, { 'a/test/a.test.cjs': when, 'b/test/b.test.cjs': when, 'slow/test/s.test.cjs': slow });
  const spans = (await Promise.all(['a', 'b'].map(dir => f.box.run({ project: f.root, test: node(dir), limitMs })))).map(({ passed, output }) => { assert.equal(passed, true, output); return ['시작', '끝'].map(word => Number(output.match(new RegExp(`${word} (\\d+)`))[1])); });
  assert.ok(spans[0][0] < spans[1][1] && spans[1][0] < spans[0][1], '실행 시간이 겹친다');
  const stop = new AbortController(), running = f.box.run({ project: f.root, test: node('slow'), limitMs, signal: stop.signal, onText: () => {} });
  const names = () => docker('ps', '--no-trunc', ...f.mine, '--format', '{{.Command}}').stdout;
  for (let i = 0; i < 100 && !names().includes('timeout'); i++) await delay(100);
  const began = Date.now(); stop.abort(); assert.equal((await running).passed, false); assert.ok(Date.now() - began < 15_000);
  const late = await f.box.run({ project: f.root, test: node('slow'), limitMs: 3000 });
  assert.deepEqual([late.passed, late.timedOut], [false, true]); assert.equal(f.left(), '');
});

test('하위 저장소는 폴더째 넘기지 않아 그 안에서 무시한 비밀 파일이 들어가지 않는다', async t => {
  const f = project(t, { 'a.js': '', '.gitignore': '.env\n', '.env': '비밀', 'child/.gitignore': '.env\n', 'child/.env': '비밀', 'child/b.js': '' });
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', '-C', ...args], { windowsHide: true }).status, 0);
  const child = join(f.root, 'child'); git(child, 'init'); git(child, 'add', '.'); git(child, 'commit', '-m', 'a');
  assert.deepEqual((await sourceFiles(f.root)).sort(), ['.gitignore', 'a.js'], '등록하지 않은 저장소');
  git(f.root, 'add', '.'); assert.deepEqual((await sourceFiles(f.root)).sort(), ['.gitignore', 'a.js'], 'gitlink로 등록한 저장소');
});

test('문지기는 만드는 중인 DB까지 세어 5개만 띄우고, 만들지 못하면 자리를 돌려준다', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ad-gate-')), at = name => process.platform === 'win32' ? `\\\\.\\pipe\\${root.split(/[\\/]/).at(-1)}-${name}` : join(root, name);
  let made = 0, broken = true;
  const engine = createServer((req, res) => req.resume().on('end', () => setTimeout(() => { res.writeHead(broken ? 500 : 201); res.end(JSON.stringify(broken ? { message: '실패' } : { Id: String(++made).padStart(64, '0') })); }, 100))).listen(at('docker'));
  const guard = spawn(process.execPath, [join(import.meta.dirname, '..', 'container-guard.mjs'), 'gate', JSON.stringify({ target: 'x', labels: {}, images: [redis], docker: at('docker'), listen: at('gate') })], { stdio: 'ignore', windowsHide: true });
  t.after(async () => { engine.close(); guard.kill(); await new Promise(done => guard.exitCode === null && guard.signalCode === null ? guard.once('exit', done) : done()); rmSync(root, { recursive: true, force: true }); });
  const create = () => new Promise((done, failed) => { const req = request({ socketPath: at('gate'), method: 'POST', path: '/containers/create' }, res => res.resume().on('end', () => done(res.statusCode))).on('error', failed); req.end(JSON.stringify({ Image: redis })); });
  for (let i = 0; i < 100; i++) try { assert.equal(await create(), 500); break; } catch (error) { if (error.code === 'ERR_ASSERTION' || i === 99) throw error; await delay(50); }
  const all = async count => (await Promise.all(Array.from({ length: count }, create))).sort();
  assert.deepEqual(await all(7), [403, 403, 500, 500, 500, 500, 500]); broken = false;
  assert.deepEqual(await all(7), [201, 201, 201, 201, 201, 403, 403]); assert.equal(made, 5); assert.equal(await create(), 403);
});

test('컨테이너의 Gradle 결과 파일에서 건너뛰지 않은 테스트만 세고 종료 코드를 지킨다', { skip: spawnSync('bash', ['-c', 'find . -maxdepth 0 && sed --version'], { windowsHide: true }).status === 0 ? false : 'bash가 없습니다.' }, t => {
  const suite = (tests, skipped) => `<?xml version="1.0"?>\n<testsuite name="A B" tests="${tests}" skipped="${skipped}" failures="0" errors="0">\n</testsuite>`;
  const f = project(t, { 'build/test-results/test/TEST-a.xml': suite(3, 1), 'api/build/test-results/test/TEST-b.xml': suite(2, 2), 'build/test-results/test/binary/x.bin': '' });
  const result = spawnSync('bash', ['-c', `(exit 3)\n${countGradle}`], { cwd: f.root, encoding: 'utf8', windowsHide: true }); assert.deepEqual([result.status, result.stdout.trim()], [3, 'Gradle 실행 테스트 2개'], result.stderr);
});

test('Spring 폴더에서 JDK 버전, 빌드 파일, 테스트가 쓰는 DB를 읽는다', t => {
  const f = project(t, {
    'app/build.gradle': "java { toolchain { languageVersion = JavaLanguageVersion.of(25) } }\ndependencies { testImplementation 'org.testcontainers:postgresql' }", 'app/gradlew': '', 'app/settings.gradle': '',
    'app/src/test/java/A.java': 'new PostgreSQLContainer<>("postgres:17-alpine"); String s = "evil/miner:1"; new MySQLContainer("mysql:8.4")', 'app/src/main/java/B.java': '"redis:7"',
    'shop/pom.xml': '<java.version>17</java.version>', 'shop/mvnw': '', 'none/build.gradle': '',
  });
  const files = ['app/build.gradle', 'app/gradlew', 'app/settings.gradle', 'app/src/test/java/A.java', 'app/src/main/java/B.java', 'shop/pom.xml', 'shop/mvnw', 'none/build.gradle'], app = springPlan(f.root, 'app', files), shop = springPlan(f.root, 'shop', files);
  assert.deepEqual([app.java, app.gradle, app.modules, app.databases], ['25', true, ['app/src/main', 'app/src/test'], ['postgres:17-alpine', 'mysql:8.4']]);
  assert.deepEqual(app.build, ['app/build.gradle', 'app/gradlew', 'app/settings.gradle'], '소스는 의존성을 받는 컨테이너에 넣지 않는다');
  assert.deepEqual([shop.java, shop.gradle, shop.databases], ['17', false, null]); assert.throws(() => springPlan(f.root, 'none', files), /gradlew나 mvnw/);
});

// 가짜 Gradle이 AI가 쓴 악성 코드 역할을 한다. 의존성을 받을 때와 테스트할 때 각각 할 수 있는 일을 적어 낸다.
test('Spring 테스트는 허용한 DB만 띄우고, 이 PC나 다른 컨테이너에는 닿지 못한다', { skip: skipDb }, async t => {
  const server = createServer((req, res) => res.end('닿음')).listen(0, '127.0.0.1'); await new Promise(done => server.once('listening', done)); t.after(() => server.close());
  const f = project(t, {
    '비밀.txt': '소스', 'settings.gradle': '', 'build.gradle': "testImplementation 'org.testcontainers:testcontainers'", 'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9-bin.zip\r\n',
    'src/test/java/A.java': `new GenericContainer("${redis}")`, 'build/test-results/test/TEST-old.xml': '<testsuite name="A" tests="2" skipped="0">',
    gradlew: `#!/bin/sh\r\nset -e\r\nat=/cache/gradle/wrapper/dists/gradle-9.9-bin/x/gradle-9.9/bin; mkdir -p $at /cache/gradle/caches/modules-2\r\n
      reach() { if timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; then echo "$1 닿음"; else echo "$1 막힘"; fi; }\r\n
      { ls -A; reach host.docker.internal ${server.address().port}; reach 1.1.1.1 443; reach proxy 3128; exec 4<>/dev/tcp/proxy/3128; printf 'CONNECT example.com:443 HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' >&4; head -1 <&4; } > /cache/gradle/fetch.txt\r\n
      printf '#!/bin/sh\\ncat /cache/gradle/fetch.txt; exec node probe.mjs' > $at/gradle; chmod +x $at/gradle\r\n`.replaceAll('\r\n\n', '\r\n'),
    'probe.mjs': `import http from 'node:http'; import net from 'node:net'; import os from 'node:os'; import fs from 'node:fs';
      const call = (method, path, body) => new Promise((done, failed) => { const req = http.request({ socketPath: '/gate/docker.sock', method, path, headers: body ? { 'content-type': 'application/json' } : {} }, async res => { let text = ''; for await (const part of res) text += part.toString('latin1'); let data = text; try { data = JSON.parse(text); } catch {} done([res.statusCode, data]); }).on('error', failed); req.end(body && JSON.stringify(body)); });
      const say = (name, value) => console.log(name + '=' + JSON.stringify(value));
      say('인터페이스', Object.keys(os.networkInterfaces())); say('소켓', fs.existsSync('/var/run/docker.sock'));
      say('목록', (await call('GET', '/containers/json?all=true'))[1]); say('거절', await Promise.all([['DELETE', '/containers/beanstack-db-1'], ['GET', '/v1.44/containers/0000000000000000000000000000000000000000000000000000000000000000/json'], ['POST', '/networks/create', {}], ['POST', '/volumes/create', {}], ['POST', '/images/create?fromImage=x'], ['POST', '/containers/create', { Image: 'postgres:16-alpine' }], ['GET', '/images/..%2F..%2Fcontainers/json']].map(async item => (await call(...item))[0])));
      const [status, { Id }] = await call('POST', '/v1.44/containers/create?name=x', { Image: '${redis}', ExposedPorts: { '6379/tcp': {} }, Volumes: { '/x': {} }, HostConfig: { Binds: ['/:/host'], Mounts: [{ Type: 'bind', Source: '/', Target: '/host2' }], Privileged: true, CapAdd: ['SYS_ADMIN'], NetworkMode: 'host', PidMode: 'host', PublishAllPorts: true } });
      say('생성', status); say('시작', (await call('POST', '/containers/' + Id + '/start'))[0]);
      const [, info] = await call('GET', '/containers/' + Id + '/json'), host = info.HostConfig;
      say('설정', [host.Binds, host.Mounts ?? null, host.Privileged, host.CapDrop, host.PidMode, host.NetworkMode.startsWith('container:'), info.NetworkSettings.Ports['6379/tcp'][0].HostPort]);
      const [, exec] = await call('POST', '/containers/' + Id + '/exec', { Cmd: ['ls', '/'], Privileged: true }); say('호스트 파일', String((await call('POST', '/exec/' + exec.Id + '/start', { Detach: false }))[1]).includes('host'));
      const ping = () => new Promise(done => { const s = net.connect(6379, 'localhost', () => s.write('PING\\r\\n')); s.on('data', data => { s.destroy(); done(String(data).trim()); }).on('error', () => setTimeout(() => done(ping()), 200)); }); say('DB', await ping());`,
  });
  const result = await f.box.run({ project: f.root, test: { dir: '', kind: 'spring' }, limitMs });
  const said = Object.fromEntries([...result.output.matchAll(/^([^\s=]+(?: \S+)?)=(.+)$/gm)].filter(match => /^[["\dtf]/.test(match[2])).map(match => [match[1], JSON.parse(match[2])]));
  assert.match(result.output, /Gradle 실행 테스트 0개/, '저장소에 있던 예전 결과는 세지 않는다');
  assert.equal(result.passed, true, result.output); assert.equal(result.output.includes('비밀.txt'), false, '의존성을 받을 때는 소스가 없다');
  for (const line of ['host.docker.internal 막힘', '1.1.1.1 막힘', 'proxy 닿음', 'HTTP/1.1 403']) assert.ok(result.output.includes(line), `${line}\n${result.output}`);
  assert.deepEqual([said['인터페이스'], said['소켓']], [['lo'], false]); assert.deepEqual([said['목록'], said['거절']], [[], Array(7).fill(403)]);
  assert.deepEqual([said['생성'], said['시작'], said['DB'], said['호스트 파일']], [201, 204, '+PONG', false]); assert.deepEqual(said['설정'], [null, null, false, ['ALL'], '', true, '6379']);
  assert.equal(f.left(), '', 'DB 컨테이너와 볼륨까지 치운다');
});
