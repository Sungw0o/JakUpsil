import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

export const springCheck = 'spring';

export function springCommand(project, start = false, fresh = false) {
  const windows = process.platform === 'win32';
  const gradle = windows ? 'gradlew.bat' : 'gradlew';
  const maven = windows ? 'mvnw.cmd' : 'mvnw';
  const wrapper = existsSync(join(project, gradle)) ? gradle : existsSync(join(project, maven)) ? maven : '';
  if (!wrapper) throw Error('Spring 검증에는 프로젝트 루트의 Gradle 또는 Maven 래퍼가 필요합니다.');
  const goal = start ? (wrapper === gradle ? 'bootRun' : 'spring-boot:run') : 'test';
  const args = wrapper === gradle ? [...fresh ? ['cleanTest'] : [], goal, '--no-daemon'] : [goal];
  const cmd = process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  // NoDefaultCurrentDirectoryInExePath가 켜진 환경에서는 cmd가 현재 폴더를 찾지 않으므로 경로를 붙여 부른다.
  return windows ? [cmd, ['/d', '/c', `.\\${wrapper}`, ...args]] : ['bash', [join(project, wrapper), ...args]];
}

const skipDirs = /^\.|^(?:node_modules|dist|build|out|output|target|tmp|temp|vendor|coverage|examples?|fixtures?|samples?|sample-.*)$/i;
// 폴더와 바로 아래 폴더에서 테스트를 찾는다. 찾기만 하고 실행하지 않는다. dir은 루트면 빈 문자열이다.
// ponytail: 한 단계 아래까지만 보고 Node·npm 스크립트·Spring만 안다. packages/* 같은 모노레포나 pytest가 필요해지면 여기에 더한다.
// box면 컨테이너가 의존성을 따로 설치하므로 이 PC의 node_modules를 보지 않는다.
export function findTests(project, box = false) {
  const at = dir => {
    const read = name => { try { return readFileSync(join(project, dir, name), 'utf8'); } catch { return ''; } };
    // 테스트가 하나도 없는 Spring은 test가 그냥 통과하므로 src/test가 있을 때만 쓴다.
    if (['build.gradle', 'build.gradle.kts', 'pom.xml'].some(name => read(name).includes('org.springframework.boot')) && existsSync(join(project, dir, 'src', 'test'))) {
      try { springCommand(join(project, dir)); return { dir, kind: springCheck }; } catch { /* 래퍼가 없다. */ }
    }
    let scripts, needs; try { const info = JSON.parse(read('package.json')); scripts = info.scripts || {}; needs = Object.keys({ ...info.dependencies, ...info.devDependencies }).length; } catch { return null; }
    // 설치하지 않은 폴더의 테스트는 시작도 못 한다. 실패로 보이지 않게 건너뛴다.
    if (needs && !box && ![dir, ''].some(place => existsSync(join(project, place, 'node_modules')))) return null;
    // test가 없으면 이름이 test로 끝나는 스크립트가 하나뿐일 때 그것을 쓴다(예: workspace:test).
    if (scripts.test === 'echo "Error: no test specified" && exit 1') delete scripts.test; // npm init이 넣은 문구다.
    const named = Object.keys(scripts).filter(name => /^[\w:.-]+[:.-]test$/.test(name)), script = scripts.test ? 'test' : named.length === 1 ? named[0] : '';
    if (!script || typeof scripts[script] !== 'string') return null;
    // pretest·posttest가 있으면 npm으로 돌려야 함께 실행된다.
    return scripts[script].trim() === 'node --test' && !scripts[`pre${script}`] && !scripts[`post${script}`] ? { dir, kind: 'node' } : { dir, kind: 'npm', script };
  };
  let dirs = []; try { dirs = readdirSync(project, { withFileTypes: true }).filter(item => item.isDirectory() && !skipDirs.test(item.name)).map(item => item.name).sort(); } catch { /* 읽을 수 없는 폴더 */ }
  const below = dirs.map(at).filter(Boolean), top = at('');
  return top ? [top, ...below] : below;
}
export const testKey = test => [test.dir, test.kind, test.script].filter(Boolean).join('|');
export const testLabel = test => `${test.dir || '루트'} ${test.kind === springCheck ? 'Spring' : test.kind === 'npm' ? `npm run ${test.script}` : 'Node'} 테스트`;
export function testCommand(project, test) {
  // AI가 방금 돌려 본 테스트도 Gradle이 건너뛰지 않게 결과를 지우고 다시 돌린다.
  if (test.kind === springCheck) return springCommand(join(project, test.dir), false, true);
  if (test.kind === 'node') return [process.execPath, ['--test', '--test-reporter=tap']];
  const args = ['run', '--silent', test.script];
  return process.platform === 'win32' ? [process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm', ...args]] : ['npm', args];
}
// 테스트가 실제로 하나라도 돌았는지. 0개여도 종료 코드가 0인 도구가 많아 요약 줄의 통과·실패 개수로 본다. Node, vitest, jest, mocha, playwright, ava, pytest의 요약을 안다.
// ponytail: 모르는 도구의 결과는 작업 상태에만 쓰고 AI 평가에는 넣지 않는다. 그런 도구를 쓰게 되면 여기에 더한다.
export const ranTests = text => { const plain = stripVTControlCharacters(text); return /^(?:#|ℹ) (?:pass|fail) [1-9]/m.test(plain) || /^[ \t=]*(?:Tests?:?[ \t]+)?(?:\d+ \w+[ \t]*[,|][ \t]*)*[1-9]\d* (?:tests? )?(?:pass(?:ed|ing)?|fail(?:ed|ing)?)\b/im.test(plain); };
// Spring 테스트가 하나라도 돌았는지. Maven은 개수를 출력한다. Gradle은 출력하지 않아 이 PC에서는 이번 실행(since) 뒤에 쓴 결과 파일(dir)을, 컨테이너에서는 containers.mjs가 남긴 줄을 본다.
export function ranSpring(output, dir, since) {
  const plain = stripVTControlCharacters(output), some = (text, pattern) => [...text.matchAll(pattern)].some(([, all, skipped = 0]) => Number(all) > Number(skipped));
  if (some(plain, /Tests run: (\d+), Failures: \d+, Errors: \d+, Skipped: (\d+)/g) || some(plain, /^Gradle 실행 테스트 (\d+)개/gm)) return true;
  const list = at => { try { return readdirSync(at, { withFileTypes: true }); } catch { return []; } };
  const counted = file => statSync(file).mtimeMs >= since && some(readFileSync(file, 'utf8'), /<testsuite [^>]*\btests="(\d+)" skipped="(\d+)"/g);
  const found = (at, depth = 0) => list(join(at, 'build', 'test-results')).some(task => task.isDirectory() && list(join(at, 'build', 'test-results', task.name)).some(({ name }) => /^TEST-.*\.xml$/.test(name) && counted(join(at, 'build', 'test-results', task.name, name))))
    || depth < 3 && list(at).some(item => item.isDirectory() && !skipDirs.test(item.name) && found(join(at, item.name), depth + 1));
  return Boolean(dir) && found(dir);
}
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
