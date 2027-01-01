// 설치된 앱이 origin/master에 합쳐진 것만 가져오는지 본다. 작은 저장소와 앱 폴더를 만들어 돌린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyUpdate, findUpdate } from '../desktop/update.mjs';

test('앱은 합쳐진 커밋으로만 갱신하고, 합치지 않은 브랜치·바뀐 의존성은 건드리지 않는다', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agent-desk-update-')), app = join(repo, 'desktop', 'dist', 'Workbench-win32-x64', 'resources', 'app');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (file, text) => { writeFileSync(join(repo, file), text); git('add', file); git('commit', '-m', file); return git('rev-parse', 'HEAD'); };
  const merged = id => git('update-ref', 'refs/remotes/origin/master', id);
  const installed = id => writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', commit: id }));
  mkdirSync(app, { recursive: true }); git('init'); writeFileSync(join(repo, '.git', 'info', 'exclude'), 'desktop/dist\n');
  commit('desktop/app-files.mjs', "import { cpSync } from 'node:fs';\nexport const copyAppFiles = (root, dest) => cpSync(root + '/server.mjs', dest + '/server.mjs');\n");
  const first = commit('server.mjs', '1'), second = commit('server.mjs', '2');
  installed(first); assert.equal(findUpdate(app), '', 'origin/master가 없으면 그대로 둔다');
  merged(second); assert.equal(findUpdate(app), second);
  commit('server.mjs', '고치는 중'); writeFileSync(join(repo, 'server.mjs'), '저장만 함');
  await applyUpdate(app, second);
  assert.equal(readFileSync(join(app, 'server.mjs'), 'utf8'), '2', '작업 폴더가 아니라 합쳐진 내용이 들어간다');
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')), { name: 'app', commit: second }); assert.equal(findUpdate(app), '');
  installed(git('rev-parse', 'HEAD')); assert.equal(findUpdate(app), '', '아직 합치지 않은 브랜치를 넣은 앱을 되돌리지 않는다');
  installed(second); merged(commit('package-lock.json', '{}')); assert.equal(findUpdate(app), '', '의존성이 바뀌면 다시 패키징해야 한다');
  assert.equal(existsSync(join(app, 'node_modules')), false);
  // 복사하다 막히면(여기서는 파일 자리에 폴더가 있다) 이미 바꾼 파일까지 되돌린다.
  commit('desktop/app-files.mjs', "import { cpSync } from 'node:fs';\nexport const copyAppFiles = (root, dest) => { for (const file of ['a-new.mjs', 'lib', 'server.mjs', 'z.txt']) cpSync(root + '/' + file, dest + '/' + file, { recursive: true }); };\n");
  mkdirSync(join(repo, 'lib')); commit('lib/new.mjs', '새 파일'); commit('a-new.mjs', '새 파일'); commit('z.txt', '새 파일'); const broken = commit('server.mjs', '3');
  installed(second); mkdirSync(join(app, 'z.txt')); mkdirSync(join(app, 'lib')); writeFileSync(join(app, 'lib', 'old.mjs'), '옛 파일');
  await assert.rejects(applyUpdate(app, broken));
  assert.equal(readFileSync(join(app, 'server.mjs'), 'utf8'), '2', '옛 파일과 새 파일이 섞이지 않는다');
  assert.deepEqual(['a-new.mjs', 'lib/new.mjs', 'lib/old.mjs'].map(file => existsSync(join(app, file))), [false, false, true], '새로 넣은 파일만 지운다');
  assert.equal(JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).commit, second, '다음에 다시 갱신한다');

  // 받아 둔 것이 없어도 앱을 열 때 원격에서 직접 받아 온다.
  const remote = mkdtempSync(join(tmpdir(), 'agent-desk-origin-'));
  execFileSync('git', ['init', '--bare', remote], { windowsHide: true, stdio: 'ignore' });
  git('push', remote, second + ':refs/heads/master'); git('remote', 'add', 'origin', remote);
  installed(first); merged(first); assert.equal(findUpdate(app), second, 'git pull 없이 새 커밋을 안다');
  git('remote', 'set-url', 'origin', join(remote, 'gone')); assert.equal(findUpdate(app), second, '원격에 닿지 못하면 받아 둔 것으로 본다');
});
