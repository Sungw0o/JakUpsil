// AI가 고친 코드의 테스트를 이 PC 대신 일회용 컨테이너에서 돌린다. docker 명령만 쓰므로 Docker Desktop과 OrbStack에서 똑같이 돈다.
// 테스트 하나마다: 소스 복사(볼륨) → 의존성 준비(캐시 볼륨) → 인터넷 없이 실행 → 컨테이너와 볼륨 삭제.
// Spring 테스트가 Testcontainers로 DB를 띄우면 container-guard.mjs가 대신 띄운다. DB는 테스트와 네트워크를 함께 써서 localhost로만 통한다.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { springCheck } from './verification.mjs';

// ponytail: Node 테스트는 이미지 하나로 고정한다. git이나 브라우저가 필요한 테스트가 생기면 폴더별로 고르게 한다.
export const image = 'node:22-bookworm-slim';
const jdkImage = version => `eclipse-temurin:${version}-jdk`;
// ponytail: 한 번에 3개, 하나에 CPU 2개·메모리 2GB(Spring은 3GB)로 고정한다. 자원이 모자라거나 남으면 설정값으로 뺀다.
const limits = memory => ['--cpus', '2', '--memory', memory, '--memory-swap', memory, '--pids-limit', '1024'], maxRunning = 3, resources = limits('2g');
const locked = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

