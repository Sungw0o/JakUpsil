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
});
