// 워커 CLI 어댑터. 작업실의 실행 흐름(server.mjs)은 아래 모양만 알고, CLI별 인자·출력 해석은 여기 둔다.
// 새 워커를 붙이거나 기존 CLI를 다른 것으로 갈아끼울 때는 같은 모양의 객체 하나만 바꾼다.
// (워커 능력·유형·난이도 비용은 ontology.mjs, 별칭은 orchestrator.mjs, 난이도별 모델 표는 server.mjs pickModel에 따로 있다.)
//
//   name                          화면·로그에 쓰는 이름
//   command(cwd, prompt)          [실행 파일, 인자]
//   input(prompt)                 표준 입력으로 보낼 문자열
//   expectsResult                 결과 이벤트로 성공·실패를 알리는지(false면 종료 코드만 본다)
//   fast                          빠른 처리 단계(service tier)를 지원하는지
//   research(args)                조사 작업에 웹 검색을 연다
//   browserReady(task)            화면 확인 브라우저 MCP를 붙일 수 있는지
//   browser(args, mcpArgs, task)  브라우저 MCP를 붙인다. 실행 뒤 지울 폴더가 생기면 돌려준다
//   resume(args, sessionId, task) 같은 세션을 이어 쓴다
//   model(args, model) · effort(args, effort) · speedUp(args)
//   grant(args, open)             모든 권한 승인
//   design(args, { dir, mcpArgs, mcpConfig })  디자인 MCP만 쓰게 한다
//   onEvent(event, ctx)           출력 한 줄(JSON)을 해석한다. ctx = { task, run, log, useSkill, settle, out }
//                                 out.status에 SUCCESS 등 결과를, out.fail(메시지)로 오류를 남긴다
//   afterRun?({ task, codexHome }) 실행 뒤 run에 덧붙일 값
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const sessionId = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value : '';
export const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
// 워커가 읽은 스킬 이름: ~/.codex/skills/<이름>/SKILL.md 같은 경로에서 폴더 이름을 뽑는다. Codex는 스킬을 셸로 읽고, Claude Code는 Skill 도구나 Read로 연다.
export const skillsIn = text => [...String(text).matchAll(/[\\/]([\w.:-]+)[\\/]SKILL\.md\b/gi)].map(match => match[1]);
const beforeLast = (args, ...items) => args.splice(-1, 0, ...items);

