// AI가 고친 코드의 테스트를 이 PC 대신 일회용 컨테이너에서 돌린다. docker 명령만 쓰므로 Docker Desktop과 OrbStack에서 똑같이 돈다.
// 테스트 하나마다: 소스 복사(볼륨) → 의존성 준비(캐시 볼륨) → 네트워크 없이 실행 → 컨테이너와 볼륨 삭제.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// ponytail: Node 테스트만 돌리는 이미지 하나로 고정한다. git이나 브라우저가 필요한 테스트, Spring이 필요해지면 폴더별로 고르게 한다.
export const image = 'node:22-bookworm-slim';
// ponytail: 한 번에 3개, 하나에 CPU 2개·메모리 2GB로 고정한다. 자원이 모자라거나 남으면 설정값으로 뺀다.
const maxRunning = 3, resources = ['--cpus', '2', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '512'];
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

// 컨테이너는 docker 명령을 끊어도 계속 돌므로, 멈추거나 시간이 넘으면 이름으로 지운다.
function docker(args, { input = '', onText, signal, limitMs = 60_000, name } = {}) {
  return new Promise(done => {
    if (signal?.aborted) return done({ code: -1, output: '', timedOut: false });
    let output = '', timedOut = false, fallback;
    const child = spawn('docker', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stop = () => {
      if (name) execFile('docker', ['rm', '-f', name], { windowsHide: true }, () => {});
      fallback = setTimeout(() => child.kill(), name ? 10_000 : 0);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, limitMs);
    signal?.addEventListener('abort', stop, { once: true });
    const finish = (code, text = '') => { clearTimeout(timer); clearTimeout(fallback); signal?.removeEventListener('abort', stop); done({ code, output: output + text, timedOut }); };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => { output = (output + data).slice(-(1 << 20)); onText?.(data); });
    child.stdin.on('error', () => {}); child.stdin.end(input);
    child.on('error', error => finish(-1, error.message)); child.on('close', code => finish(code ?? -1));
  });
}
const lastLine = text => text.trim().split('\n').at(-1)?.trim().slice(0, 300) || '원인을 알 수 없습니다.';

