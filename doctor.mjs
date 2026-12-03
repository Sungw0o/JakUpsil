import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexCommand } from './server.mjs';
import { diagnose, diagnosticMarkdown, classifyFailure } from './diagnostics.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const probe = process.argv.includes('--probe');
const project = probe ? process.cwd() : root;
const result = diagnose(codexCommand(project, ''), { project, probe });
try {
  const response = await fetch(`http://127.0.0.1:${Number(process.env.AGENT_DESK_PORT || 8766)}/api/health`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
  const data = await response.json();
  result.server = response.ok && data.ok === true && data.worker === 'Codex CLI' ? { code: 'ok', message: '작업실 서버 응답 확인' } : { code: 'unknown', message: '작업실 서버 응답이 아닙니다.', next: '포트와 실행 창을 확인하세요.' };
} catch (error) { result.server = classifyFailure(`${error.cause?.code || ''} ${error.message}`, error.cause?.code); }
const report = diagnosticMarkdown(result);
mkdirSync(join(root, 'data'), { recursive: true });
writeFileSync(join(root, 'data', 'diagnostics.md'), report, 'utf8');
console.log(report);
console.log('\n진단 파일: ' + join(root, 'data', 'diagnostics.md'));
process.exitCode = [result.cli, result.login, result.server].some(value => value.code !== 'ok') || probe && result.probe.code !== 'ok' ? 1 : 0;