// 컨테이너는 docker 명령을 끊어도 계속 돌므로, 멈추거나 시간이 넘으면 이름으로 지운다.
export function docker(args, { input = '', onText, signal, limitMs = 60_000, name, cwd, env } = {}) {
  return new Promise(done => {
    if (signal?.aborted) return done({ code: -1, output: '', timedOut: false });
    let output = '', timedOut = false, fallback;
    const child = spawn('docker', args, { cwd, env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stop = () => {
      if (name) execFile('docker', ['rm', '-f', '-v', name], { windowsHide: true }, () => {});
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
const lastLine = text => /\* What went wrong:\s*\n(.+(?:\n.+)?)/.exec(text)?.[1].replace(/\s+/g, ' ').slice(0, 300) || [...text.matchAll(/\[(?:ERROR|FATAL)\] (?!Some problems)(.+)/g)].map(match => match[1]).slice(0, 2).join(' ').slice(0, 300) || text.trim().split('\n').at(-1)?.trim().slice(0, 300) || '원인을 알 수 없습니다.';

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

// Git이 관리하거나 새로 만든 파일. 하위 저장소는 폴더째 나오는데, 그대로 복사하면 그 안에서 무시한 비밀 파일까지 들어가므로 뺀다.
// ponytail: 서브모듈이 있어야 도는 테스트는 컨테이너에서 실패한다. 필요해지면 하위 저장소의 목록도 따로 읽는다.
export async function sourceFiles(project) {
  const listed = await new Promise((done, failed) => execFile('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: project, windowsHide: true, maxBuffer: 64 << 20 }, (error, out) => error ? failed(Error('Git 저장소의 파일 목록을 읽지 못했습니다.')) : done(out)));
  return [...new Set(listed.split('\0'))].filter(file => { try { return file && !lstatSync(join(project, file)).isDirectory(); } catch { return false; } });
}

// 빌드 파일도 AI가 고칠 수 있는 코드인데 의존성을 받는 동안에는 실행된다. 그래서 그때는 소스 없이 빌드 파일만 넣고 공개 저장소로만 내보낸다.
const buildFile = /(?:^|\/)(?:[^/]+\.gradle(?:\.kts)?|gradle\.properties|gradlew|mvnw|pom\.xml)$|(?:^|\/)(?:gradle|\.mvn|buildSrc)\//;
// ponytail: 테스트 코드에 적힌 공식 DB 이미지만 띄운다. Kafka 등이나 jdbc:tc: 주소가 필요해지면 여기에 더한다.
const database = /["']((?:(?:postgres|mysql|mariadb|mongo|redis|rabbitmq)|pgvector\/pgvector|postgis\/postgis):[\w][\w.-]*)["']/g;
export function springPlan(project, dir, files) {
  const read = file => { try { return readFileSync(join(project, file), 'utf8'); } catch { return ''; } }, inside = files.filter(file => !dir || file.startsWith(`${dir}/`));
  const build = inside.filter(file => buildFile.test(file)), wrapper = ['gradlew', 'mvnw'].find(name => build.includes(posix.join(dir, name)));
  if (!wrapper) throw Error('컨테이너에서 Spring 테스트를 돌리려면 gradlew나 mvnw가 저장소에 있어야 합니다.');
  const script = ['build.gradle', 'build.gradle.kts', 'pom.xml'].map(name => read(posix.join(dir, name))).join('\n');
  const java = /JavaLanguageVersion\.of\(\s*["']?(\d+)|<java\.version>\s*(\d+)|sourceCompatibility\s*=\s*(?:JavaVersion\.VERSION_|["'])?(\d+)/.exec(script)?.slice(1).find(Boolean) || '21';
  const modules = [...new Set(build.filter(file => /(?:build\.gradle(?:\.kts)?|pom\.xml)$/.test(file)).map(file => posix.dirname(file)))].flatMap(at => ['main', 'test'].map(part => posix.join(at, 'src', part))).filter(at => inside.some(file => file.startsWith(`${at}/`)));
  const tests = inside.filter(file => /(?:^|\/)src\/test\/.+\.(?:java|kt|groovy)$/.test(file)).map(read).join('\n');
  return { java, build, modules, gradle: wrapper === 'gradlew', key: hash(JSON.stringify([java, build.map(file => [file, read(file)])])), databases: build.some(file => read(file).includes('testcontainers')) ? [...new Set([...tests.matchAll(database)].map(match => match[1]))] : null };
}
// 빈 클래스와 빈 테스트를 하나씩 두고 돌려 보면 컴파일러 플러그인과 테스트 실행기까지 필요한 것이 모두 받아진다.
const warm = 'package agentdesk; class WarmTest { @org.junit.jupiter.api.Test void ready() {} }';
// Maven은 JVM의 프록시 설정을 읽지 않는다.
const settings = `<settings><proxies>${['http', 'https'].map(name => `<proxy><id>${name}</id><active>true</active><protocol>${name}</protocol><host>proxy</host><port>3128</port></proxy>`).join('')}</proxies></settings>`;
const fetchSpring = gradle => `set -e
[ "$(cat /cache/ready 2>/dev/null)" = "$1" ] && exit 0
until (exec 3<>/dev/tcp/proxy/3128) 2>/dev/null; do sleep 0.2; done
${gradle ? 'GRADLE_USER_HOME=/cache/gradle bash ./gradlew test --no-daemon --console=plain\nfind /cache/gradle/caches/modules-2 -name "*.lock" -delete' : `echo '${settings}' > /tmp/settings.xml; MAVEN_USER_HOME=/cache/maven sh ./mvnw -B -s /tmp/settings.xml -Dmaven.repo.local=/cache/m2 test`}
echo "$1" > /cache/ready`;
// Gradle은 몇 개를 돌렸는지 출력하지 않아 결과 파일에서 세어 한 줄로 남긴다(ranSpring이 읽는다). 종료 코드는 그대로 돌려준다.
export const countGradle = `code=$?; n=0
while read -r all skipped; do n=$((n + all - skipped)); done < <(find . -path '*/build/test-results/*' -name 'TEST-*.xml' -exec sed -n 's/.*<testsuite .* tests="\\([0-9]*\\)" skipped="\\([0-9]*\\)".*/\\1 \\2/p' {} +)
echo "Gradle 실행 테스트 \${n}개"; exit $code`;
// Gradle은 캐시를 읽기 전용으로 두고 쓰는 방법이 따로 있다. 래퍼는 잠금 파일을 쓰려 하므로 받아 둔 Gradle을 바로 부른다.
const testSpring = gradle => gradle ? `v=$(sed -n 's/.*gradle-\\(.*\\)-\\(bin\\|all\\)[.]zip.*/\\1/p' gradle/wrapper/gradle-wrapper.properties | tr -d '\\r')
find . -path '*/build/test-results/*' -name 'TEST-*.xml' -delete # 저장소에 올라온 예전 결과는 세지 않는다.
GRADLE_USER_HOME=/work/.agent-desk-gradle GRADLE_RO_DEP_CACHE=/cache/gradle/caches /cache/gradle/wrapper/dists/gradle-$v-*/*/gradle-*/bin/gradle test --offline --no-daemon --console=plain
${countGradle}`
  : 'MAVEN_USER_HOME=/cache/maven exec sh ./mvnw -B -o -Dmaven.repo.local=/cache/m2 test';

// owner는 작업실 데이터 폴더다. 같은 PC에서 도는 다른 작업실의 컨테이너를 지우지 않게 한다.
export function createSandbox(owner, { jdk = jdkImage } = {}) {
  const label = `agent-desk.owner=${hash(owner)}`, waiting = [], installing = new Map();
  let used = 0, swept;
  const must = async (what, args, options) => {
    const result = await docker(args, options);
    if (result.code !== 0 && !options?.signal?.aborted) throw Error(`${what}: ${result.timedOut ? '시간을 넘겼습니다.' : lastLine(result.output)}`);
    return result.output;
  };
  // 이름표가 붙은 컨테이너·볼륨·네트워크를 지운다. 테스트가 끝날 때, 그리고 서버가 갑자기 꺼져 남은 것을 처음 쓸 때 부른다.
  const clean = async mark => {
    for (const [list, remove] of [[['ps', '-aq'], ['rm', '-f', '-v']], [['volume', 'ls', '-q'], ['volume', 'rm', '-f']], [['network', 'ls', '-q'], ['network', 'rm']]]) {
      const ids = (await docker([...list, '--filter', `label=${mark}`])).output.split(/\s+/).filter(Boolean);
      if (ids.length) await docker([...remove, ...ids]);
    }
  };
  const pulling = new Map();
  const need = async (what, note) => {
    if ((await docker(['image', 'inspect', what])).code === 0) return;
    if (!pulling.has(what)) { note(`이미지 ${what}를 받는 중입니다. 처음 한 번만 받습니다.`); pulling.set(what, must(`이미지 ${what}를 받지 못했습니다`, ['pull', '--quiet', what], { limitMs: 10 * 60_000 }).finally(() => pulling.delete(what))); }
    await pulling.get(what);
  };
  const prepare = async note => {
    if (!await ensureEngine()) throw Error('컨테이너 엔진을 켜지 못했습니다. Docker Desktop이나 OrbStack을 켠 뒤 다시 실행하세요.');
    await (swept ||= clean(label)); await need(image, note);
  };
  const take = signal => new Promise(done => {
    if (used < maxRunning) { used++; return done(); }
    const go = () => { signal?.removeEventListener('abort', quit); done(); };
    const quit = () => { waiting.splice(waiting.indexOf(go), 1); used++; done(); }; // 아래에서 바로 돌려준다.
    waiting.push(go); signal?.addEventListener('abort', quit, { once: true });
  });
  const release = () => { const next = waiting.shift(); if (next) next(); else used--; };
  // 같은 의존성은 차례로 준비한다. 앞의 것이 중단돼도 뒤의 것이 스스로 확인하고, 이미 있으면 바로 끝난다.
  const inTurn = (key, make) => { const turn = (installing.get(key) || Promise.resolve()).catch(() => {}).then(make); installing.set(key, turn); return turn.finally(() => { if (installing.get(key) === turn) installing.delete(key); }); };
  // 이미지를 받거나 엔진이 켜지기를 기다리는 동안에도 바로 멈춘다. 받던 이미지는 계속 받아 둔다.
  const orAbort = (work, signal) => Promise.race([work, new Promise(done => { if (signal?.aborted) done(); else signal?.addEventListener('abort', done, { once: true }); })]);
  const cached = async (project, dir, key, work, options) => {
    const volume = `agent-desk-deps-${key}`, place = `agent-desk.deps=${hash(join(project, dir))}`;
    await must('의존성 볼륨을 만들지 못했습니다', ['volume', 'create', '--label', place, volume]);
    const name = `agent-desk-install-${randomUUID().slice(0, 8)}`;
    await must('의존성을 설치하지 못했습니다', ['run', '--rm', '--init', '--name', name, '--label', label, ...resources, ...locked,
      '-v', `${work}:/work:ro`, '-v', `${volume}:/deps`, image, 'sh', '-c', install, 'install', dir || '.'], { ...options, name, limitMs: 10 * 60_000 });
    // 같은 폴더의 예전 의존성은 지운다. 다른 테스트가 쓰는 중이면 docker가 거절하므로 그대로 남는다.
    const old = (await docker(['volume', 'ls', '-q', '--filter', `label=${place}`])).output.split(/\s+/).filter(item => item && item !== volume);
    if (old.length) await docker(['volume', 'rm', ...old]);
    return volume;
  };
  const copy = (project, files, name, marks, signal, modules = [], more = []) => must('소스를 복사하지 못했습니다', ['run', '--rm', '-i', '--name', `${name}-copy`, ...marks, '--network', 'none', '--mount', `type=bind,"src=${project.replaceAll('"', '""')}",dst=/src,readonly`, '-v', `${name}:/work`, ...more, image, 'bash', '-o', 'pipefail', '-c',
    // 윈도우에서 받은 래퍼는 줄 끝이 달라 리눅스에서 돌지 않으므로 사본에서 고친다.
    `set -e; tar -C /src --null -T - -cf - | tar -C /work -xf -; find /work \\( -name gradlew -o -name mvnw \\) -type f -exec sed -i 's/\\r$//' {} +
for at in "$@"; do mkdir -p "/work/$at/java/agentdesk"; case "$at" in *test) echo '${warm}' > "/work/$at/java/agentdesk/WarmTest.java";; *) echo 'package agentdesk; class Warm {}' > "/work/$at/java/agentdesk/Warm.java";; esac; done; chown -R 1000:1000 /work; [ ! -d /cache ] || chown 1000:1000 /cache`, 'copy', ...modules],
  { input: files.join('\0') + '\0', signal, name: `${name}-copy`, limitMs: 5 * 60_000 });
  const guard = (name, marks, more, mode, options = {}) => must('문지기 컨테이너를 켜지 못했습니다', ['run', '-d', '--rm', '--init', '--name', name, ...marks, '--memory', '256m', '--pids-limit', '64', '--read-only', ...locked, ...more, image, 'node', '--input-type=module', '-e', readFileSync(new URL('container-guard.mjs', import.meta.url), 'utf8'), mode, JSON.stringify(options)]);
  // 받아 둔 의존성은 폴더마다 하나씩 두고, 빌드 파일이 바뀌면 모자란 것만 더 받는다.
  const cachedSpring = async (project, dir, plan, volume, name, marks, signal) => {
    const build = `${name}-build`, network = `${name}-net`, at = posix.join('/work', dir);
    await must('의존성 볼륨을 만들지 못했습니다', ['volume', 'create', '--label', `agent-desk.deps=${hash(join(project, dir))}`, volume]);
    await must('작업 볼륨을 만들지 못했습니다', ['volume', 'create', ...marks, build]);
    await copy(project, plan.build, build, marks, signal, plan.modules, ['-v', `${volume}:/cache`]);
    if (signal?.aborted) return;
    await must('네트워크를 만들지 못했습니다', ['network', 'create', '--internal', ...marks, network]);
    await guard(`${name}-proxy`, marks, [], 'proxy'); await must('네트워크를 잇지 못했습니다', ['network', 'connect', '--alias', 'proxy', network, `${name}-proxy`]);
    await must('의존성을 받지 못했습니다', ['run', '--rm', '--init', '--name', `${name}-fetch`, ...marks, ...limits('3g'), ...locked, '--user', '1000:1000', '--network', network, '-e', 'HOME=/tmp', '-e', 'https_proxy=http://proxy:3128',
      '-e', 'JAVA_TOOL_OPTIONS=-Duser.home=/tmp -Dhttps.proxyHost=proxy -Dhttps.proxyPort=3128 -Dhttp.proxyHost=proxy -Dhttp.proxyPort=3128', '-v', `${build}:/work`, '-v', `${volume}:/cache`, '-w', at, jdk(plan.java), 'bash', '-c', fetchSpring(plan.gradle), 'fetch', plan.key], { signal, name: `${name}-fetch`, limitMs: 10 * 60_000 });
    await docker(['rm', '-f', '-v', `${name}-proxy`]);
  };

  return {
    installed: async () => (await docker(['--version'])).code === 0,
    // 준비하지 못하면 던진다. 그것은 테스트 실패가 아니므로 부르는 쪽이 따로 알린다.
    async run({ project, test, signal, onText = () => {}, note = () => {}, limitMs }) {
      await take(signal);
      const name = `agent-desk-${randomUUID().slice(0, 8)}`, run = `agent-desk.run=${name}`, marks = ['--label', label, '--label', run], stopped = { passed: false, timedOut: false, output: '' };
      let created = false;
      try {
        await orAbort(prepare(note), signal);
        if (signal?.aborted) return stopped;
        // .gitignore에 적힌 .env나 데이터 폴더는 컨테이너에 보이지 않는다.
        const files = await sourceFiles(project);
        const plan = test.kind === springCheck ? springPlan(project, test.dir, files) : null;
        if (plan) for (const what of [jdk(plan.java), ...plan.databases || []]) await orAbort(need(what, note), signal);
        if (signal?.aborted) return stopped;
        created = true; await must('작업 볼륨을 만들지 못했습니다', ['volume', 'create', ...marks, name]);
        await copy(project, files, name, marks, signal);
        if (signal?.aborted) return stopped;
        const at = posix.join('/work', test.dir), key = !plan && dependencies(project, test.dir), mounts = ['-v', `${name}:/work`];
        let command = test.kind === 'node' ? ['node', '--test', '--test-reporter=tap'] : ['npm', 'run', '--silent', test.script];
        if (key) {
          mounts.push('--mount', `type=volume,src=${await inTurn(key, () => cached(project, test.dir, key, name, { signal }))},"dst=${at.replaceAll('"', '""')}/node_modules",readonly`);
          for (const dir of ['.vite', '.vite-temp', '.cache']) mounts.push('--mount', `type=tmpfs,"dst=${at.replaceAll('"', '""')}/node_modules/${dir}",tmpfs-mode=1777`);
        }
        if (plan) {
          const volume = `agent-desk-spring-${hash(join(project, test.dir))}`;
          await inTurn(volume, () => cachedSpring(project, test.dir, plan, volume, name, marks, signal));
          if (signal?.aborted) return stopped;
          mounts.push('-v', `${volume}:/cache:ro`, '-e', 'JAVA_TOOL_OPTIONS=-Duser.home=/tmp'); command = ['bash', '-c', testSpring(plan.gradle)];
          if (plan.databases) {
            await must('작업 볼륨을 만들지 못했습니다', ['volume', 'create', ...marks, `${name}-gate`]);
            await guard(`${name}-gate`, marks, ['--network', 'none', '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', `${name}-gate:/gate`], 'gate', { target: name, images: plan.databases, labels: Object.fromEntries([label, run].map(item => item.split('='))) });
            mounts.push('-v', `${name}-gate:/gate:ro`, '-e', 'DOCKER_HOST=unix:///gate/docker.sock', '-e', 'TESTCONTAINERS_HOST_OVERRIDE=localhost', '-e', 'TESTCONTAINERS_RYUK_DISABLED=true', '-e', 'TESTCONTAINERS_CHECKS_DISABLE=true');
            command[2] = `for i in $(seq 100); do [ -S /gate/docker.sock ] && break; sleep 0.1; done\n${command[2]}`;
          }
        }
        if (signal?.aborted) return stopped;
        // 서버가 죽어도 컨테이너가 끝없이 돌지 않게 안에서도 시간을 잰다.
        const result = await docker(['run', '--rm', '--init', '--name', name, ...marks, ...plan ? limits('3g') : resources, '--network', 'none', '--user', '1000:1000', '--read-only', ...locked,
          '--tmpfs', '/tmp:exec', '-e', 'CI=1', '-e', 'HOME=/tmp', '-e', 'npm_config_update_notifier=false', ...mounts, '-w', at, plan ? jdk(plan.java) : image, 'timeout', '-k', '5', String(Math.ceil(limitMs / 1000) + 30), ...command], { onText, signal, name, limitMs });
        if (result.code === 125 && !result.timedOut && !signal?.aborted) throw Error(`컨테이너를 시작하지 못했습니다: ${lastLine(result.output)}`);
        return { passed: result.code === 0 && !result.timedOut, timedOut: result.timedOut, output: result.output };
      } finally {
        if (created) await clean(run);
        release();
      }
    },
  };
}