// Mac은 OrbStack을 먼저 쓰고, docker가 Docker Desktop을 가리키거나 OrbStack이 없으면 Docker Desktop을 연다.
export function engineApp(platform, context, exists = existsSync) {
  if (platform === 'darwin') {
    const apps = ['OrbStack', 'Docker'].filter(name => ['/Applications', join(homedir(), 'Applications')].some(dir => exists(`${dir}/${name}.app`)));
    const name = context.startsWith('desktop') && apps.includes('Docker') ? 'Docker' : apps[0];
    return name ? ['open', ['-g', '-a', name]] : null;
  }
  const desktop = join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe');
  return platform === 'win32' && exists(desktop) ? [desktop, []] : null;
}
let starting;
// 엔진이 꺼져 있으면 켜고 기다린다. 이미 켜져 있으면 바로 끝난다.
export async function ensureEngine(limitMs = 120_000) {
  const up = async () => (await docker(['info', '--format', '{{.ServerVersion}}'], { limitMs: 15_000 })).code === 0;
  if (await up()) return true;
  return starting ||= (async () => {
    const app = engineApp(process.platform, (await docker(['context', 'show'])).output.trim());
    if (!app) return false;
    spawn(...app, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    for (const end = Date.now() + limitMs; Date.now() < end;) { await delay(2000); if (await up()) return true; }
    return false;
  })().finally(() => { starting = null; });
}

const dependencies = (project, dir) => {
  const read = name => { try { return readFileSync(join(project, dir, name), 'utf8'); } catch { return ''; } };
  const info = JSON.parse(read('package.json') || '{}'), listed = [info.dependencies, info.devDependencies, info.optionalDependencies];
  return listed.some(item => Object.keys(item || {}).length) ? hash(JSON.stringify([image, listed, info.overrides, read('package-lock.json')])) : '';
};
// 설치 스크립트는 돌리지 않는다. 네트워크가 열린 동안에는 받은 코드도 AI가 쓴 코드도 실행되지 않는다.
// ponytail: 그 폴더의 package.json만 본다. 루트에서 한꺼번에 설치하는 workspaces나 사설 저장소는 지원하지 않는다.
const install = `set -e
[ -f /deps/.agent-desk-ready ] && exit 0
mkdir /tmp/install && cp "/work/$1/package.json" /tmp/install/ && cd /tmp/install
if [ -f "/work/$1/package-lock.json" ]; then cp "/work/$1/package-lock.json" . && npm ci --ignore-scripts --no-audit --no-fund; else npm install --ignore-scripts --no-audit --no-fund; fi
mkdir -p node_modules && cp -a node_modules/. /deps/ && mkdir -p /deps/.vite /deps/.vite-temp /deps/.cache && touch /deps/.agent-desk-ready`;

// owner는 작업실 데이터 폴더다. 같은 PC에서 도는 다른 작업실의 컨테이너를 지우지 않게 한다.
export function createSandbox(owner) {
  const label = `agent-desk.owner=${hash(owner)}`, waiting = [], installing = new Map();
  let used = 0, swept;
  const must = async (what, args, options) => {
    const result = await docker(args, options);
    if (result.code !== 0 && !options?.signal?.aborted) throw Error(`${what}: ${result.timedOut ? '시간을 넘겼습니다.' : lastLine(result.output)}`);
    return result.output;
  };
  // 서버가 갑자기 꺼져 남은 컨테이너와 볼륨을 처음 쓸 때 치운다.
  const sweep = async () => {
    for (const [list, remove] of [[['ps', '-aq'], ['rm', '-f']], [['volume', 'ls', '-q'], ['volume', 'rm', '-f']]]) {
      const ids = (await docker([...list, '--filter', `label=${label}`])).output.split(/\s+/).filter(Boolean);
      if (ids.length) await docker([...remove, ...ids]);
    }
  };
  const prepare = async note => {
    if (!await ensureEngine()) throw Error('컨테이너 엔진을 켜지 못했습니다. Docker Desktop이나 OrbStack을 켠 뒤 다시 실행하세요.');
    await (swept ||= sweep());
    if ((await docker(['image', 'inspect', image])).code !== 0) { note(`테스트 이미지 ${image}를 받는 중입니다. 처음 한 번만 받습니다.`); await must('테스트 이미지를 받지 못했습니다', ['pull', '--quiet', image], { limitMs: 10 * 60_000 }); }
  };
  const take = signal => new Promise(done => {
    if (used < maxRunning) { used++; return done(); }
    const go = () => { signal?.removeEventListener('abort', quit); done(); };
    const quit = () => { waiting.splice(waiting.indexOf(go), 1); used++; done(); }; // 아래에서 바로 돌려준다.
    waiting.push(go); signal?.addEventListener('abort', quit, { once: true });
  });
  const release = () => { const next = waiting.shift(); if (next) next(); else used--; };
  const cached = async (project, dir, key, work, options) => {
    const volume = `agent-desk-deps-${key}`, place = `agent-desk.deps=${hash(join(project, dir))}`;
    await must('의존성 볼륨을 만들지 못했습니다', ['volume', 'create', '--label', place, volume]);
    const name = `agent-desk-install-${randomUUID().slice(0, 8)}`;
    await must('의존성을 설치하지 못했습니다', ['run', '--rm', '--init', '--name', name, '--label', label, ...resources, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '-v', `${work}:/work:ro`, '-v', `${volume}:/deps`, image, 'sh', '-c', install, 'install', dir || '.'], { ...options, name, limitMs: 10 * 60_000 });
    // 같은 폴더의 예전 의존성은 지운다. 다른 테스트가 쓰는 중이면 docker가 거절하므로 그대로 남는다.
    const old = (await docker(['volume', 'ls', '-q', '--filter', `label=${place}`])).output.split(/\s+/).filter(item => item && item !== volume);
    if (old.length) await docker(['volume', 'rm', ...old]);
    return volume;
  };

  return {
    installed: async () => (await docker(['--version'])).code === 0,
    // 준비하지 못하면 던진다. 그것은 테스트 실패가 아니므로 부르는 쪽이 따로 알린다.
    async run({ project, test, signal, onText = () => {}, note = () => {}, limitMs }) {
      await take(signal);
      const name = `agent-desk-${randomUUID().slice(0, 8)}`, stopped = { passed: false, timedOut: false, output: '' };
      let created = false;
      try {
        await prepare(note);
        if (signal?.aborted) return stopped;
        // Git이 관리하거나 새로 만든 파일만 넘긴다. .gitignore에 적힌 .env나 데이터 폴더는 컨테이너에 보이지 않는다.
        const listed = await new Promise((done, failed) => execFile('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: project, windowsHide: true, maxBuffer: 64 << 20 }, (error, out) => error ? failed(Error('Git 저장소의 파일 목록을 읽지 못했습니다.')) : done(out)));
        const files = [...new Set(listed.split('\0'))].filter(file => { try { return file && lstatSync(join(project, file)); } catch { return false; } });
        await must('작업 볼륨을 만들지 못했습니다', ['volume', 'create', '--label', label, name]); created = true;
        await must('소스를 복사하지 못했습니다', ['run', '--rm', '-i', '--name', `${name}-copy`, '--label', label, '--network', 'none', '--mount', `type=bind,"src=${project.replaceAll('"', '""')}",dst=/src,readonly`, '-v', `${name}:/work`,
          image, 'bash', '-o', 'pipefail', '-c', 'tar -C /src --null -T - -cf - | tar -C /work -xf - && chown -R node:node /work'], { input: files.join('\0') + '\0', signal, name: `${name}-copy`, limitMs: 5 * 60_000 });
        if (signal?.aborted) return stopped;
        const at = `/work${test.dir ? `/${test.dir}` : ''}`, key = dependencies(project, test.dir), mounts = ['-v', `${name}:/work`];
        if (key) {
          if (!installing.has(key)) installing.set(key, cached(project, test.dir, key, name, { signal }).finally(() => installing.delete(key)));
          mounts.push('--mount', `type=volume,src=${await installing.get(key)},"dst=${at.replaceAll('"', '""')}/node_modules",readonly`);
          for (const dir of ['.vite', '.vite-temp', '.cache']) mounts.push('--mount', `type=tmpfs,"dst=${at.replaceAll('"', '""')}/node_modules/${dir}",tmpfs-mode=1777`);
        }
        if (signal?.aborted) return stopped;
        const command = test.kind === 'node' ? ['node', '--test', '--test-reporter=tap'] : ['npm', 'run', '--silent', test.script];
        // 서버가 죽어도 컨테이너가 끝없이 돌지 않게 안에서도 시간을 잰다.
        const result = await docker(['run', '--rm', '--init', '--name', name, '--label', label, ...resources, '--network', 'none', '--user', 'node', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--tmpfs', '/tmp:exec', '-e', 'CI=1', '-e', 'HOME=/tmp', '-e', 'npm_config_update_notifier=false', ...mounts, '-w', at, image, 'timeout', '-k', '5', String(Math.ceil(limitMs / 1000) + 30), ...command], { onText, signal, name, limitMs });
        if (result.code === 125 && !result.timedOut && !signal?.aborted) throw Error(`컨테이너를 시작하지 못했습니다: ${lastLine(result.output)}`);
        return { passed: result.code === 0 && !result.timedOut, timedOut: result.timedOut, output: result.output };
      } finally {
        if (created) await docker(['volume', 'rm', '-f', name]);
        release();
      }
    },
  };
}
