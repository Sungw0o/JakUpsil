import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const springCheck = 'spring';

export function springCommand(project, start = false) {
  const windows = process.platform === 'win32';
  const gradle = windows ? 'gradlew.bat' : 'gradlew';
  const maven = windows ? 'mvnw.cmd' : 'mvnw';
  const wrapper = existsSync(join(project, gradle)) ? gradle : existsSync(join(project, maven)) ? maven : '';
  if (!wrapper) throw Error('Spring 검증에는 프로젝트 루트의 Gradle 또는 Maven 래퍼가 필요합니다.');
  const goal = start ? (wrapper === gradle ? 'bootRun' : 'spring-boot:run') : 'test';
  const args = wrapper === gradle ? [goal, '--no-daemon'] : [goal];
  const cmd = process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  // NoDefaultCurrentDirectoryInExePath가 켜진 환경에서는 cmd가 현재 폴더를 찾지 않으므로 경로를 붙여 부른다.
  return windows ? [cmd, ['/d', '/c', `.\\${wrapper}`, ...args]] : ['bash', [join(project, wrapper), ...args]];
}

const skipDirs = /^\.|^(?:node_modules|dist|build|out|output|target|tmp|temp|vendor|coverage|examples?|fixtures?|samples?|sample-.*)$/i;
// 폴더와 바로 아래 폴더에서 테스트를 찾는다. 찾기만 하고 실행하지 않는다. dir은 루트면 빈 문자열이다.
// ponytail: 한 단계 아래까지만 보고 Node·npm 스크립트·Spring만 안다. packages/* 같은 모노레포나 pytest가 필요해지면 여기에 더한다.
export function findTests(project) {
  const at = dir => {
    const read = name => { try { return readFileSync(join(project, dir, name), 'utf8'); } catch { return ''; } };
    // 테스트가 하나도 없는 Spring은 test가 그냥 통과하므로 src/test가 있을 때만 쓴다.
    if (['build.gradle', 'build.gradle.kts', 'pom.xml'].some(name => read(name).includes('org.springframework.boot')) && existsSync(join(project, dir, 'src', 'test'))) {
      try { springCommand(join(project, dir)); return { dir, kind: springCheck }; } catch { /* 래퍼가 없다. */ }
    }
    let scripts, needs; try { const info = JSON.parse(read('package.json')); scripts = info.scripts || {}; needs = Object.keys({ ...info.dependencies, ...info.devDependencies }).length; } catch { return null; }
    // 설치하지 않은 폴더의 테스트는 시작도 못 한다. 실패로 보이지 않게 건너뛴다.
    if (needs && ![dir, ''].some(place => existsSync(join(project, place, 'node_modules')))) return null;
    // test가 없으면 이름이 test로 끝나는 스크립트가 하나뿐일 때 그것을 쓴다(예: workspace:test).
    const named = Object.keys(scripts).filter(name => /^[\w:.-]+[:.-]test$/.test(name)), script = scripts.test ? 'test' : named.length === 1 ? named[0] : '';
    if (!script || typeof scripts[script] !== 'string') return null;
    return scripts[script].trim() === 'node --test' ? { dir, kind: 'node' } : { dir, kind: 'npm', script };
  };
  let dirs = []; try { dirs = readdirSync(project, { withFileTypes: true }).filter(item => item.isDirectory() && !skipDirs.test(item.name)).map(item => item.name).sort(); } catch { /* 읽을 수 없는 폴더 */ }
  const below = dirs.map(at).filter(Boolean), top = at('');
  // 루트의 npm 스크립트는 대개 아래 폴더 테스트를 모아 부르므로, 아래에서 찾았으면 두 번 돌리지 않는다.
  return top && !(top.kind === 'npm' && below.length) ? [top, ...below] : below;
}
export const testKey = test => [test.dir, test.kind, test.script].filter(Boolean).join('|');
export const testLabel = test => `${test.dir || '루트'} ${test.kind === springCheck ? 'Spring' : test.kind === 'npm' ? `npm run ${test.script}` : 'Node'} 테스트`;
export function testCommand(project, test, files = []) {
  if (test.kind === springCheck) return springCommand(join(project, test.dir));
  if (test.kind === 'node') return [process.execPath, ['--test', '--test-reporter=tap', ...files]];
  const args = ['run', '--silent', test.script];
  return process.platform === 'win32' ? [process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm', ...args]] : ['npm', args];
}
// 실패한 테스트가 있는 파일. 다시 확인할 때 전체 대신 이 파일들만 돌린다.
export const failedFiles = tap => [...new Set([...String(tap).matchAll(/^not ok .*\r?\n +---\r?\n(?: +(?!location:).*\r?\n){0,3} +location: '(.+):\d+:\d+'/gm)].map(match => match[1].replaceAll('\\\\', '\\')))].filter(existsSync);
// 문서와 그림만 바뀌었으면 테스트가 알려 줄 것이 없다.
export const isCode = file => !/\.(?:md|png|jpe?g|gif|webp|ico|pdf)$/i.test(file);

export function validHealthPath(path) {
  return typeof path === 'string' && /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\/?$/.test(path) && path.length <= 100;
}

export async function checkSpringHealth(path, { run, stop, log, cancelled, timeout = 90_000 }) {
  let port, exited = false;
  const process = run(line => {
    log(line + '\n');
    const match = /(?:Tomcat|Jetty|Netty|Undertow) started on port(?:\(s\))?\s*:?\s*(\d+)/i.exec(line);
    if (match && !port && Number(match[1]) > 0 && Number(match[1]) <= 65535) port = Number(match[1]);
  }).finally(() => { exited = true; });
  const deadline = Date.now() + timeout;
  try {
    while (Date.now() < deadline && !cancelled() && !exited) {
      if (port) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1000), redirect: 'manual' });
          await response.body?.cancel();
          if (response.ok && !exited && !cancelled()) {
            log(`헬스체크 통과 · ${path} · HTTP ${response.status}\n`);
            return true;
          }
        } catch { /* 서버 초기화가 끝날 때까지 한 번 더 확인한다. */ }
      }
      await delay(250);
    }
    if (!cancelled()) log(exited ? '헬스 응답 전에 Spring 서버가 종료됐습니다.\n' : 'Spring 기동·헬스체크가 제한 시간을 초과했습니다.\n');
    return false;
  } finally {
    if (!exited) stop();
    await process;
  }
}
