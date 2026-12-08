import { existsSync } from 'node:fs';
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
