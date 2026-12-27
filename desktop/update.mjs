import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 이 저장소의 desktop/dist 안에서 연 앱만 스스로 갱신한다. 다른 곳으로 옮긴 앱은 저장소를 찾지 못해 그대로 둔다.
export const repoOf = app => resolve(app, '../../../../..');
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const manifest = app => JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));

// 새로 합쳐진 커밋을 돌려준다. 없거나 자동으로 바꿀 수 없으면 ''.
// ponytail: 네트워크는 쓰지 않아 마지막으로 받아 둔 origin/master까지만 안다. 의존성이나 Electron이 바뀌면 다시 패키징해야 한다.
export function findUpdate(app, repo = repoOf(app)) {
  try {
    const installed = manifest(app).commit;
    if (!installed || !existsSync(join(repo, '.git'))) return '';
    const latest = git(repo, 'rev-parse', '--verify', 'origin/master^{commit}');
    if (latest === installed) return '';
    git(repo, 'merge-base', '--is-ancestor', installed, latest); // 아직 합치지 않은 브랜치에서 동기화한 앱을 옛 버전으로 되돌리지 않는다.
    git(repo, 'diff', '--quiet', installed, latest, '--', 'package-lock.json', 'desktop/package-lock.json');
    git(repo, 'cat-file', '-e', `${latest}:desktop/app-files.mjs`);
    return latest;
  } catch { return ''; }
}

export async function applyUpdate(app, commit, repo = repoOf(app)) {
  const temp = mkdtempSync(join(tmpdir(), 'workbench-update-'));
  try {
    const tree = join(temp, 'tree'); mkdirSync(tree);
    git(repo, 'archive', '--format=tar', '-o', join(temp, 'tree.tar'), commit);
    // Git Bash의 tar는 C: 경로를 원격 주소로 읽으므로 폴더 안에서 상대 경로로 푼다.
    execFileSync('tar', ['-xf', '../tree.tar'], { cwd: tree, windowsHide: true, timeout: 60_000, stdio: 'ignore' });
    const { copyAppFiles } = await import(pathToFileURL(join(tree, 'desktop', 'app-files.mjs')));
    copyAppFiles(tree, app);
    writeFileSync(join(app, 'package.json'), JSON.stringify({ ...manifest(app), commit })); // 끝까지 복사한 뒤에만 적어, 중간에 막히면 다음에 다시 한다.
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
