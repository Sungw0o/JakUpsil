import { spawnSync } from 'node:child_process';

export function classifyFailure(text = '', errorCode = '') {
  if (errorCode === 'ENOENT' || /\bENOENT\b/.test(text)) return { code: 'missing', message: 'Codex CLI를 찾지 못했습니다.', next: 'Codex 설치와 PATH를 확인하세요.' };
  if (/state[_\s-]*(?:\d+\.)?sqlite|state db|state database/i.test(text) && /access.*denied|액세스.*거부|unable to open|failed to open/i.test(text))
    return { code: 'state_access', message: 'Codex 상태 DB에 접근하지 못했습니다.', next: '직접 연 터미널에서 다시 확인하세요. 동일하면 사용자 Codex 폴더 접근 권한을 확인하세요.' };
  if (/model_not_found|model_not_in_accessible_catalog/i.test(text))
    return { code: 'model', message: '현재 계정에서 선택한 모델을 사용할 수 없습니다.', next: 'AGENT_DESK_MODEL에 계정에서 사용할 수 있는 모델을 지정하세요.' };
  if (/you(?:['’]ve| have) hit your (?:session|usage) limit|usage_limit_reached|rate_limit_exceeded|insufficient_quota|resource_exhausted|(?:usage|quota|rate) limit (?:has been )?(?:reached|exceeded)/i.test(text))
    return { code: 'quota', message: '워커의 사용량 한도에 도달했습니다.', next: '한도가 초기화되기를 기다리거나 다른 워커를 선택하세요.' };
  if (/not logged in|unauthorized|\b401\b|authentication.*(?:fail|required)|please.*log.?in/i.test(text))
    return { code: 'auth', message: 'Codex 로그인 확인이 필요합니다.', next: '직접 연 터미널에서 codex login을 실행하세요.' };
  if (errorCode === 'ETIMEDOUT' || /ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|fetch failed|network|timed out/i.test(text))
    return { code: 'connection', message: '연결이 실패했거나 응답 시간이 초과되었습니다.', next: '서버 실행 여부와 네트워크를 확인하세요. 시간 초과만으로 원인을 단정할 수 없습니다.' };
  if (errorCode === 'EACCES' || /access.*denied|액세스.*거부|permission denied/i.test(text))
    return { code: 'permission', message: '실행 환경에서 접근 권한이 거부되었습니다.', next: '직접 연 터미널에서 재현 여부를 확인하세요. 승인·샌드박스 설정을 자동으로 변경하지 않습니다.' };
  return { code: 'unknown', message: '실행하지 못했습니다. 작업 로그를 확인하세요.', next: '원인으로 추정하지 말고 최초 오류와 종료 코드를 확인하세요.' };
}

export function diagnose(command, { run = spawnSync, project = process.cwd(), probe = false } = {}) {
  const [executable, args] = command;
  const prefix = args.slice(0, args.indexOf('exec'));
  const call = (argv, options = {}) => run(executable, [...prefix, ...argv], { cwd: project, encoding: 'utf8', windowsHide: true, shell: false, timeout: 4000, maxBuffer: 128_000, ...options });
  const result = { checkedAt: new Date().toISOString(), node: process.version, cli: { code: 'unchecked' }, login: { code: 'unchecked' }, probe: { code: 'not_run', message: '모델 응답 미검사 (기본 진단은 LLM을 호출하지 않음)' } };
  const version = call(['--version']);
  if (version.status !== 0) { result.cli = classifyFailure(version.stderr, version.error?.code); return result; }
  result.cli = { code: 'ok', message: String(version.stdout).match(/codex-cli\s+[^\s]+/)?.[0] || 'Codex CLI 실행 가능' };
  const login = call(['login', 'status']);
  result.login = login.status === 0 && /Logged in/i.test(login.stdout + login.stderr)
    ? { code: 'ok', message: '로그인 상태 확인됨 (모델 응답 성공과 별개)' }
    : classifyFailure(login.stdout + login.stderr, login.error?.code);
  if (probe && result.login.code === 'ok') {
    const modelIndex = args.indexOf('--model');
    const modelArgs = modelIndex < 0 ? [] : args.slice(modelIndex, modelIndex + 2);
    const check = call(['exec', '--json', '--color', 'never', '--sandbox', 'read-only', '-C', project, ...modelArgs, '-'], { timeout: 20_000, input: 'Do not use tools, modify files, or delegate. Reply with only AGENT_DESK_OK.' });
    let reply = false; let finished = false;
    for (const line of String(check.stdout || '').split('\n')) {
      try { const event = JSON.parse(line); if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text.trim() === 'AGENT_DESK_OK') reply = true; if (event.type === 'turn.completed') finished = true; } catch {}
    }
    result.probe = check.status === 0 && reply && finished ? { code: 'ok', message: '최소 모델 응답 확인 (코드 수정·검증은 별도)' } : classifyFailure(check.stderr + check.stdout, check.error?.code);
  }
  return result;
}

export function diagnosticMarkdown(result) {
  const items = [
    ['서버', result.server],
    ['Codex CLI', result.cli],
    ['로그인', result.login],
    ['모델 응답', result.probe],
    ['Antigravity CLI', result.antigravity],
    ['Claude Code', result.claude],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `- ${label}: ${value.message || value.code}${value.next ? `\n  -> 다음 확인: ${value.next}` : ''}`);

  return [
    '# 작업실 실행 진단',
    '',
    `검사 시각: ${result.checkedAt}`,
    `Node: ${result.node}`,
    '',
    '## 점검 항목',
    ...items,
    '',
    '## 참고',
    '- 로그인 성공은 작업 성공을 뜻하지 않는다.',
    '- 진단은 설정·인증·신뢰·권한을 변경하지 않는다.',
    '- 원시 로그와 인증 정보는 이 문서에 포함하지 않는다.',
  ].join('\n');
}
