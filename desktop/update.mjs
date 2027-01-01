import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 이 저장소의 desktop/dist 안에서 연 앱만 스스로 갱신한다. 다른 곳으로 옮긴 앱은 저장소를 찾지 못해 그대로 둔다.
export const repoOf = app => resolve(app, '../../../../..');
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const manifest = app => JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));

// 새로 합쳐진 커밋을 돌려준다. 없거나 자동으로 바꿀 수 없으면 ''.
// ponytail: 의존성이나 Electron이 바뀌면 다시 패키징해야 한다.
export function findUpdate(app, repo = repoOf(app)) {
  try {
    const installed = manifest(app).commit;
    if (!installed || !existsSync(join(repo, '.git'))) return '';
    // 인터넷이 없거나 느리면 이미 받아 둔 origin/master로 본다. 앱을 여는 중이라 로그인 창은 띄우지 않는다.
    try {
      execFileSync('git', ['-C', repo, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', '+refs/heads/master:refs/remotes/origin/master'],
        { windowsHide: true, timeout: 8_000, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '' } });
    } catch {}
    const latest = git(repo, 'rev-parse', '--verify', 'origin/master^{commit}');
    if (latest === installed) return '';
    git(repo, 'merge-base', '--is-ancestor', installed, latest); // 아직 합치지 않은 브랜치에서 동기화한 앱을 옛 버전으로 되돌리지 않는다.
    git(repo, 'diff', '--quiet', installed, latest, '--', 'package-lock.json', 'desktop/package-lock.json');
    git(repo, 'cat-file', '-e', `${latest}:desktop/app-files.mjs`);
    return latest;
  } catch { return ''; }
}

export async function applyUpdate(app, commit, repo = repoOf(app)) {
  const temp = mkdtempSync(join(tmpdir(), 'workbench-update-')), staged = join(temp, 'staged'), old = join(temp, 'old');
  try {
    const tree = join(temp, 'tree'); for (const dir of [tree, staged, old]) mkdirSync(dir);
    git(repo, 'archive', '--format=tar', '-o', join(temp, 'tree.tar'), commit);
    // Git Bash의 tar는 C: 경로를 원격 주소로 읽으므로 폴더 안에서 상대 경로로 푼다.
    execFileSync('tar', ['-xf', '../tree.tar'], { cwd: tree, windowsHide: true, timeout: 60_000, stdio: 'ignore' });
    const { copyAppFiles } = await import(pathToFileURL(join(tree, 'desktop', 'app-files.mjs')));
    copyAppFiles(tree, staged);
    const names = [...readdirSync(staged), 'package.json']; // 커밋은 마지막에 적는다.
    writeFileSync(join(staged, 'package.json'), JSON.stringify({ ...manifest(app), commit }));
    const copy = (from, to, name) => cpSync(join(from, name), join(to, name), { recursive: true });
    for (const name of names) if (existsSync(join(app, name))) copy(app, old, name);
    const added = readdirSync(staged, { recursive: true }).filter(name => !existsSync(join(app, name)));
    // ponytail: 복사 중에 전원이 꺼지면 되돌리지 못한다. 다음에 열 때 다시 갱신하고, 그것도 안 되면 다시 패키징한다.
    try { for (const name of names) copy(staged, app, name); }
    catch (error) {
      for (const name of added) try { rmSync(join(app, name), { recursive: true, force: true }); } catch { /* 지우지 못한 새 파일은 옛 코드가 읽지 않는다. */ }
      for (const name of readdirSync(old)) try { copy(old, app, name); } catch { /* 막힌 파일은 바뀌지 않았다. */ }
      throw error;
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