export function codexCommand(project, prompt) {
  const script = join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const model = process.env.AGENT_DESK_MODEL?.trim();
  const args = ['exec', '--json', '--color', 'never', '--sandbox', 'workspace-write', '-C', project];
  if (model) args.push('--model', model);
  args.push('-');
  const binary = join(dirname(dirname(script)), 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  if (process.platform === 'win32' && process.arch === 'x64' && existsSync(binary)) return [binary, args];
  // ponytail: Windows npm 설치와 PATH 실행만 지원. 다른 설치 방식은 연결 요청이 생기면 추가한다.
  return existsSync(script) ? [process.execPath, [script, ...args]] : ['codex', args];
}

export function antigravityCommand() {
  const installed = [join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe'), join(process.env.USERPROFILE || '', '.gemini', 'bin', 'agy.exe')];
  const command = process.platform === 'win32' ? installed.find(existsSync) || 'agy' : 'agy';
  return [command, ['--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox', '--disable-slash-commands']];
}

// CLI의 haiku·sonnet·opus 별칭은 설치된 버전에 따라 구형 모델을 가리킨다(2.1.195는 4.5·4.6·4.8). 별칭이 가리킬 모델을 정해 하위 에이전트까지 맞춘다.
// 사용자가 같은 환경 변수를 정해 두었으면 그 값을 쓴다. 새 모델이 나오면 여기만 고친다.
const aliasModels = { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-6', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6' };
export const claudeEnv = () => ({ ...aliasModels, ...process.env });
export function claudeCommand() {
  const installed = join(process.env.USERPROFILE || '', '.local', 'bin', 'claude.exe');
  const command = process.platform === 'win32' && existsSync(installed) ? installed : 'claude';
  // 사람 없는 --print 실행이라 승인이 필요한 도구는 자동 거부된다. Codex workspace-write와 같게 작업 폴더 안 수정만 허용하고, 셸·폴더 밖 접근은 계속 막는다.
  return [command, ['--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits']];
}

// Codex는 세션 파일(sessions/YYYY/MM/DD/rollout-…-<thread id>.jsonl)의 token_count 이벤트에 마지막 요청의 입력 토큰과 모델 컨텍스트 창을 남긴다.
// ponytail: 날짜 폴더를 최신순으로 훑는다. 세션이 수천 개로 쌓이면 실행 시작 날짜 폴더만 본다.
export function codexSessionFile(home, threadId) {
  const root = join(home, 'sessions'), newest = dir => readdirSync(dir).sort().reverse();
  try {
    for (const year of newest(root)) for (const month of newest(join(root, year))) for (const day of newest(join(root, year, month))) {
      const name = readdirSync(join(root, year, month, day)).find(file => file.endsWith(`-${threadId}.jsonl`));
      if (name) return join(root, year, month, day, name);
    }
  } catch {}
  return '';
}
export function codexContext(home, threadId) {
  try {
    const lines = readFileSync(codexSessionFile(home, threadId), 'utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!lines[index].includes('"token_count"')) continue;
      const info = JSON.parse(lines[index]).payload?.info;
      const context = tokenCount(info?.last_token_usage?.input_tokens), contextWindow = tokenCount(info?.model_context_window);
      if (context && contextWindow) return { context, contextWindow };
    }
  } catch {}
  return {};
}

const codex = {
  name: 'Codex CLI', command: codexCommand, input: prompt => prompt, expectsResult: false, fast: true,
  // 조사 작업은 --search를 exec 앞에 붙여 웹 검색 도구를 활성화한다.
  research(args) { const execIdx = args.indexOf('exec'); if (execIdx >= 0) args.splice(execIdx, 0, '--search'); },
  browserReady: () => true,
  // exec는 승인 정책이 never라 MCP 호출을 자동 승인으로 둔다. Codex 앱의 Computer Use(cua_repl)는 이 실행에서만 꺼서 작업실 브라우저를 쓰게 한다(2026-12-10 실측).
  browser(args, mcpArgs) { beforeLast(args, '-c', `mcp_servers.agent_desk_browser={default_tools_approval_mode="approve",command=${JSON.stringify(process.execPath)},args=${JSON.stringify(mcpArgs)}}`, '-c', 'mcp_servers.cua_repl={command="none",enabled=false}'); },
  resume(args, id, task) {
    args.splice(args.indexOf('exec') + 1, args.length, 'resume', '--json', '-c', 'sandbox_mode="workspace-write"');
    if (!task.model && process.env.AGENT_DESK_MODEL?.trim()) args.push('--model', process.env.AGENT_DESK_MODEL.trim());
    args.push(id, '-');
  },
  model(args, model) { const existing = args.indexOf('--model'); if (existing >= 0) args[existing + 1] = model; else beforeLast(args, '--model', model); },
  effort(args, effort) { beforeLast(args, '-c', `model_reasoning_effort="${effort}"`); },
  speedUp(args) { beforeLast(args, '-c', 'service_tier="fast"'); },
  grant(args, open) {
    if (open) args.forEach((arg, index) => { if (arg.includes('workspace-write')) args[index] = arg.replace('workspace-write', 'danger-full-access'); });
    else args.splice(args.lastIndexOf('-'), 0, '-c', 'sandbox_workspace_write.network_access=true');
  },
  design(args, { dir, mcpArgs }) {
    args[args.indexOf('--sandbox') + 1] = 'read-only';
    args[args.indexOf('-C') + 1] = dir;
    beforeLast(args, '--skip-git-repo-check', '-c', `mcp_servers.agent_desk_design={command=${JSON.stringify(process.execPath)},args=${JSON.stringify(mcpArgs)}}`);
  },
  onEvent(event, { task, run, log, useSkill, settle, out }) {
    if (event.type === 'thread.started' && !task.design) task.threadId = sessionId(event.thread_id);
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
      task.report = event.item.text; log(event.item.text + '\n');
    } else if (event.type === 'item.completed' && event.item?.type === 'mcp_tool_call') {
      const name = `${String(event.item.server || '?').slice(0, 60)}.${String(event.item.tool || '?').slice(0, 60)}`;
      log(event.item.status === 'failed' ? `Codex: 도구 호출 실패: ${name}: ${String(event.item.error?.message || '').slice(0, 200)}\n` : `Codex: 도구 사용: ${name}\n`);
    } else if (event.type === 'item.completed' && event.item?.type === 'web_search') {
      log(`Codex: 웹 검색: ${String(event.item.query || '').slice(0, 200)}\n`);
    } else if (event.item?.command) { skillsIn(event.item.command).forEach(useSkill); log(`${event.type}: ${event.item.command}\n${event.item.aggregated_output || ''}\n`); }
    else if (event.type === 'error' || event.type === 'turn.failed') { out.fail(JSON.stringify(event)); log(JSON.stringify(event) + '\n'); }
    else if (event.type === 'turn.completed') {
      settle();
      if (event.usage) run.usage = { input: tokenCount(event.usage.input_tokens), output: tokenCount(event.usage.output_tokens) };
      log('워커 실행 종료\n');
    }
  },
  afterRun: ({ task, codexHome }) => task.threadId ? codexContext(codexHome, task.threadId) : {}
};

const claude = {
  name: 'Claude Code', command: claudeCommand, input: prompt => prompt, expectsResult: true, fast: false,
  research(args) { args.push('--allowedTools', 'WebSearch', 'WebFetch'); },
  browserReady: () => true,
  browser(args, mcpArgs) { args.push('--mcp-config', JSON.stringify({ mcpServers: { agent_desk_browser: { command: process.execPath, args: mcpArgs } } }), '--allowedTools', 'mcp__agent_desk_browser'); },
  resume(args, id) { args.push('--resume', id); },
  model(args, model) { args.push('--model', model); },
  effort(args, effort) { args.push('--effort', effort); },
  speedUp() {},
  // ponytail: Claude는 셸(Bash)이 열려 있어 셸로 폴더 밖을 쓰는 것까지는 막지 못한다. 프롬프트로 작업 폴더를 못 박는 것과 함께 쓴다.
  grant(args, open) {
    if (open) args[args.indexOf('acceptEdits')] = 'bypassPermissions';
    else args.push('--allowedTools', 'Bash', 'WebSearch', 'WebFetch');
  },
  design(args, { mcpConfig }) {
    args.push('--strict-mcp-config', '--mcp-config', JSON.stringify(mcpConfig), '--tools', '',
      '--allowedTools', 'mcp__agent_desk_design__read_design_brief', 'mcp__agent_desk_design__submit_design_proposal');
  },
  onEvent(event, { task, run, log, useSkill, settle, out }) {
    if (event.type === 'system' && event.subtype === 'init' && !task.design) task.threadId = sessionId(event.session_id);
    if (event.type === 'assistant') {
      const used = event.message?.usage;
      if (used) run.context = tokenCount(used.input_tokens) + tokenCount(used.cache_read_input_tokens) + tokenCount(used.cache_creation_input_tokens);
      for (const block of event.message?.content || []) {
        if (block.type === 'text') log(`${block.text}\n`);
        else if (block.type === 'tool_use') {
          const skill = block.name === 'Skill' ? block.input?.skill : '';
          if (skill) useSkill(skill); else skillsIn(JSON.stringify(block.input ?? '')).forEach(useSkill);
          log(`\n${block.name}${typeof skill === 'string' && skill ? `: ${skill}` : ''}\n`);
        }
      }
    } else if (event.type === 'result') {
      settle();
      const usage = event.usage;
      // Claude Code는 결과에 모델별 컨텍스트 창 크기(modelUsage.*.contextWindow)를 알려 준다. 없으면 기본 20만 토큰으로 본다.
      const window = Math.max(0, ...Object.values(event.modelUsage || {}).map(model => tokenCount(model?.contextWindow)));
      if (window) run.contextWindow = window;
      if (usage) run.usage = { input: tokenCount(usage.input_tokens) + tokenCount(usage.cache_read_input_tokens) + tokenCount(usage.cache_creation_input_tokens), output: tokenCount(usage.output_tokens) };
      if (run.usage && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0) run.usage.costUsd = event.total_cost_usd;
      out.status = event.subtype === 'success' && event.is_error === false ? 'SUCCESS' : 'ERROR';
      if (out.status === 'SUCCESS' && typeof event.result === 'string') task.report = event.result.trim();
      else {
        const message = event.errors?.join('\n') || event.result || event.subtype || '결과 형식 오류';
        out.fail(String(message));
        log(`Claude Code: ${message}\n`);
      }
      if (event.permission_denials?.length) {
        out.status = 'PERMISSION_DENIED';
        log(`Claude Code: 승인되지 않은 도구 호출이 있습니다: ${[...new Set(event.permission_denials.map(denial => String(denial?.tool_name || '?').slice(0, 80)))].join(', ')}\n`);
      }
    }
  }
};

const antigravity = {
  name: 'Antigravity CLI', command: antigravityCommand, input: prompt => JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n', expectsResult: true, fast: false,
  research() {},
  // 워크트리가 있을 때만 브라우저 MCP를 붙인다. 프로젝트 폴더를 .agents로 오염시키지 않기 위해.
  browserReady: task => !!task.worktree,
  browser(args, mcpArgs, task) {
    const dir = join(task.worktree, '.agents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { agent_desk_browser: { command: process.execPath, args: mcpArgs } } }), 'utf8');
    args.push('--settings', JSON.stringify({ permissions: { allow: ['mcp(agent_desk_browser/*)'] } }));
    return dir;
  },
  resume(args, id) { args.push('--conversation', id); },
  model(args, model) { args.push('--model', model); },
  effort() {},
  speedUp() {},
  grant(args, open) {
    if (open) args.splice(args.indexOf('--sandbox'), 1, '--dangerously-skip-permissions');
    else args.push('--dangerously-skip-permissions');
  },
  design(args, { dir, mcpConfig }) {
    mkdirSync(join(dir, '.agents'));
    writeFileSync(join(dir, '.agents', 'mcp_config.json'), JSON.stringify(mcpConfig), 'utf8');
    args.push('--settings', JSON.stringify({ permissions: { allow: [
      'mcp(agent_desk_design/read_design_brief)', 'mcp(agent_desk_design/submit_design_proposal)'
    ] } }));
  },
  onEvent(event, { task, run, log, out }) {
    if (event.event === 'init' && !task.design) task.threadId = sessionId(event.conversation_id);
    if (event.event === 'result') {
      const usage = event.result?.usage;
      if (usage) run.usage = { input: tokenCount(usage.input_tokens), output: tokenCount(usage.output_tokens) };
      out.status = event.result?.status;
      if (out.status === 'SUCCESS' && typeof event.result.response === 'string') {
        task.report = event.result.response.trim();
        log('\n워커 실행 종료\n');
      } else {
        const message = event.result?.error || out.status || '결과 형식 오류';
        out.fail(String(message));
        log(`Antigravity: ${message}\n`);
      }
    } else if (event.event === 'step_update' && event.step_update?.step_type !== 'user_input') {
      const step = event.step_update;
      if (step?.usage) {
        const context = tokenCount(step.usage.input_tokens) + tokenCount(step.usage.cache_read_tokens);
        if (context) run.context = context;
      }
      if (typeof step?.text_delta === 'string') log(step.text_delta);
      else if (step?.state === 'DONE' && typeof step.step_type === 'string') log(`\n${step.step_type}${step.tool_name ? `: ${String(step.tool_name).slice(0, 80)}` : ''}\n`);
    }
  }
};

export const workerAdapters = { codex, claude, antigravity };

// 모든 권한 승인(사용자 설정): 작업 폴더 안에서는 셸 명령·네트워크·파일 수정을 묻지 않고 허용한다. 디자인 작업에는 쓰지 않는다.
// 작업 폴더 밖 쓰기는 계속 막는다. 처음에는 샌드박스까지 풀었는데, 워커가 별도 사본 대신 원래 프로젝트 폴더를 고쳤다(2026-12-10 QK-731).
// open: 원본 폴더에서 바로 도는 작업은 샌드박스까지 풀어 폴더 밖 쓰기도 허용한다(사용자 요청 2026-12-14). 워크트리 작업은 위 이유로 계속 가둔다.
export function grantAll(args, worker, open = false) {
  (workerAdapters[worker] || codex).grant(args, open);
  return args;
}
