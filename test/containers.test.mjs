// 컨테이너 테스트 실행을 실제 엔진으로 본다. 엔진이 꺼져 있거나 이미지가 없으면 받지 않고 건너뛴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSandbox, engineApp, image } from '../containers.mjs';

const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
const skip = docker('image', 'inspect', image).status === 0 ? false : '컨테이너 엔진이나 테스트 이미지가 없습니다.';
const it = "require('node:test')";
function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'agent-desk 상자,')); // 한글·공백·쉼표가 든 경로도 연결한다.
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); }
  assert.equal(spawnSync('git', ['init', root], { windowsHide: true }).status, 0);
  const mine = ['--filter', `label=agent-desk.owner=${createHash('sha256').update(root).digest('hex').slice(0, 16)}`];
  return { root, mine, box: createSandbox(root), left: () => ['ps -aq', 'volume ls -q'].map(list => docker(...list.split(' '), ...mine).stdout).join('') };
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
