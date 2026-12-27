import test from 'node:test';
process.env.AGENT_DESK_QMD = 'off'; // 테스트가 이 PC의 실제 qmd 색인을 건드리지 않게 한다.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesk, installedSkills, prometheusText, searchTerms, grantAll, parseClaudeContext, codexContextBreakdown, skillsIn, codexCommand, antigravityCommand, claudeCommand, createJudges, handoff, pickModel, parseAntigravityQuota, parseClaudeQuota, parseAntigravityModels, claudeAuthState } from '../server.mjs';
import { pipelineTemplates, parsePlan } from '../pipelines.mjs';
import { parseJudgment, ruleJudgment, normalizeSettings, rankWorkers, basis, chooseVerifiedModel, nextAttempt, workerRules, requestedWorker, withoutBlocked } from '../orchestrator.mjs';

async function fixture(t, mode = 'success', options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-desk-test-'));
  const project = join(root, 'project'); mkdirSync(project);
  assert.equal(spawnSync('git', ['init', project], { windowsHide: true }).status, 0);
  assert.equal(spawnSync('git', ['-C', project, 'config', 'core.autocrlf', 'false'], { windowsHide: true }).status, 0);
  writeFileSync(join(project, 'sample.txt'), 'before\n');
  assert.equal(spawnSync('git', ['-C', project, 'add', 'sample.txt'], { windowsHide: true }).status, 0);
  const worker = join(root, 'worker.cjs');
  writeFileSync(worker, `
    const fs = require('node:fs');
    let prompt='';process.stdin.setEncoding('utf8');
    process.stdin.on('data',d=>prompt+=d);
    process.stdin.on('end',()=>{
      fs.writeFileSync('received.txt',prompt);
      if (${JSON.stringify(mode)} === 'wait') {setInterval(()=>{},1000);return;}
      if (${JSON.stringify(mode)} === 'orphan') {const cp=require('node:child_process');if(process.platform==='win32')cp.spawnSync('powershell',['-NoProfile','-Command','Start-Process -NoNewWindow node -ArgumentList \\'-e\\',\\'setTimeout(()=>{},15000)\\''],{stdio:'inherit'});else cp.spawnSync('sh',['-c','sleep 15 &'],{stdio:'inherit'});console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'서버 띄워 둠'}}));return;}
      if (${JSON.stringify(mode)} === 'linger') {fs.writeFileSync('sample.txt','after\\n');console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'끝냄'}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));setInterval(()=>{},1000);return;}
      if (${JSON.stringify(mode)} === 'fail') {console.error('fixture failure');process.exitCode=7;return;}
      if (${JSON.stringify(mode)} === 'empty') return;
      if (${JSON.stringify(mode)} === 'session') {
        fs.writeFileSync('args.json',JSON.stringify(process.argv.slice(2)));
        console.log(JSON.stringify({type:'thread.started',thread_id:'01234567-89ab-cdef-0123-456789abcdef'}));
        console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:100,output_tokens:20}}));
      }
      if (${JSON.stringify(mode)} === 'codex-args') {
        fs.writeFileSync('codex-args.json',JSON.stringify(process.argv.slice(2)));
        console.log(JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',server:'agent_desk_browser',tool:'browser_navigate',status:'completed',error:null}}));
        console.log(JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',server:'agent_desk_browser',tool:'browser_snapshot',status:'failed',error:{message:'MCP tool call requires approval'}}}));
        console.log(JSON.stringify({type:'item.completed',item:{type:'web_search',query:'playwright mcp'}}));
      }
      if (${JSON.stringify(mode)} === 'first-run') fs.writeFileSync('FIRST_RUN.md',${JSON.stringify('# Agent Desk 첫 실행\n워커가 문서를 작성하고 검증 결과를 확인한다.\n')});
      fs.writeFileSync('sample.txt',${JSON.stringify(mode === 'bad-diff' ? 'after  \n' : 'after\n')});
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'변경 완료. 남은 일 없음.'}}));
    });
  `);
  const dataDir = join(root, 'data');
  const agy = join(root, 'agy.cjs');
  writeFileSync(agy, `
    const fs = require('node:fs');
    const input = fs.readFileSync(0, 'utf8');
    const emit = value => console.log(JSON.stringify(value));
    if (process.argv[2] === 'claude') {
      fs.writeFileSync('received.txt', input);
      fs.writeFileSync('claude-args.json', JSON.stringify(process.argv.slice(3)));
      if (${JSON.stringify(mode)} === 'claude-quota') {
        emit({type:'system',subtype:'init',session_id:'01234567-89ab-cdef-0123-456789abcdef'});
        emit({type:'result',subtype:'error',is_error:true,result:"You've hit your session limit · resets 7pm (Asia/Seoul)"});
        return;
      }
      if (${JSON.stringify(mode)} === 'claude-context') emit({type:'system',subtype:'init',session_id:'01234567-89ab-cdef-0123-456789abcdef'});
      if (${JSON.stringify(mode)} === 'claude-skill') emit({type:'assistant',message:{content:[{type:'tool_use',name:'Skill',input:{skill:'frontend-design'}},{type:'tool_use',name:'Read',input:{file_path:'C:/Users/me/.claude/skills/animate/SKILL.md'}},{type:'tool_use',name:'Skill',input:{skill:'frontend-design'}}]}});
      emit({type:'assistant',message:{content:[{type:'text',text:'Claude progress'}],...(${JSON.stringify(mode)} === 'claude-context' ? {usage:{input_tokens:10,cache_read_input_tokens:150000}} : {})}});
      const permission_denials = ${JSON.stringify(mode)} === 'claude-denied' ? [{tool_name:'Write'}] : [];
      emit({type:'result',subtype:'success',is_error:false,result:'Claude report',permission_denials,usage:{input_tokens:4,output_tokens:2},total_cost_usd:0.0123});
      return;
    }
    const message = JSON.parse(input);
    if (message.event !== 'user') process.exit(2);
    fs.writeFileSync('received.txt', message.message.content);
    if (${JSON.stringify(mode)} === 'agy-args') {
      fs.writeFileSync('agy-args.json', JSON.stringify(process.argv.slice(2)));
      emit({event:'step_update',step_update:{step_type:'tool',state:'DONE',tool_name:'search_web',tool_info:{name:'search_web',parameters:{query:'q'}}}});
    }
    if (${JSON.stringify(mode)} === 'agy-context') {
      emit({event:'init',conversation_id:'01234567-89ab-cdef-0123-456789abcdef'});
      emit({event:'step_update',step_update:{step_type:'agent_response',state:'DONE',usage:{input_tokens:12000,cache_read_tokens:0}}});
      emit({event:'step_update',step_update:{step_type:'agent_response',state:'DONE',text_delta:'working',usage:{input_tokens:50000,cache_read_tokens:100000}}});
      emit({event:'result',result:{status:'SUCCESS',response:'Antigravity report',usage:{input_tokens:200000,output_tokens:200}}});
      return;
    }
    emit({event:'step_update',step_update:{step_type:'agent_response',text_delta:'working'}});
    if (${JSON.stringify(mode)} === 'agy-fail') emit({event:'result',result:{status:'WAITING',error:'approval required'}});
    else emit({event:'result',result:{status:'SUCCESS',response:'Antigravity report'}});
  `);
  const limits = { cpu: 101, memory: 101, minFreeGb: 0, ...options.limits };
  const server = createDesk({ dataDir, codexHome: join(root, 'codex'), workerCommand: () => [process.execPath, (mode === 'session' || mode === 'codex-args') ? [worker,'exec','-'] : [worker,'-']], agyCommand: () => [process.execPath, [agy]], clCommand: () => [process.execPath, [agy,'claude']], timeoutMs: mode === 'timeout' ? 30 : 5000, quackUrl: '', ...options, limits }); // 테스트는 실제 PC 부하로 실행이 보류되지 않게 한다.
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    const tasks=(await api('tasks')).data;
    for (const task of tasks) if (task.status==='scheduled') await api(`tasks/${task.id}/stop`,{});
    for (const task of tasks) if (['running','verifying','stopping'].includes(task.status)) { await api(`tasks/${task.id}/stop`,{}); await wait(task.id); }
    await new Promise(resolve => server.close(resolve));
  });
  // 요청 처리는 실제 라우터를 사용하고 네트워크 연결 없이 입력·응답을 검사한다.
  const api = (path, data, headers = {}, method) => new Promise(resolveResponse => {
    const req=Readable.from(data===undefined?[]:[Buffer.from(JSON.stringify(data))]);
    req.url='/api/'+path;req.method=method||(data===undefined?'GET':'POST');
    req.headers={host:`127.0.0.1:${server.address().port}`,'content-type':'application/json',...Object.fromEntries(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),v]))};
    const res={headersSent:false,status:200,writeHead(status){this.status=status;this.headersSent=true},end(text){resolveResponse({status:this.status,data:JSON.parse(text)})}};
    server.emit('request',req,res);
  });
  const create = async (overrides = {}) => {
    const result = await api('tasks', { title:'한글 작업',project,request:'작은 수정',criteria:'샘플 파일 변경',check:'diff',...overrides });
    assert.equal(result.status,201); return result.data;
  };
  const wait = async id => {
    for (let i=0;i<150;i++) { const result = (await api('tasks')).data.find(t=>t.id===id); if(!['running','verifying','stopping'].includes(result.status))return result;await delay(20); }
    throw Error('작업이 종료되지 않았습니다.');
  };
  return { api,create,wait,project,dataDir,root,limits,base:`http://127.0.0.1:${server.address().port}` };
}

test('첨부 파일은 형식을 가리지 않고 로컬에 저장해 경로를 워커에 넘기고, 크기·개수를 넘으면 받지 않는다', async t => {
  const f = await fixture(t);
  const png = 'data:image/png;base64,' + Buffer.from('fake-png').toString('base64');
  assert.equal((await f.api('tasks',{title:'x',project:f.project,request:'r',criteria:'c',attachments:[{name:'big.pdf',data:'data:application/pdf;base64,'+Buffer.alloc(900_001).toString('base64')}]})).status,413);
  assert.equal((await f.api('tasks',{title:'x',project:f.project,request:'r',criteria:'c',attachments:[{name:'x',data:'not-a-data-url'}]})).status,400);
  const note=(await f.create({ attachments:[{name:'메모.TXT',data:'data:text/plain;base64,'+Buffer.from('hello').toString('base64')}] })).attachments[0];
  assert.ok(note.path.endsWith('.txt'),'원래 이름의 확장자를 쓴다');assert.equal(readFileSync(note.path,'utf8'),'hello');
  assert.equal((await f.api('tasks',{title:'x',project:f.project,request:'r',criteria:'c',attachments:Array(5).fill({data:png})})).status,400);
  const task = await f.create({ attachments:[{name:'붙여넣은 이미지',data:png}] });
  assert.equal(task.attachments.length,1);
  assert.equal(readFileSync(task.attachments[0].path,'utf8'),'fake-png');
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  await f.wait(task.id);
  assert.ok(readFileSync(join(f.project,'received.txt'),'utf8').includes(task.attachments[0].path),'워커 입력에 첨부 경로가 들어간다');
  const prompt=(await f.api('tasks')).data.find(x=>x.id===task.id).runs[0].prompt;
  assert.ok(prompt.request>0&&prompt.rules>0&&prompt.handoff===0,'컨텍스트 패널용으로 보낸 지시를 항목별로 어림해 남긴다');
});
test('컨텍스트 항목별 내역: Claude Code /context 표와 Codex 세션 기록을 읽고, 세션이 없으면 내역 없이 답한다', async t => {
  const claude=parseClaudeContext('## Context Usage\n\n**Tokens:** 119.9k / 200k (60%)\n\n### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|---|---|---|\n| System prompt | 6.8k | 3.4% |\n| MCP tools (deferred) | 3.1k | 1.5% |\n| Messages | 81.5k | 40.8% |\n| Free space | 47.1k | 23.5% |\n\n### MCP Tools\n\n| Tool | Server | Tokens |\n| x | y | 9 |');
  assert.deepEqual(claude,{total:119900,window:200000,categories:[{name:'시스템 프롬프트',tokens:6800},{name:'MCP 도구(지연 로드)',tokens:3100,deferred:true},{name:'메시지',tokens:81500},{name:'여유 공간',tokens:47100,reserve:true}]});
  assert.equal(parseClaudeContext('사용량 없음'),null);
  const line=v=>JSON.stringify(v);
  const codex=codexContextBreakdown([
    line({type:'session_meta',payload:{base_instructions:{text:'s'.repeat(100)}}}),
    line({type:'response_item',payload:{type:'message',role:'user',content:'u'.repeat(300)}}),
    line({type:'response_item',payload:{type:'custom_tool_call_output',output:'o'.repeat(600)}}),
    line({type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{input_tokens:1000},model_context_window:4000}}})].join('\n'));
  assert.equal(codex.total,1000);assert.equal(codex.window,4000);
  const by=Object.fromEntries(codex.categories.map(c=>[c.name,c.tokens]));
  assert.ok(by['도구 호출·결과']>by['보낸 지시']&&by['보낸 지시']>by['시스템 프롬프트'],'세션 기록의 크기 비율대로 나눈다');
  assert.equal(codexContextBreakdown('{}'),null);
  const f=await fixture(t);
  const task=await f.create();
  assert.deepEqual((await f.api(`tasks/${task.id}/context`)).data,{breakdown:null},'세션이 없으면 작업실 어림값만 쓰게 한다');
});
test('Codex 명령은 셸 없이 표준 입력과 workspace-write를 사용한다', () => {
  const [command,args] = codexCommand('C:\\project','request');
  assert.ok(command);assert.ok(args.includes('workspace-write'));assert.equal(args.at(-1),'-');
  assert.ok(!args.some(arg=>arg.includes('bypass')));
});
test('워커 한도는 구간과 모델 그룹을 보존하고 비어 있는 값은 제외한다',()=>{
  const agy={command:{name:'usage',data:{groups:[
    {name:'Gemini Models',buckets:[{window:'5h',remaining_fraction:0.75,reset_time:'2026-12-03T13:22:01Z'},{window:'weekly'}]},
    {name:'Claude and GPT models',buckets:[{window:'weekly',remaining_fraction:1,reset_time:'1970-01-01T00:00:00Z'}]}
  ]}}};
  assert.deepEqual(parseAntigravityQuota(JSON.stringify(agy)),[
    {name:'Gemini Models',windows:[{used:25,minutes:300,resetsAt:Date.parse('2026-12-03T13:22:01Z')/1000}]},
    {name:'Claude and GPT models',windows:[{used:0,minutes:10080,resetsAt:0}]}
  ]);
  const usage=JSON.stringify({is_error:false,result:'Current session: 42% used · resets Dec 3 at 8pm\nCurrent week (all models): 60% used\nCurrent week (Sonnet): 12% used'});
  assert.deepEqual(parseClaudeQuota(usage),[
    {used:42,minutes:300,resetLabel:'Dec 3 at 8pm'},
    {used:60,minutes:10080,resetLabel:undefined}
  ]);
  assert.deepEqual(parseClaudeQuota(JSON.stringify({is_error:true,result:'Current session: 0% used'})),[]);
});
test('Claude API 과금과 구독 인증은 CLI 로그아웃과 구분한다',()=>{
  assert.equal(claudeAuthState({loggedIn:false,authMethod:'none'}),'auth_unconfirmed');
  assert.equal(claudeAuthState({loggedIn:true,authMethod:'api_key'}),'api_billing');
  assert.equal(claudeAuthState({loggedIn:true,authMethod:'console'}),'api_billing');
  assert.equal(claudeAuthState({loggedIn:true,authMethod:'third_party'}),'provider_billing');
  assert.equal(claudeAuthState({loggedIn:true,authMethod:'claude.ai'}),'subscription');
});
test('Antigravity 모델을 추론 단계별로 묶고 Claude에 선택한 단계만 전달한다',async t=>{
  const listed='nova-high\tNova (High)\nnova-low\tNova (Low)\nplanner\tPlanner (Carbon)\n';
  assert.deepEqual(parseAntigravityModels(listed),[
    {name:'Nova',choices:[{model:'nova-high',effort:'high'},{model:'nova-low',effort:'low'}]},
    {name:'Planner (Carbon)',choices:[{model:'planner',effort:''}]}
  ]);
  const f=await fixture(t);
  const task=await f.create({worker:'claude',model:'sonnet',effort:'high',check:''});
  assert.equal((await f.api('tasks',{...task,model:'haiku'})).status,400);
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  assert.deepEqual((await f.wait(task.id)).runs[0].usage,{input:4,output:2,costUsd:0.0123});
  assert.deepEqual(JSON.parse(readFileSync(join(f.project,'claude-args.json'),'utf8')),['--model','sonnet','--effort','high']);
});
test('Codex Fast, 실행 토큰, 세션 재개와 인수인계를 구분해 저장한다', async t=>{
  const f=await fixture(t,'session');
  const day=join(f.root,'codex','sessions','2026','12','07');mkdirSync(day,{recursive:true});
  writeFileSync(join(day,'rollout-2026-12-07T10-00-00-01234567-89ab-cdef-0123-456789abcdef.jsonl'),[JSON.stringify({type:'session_meta',payload:{}}),JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{input_tokens:51680},model_context_window:258400}}}),'깨진 줄'].join('\n'));
  const task=await f.create({fast:true,check:''});
  const args=()=>JSON.parse(readFileSync(join(f.project,'args.json'),'utf8'));
  const action=async (name,data={})=>{
    assert.equal((await f.api(`tasks/${task.id}/${name}`,data)).status,202);
    return f.wait(task.id);
  };
  assert.equal((await f.api('tasks',{...task,worker:'claude'})).status,400);
  const first=await action('run');
  assert.equal(first.fast,true);
  assert.equal(first.runs[0].context,51680,'Codex 세션 파일에서 마지막 요청의 입력 토큰을 읽는다');assert.equal(first.runs[0].contextWindow,258400);
  assert.deepEqual(first.runs[0].usage,{input:100,output:20});
  assert.ok(args().includes('service_tier="fast"'));
  const resumed=await action('resume');
  assert.equal(resumed.runs[1].resume,'session');
  assert.deepEqual(args().slice(0,2),['exec','resume']);
  assert.ok(args().includes(first.threadId));
  assert.ok(args().includes('service_tier="fast"'));
  const fresh=await action('resume',{fresh:true});
  assert.equal(fresh.runs[2].resume,'handoff');
  assert.equal(args().includes('resume'),false);
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/인수인계:/);
});
test('화면의 CSP nonce는 요청마다 바뀌고 문서 스크립트와 일치한다', async t => {
  const f=await fixture(t);
  const nonces=[];
  for (let i=0;i<2;i++) {
    const page=await fetch(f.base);
    assert.equal(page.status,200);
    const policy=page.headers.get('content-security-policy');
    const nonce=policy.match(/script-src 'nonce-([^']+)'/)[1];
    assert.ok((await page.text()).includes(`<script nonce="${nonce}">`));
    assert.equal(page.headers.get('referrer-policy'),'no-referrer');
    nonces.push(nonce);
  }
  assert.notEqual(nonces[0],nonces[1]);
});
test('키트 화면은 본 화면과 같은 보안 헤더로 내려주고 같은 API로 작업을 맡긴다', async t => {
  const f=await fixture(t);
  const page=await fetch(`${f.base}/kit`);
  const html=await page.text();
  assert.equal(page.status,200);
  assert.match(html,/<title>작업실 키트<\/title>/);
  const nonce=page.headers.get('content-security-policy').match(/'nonce-([^']+)'/)[1];
  assert.ok(html.includes(`<script nonce="${nonce}">`),'인라인 스크립트에 nonce가 붙는다');
  assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.match(html,/api\('tasks',\{quick:true,auto:true,worker:'auto',request,project,check:'project'\}\)/);
  assert.match(html,/\$\('report'\)\.textContent=/,'보고는 HTML이 아니라 글자로 넣는다');
  assert.doesNotMatch(html,/innerHTML/);
});
test('작업실 이름과 파비콘을 같은 주소로 내려준다', async t => {
  const f=await fixture(t);
  const page=await fetch(f.base);
  const html=await page.text();
  assert.match(html,/<title>작업실<\/title>/);
  assert.match(html,/<link id="favicon" rel="icon" href="\/favicon\.svg\?v=4"/);
  assert.match(html,/<img class="brand-mark" id="brandMark" src="\/favicon\.svg\?v=4"/);
  const icon=await fetch(`${f.base}/favicon.svg`);
  assert.equal(icon.status,200);
  assert.equal(icon.headers.get('content-type'),'image/svg+xml');
  const mainIcon=await icon.text();
  assert.match(mainIcon,/<svg[^>]+viewBox="0 0 32 32"/);
  const mascots=new Set([mainIcon.match(/data:image\/png;base64,([^"]+)/)?.[1]]);
  for (const name of ['design','quack','resume']) {
    const person=await fetch(`${f.base}/icon-${name}.svg`);
    assert.equal(person.headers.get('content-type'),'image/svg+xml');
    const svg=await person.text();
    assert.match(svg,/<svg[^>]+viewBox="0 0 32 32"/);
    mascots.add(svg.match(/data:image\/png;base64,([^"]+)/)?.[1]);
  }
  assert.equal(mascots.has(undefined),false);
  assert.equal(mascots.size,4);
});
test('FIFO는 앞 작업부터 실행하고 대기 취소는 미실행 상태로 되돌린다',async t=>{
  const f=await fixture(t,'wait');
  const [first,second,cancelled]=[await f.create(),await f.create(),await f.create()];
  const action=(task,name)=>f.api(`tasks/${task.id}/${name}`,{});
  assert.equal((await action(first,'enqueue')).data.status,'running');
  assert.equal((await action(second,'enqueue')).data.status,'scheduled');
  assert.equal((await action(cancelled,'enqueue')).data.status,'scheduled');
  assert.equal((await action(cancelled,'stop')).data.status,'queued');
  assert.equal((await action(first,'stop')).status,202);
  await f.wait(first.id);
  const list=(await f.api('tasks')).data;
  assert.equal(list.find(task=>task.id===second.id).status,'running');
  assert.equal(list.find(task=>task.id===cancelled.id).runs.length,0);
});
test('별도 Git 워크트리 두 개가 병렬로 돌고 세 번째는 슬롯을 기다린다',async t=>{
  const f=await fixture(t,'wait');
  assert.equal(spawnSync('git',['-C',f.project,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','base'],{windowsHide:true}).status,0);
  const [first,second,third]=[await f.create({isolate:true}),await f.create({isolate:true}),await f.create({isolate:true})];
  const action=(task,name)=>f.api(`tasks/${task.id}/${name}`,{});
  const one=(await action(first,'enqueue')).data;
  const two=(await action(second,'enqueue')).data;
  assert.equal(one.status,'running',one.error);
  assert.equal(two.status,'running',two.error);
  assert.notEqual(one.worktree,two.worktree);
  assert.match(readFileSync(join(one.worktree,'sample.txt'),'utf8'),/^before\r?\n$/);
  assert.equal((await action(third,'enqueue')).data.status,'scheduled');
  assert.equal((await action(first,'stop')).status,202);
  await f.wait(first.id);
  const current=(await f.api('tasks')).data.find(task=>task.id===third.id);
  assert.equal(current.status,'running',current.error);
});
test('JSON이 아닌 미디어 타입과 객체가 아닌 JSON을 API가 거절한다', async t => {
  const f=await fixture(t);
  assert.equal((await f.api('tasks',{}, {'content-type':'application/jsonp'})).status,415);
  for (const input of [null,[],true]) assert.equal((await f.api('tasks',input)).status,400);
});
test('Git 검토는 첫 커밋 전에도 추적 변경을 반환하고 외부 Origin을 거절한다', async t => {
  const f=await fixture(t);
  const task=await f.create();
  writeFileSync(join(f.project,'sample.txt'),'after\n');
  writeFileSync(join(f.project,'untracked.txt'),'UNTRACKED\n');
  const response=await f.api(`tasks/${task.id}/diff`);
  assert.equal(response.status,200);
  assert.match(response.data.patch,/\+before/);
  assert.match(response.data.patch,/\+after/);
  assert.doesNotMatch(response.data.patch,/UNTRACKED/);
  const tracked=await f.api(`tasks/${task.id}/diff?file=sample.txt`);
  assert.match(tracked.data.patch,/\+after/);
  const untracked=await f.api(`tasks/${task.id}/diff?file=untracked.txt`);
  assert.match(untracked.data.patch,/\+UNTRACKED/);
  assert.equal((await f.api(`tasks/${task.id}/diff?file=..%2Fsecret.txt`)).status,400);
  assert.equal((await f.api(`tasks/${task.id}/diff`,undefined,{origin:'https://example.invalid'})).status,403);
});
test('Antigravity 작업은 스트리밍 응답과 검증 결과를 저장한다', async t => {
  const [, args] = antigravityCommand();
  assert.deepEqual(args.slice(0,4),['--input-format','stream-json','--output-format','stream-json']);
  assert.ok(args.includes('--sandbox'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  const f = await fixture(t);
  const task = await f.create({ worker:'antigravity' });
  assert.equal(task.worker,'antigravity');
  assert.equal((await f.api('tasks',{...task,worker:'constructor'})).status,400);
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  const result = await f.wait(task.id);
  assert.equal(result.status,'completed');
  assert.equal(result.report,'Antigravity report');
  assert.match(result.logs,/working/);
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/작은 수정/);
  assert.match((await f.api(`tasks/${task.id}/handoff`)).data.markdown,/Antigravity CLI/);
});
test('Antigravity가 입력 대기로 끝나면 종료 코드가 0이어도 실패로 기록한다', async t => {
  const f = await fixture(t,'agy-fail');
  const task = await f.create({ worker:'antigravity' });
  await f.api(`tasks/${task.id}/run`,{});
  const result = await f.wait(task.id);
  assert.equal(result.runs[0].workerExit,0);
  assert.equal(result.runs[0].workerStatus,'WAITING');
  assert.equal(result.status,'failed');
  assert.equal(result.checkResult,'not_run');
});
test('워커가 쓴 스킬을 실행마다 기록한다', async t => {
  assert.deepEqual(skillsIn("sed -n 1,200p /home/me/.codex/skills/frontend-design/SKILL.md && cat C:\\Users\\me\\.codex\\skills\\pdf\\SKILL.md"),['frontend-design','pdf']);
  assert.deepEqual(skillsIn('cat README.md'),[]);
  const f=await fixture(t,'claude-skill');const task=await f.create({worker:'claude'});
  await f.api(`tasks/${task.id}/run`,{});const done=await f.wait(task.id);
  assert.deepEqual(done.runs[0].skills,['frontend-design','animate'],'Skill 도구와 SKILL.md 읽기를 한 번씩만 센다');
  assert.match(done.logs,/Skill: frontend-design/);
});
test('Claude Code 작업은 표준 입력을 읽고 최종 보고서와 승인 거부를 구분한다', async t => {
  const [, args] = claudeCommand();
  assert.deepEqual(args.slice(-2),['--permission-mode','acceptEdits'],'작업 폴더 안 수정만 자동 승인하고 셸·폴더 밖 접근은 막는다');
  assert.ok(args.includes('stream-json'));
  for (const [mode,status] of [['success','completed'],['claude-denied','failed']]) {
    const f = await fixture(t,mode);
    const task = await f.create({worker:'claude'});
    await f.api(`tasks/${task.id}/run`,{});
    const result = await f.wait(task.id);
    assert.equal(result.status,status);
    assert.match(result.logs,/Claude progress/);
    assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/작은 수정/);
    if (status === 'failed') { assert.equal(result.runs[0].workerStatus,'PERMISSION_DENIED'); assert.match(result.logs,/승인되지 않은 도구 호출이 있습니다: Write/); }
  }
});
test('디자인 작업의 블록별 용도는 브리프에 들어가고, 일반 작업에는 받지 않는다', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-desk-brief-')), copy = join(root, 'brief.json'), script = join(root, 'copy-brief.cjs');
  writeFileSync(script, `require('fs').copyFileSync('brief.json', ${JSON.stringify(copy)})`);
  const f = await fixture(t, 'success', { workerCommand: () => [process.execPath, [script, '--sandbox', 'workspace-write', '-C', root, '-']] }); // 디자인 모드가 Codex의 --sandbox·-C 값을 바꾼다.
  const design = { eyebrow:'작업실', heading:'요청부터 검증까지', description:'', cta:'새 작업', background:'#ffffff', accent:'#000000', layout:'left' };
  const wireframe = '헤드라인: 고객이 얻는 것 하나\n버튼: 바로 할 행동';
  const made = await f.api('tasks', { title:'디자인 제안', request:'블록별 용도에 맞춰 시안을 다시 짜 주세요.', criteria:'제안 제출', design, check:'', wireframe });
  assert.equal(made.status, 201);
  await f.api(`tasks/${made.data.id}/run`, {});
  const ran = await f.wait(made.data.id);
  assert.ok(existsSync(copy), `${ran.status} ${ran.error} ${ran.logs.slice(-400)}`);
  const brief = JSON.parse(readFileSync(copy, 'utf8'));
  assert.equal(brief.wireframe, wireframe);
  assert.match(brief.guidelines, /wireframe[^.]*purpose[^.]*block/i);
  assert.equal((await f.api('tasks', { title:'일반', project:f.project, request:'수정', criteria:'변경', check:'', wireframe })).status, 400);
  assert.equal((await f.api('tasks', { title:'디자인', request:'수정', criteria:'제출', design, check:'', wireframe:'가'.repeat(801) })).status, 400);
});
test('요청에 꽥 이슈 번호가 있으면 원문을 워커 입력에 붙이고, 못 읽으면 건너뛴다', async t => {
  const quack = (await import('node:http')).createServer((req, res) => {
    if (req.url === '/api/items/7') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ title: '렌더러 교체', status: 'todo', body: '목적: 꽥 원문 본문', agent_body: '## 결정과 근거\nmarked 사용' })); }
    else { res.writeHead(404); res.end(); }
  }).listen(0, '127.0.0.1');
  await once(quack, 'listening'); t.after(() => quack.close());
  const f = await fixture(t, 'success', { quackUrl: `http://127.0.0.1:${quack.address().port}` });
  const task = await f.create({ request: 'QK-7 진행하고 QK-8도 참고' });
  await f.api(`tasks/${task.id}/run`, {});
  const done = await f.wait(task.id);
  const prompt = readFileSync(join(f.project, 'received.txt'), 'utf8');
  assert.match(prompt, /\[꽥 QK-7\] 렌더러 교체 \(todo\)\n목적: 꽥 원문 본문\n## 결정과 근거\nmarked 사용/);
  assert.doesNotMatch(prompt, /QK-8\]/);
  assert.match(done.logs, /꽥 QK-7 원문을 입력에 붙였습니다/);
  assert.match(done.logs, /꽥 QK-8을 읽지 못해 건너뜁니다: HTTP 404/);
});
test('일반 작업은 꽥 이슈를 만들고 완료까지 상태를 옮기며, 요청의 기존 이슈는 고치지 않는다', async t => {
  const calls=[];
  const quack=(await import('node:http')).createServer((req,res)=>{
    let text='';req.on('data',d=>text+=d).on('end',()=>{
      calls.push({method:req.method,url:req.url,data:text?JSON.parse(text):null});
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:42}));
    });
  }).listen(0,'127.0.0.1');
  await once(quack,'listening');t.after(()=>quack.close());
  const f=await fixture(t,'success',{quackUrl:`http://127.0.0.1:${quack.address().port}`});
  const task=await f.create({request:'QK-7 참고해서 샘플 수정'});
  await f.api(`tasks/${task.id}/run`,{});await f.wait(task.id);
  let saved;
  for(let i=0;i<100;i++){saved=(await f.api('tasks')).data.find(item=>item.id===task.id);if(saved.quack?.status==='done')break;await delay(20);}
  const post=calls.find(call=>call.method==='POST');
  assert.equal(post.url,'/api/items');assert.equal(post.data.kind,'issue');assert.equal(post.data.status,'todo');
  assert.equal(post.data.project,'project');assert.match(post.data.agentBody,/QK-7/);
  assert.deepEqual(calls.filter(call=>call.method==='PATCH').map(call=>[call.url,call.data.status]).at(-1),['/api/items/42','done']);
  assert.ok(calls.every(call=>!call.url.startsWith('/api/items/7')||call.method==='GET'));
  assert.equal(saved.quack.id,42);assert.match(saved.logs,/꽥 QK-42 이슈를 만들었습니다/);
});
test('레퍼런스 조사를 맡은 Claude 워커만 웹 검색을 허용받는다', async t => {
  const f=await fixture(t,'success',{difficulty:async()=>({kind:'research',tier:'heavy',reason:'조사'})});
  const task=await f.create({worker:'auto',auto:true,check:''});
  let judged;
  for(let i=0;i<500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  assert.equal(judged.worker,'claude');
  assert.deepEqual([judged.auto.tier,judged.model],['light','haiku'],'판단 AI가 heavy라고 해도 가장 낮은 모델로 시작한다');
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<500&&!existsSync(join(f.project,'claude-args.json'));i++) await delay(20);
  const args=JSON.parse(readFileSync(join(f.project,'claude-args.json'),'utf8'));
  assert.deepEqual(args.slice(args.indexOf('--allowedTools'),args.indexOf('--allowedTools')+3),['--allowedTools','WebSearch','WebFetch']);
  assert.ok(!args.includes('--mcp-config'),'조사 작업에는 브라우저 조작을 붙이지 않는다');
  await f.wait(task.id);
});
test('화면 작업을 맡은 Claude 워커만 로컬 주소로 제한한 브라우저를 받는다', async t => {
  const f=await fixture(t,'success',{difficulty:async()=>({kind:'ui',tier:'standard',reason:'화면'})});
  const task=await f.create({worker:'claude',auto:true,check:''});
  let judged;
  for(let i=0;i<500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  assert.equal(judged.worker,'claude');
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<500&&!existsSync(join(f.project,'claude-args.json'));i++) await delay(20);
  const args=JSON.parse(readFileSync(join(f.project,'claude-args.json'),'utf8'));
  const config=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.agent_desk_browser;
  assert.deepEqual(args.slice(args.indexOf('--allowedTools'),args.indexOf('--allowedTools')+2),['--allowedTools','mcp__agent_desk_browser']);
  for (const flag of ['--headless','--isolated','--block-service-workers']) assert.ok(config.args.includes(flag),flag);
  assert.equal(config.args[config.args.indexOf('--allowed-origins')+1],'http://localhost:*;http://127.0.0.1:*;https://localhost:*;https://127.0.0.1:*');
  assert.equal(config.args[config.args.indexOf('--blocked-origins')+1],`http://127.0.0.1:${f.base.split(':').at(-1)};http://localhost:${f.base.split(':').at(-1)}`,'작업실 자신의 화면은 막는다');
  const prompt=readFileSync(join(f.project,'received.txt'),'utf8');
  assert.match(prompt,/agent_desk_browser 도구로 로컬 주소/);
  assert.ok(prompt.includes(`작업실 자신의 화면(포트 ${f.base.split(':').at(-1)})은 일부러 막혀 있습니다`));
  await f.wait(task.id);
});
test('레퍼런스 조사를 맡은 Codex 워커에 --search가 붙는다', async t => {
  const f=await fixture(t,'codex-args',{difficulty:async()=>({kind:'research',tier:'light',reason:'조사'})});
  const task=await f.create({worker:'codex',auto:true,check:''});
  let judged;
  for(let i=0;i<500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<500&&!existsSync(join(f.project,'codex-args.json'));i++) await delay(20);
  const args=JSON.parse(readFileSync(join(f.project,'codex-args.json'),'utf8'));
  const execIdx=args.indexOf('exec');
  assert.ok(execIdx>0,'exec가 args에 있어야 한다');
  assert.ok(args.indexOf('--search')<execIdx,'--search는 exec 앞에 있어야 한다');
  assert.ok(!args.some(a=>a.includes('mcp_servers.agent_desk_browser')),'조사 작업에는 브라우저를 붙이지 않는다');
  await f.wait(task.id);
});
test('화면 작업을 맡은 Codex 워커에 로컬 주소 브라우저 MCP가 붙는다', async t => {
  const f=await fixture(t,'codex-args',{difficulty:async()=>({kind:'ui',tier:'standard',reason:'화면'})});
  const task=await f.create({worker:'codex',auto:true,check:''});
  let judged;
  for(let i=0;i<500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<500&&!existsSync(join(f.project,'codex-args.json'));i++) await delay(20);
  const args=JSON.parse(readFileSync(join(f.project,'codex-args.json'),'utf8'));
  const mcpIdx=args.indexOf('-c');
  assert.ok(mcpIdx>=0,'-c가 args에 있어야 한다');
  assert.match(args[mcpIdx+1],/mcp_servers\.agent_desk_browser/,'MCP browser config가 붙어야 한다');
  for (const flag of ['--headless','--isolated','--block-service-workers']) assert.match(args[mcpIdx+1],new RegExp(flag),flag);
  assert.match(args[mcpIdx+1],/--allowed-origins/,'allowed-origins가 있어야 한다');
  assert.match(args[mcpIdx+1],/default_tools_approval_mode="approve"/,'exec는 승인 정책이 never라 MCP 호출을 자동 승인해야 한다');
  assert.ok(args.includes('mcp_servers.cua_repl={command="none",enabled=false}'),'Codex 앱의 Computer Use는 이 실행에서 끈다');
  const prompt=readFileSync(join(f.project,'received.txt'),'utf8');
  assert.match(prompt,/agent_desk_browser 도구로 로컬 주소/);
  const outDir=JSON.parse(args[mcpIdx+1].match(/"--output-dir",("[^"]+")/)[1]);
  assert.ok(!outDir.startsWith(f.project),'브라우저 기록은 작업 폴더 밖에 남긴다');
  const done=await f.wait(task.id);
  assert.ok(!existsSync(outDir),'실행 뒤 브라우저 임시 폴더를 지운다');
  assert.match(done.logs,/Codex: 도구 사용: agent_desk_browser\.browser_navigate/);
  assert.match(done.logs,/Codex: 도구 호출 실패: agent_desk_browser\.browser_snapshot: MCP tool call requires approval/);
  assert.match(done.logs,/Codex: 웹 검색: playwright mcp/);
});
test('화면 작업을 맡은 Antigravity 워커에 워크트리 브라우저 MCP가 붙고 실행 뒤 정리된다', async t => {
  const f=await fixture(t,'agy-args',{difficulty:async()=>({kind:'ui',tier:'standard',reason:'화면'})});
  assert.equal(spawnSync('git',['-C',f.project,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','base'],{windowsHide:true}).status,0,'첫 커밋 필요');
  const task=await f.create({worker:'antigravity',auto:true,isolate:true,check:''});
  let judged;
  for(let i=0;i<500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  await f.api(`tasks/${task.id}/run`,{});
  const done=await f.wait(task.id);
  assert.ok(done.worktree,'워크트리가 있어야 한다');
  const args=JSON.parse(readFileSync(join(done.worktree,'agy-args.json'),'utf8'));
  const settingsIdx=args.indexOf('--settings');
  assert.ok(settingsIdx>=0,'--settings가 args에 있어야 한다');
  assert.deepEqual(JSON.parse(args[settingsIdx+1]).permissions.allow,['mcp(agent_desk_browser/*)'],'브라우저 MCP만 허용해야 한다');
  assert.ok(!existsSync(join(done.worktree,'.agents','mcp_config.json')),'실행 뒤 MCP 설정 파일이 정리돼야 한다');
  const prompt=readFileSync(join(done.worktree,'received.txt'),'utf8');
  assert.match(prompt,/agent_desk_browser 도구로 로컬 주소/);
  assert.ok(prompt.includes(`작업 폴더: ${done.worktree}`),'별도 사본을 작업 폴더로 알려 준다');
  assert.match(prompt,/원래 프로젝트 경로가 나와도 그 폴더는 읽기만 하고 고치지 마세요/);
  assert.match(done.logs,/tool: search_web/,'Antigravity 도구 단계는 도구 이름을 남긴다');
});
test('등록·실행·검증·보고·영구 저장', async t => {
  const f=await fixture(t); const task=await f.create();
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  const done=await f.wait(task.id);
  assert.equal(done.status,'completed');assert.equal(done.checkResult,'passed');
  assert.match(done.report,/변경 완료/);assert.match(done.context,/샘플 파일/);assert.ok(done.files.some(s=>s.includes('sample.txt')));
  assert.equal(JSON.parse(readFileSync(join(f.dataDir,'tasks.json'),'utf8'))[0].status,'completed');
});
test('검증 실패를 완료와 구분하고 재개 시 기존 맥락을 전달한다', async t => {
  const f=await fixture(t,'bad-diff');const task=await f.create();
  await f.api(`tasks/${task.id}/run`,{});assert.equal((await f.wait(task.id)).status,'failed');
  await f.api(`tasks/${task.id}/resume`,{});const done=await f.wait(task.id);
  assert.equal(done.runs.length,2);assert.equal(done.checkResult,'failed');
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/이전 실행 결과:[\s\S]*변경 완료/);
});
test('끝난 작업에 이어서 지시하면 같은 작업을 재개하며 지시를 넘긴다', async t => {
  const f=await fixture(t);const task=await f.create();
  await f.api(`tasks/${task.id}/run`,{});assert.equal((await f.wait(task.id)).status,'completed');
  assert.equal((await f.api(`tasks/${task.id}/enqueue`,{resume:true})).status,409,'지시 없이 완료 작업은 재개하지 않는다');
  assert.equal((await f.api(`tasks/${task.id}/enqueue`,{followUp:'x'.repeat(12001)})).status,400);
  assert.equal((await f.api(`tasks/${task.id}/enqueue`,{followUp:'  버튼 문구도 바꿔 줘  '})).status,202);
  const done=await f.wait(task.id);
  assert.equal(done.runs.length,2);assert.equal(done.runs[1].followUp,'버튼 문구도 바꿔 줘');assert.equal(done.runs[1].resume,'handoff');
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/추가 지시\(완료 조건보다 우선\): 버튼 문구도 바꿔 줘/);
  assert.match(done.logs,/추가 지시: 버튼 문구도 바꿔 줘/);
  assert.equal(done.followUp,undefined);
});
test('자동 작업은 새 이어 지시의 크기에 맞춰 같은 세션에서 light와 heavy 모델을 쓴다', async t => {
  const judgments=[];
  const f=await fixture(t,'claude-context',{
    limits:{contextTokens:1_000_000},
    difficulty:async ({request,criteria})=>{
      judgments.push([request,criteria]);
      return request.includes('오타') ? {kind:'docs',tier:'light',reason:'오타 하나'} : {kind:'debug',tier:'heavy',reason:'동시성 문제'};
    }
  });
  const request='클로드로 전체 시스템의 동시성 문제를 찾아 줘', criteria='모듈 전체의 설계와 성능 확인';
  const task=await f.create({worker:'auto',auto:true,request,criteria});
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  const initial=await f.wait(task.id);
  assert.equal(initial.status,'completed');
  assert.equal(initial.auto.pick,'model');
  assert.equal(initial.runs[0].model,'opus');
  const args=()=>JSON.parse(readFileSync(join(f.project,'claude-args.json'),'utf8'));
  const follow=async followUp=>{
    assert.equal((await f.api(`tasks/${task.id}/enqueue`,{followUp})).status,202);
    const done=await f.wait(task.id);
    assert.equal(done.status,'completed');
    assert.equal(done.threadId,initial.threadId);
    assert.equal(done.runs.at(-1).resume,'session');
    return done;
  };
  const light='오타 하나만 고쳐', heavy='모든 모듈의 동시성 문제를 재설계해';
  const lighter=await follow(light);
  assert.deepEqual([lighter.worker,lighter.auto.tier,lighter.runs[1].model],['claude','light','haiku']);
  assert.deepEqual(args(),['--resume',initial.threadId,'--model','haiku']);
  const heavier=await follow(heavy);
  assert.deepEqual([heavier.worker,heavier.auto.tier,heavier.runs[2].model],['claude','heavy','opus']);
  assert.deepEqual(args(),['--resume',initial.threadId,'--model','opus','--effort','high']);
  assert.deepEqual(judgments,[[request,criteria],[light,''],[heavy,'']]);
  assert.deepEqual([heavier.request,heavier.criteria],[request,criteria]);
});
test('수동 모델을 고른 작업은 이어 지시로 재판단하지 않는다', async t => {
  let judgments=0;
  const f=await fixture(t,'claude-context',{
    limits:{contextTokens:1_000_000}, difficulty:async ()=>{judgments++;return {kind:'docs',tier:'light',reason:'오타 하나'};}
  });
  const task=await f.create({worker:'claude',model:'opus',effort:'high'});
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  const initial=await f.wait(task.id);
  assert.equal(initial.status,'completed');
  assert.equal((await f.api(`tasks/${task.id}/enqueue`,{followUp:'오타 하나만 고쳐'})).status,202);
  const done=await f.wait(task.id);
  assert.equal(done.status,'completed');
  assert.equal(judgments,0);
  assert.deepEqual([done.runs[1].worker,done.runs[1].model,done.runs[1].effort,done.runs[1].resume],['claude','opus','high','session']);
  assert.deepEqual(JSON.parse(readFileSync(join(f.project,'claude-args.json'),'utf8')),['--resume',initial.threadId,'--model','opus','--effort','high']);
});
test('이어 지시가 실패한 뒤 재개하면 같은 지시를 다시 넘긴다', async t => {
  const f=await fixture(t,'bad-diff');const task=await f.create();
  await f.api(`tasks/${task.id}/run`,{});assert.equal((await f.wait(task.id)).status,'failed');
  await f.api(`tasks/${task.id}/enqueue`,{followUp:'공백도 지워 줘'});assert.equal((await f.wait(task.id)).status,'failed');
  await f.api(`tasks/${task.id}/resume`,{});const done=await f.wait(task.id);
  assert.deepEqual(done.runs.map(r=>r.followUp),[undefined,'공백도 지워 줘','공백도 지워 줘']);
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/추가 지시\(완료 조건보다 우선\): 공백도 지워 줘/);
});
test('자동 워커가 사용량 한도에 닿으면 같은 워커에서 재시도하지 않고 인수인계한다', async t => {
  const f=await fixture(t,'claude-quota',{difficulty:async()=>({kind:'refactor',tier:'light',reason:'fixture'})});
  const task=await f.create({worker:'auto',auto:true});
  assert.equal((await f.api(`tasks/${task.id}/enqueue`,{})).status,202);
  let done;
  for(let i=0;i<600;i++){
    done=(await f.api('tasks')).data.find(item=>item.id===task.id);
    if(done.status==='completed')break;
    await delay(25);
  }
  assert.equal(done.status,'completed');
  assert.deepEqual(done.runs.map(r=>r.worker),['claude','codex']);
  assert.equal(done.runs[0].failureCode,'quota');
  assert.equal(done.runs[1].resume,'handoff');
  assert.match(done.logs,/사용량 한도에 도달해 Claude Code에서 Codex CLI로/);
});
test('추가 지시에서 명시한 워커로 바꾸고 기존 세션 대신 인수인계를 전달한다', async t => {
  const f=await fixture(t,'claude-quota');
  const task=await f.create({worker:'claude',model:'sonnet'});
  await f.api(`tasks/${task.id}/run`,{});
  const blocked=await f.wait(task.id);
  assert.equal(blocked.status,'failed');
  assert.equal(blocked.runs.length,1,'고정 워커는 사용량 한도에서 멈춘다');
  assert.equal(blocked.runs[0].failureCode,'quota');
  assert.equal((await f.api(`tasks/${task.id}/enqueue`,{followUp:'클로드 말고 안티그래비티로 해'})).status,202);
  const done=await f.wait(task.id);
  assert.deepEqual(done.runs.map(r=>r.worker),['claude','antigravity']);
  assert.equal(done.runs[1].resume,'handoff');
  assert.equal(done.runs[1].model,undefined,'Claude 모델은 넘기지 않는다');
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/인수인계:[\s\S]*클로드 말고 안티그래비티로 해/);
  assert.match(done.logs,/Claude Code → Antigravity CLI/);
});
test('워커 실패 및 검증 생략', async t => {
  const f=await fixture(t,'fail');const task=await f.create();await f.api(`tasks/${task.id}/run`,{});
  assert.equal((await f.wait(task.id)).runs[0].workerExit,7);
  const other=await fixture(t);const unchecked=await other.create({check:''});await other.api(`tasks/${unchecked.id}/run`,{});
  assert.equal((await other.wait(unchecked.id)).status,'review');
});
test('보고서 없는 정상 종료를 완료로 처리하지 않는다', async t => {
  const f=await fixture(t,'empty');const task=await f.create();await f.api(`tasks/${task.id}/run`,{});
  assert.equal((await f.wait(task.id)).status,'failed');
});
test('동시 실행 거부 및 프로세스 중단', async t => {
  const f=await fixture(t,'wait');const first=await f.create();const second=await f.create();
  await f.api(`tasks/${first.id}/run`,{});
  assert.equal((await f.api(`tasks/${second.id}/run`,{})).status,409);
  assert.equal((await f.api('diagnostics',{})).status,409);
  assert.equal((await f.api(`tasks/${first.id}/stop`,{})).status,202);
  const stopped=await f.wait(first.id);assert.equal(stopped.status,'stopped');assert.ok(stopped.context);
});
test('원본 폴더 실행은 AI 변경만 되돌리고, 그 뒤 같은 곳이 바뀌었으면 거절한다', async t => {
  const f=await fixture(t,'first-run');
  writeFileSync(join(f.project,'mine.txt'),'내 변경\n'); // 실행 전부터 있던 사용자 변경은 남아야 한다.
  const staged=()=>spawnSync('git',['-C',f.project,'ls-files','-s'],{encoding:'utf8',windowsHide:true}).stdout,index=staged();
  const task=await f.create({check:''});
  await f.api(`tasks/${task.id}/run`,{});const done=await f.wait(task.id);
  const run=done.runs.at(-1);assert.ok(run.before&&run.after);assert.equal(run.changed,true);
  assert.equal(readFileSync(join(f.project,'sample.txt'),'utf8'),'after\n');
  writeFileSync(join(f.project,'sample.txt'),'사용자가 또 고침\n');
  assert.equal((await f.api(`tasks/${task.id}/revert`,{})).status,409);
  assert.ok(existsSync(join(f.project,'FIRST_RUN.md')),'거절하면 아무것도 바꾸지 않는다');
  writeFileSync(join(f.project,'sample.txt'),'after\n');
  const reverted=await f.api(`tasks/${task.id}/revert`,{});
  assert.equal(reverted.status,200);assert.ok(reverted.data.runs.at(-1).reverted);
  assert.equal(readFileSync(join(f.project,'sample.txt'),'utf8'),'before\n');
  assert.ok(!existsSync(join(f.project,'FIRST_RUN.md')));
  assert.ok(!existsSync(join(f.project,'received.txt')));
  assert.equal(readFileSync(join(f.project,'mine.txt'),'utf8'),'내 변경\n');
  assert.equal(staged(),index,'사용자 스테이징은 그대로');
  assert.equal((await f.api(`tasks/${task.id}/revert`,{})).status,409);
});
test('보관 기간이 지난 작업은 첨부·스냅샷까지 지우고 자동 배정 결과만 남긴다', async t => {
  const f=await fixture(t);
  const txt='data:text/plain;base64,'+Buffer.from('메모').toString('base64');
  const [old,recent]=[await f.create({check:'',attachments:[{name:'a.txt',data:txt}]}),await f.create({check:''})];
  await f.api(`tasks/${old.id}/run`,{});await f.wait(old.id);
  for(const task of [old,recent])assert.equal((await f.api(`tasks/${task.id}`,{archived:true},{},'PATCH')).status,200);
  const refs=()=>spawnSync('git',['-C',f.project,'for-each-ref','refs/agent-desk/'],{encoding:'utf8',windowsHide:true}).stdout;
  assert.match(refs(),new RegExp(old.id));
  const path=join(f.dataDir,'tasks.json'),saved=JSON.parse(readFileSync(path,'utf8')),row=saved.find(task=>task.id===old.id);
  row.archivedAt=new Date(Date.now()-31*86_400_000).toISOString();Object.assign(row.runs[0],{kind:'docs',outcome:'pass'});
  const file=row.attachments[0].path;assert.ok(existsSync(file));
  writeFileSync(path,JSON.stringify(saved));
  const restarted=createDesk({dataDir:f.dataDir,quackUrl:''});restarted.listen(0,'127.0.0.1');await once(restarted,'listening');restarted.close();
  const left=JSON.parse(readFileSync(path,'utf8'));
  assert.deepEqual(left.map(task=>task.id),[recent.id]);
  assert.ok(!existsSync(file));assert.doesNotMatch(refs(),new RegExp(old.id));
  const learned=JSON.parse(readFileSync(join(f.dataDir,'learned.json'),'utf8'));
  assert.deepEqual(learned,[{id:old.id,project:old.project,runs:[{kind:'docs',worker:'codex',outcome:'pass'}]}]);
});
test('단계를 확인하는 사이 파이프라인을 멈추면 다음 단계를 열지 않는다', async t => {
  let release, entered;
  const held=new Promise(done=>{release=done;}), reached=new Promise(done=>{entered=done;});
  const pipelines={hold:{name:'멈춤',summary:'확인 → 작업',base:'http://127.0.0.1',stages:[
    {id:'gate',name:'확인',verify:async()=>{entered();await held;return '';}},
    {id:'work',name:'작업',after:['gate'],request:()=>'작업',measure:()=>0,check:()=>''},
  ]}};
  const f=await fixture(t,'success',{pipelines,difficulty:async()=>({kind:'docs',tier:'light',reason:'테스트'})});
  const starting=f.api('pipelines',{template:'hold',project:f.project});
  await reached;
  const {id}=(await f.api('tasks')).data.find(task=>task.pipeline);
  assert.equal((await f.api(`tasks/${id}/stop`,{})).status,202);
  release(); await starting;
  const after=(await f.api('tasks')).data;
  assert.equal(after.find(task=>task.id===id).status,'stopped');
  assert.equal(after.filter(task=>task.parent===id).length,0,'멈춘 뒤에는 단계 작업을 만들지 않는다');
});

test('파이프라인은 단계 결과를 재서 통과해야 다음 단계를 열고, 병렬 단계는 같은 폴더에서 함께 돌린 뒤 모아서 확인한다', async t => {
  let n=0,grow=true;
  const app=(await import('node:http')).createServer((req,res)=>{if(grow)n++;res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({n}))}).listen(0,'127.0.0.1');
  await once(app,'listening');t.after(()=>app.close());
  const measure=async api=>(await api('/n')).n,check=(before,after)=>after>before?'':'늘지 않았습니다.';
  const pipelines={demo:{name:'데모',summary:'A → B 두 갈래 → 확인',base:`http://127.0.0.1:${app.address().port}`,stages:[
    {id:'a',name:'수집',request:()=>'A 하세요',measure,check},
    {id:'b',name:'작성',after:['a'],parallel:true,each:async()=>[{key:'x',label:'X'},{key:'y',label:'Y'}],request:item=>`B ${item.key}`,measure,check},
    {id:'c',name:'확인',after:['b'],verify:async(api,ctx)=>ctx.items.b.map(item=>item.key).join()==='x,y'?'':'대상이 다릅니다.'},
  ]}};
  const f=await fixture(t,'success',{pipelines,difficulty:async()=>({kind:'docs',tier:'light',reason:'테스트'})});
  assert.equal((await f.api('pipelines')).data[0].stages[1].parallel,true);
  assert.equal((await f.api('pipelines',{template:'없음',project:f.project})).status,400);
  const created=await f.api('pipelines',{template:'demo',project:f.project});
  assert.equal(created.status,201);
  let parent;
  for(let i=0;i<300;i++){parent=(await f.api('tasks')).data.find(task=>task.id===created.data.id);if(parent.status!=='running')break;await delay(20);}
  assert.equal(parent.status,'completed',parent.error);
  assert.deepEqual(parent.pipeline.stages.map(stage=>[stage.id,stage.status]),[['a','passed'],['b-1','passed'],['b-2','passed'],['c','passed']]);
  const children=(await f.api('tasks')).data.filter(task=>task.parent===parent.id);
  assert.equal(children.length,3);
  const [x,y]=['b-1','b-2'].map(id=>children.find(task=>task.id===parent.pipeline.stages.find(stage=>stage.id===id).taskId));
  assert.equal(x.group,y.group);assert.ok(x.runs[0].startedAt<=y.runs[0].finishedAt&&y.runs[0].startedAt<=x.runs[0].finishedAt,'두 갈래가 겹쳐 돌았다');
  assert.equal(x.runs[0].before,undefined,'동시에 도는 단계는 되돌리기 스냅샷을 남기지 않는다');
  const a=children.find(task=>task.title==='수집');assert.ok(Date.parse(a.runs[0].finishedAt)<=Date.parse(x.runs[0].startedAt),'앞 단계가 끝난 뒤 다음 단계를 연다');
  grow=false;
  const failing=(await f.api('pipelines',{template:'demo',project:f.project})).data;
  for(let i=0;i<300;i++){parent=(await f.api('tasks')).data.find(task=>task.id===failing.id);if(parent.status!=='running')break;await delay(20);}
  assert.equal(parent.status,'failed');assert.match(parent.error,/수집: 늘지 않았습니다/);
  assert.deepEqual(parent.pipeline.stages.map(stage=>stage.id),['a'],'실패하면 다음 단계를 열지 않는다');
  assert.equal((await f.api(`tasks/${parent.id}/run`,{})).status,409);
});
test('사람 확인 단계는 확인 완료를 누를 때까지 기다리고, 확인된 결과와 시작 입력을 다음 단계에 넘긴다', async t => {
  const pipelines={tool:{name:'도구',summary:'초안 → 확인',brief:true,stages:[
    {id:'a',name:'초안',approve:true,request:(item,ctx)=>`쓰기: ${ctx.brief}`,measure:()=>0,check:()=>''},
    {id:'b',name:'모으기',after:['a'],verify:async(api,ctx)=>ctx.brief==='계산기'&&ctx.results.a.length===1&&ctx.results.a[0]?'':'확인된 결과가 넘어오지 않았습니다.'},
  ]}};
  const f=await fixture(t,'success',{pipelines,difficulty:async()=>({kind:'docs',tier:'light',reason:'테스트'})});
  assert.equal((await f.api('pipelines',{template:'tool',project:f.project})).status,400);
  const {data:{id}}=await f.api('pipelines',{template:'tool',project:f.project,brief:'계산기'});
  const find=async()=>(await f.api('tasks')).data.find(task=>task.id===id);
  let parent,child;
  for(let i=0;i<300;i++){parent=await find();child=(await f.api('tasks')).data.find(task=>task.parent===id);if(child&&['review','completed'].includes(child.status)&&parent.pipeline.stages[0].note)break;await delay(20);}
  assert.equal(child.request,'쓰기: 계산기');
  await delay(100);parent=await find();
  assert.equal(parent.status,'running','확인 전에는 다음 단계로 넘어가지 않는다');assert.match(parent.pipeline.stages[0].note,/확인 완료/);
  const restarted=createDesk({dataDir:f.dataDir,quackUrl:'',pipelines});restarted.listen(0,'127.0.0.1');await once(restarted,'listening');
  const again=await (await fetch(`http://127.0.0.1:${restarted.address().port}/api/tasks`)).json();restarted.close();
  assert.equal(again.find(task=>task.id===id).status,'running','다시 켜도 확인을 기다리는 파이프라인은 끊기지 않는다');
  assert.equal((await f.api(`tasks/${child.id}`,{archived:true},{},'PATCH')).status,200);
  for(let i=0;i<300;i++){parent=await find();if(parent.status!=='running')break;await delay(20);}
  assert.equal(parent.status,'completed',parent.error);
  assert.deepEqual(parent.pipeline.stages.map(stage=>[stage.id,stage.status]),[['a','passed'],['b','passed']]);
});
test('계획 AI의 계획은 동시에 도는 단계끼리 파일이 겹치거나 폴더 밖을 가리키면 받지 않는다', () => {
  const plan=steps=>parsePlan('계획 설명\n```json\n'+JSON.stringify({steps})+'\n```');
  const step=(id,files,after=[])=>({id,name:id,request:`${id} 하기`,files,after});
  assert.match(plan([step('a',['src']),step('b',['src/api.js'])]).error,/동시에 실행되는데 같은 파일\(src\)/);
  assert.match(plan([step('a',['.']),step('b',[])]).error ?? '',/^$/,'읽기만 하는 단계와는 겹치지 않는다');
  assert.match(plan([step('a',['./README.md']),step('b',['README.md'])]).error,/README\.md/);
  assert.ok(plan([step('a',['src']),step('b',['src/api.js'],['a'])]).steps,'순서가 정해지면 같은 파일을 고쳐도 된다');
  assert.match(plan([step('a',['../secret'])]).error,/폴더 밖/);
  assert.match(plan([step('a',[],['b']),step('b',[])]).error,/앞에 나온 단계가 아닙니다/);
  assert.match(plan(Array.from({length:6},(_,i)=>step(`s${i}`,[]))).error,/1~5개/);
  assert.match(parsePlan('JSON 없음').error,/JSON 블록이 없습니다/);
  const ok=plan([step('a',['a.txt']),step('b',['b.txt']),step('c',[],['a','b'])]);
  assert.deepEqual([ok.concurrent('a'),ok.concurrent('b'),ok.concurrent('c')],[true,true,false]);
});
test('AI 팀은 계획을 사람이 확인한 뒤에 단계를 열고, 파일이 안 겹치는 단계는 함께 돌리고, 앞 단계 보고를 넘겨 취합한다', async t => {
  const steps=[{id:'edit',name:'샘플 고치기',request:'sample.txt를 고치세요',files:['sample.txt']},{id:'read',name:'둘러보기',request:'폴더를 읽고 보고하세요',files:[]},{id:'sum',name:'정리',request:'앞 결과를 정리하세요',files:[],after:['edit','read']}];
  const planReport='두 갈래로 나눕니다.\n```json\n'+JSON.stringify({steps})+'\n```';
  const team=pipelineTemplates.agentic;
  // 가짜 워커는 계획 JSON을 쓰지 못하므로, 계획 단계 보고서만 정해진 계획으로 바꿔 끼운다.
  const pipelines={agentic:{...team,stages:[{...team.stages[0],worker:undefined,measure:()=>steps.length}],more:p=>team.more({stages:p.stages.map(s=>s.stage==='plan'&&s.result?{...s,result:planReport}:s)}).map(d=>({...d,worker:'codex'}))}}; // 가짜 Codex만 sample.txt를 실제로 고친다.
  const f=await fixture(t,'success',{pipelines,difficulty:async()=>({kind:'docs',tier:'light',reason:'테스트'})});
  const {data:{id}}=await f.api('pipelines',{template:'agentic',project:f.project,brief:'샘플 정리'});
  const all=async()=>(await f.api('tasks')).data,find=async()=>(await all()).find(task=>task.id===id);
  let parent,planTask;
  for(let i=0;i<300;i++){parent=await find();planTask=(await all()).find(task=>task.parent===id);if(planTask&&['review','completed'].includes(planTask.status)&&/확인 완료/.test(parent.pipeline.stages[0].note||''))break;await delay(20);}
  assert.match(planTask.request,/샘플 정리/);assert.match(planTask.request,/files가 겹치면 안 됩니다/);
  assert.match(parent.pipeline.stages[0].note,/계획 3단계/);
  assert.equal(parent.pipeline.stages.length,1,'확인 전에는 단계를 열지 않는다');
  assert.equal((await f.api(`tasks/${planTask.id}`,{archived:true},{},'PATCH')).status,200);
  for(let i=0;i<500;i++){parent=await find();if(parent.status!=='running')break;await delay(20);}
  assert.equal(parent.status,'completed',parent.error);
  assert.deepEqual(parent.pipeline.stages.map(s=>[s.id,s.status]),[['plan','passed'],['step-edit','passed'],['step-read','passed'],['step-sum','passed'],['synth','passed']]);
  assert.deepEqual(parent.pipeline.outline.filter(s=>s.parallel).map(s=>s.id),['step-edit','step-read']);
  const kids=(await all()).filter(task=>task.parent===id),byName=name=>kids.find(task=>task.title===name);
  assert.equal(byName('샘플 고치기').group,byName('둘러보기').group,'겹치지 않는 단계는 같은 그룹으로 함께 돈다');
  assert.match(byName('정리').request,/앞 단계 보고[\s\S]*샘플 고치기[\s\S]*변경 완료/);
  assert.match(byName('취합·점검').request,/둘러보기/);
});
test('AI 팀은 취합이 끝나도 프로젝트 테스트가 깨지면 완료로 보지 않고, 이어 갈 때 테스트 출력을 넘긴다', async t => {
  const plan='계획\n```json\n'+JSON.stringify({steps:[{id:'read',name:'둘러보기',request:'읽고 보고하세요',files:[]}]})+'\n```';
  const synth=pipelineTemplates.agentic.more({stages:[{stage:'plan',status:'passed',result:plan}]}).at(-1);
  const pipelines={team:{name:'팀',summary:'취합만',stages:[{...synth,after:[],worker:'codex'}]}};
  const f=await fixture(t,'success',{pipelines,difficulty:async()=>({kind:'docs',tier:'light',reason:'테스트'})});
  const run=async()=>(await f.api('pipelines',{template:'team',project:f.project})).data.id;
  const settled=async id=>{for(let i=0;i<500;i++){const p=(await f.api('tasks')).data.find(task=>task.id===id);if(p.status!=='running')return p;await delay(20);}throw Error('끝나지 않음');};
  let parent=await settled(await run());
  assert.equal(parent.status,'completed',parent.error);
  assert.match(parent.pipeline.stages[0].note,/테스트는 확인하지 않음/,'저장된 테스트가 없으면 확인하지 않았다고 알린다');

  assert.equal((await f.api('verification',{project:f.project,check:'node',health:''},{},'PUT')).status,200);
  parent=await settled(await run());
  assert.equal(parent.status,'completed',parent.error);
  assert.match(parent.pipeline.stages[0].note,/실행된 테스트가 없어 테스트는 확인하지 않음/,'테스트가 0개면 통과했다고 하지 않는다');

  const file=join(f.project,'sum.test.mjs');
  writeFileSync(file,"import test from 'node:test';import assert from 'node:assert';test('합계',()=>{console.log('긴 로그 '.repeat(40_000));assert.equal(1+1,3,'합계가 어긋남');});");
  const id=await run();parent=await settled(id);
  assert.equal(parent.status,'failed');assert.match(parent.error,/취합·점검: 검증이 실패/);

  writeFileSync(file,"import test from 'node:test';import assert from 'node:assert';test('합계',()=>assert.equal(1+1,2));");
  assert.equal((await f.api(`tasks/${id}/enqueue`,{resume:true})).status<300,true);
  parent=await settled(id);
  assert.equal(parent.status,'completed',parent.error);assert.match(parent.pipeline.stages[0].note,/프로젝트 테스트 통과/);
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/검증 출력\(끝부분\)[\s\S]*합계가 어긋남/);
});
test('새 도구 찍어내기는 확인된 시안으로 뼈대를 찍고, AI 없이 로컬 전용과 테스트를 확인한다', async () => {
  const [spec,,stamp,,final]=pipelineTemplates['new-tool'].stages;
  const project=mkdtempSync(join(tmpdir(),'agent-desk-tool-')),id='abcdef12-0000-4000-8000-000000000000',dir=join(project,'tool-abcdef12');
  const look={eyebrow:'도구',heading:'<계산기>',description:'두 수를 더합니다.',cta:'계산',background:'#0f172a',accent:'#38bdf8',layout:'center'};
  const ctx={project,id,brief:'계산기',items:{},results:{design:[JSON.stringify(look)]}};
  assert.equal(spec.measure(null,null,ctx),0);
  mkdirSync(dir);writeFileSync(join(dir,'SPEC.md'),'## 대상\n## 핵심 행동\n## 화면\n## 완료 조건\n');
  assert.equal(spec.measure(null,null,ctx),4);
  assert.equal(await stamp.verify(null,{...ctx,results:{design:[]}}),'확인된 시안이 없습니다.');
  assert.equal(await stamp.verify(null,ctx),'');
  const page=readFileSync(join(dir,'index.html'),'utf8');
  assert.match(page,/<title>&#60;계산기&#62;<\/title>/);assert.match(page,/color:#ffffff/);assert.match(page,/color:#000000/);
  assert.equal(readFileSync(join(dir,'SPEC.md'),'utf8').length>0,true);
  writeFileSync(join(dir,'index.html'),`${page}<!-- 사용자 변경 -->`);assert.match(await stamp.verify(null,ctx),/덮어쓰지 않습니다: index\.html/);writeFileSync(join(dir,'index.html'),page);
  assert.equal(await final.verify(null,ctx),'');
  writeFileSync(join(dir,'server.mjs'),readFileSync(join(dir,'server.mjs'),'utf8').replace("'127.0.0.1', ()","'0.0.0.0', ()"));
  assert.match(await final.verify(null,ctx),/127\.0\.0\.1/);
});
test('끝난 작업 보고서를 qmd로 색인하고, 새 작업에는 제목이 비슷한 지난 보고서 경로를 붙인다', async t => {
  assert.deepEqual(searchTerms('면접 팩을 병렬로 작성, 팩'),['면접','팩을','병렬','작성']);
  const calls=[];let firstId='';
  const qmd=async args=>{calls.push(args);if(args[0]==='collection')return '';if(args[0]==='search')return firstId&&args[1]==='로그인'?JSON.stringify([{file:`qmd://agent-desk-reports/${firstId}.md`,score:0.8}]):'[]';return '';};
  const f=await fixture(t,'success',{qmd});
  await delay(20);
  assert.deepEqual(calls[0],['collection','list']);
  assert.deepEqual(calls[1],['collection','add',join(f.dataDir,'reports'),'--name','agent-desk-reports','--mask','*.md']);
  const first=await f.create({title:'로그인 화면 수정'});await f.api(`tasks/${first.id}/run`,{});await f.wait(first.id);firstId=first.id;
  const saved=readFileSync(join(f.dataDir,'reports',`${first.id}.md`),'utf8');
  assert.match(saved,/^# 로그인 화면 수정/);assert.match(saved,/## 보고서/);
  const second=await f.create({title:'로그인 오류 고치기'});await f.api(`tasks/${second.id}/run`,{});await f.wait(second.id);
  const prompt=readFileSync(join(f.project,'received.txt'),'utf8');
  assert.match(prompt,/비슷한 지난 작업 보고서/);assert.ok(prompt.includes(join(f.dataDir,'reports',`${first.id}.md`)));
  assert.ok(calls.some(args=>args[0]==='search'&&args[1]==='로그인'&&args.includes('agent-desk-reports')));
});
test('설치된 스킬은 CLI별 폴더와 Claude 플러그인에서 이름·설명만 읽는다', () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-desk-skills-'));
  const skill = (dir, body) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'SKILL.md'), body); };
  skill(join(home, '.claude', 'skills', 'frontend-design'), '---\nname: frontend-design\ndescription: "화면 디자인 지침"\n---\n본문은 보내지 않는다');
  skill(join(home, '.codex', 'skills', '.system', 'imagegen'), '---\nname: imagegen\ndescription: 이미지 생성\n---\n');
  skill(join(home, '.codex', 'skills', 'no-front'), '앞머리 없음');
  const plugin = join(home, 'plugin-cache', 'superpowers');
  skill(join(plugin, 'skills', 'test-driven-development'), '---\nname: test-driven-development\ndescription: TDD\n---\n');
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
  writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'superpowers@official': [{ installPath: plugin }] } }));
  const found = installedSkills(home);
  assert.deepEqual(found.map(k => `${k.cli}:${k.name}`).sort(), ['claude:frontend-design', 'claude:superpowers:test-driven-development', 'codex:imagegen', 'codex:no-front']);
  assert.equal(found.find(k => k.name === 'frontend-design').description, '화면 디자인 지침');
  assert.ok(!JSON.stringify(found).includes('본문'));
});

test('워커가 결과를 낸 뒤 끝나지 않고 멈추면 잠시 뒤 정리하고 정상 종료로 본다', async t => {
  const f=await fixture(t,'linger',{settleMs:300});
  const task=await f.create({check:''});
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  let current;
  for(let i=0;i<300;i++){current=(await f.api('tasks')).data.find(item=>item.id===task.id);if(!['running','verifying','scheduled','stopping'].includes(current.status))break;await delay(20);}
  assert.equal(current.status,'review',current.error);
  assert.equal(current.runs[0].workerExit,0);
  assert.match(current.logs,/30초가 지나도 끝나지 않아/);
  assert.match(current.report,/끝냄/);
});
test('워커가 남긴 프로세스가 출력을 붙잡고 있어도 워커가 끝나면 작업을 끝낸다', async t => {
  const f=await fixture(t,'orphan');
  const task=await f.create({check:''});
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  let current;
  for(let i=0;i<250;i++){current=(await f.api('tasks')).data.find(item=>item.id===task.id);if(!['running','verifying','scheduled','stopping'].includes(current.status))break;await delay(20);}
  assert.equal(current.status,'review',`5초 안에 끝나야 한다: ${current.status}`);
  assert.match(current.logs,/출력을 붙잡고 있어/);
});
test('Prometheus 지표는 텍스트 형식으로 작업·실행·실패 반복을 세고, 라벨 값을 이스케이프한다', async t => {
  assert.equal(prometheusText([{name:'x',type:'gauge',help:'설명',samples:[[{a:'"따옴표"\n줄\\'},1]]}]),'# HELP x 설명\n# TYPE x gauge\nx{a="\\"따옴표\\"\\n줄\\\\"} 1\n');
  const f=await fixture(t,'fail');
  const task=await f.create({check:''});
  for(let i=0;i<2;i++){assert.equal((await f.api(`tasks/${task.id}/${i?'resume':'run'}`,{})).status,202);await f.wait(task.id);}
  const response=await fetch(`${f.base}/metrics`);
  assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/text\/plain; version=0\.0\.4/);
  const text=await response.text();
  assert.match(text,/# TYPE agent_desk_runs_total counter/);
  assert.match(text,/agent_desk_runs_total\{worker="codex",kind="",result="error"\} 2/);
  assert.match(text,/agent_desk_tasks\{status="failed"\} 1/);
  assert.match(text,/agent_desk_run_duration_seconds_count\{worker="codex"\} 2/);
  const code=text.match(/agent_desk_run_failures_total\{worker="codex",code="([a-z_]+)"\} 2/)?.[1];
  assert.ok(code,text);
  assert.match(text,new RegExp(`agent_desk_repeated_failures_total\\{code="${code}"\\} 1`),'두 번째 실패는 같은 원인의 반복으로 센다');
  const {request}=await import('node:http');
  const forged=await new Promise(done=>request(`${f.base}/metrics`,{headers:{host:'evil.example'}},res=>{res.resume();done(res.statusCode)}).end());
  assert.equal(forged,403,'다른 호스트 이름으로 온 요청은 받지 않는다');
});
test('실행 중에 쌓아 둔 지시는 끝난 뒤 들어온 순서대로 하나씩 실행하고, 취소한 지시는 빼다', async t => {
  const f=await fixture(t,'success');
  const task=await f.create({check:''});
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  for(const followUp of ['첫째','취소할 지시','둘째'])assert.equal((await f.api(`tasks/${task.id}/enqueue`,{followUp})).status,202);
  let current=(await f.api('tasks')).data.find(item=>item.id===task.id);
  assert.deepEqual(current.queue.map(item=>item.text),['첫째','취소할 지시','둘째']);
  assert.equal((await f.api(`tasks/${task.id}/queue/${current.queue[1].id}`,{},{},'DELETE')).status,200);
  assert.equal((await f.api(`tasks/${task.id}/queue/${current.queue[1].id}`,{},{},'DELETE')).status,404);
  for(let i=0;i<300;i++){current=(await f.api('tasks')).data.find(item=>item.id===task.id);if(current.runs.length===3&&!['running','verifying','scheduled','stopping'].includes(current.status))break;await delay(20);}
  assert.deepEqual(current.runs.map(run=>run.followUp||''),['','첫째','둘째']);
  assert.equal(current.queue,undefined);
  assert.equal(current.status,'review');
});
test('다른 폴더의 작업은 동시에 실행한다', async t => {
  const f=await fixture(t,'wait');const other=join(f.root,'other');mkdirSync(other);
  assert.equal(spawnSync('git',['init',other],{windowsHide:true}).status,0);
  const first=await f.create();const second=await f.create({project:other});
  assert.equal((await f.api(`tasks/${first.id}/run`,{})).status,202);
  assert.equal((await f.api(`tasks/${second.id}/run`,{})).status,202);
  assert.equal((await f.api('system')).data.running,2);
});
test('판단을 기다리다 끊긴 대기 작업이 있어도 서버가 뜬다', async t => {
  const f=await fixture(t);const task=await f.create();
  const path=join(f.dataDir,'tasks.json');const saved=JSON.parse(readFileSync(path,'utf8'));saved[0].status='scheduled';delete saved[0].dispatch;writeFileSync(path,JSON.stringify(saved));
  const restarted=createDesk({dataDir:f.dataDir});restarted.listen(0,'127.0.0.1');await once(restarted,'listening');await new Promise(r=>setImmediate(r));
  assert.equal(restarted.listening,true);
  const restored=JSON.parse(readFileSync(path,'utf8'))[0];assert.equal(restored.id,task.id);assert.equal(restored.status,'interrupted');restarted.close();
});
test('서버 재시작은 실행 중 작업을 확인 필요로 보존한다', async t => {
  const f=await fixture(t);const task=await f.create();
  const path=join(f.dataDir,'tasks.json');const saved=JSON.parse(readFileSync(path,'utf8'));saved[0].status='running';saved[0].logs='마지막 진행';writeFileSync(path,JSON.stringify(saved));
  const restarted=createDesk({dataDir:f.dataDir});restarted.listen(0,'127.0.0.1');await once(restarted,'listening');
  const restored=JSON.parse(readFileSync(path,'utf8'))[0];assert.equal(restored.id,task.id);assert.equal(restored.status,'interrupted');assert.match(restored.logs,/마지막 진행/);restarted.close();
});
test('잘못된 경로·검증·Origin·JSON을 거부한다', async t => {
  const f=await fixture(t);
  const data={title:'작업',project:f.project,request:'수정',criteria:'확인'};
  assert.equal((await f.api('tasks',{...data,project:'relative'})).status,400);
  assert.equal((await f.api('tasks',{...data,check:'arbitrary-command'})).status,400);
  assert.equal((await f.api('tasks',data,{Origin:'https://other.example'})).status,403);
  assert.equal((await f.api('diagnostics',{}, {Origin:'https://other.example'})).status,403);
  assert.equal((await f.api('tasks',{...data,request:' '})).status,400);
  const untitled=await f.api('tasks',{...data,title:'',criteria:'',request:'첫 줄이 이름\n둘째 줄'});
  assert.equal(untitled.status,201);assert.equal(untitled.data.title,'첫 줄이 이름');assert.match(untitled.data.criteria,/기존 기능이 그대로 동작/);
});

test('실행 준비 정보는 현재 앱과 기본 프로젝트를 식별한다', async t => {
  const f=await fixture(t);const result=await f.api('health');
  assert.equal(result.data.service,'agent-desk');assert.equal(result.data.busy,false);
  if(result.data.defaultProject!==null)assert.equal(result.data.defaultProject,realpathSync(new URL('..',import.meta.url)));
});

test('포트 충돌로 시작 실패한 서버가 작업 상태를 덮어쓰지 않는다', async t => {
  const f=await fixture(t);await f.create();
  const path=join(f.dataDir,'tasks.json');const rows=JSON.parse(readFileSync(path,'utf8'));rows[0].status='running';
  writeFileSync(path,JSON.stringify(rows));const before=readFileSync(path,'utf8');
  const blocker=createDesk({dataDir:join(f.root,'other-data')});blocker.listen(0,'127.0.0.1');await once(blocker,'listening');
  const second=createDesk({dataDir:f.dataDir});second.listen(blocker.address().port,'127.0.0.1');
  const [error]=await once(second,'error');assert.equal(error.code,'EADDRINUSE');
  assert.equal(readFileSync(path,'utf8'),before);await new Promise(resolve=>blocker.close(resolve));
});

test('노션 링크를 보존하고 워커와 인수인계에 전달한다', async t => {
  const f=await fixture(t);const notionUrl='https://app.notion.com/p/42a827b3276181c3930fc9e673e3924f';
  const task=await f.create({notionUrl,check:''});
  assert.equal((await f.api(`tasks/${task.id}/handoff`)).data.markdown.includes(notionUrl),true);
  await f.api(`tasks/${task.id}/run`,{});const done=await f.wait(task.id);
  assert.equal(done.status,'review');assert.equal(done.notionUrl,notionUrl);
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/노션 원문 링크\(본문 자동 조회 없음\): https:\/\/app.notion.com/);
  const report=(await f.api(`tasks/${task.id}/handoff`)).data.markdown;
  assert.match(report,/검증 결과: not_run/);assert.match(report,/검증 생략/);assert.match(report,/노션 자동 동기화 없음/);assert.match(report,/#1: 시작/);
  assert.equal((await f.api('tasks/00000000-0000-0000-0000-000000000000/handoff')).status,404);
});

test('노션 링크는 안전한 HTTPS 원문만 받는다', async t => {
  const f=await fixture(t);const data={title:'작업',project:f.project,request:'수정',criteria:'확인'};
  for (const notionUrl of ['javascript:alert(1)','http://notion.so/page','https://app.notion.com.evil.example/page','https://user:pass@notion.so/page',12,null]) {
    assert.equal((await f.api('tasks',{...data,notionUrl})).status,400);
  }
  assert.equal((await f.api('tasks',{...data,notionUrl:'https://my-work.notion.site/page'})).status,201);
});

test('기존 작업도 내보내고 보고서의 코드 펜스가 문서 구조를 끊지 않는다', () => {
  const result=handoff({id:'old',updatedAt:'now',status:'interrupted',checkResult:'not_run',check:'diff',title:'작업',request:'요청',criteria:'확인',project:'project',report:'```\n# fake heading\n```',runs:[],files:[],logs:'RAW_LOG_SHOULD_NOT_EXPORT'});
  assert.match(result,/````text\n```\n# fake heading\n```\n````/);
  assert.match(result,/기능 검증 아님/);assert.match(result,/노션 링크 없음/);
  assert.ok(!result.includes('RAW_LOG_SHOULD_NOT_EXPORT'));
});

test('첫 작업 예시는 실제 문서가 있어야 검증을 통과한다', async t => {
  const good=await fixture(t,'first-run');const task=await good.create({check:'first_run'});
  await good.api(`tasks/${task.id}/run`,{});assert.equal((await good.wait(task.id)).status,'completed');
  assert.match((await good.api(`tasks/${task.id}/handoff`)).data.markdown,/FIRST_RUN.md 제목·설명 확인/);
  const missing=await fixture(t);const other=await missing.create({check:'first_run'});
  await missing.api(`tasks/${other.id}/run`,{});const failed=await missing.wait(other.id);
  assert.equal(failed.status,'failed');assert.equal(failed.checkResult,'failed');
});

test('대기 중인 작업은 워커·모델·추론 강도를 바꾸고 워커가 바뀌면 이전 세션을 끊는다',async t=>{
  const f=await fixture(t);
  const task=await f.create({fast:true});
  const patch=data=>f.api(`tasks/${task.id}`,data,{},'PATCH');
  assert.equal((await patch({worker:'claude',model:'opus',effort:'ultra'})).status,400);
  assert.equal((await patch({worker:'claude',model:'',effort:'max'})).status,400);
  assert.equal((await patch({archived:1})).status,400,'보관 값은 참·거짓만 받는다');
  const changed=await patch({worker:'claude',model:'opus',effort:'max'});
  assert.equal(changed.status,200);
  assert.equal(changed.data.worker,'claude');assert.equal(changed.data.model,'opus');assert.equal(changed.data.effort,'max');
  assert.equal(changed.data.fast,undefined,'Fast 모드는 Codex 전용이라 지운다');
  assert.equal(changed.data.threadId,'');
  const reset=await patch({worker:'claude',model:'',effort:''});
  assert.equal(reset.data.model,undefined);assert.equal(reset.data.effort,undefined);
});

test('오래 변경 없는 작업은 지우지 않고 보관하며 보관 해제할 수 있다',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'agent-desk-archive-'));
  const old=new Date(Date.now()-8*86_400_000).toISOString(), recent=new Date().toISOString();
  const record=(id,status,updatedAt)=>({id,title:id,request:'r',criteria:'c',project:dataDir,worker:'codex',check:'',status,createdAt:old,updatedAt,logs:'',report:'보고서',context:'',error:'',files:[],runs:[],checkResult:'not_run'});
  // 보관된 작업의 워크트리는 변경이 없을 때만 지운다.
  const repo=join(dataDir,'repo');mkdirSync(repo);
  const git=(cwd,...args)=>assert.equal(spawnSync('git',['-c','user.name=t','-c','user.email=t@example.com',...args],{cwd,windowsHide:true}).status,0);
  git(dataDir,'init','repo');writeFileSync(join(repo,'a.txt'),'a\n');git(repo,'add','a.txt');git(repo,'commit','-m','a');
  const clean=join(dataDir,'wt-clean'),dirty=join(dataDir,'wt-dirty');
  git(repo,'worktree','add','--detach',clean,'HEAD');git(repo,'worktree','add','--detach',dirty,'HEAD');writeFileSync(join(dirty,'a.txt'),'changed\n');
  const archived=(id,worktree)=>({...record(id,'completed',old),project:repo,archived:true,worktree});
  writeFileSync(join(dataDir,'tasks.json'),JSON.stringify([record('00000000-0000-4000-8000-000000000001','completed',old),record('00000000-0000-4000-8000-000000000002','failed',recent),archived('00000000-0000-4000-8000-000000000003',clean),archived('00000000-0000-4000-8000-000000000004',dirty)]));
  const twoDays=new Date(Date.now()-2*86_400_000).toISOString();
  const tasksFile=join(dataDir,'tasks.json');
  writeFileSync(tasksFile,JSON.stringify([...JSON.parse(readFileSync(tasksFile,'utf8')),record('00000000-0000-4000-8000-000000000005','completed',twoDays),record('00000000-0000-4000-8000-000000000006','review',twoDays)]));
  const server=createDesk({dataDir,archiveDays:7,purgeDays:30});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/api/tasks`;
  const [stale,fresh,cleaned,kept,doneTwoDays,reviewTwoDays]=await (await fetch(base)).json();
  assert.equal(doneTwoDays.archived,true,'확인까지 끝난 완료 작업은 하루 지나면 보관한다');
  assert.equal(reviewTwoDays.archived,undefined,'검토가 남은 작업은 archiveDays까지 둔다');
  assert.equal(cleaned.worktree,undefined);assert.equal(existsSync(clean),false,'변경 없는 워크트리는 지운다');
  assert.equal(kept.worktree,dirty);assert.equal(existsSync(dirty),true,'변경이 남은 워크트리는 둔다');
  assert.equal(stale.archived,true);assert.equal(stale.report,'보고서','보관해도 기록은 남는다');
  assert.equal(fresh.archived,undefined);
  const restored=await (await fetch(`${base}/${stale.id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({archived:false})})).json();
  assert.equal(restored.archived,undefined);
  assert.ok(Date.parse(restored.updatedAt)>Date.parse(old),'보관 해제하면 바로 다시 보관되지 않는다');
  const patch=(id,value)=>fetch(`${base}/${id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  assert.equal((await patch(fresh.id,{archived:'yes'})).status,400);
  const done=await (await patch(fresh.id,{archived:true})).json();
  assert.equal(done.archived,true,'끝난 작업은 확인 완료로 바로 보관한다');assert.equal(done.report,'보고서');
});

test('판단 결과를 검사하고 강점표와 실행 기록으로 워커를, 단계로 모델을 고른다',async()=>{
  assert.deepEqual(parseJudgment('판단: {"kind":"ui","tier":"light","reason":"문구"}'),{tier:'light',reason:'문구',kind:'ui'});
  assert.deepEqual(parseJudgment('{"kind":"poetry","tier":"heavy","reason":"x"}'),{tier:'heavy',reason:'x'},'모르는 유형은 버린다');
  assert.equal(parseJudgment('{"tier":"extreme","reason":"x"}'),null);
  assert.equal(parseJudgment('응답 없음'),null);
  assert.deepEqual(ruleJudgment({request:'README 오타 수정',criteria:'오타만 고친다'}),{kind:'docs',tier:'light',reason:'규칙으로 판단했습니다.'});
  assert.equal(ruleJudgment({request:'간헐적으로 실패하는 원인을 찾는다',criteria:'재현'}).tier,'heavy');
  const settings=normalizeSettings({judge:'gpt',strengths:{ui:['claude','nobody']}});
  assert.equal(settings.judge,'claude');assert.deepEqual(settings.strengths.ui,['claude','antigravity','codex']);
  assert.deepEqual(rankWorkers('fix',settings,[]).map(c=>c.worker),['codex','claude','antigravity']);
  const runs=(worker,...outcomes)=>({runs:outcomes.map(outcome=>({kind:'fix',worker,outcome}))});
  const ranked=rankWorkers('fix',settings,[runs('codex','fail','fail'),runs('claude','pass')]);
  assert.equal(ranked[0].worker,'claude','기록이 강점표 순위를 이긴다');assert.equal(basis(ranked[0]),'이 유형 검증 1/1 통과');
  assert.equal(basis(rankWorkers('ui',settings,[])[0]),'강점표 1순위');
  const ranking=rankWorkers('fix',settings,[]);
  assert.deepEqual(nextAttempt({pick:'model',tier:'light'},undefined,[]),{tier:'standard'});
  assert.equal(nextAttempt({pick:'model',tier:'heavy'},undefined,[]),null);
  assert.equal(nextAttempt({pick:'model',tier:'light'},'missing',[]),null);
  assert.deepEqual(nextAttempt({pick:'worker',tier:'standard',tried:['codex']},'unknown',ranking),{tier:'heavy'});
  assert.equal(nextAttempt({pick:'worker',tier:'standard',tried:['codex'],raised:true},undefined,ranking).worker,'claude');
  assert.equal(nextAttempt({pick:'worker',tier:'light',tried:['codex']},'auth',ranking).worker,'claude','쓸 수 없는 워커는 바로 넘긴다');
  assert.equal(nextAttempt({pick:'worker',tier:'light',tried:['codex']},'permission',ranking).worker,'claude','다른 CLI는 권한 정책이 다르다');
  assert.equal(nextAttempt({pick:'worker',tier:'light',tried:['codex']},'connection',ranking),null);
  assert.equal(nextAttempt({pick:'worker',tier:'light',tried:['codex'],retries:2},undefined,ranking),null);
  assert.deepEqual(pickModel('claude',[], 'heavy'),{model:'opus',effort:'high'});
  const codex=[{name:'GPT',choices:[{model:'gpt',effort:''},{model:'gpt',effort:'low'},{model:'gpt',effort:'high'},{model:'gpt',effort:'xhigh'}]},{name:'Other',choices:[{model:'other',effort:'high'}]}];
  assert.deepEqual(pickModel('codex',codex,'light'),{model:'gpt',effort:'low'});
  assert.deepEqual(pickModel('codex',codex,'heavy'),{model:'gpt',effort:'high'});
  assert.equal(pickModel('codex',[],'heavy'),null);
  const gpt = (model, ...efforts) => ({name:model,choices:efforts.map(effort=>({model,effort}))});
  const fullCodex = [
    gpt('gpt-6.2-astra','high'), gpt('gpt-6.2-sol','medium'), gpt('gpt-6.1-terra','medium'),
    gpt('gpt-6.1-sol','medium'), gpt('gpt-6-astra','','medium','high'), gpt('gpt-6-sol','medium'),
    gpt('gpt-6-luna','low'), gpt('gpt-5.6-luna','low')
  ];
  assert.deepEqual(pickModel('codex',fullCodex,'light'),{model:'gpt-6-luna',effort:'low'});
  assert.deepEqual(pickModel('codex',fullCodex,'standard'),{model:'gpt-6.2-sol',effort:'medium'});
  assert.deepEqual(pickModel('codex',fullCodex,'heavy'),{model:'gpt-6.2-astra',effort:'high'});
  const accountCodex = fullCodex.filter(group=>['gpt-6-astra','gpt-5.6-luna'].includes(group.name));
  assert.deepEqual(pickModel('codex',accountCodex,'light'),{model:'gpt-5.6-luna',effort:'low'});
  assert.deepEqual(pickModel('codex',accountCodex,'standard'),{model:'gpt-6-astra',effort:'medium'});
  assert.deepEqual(pickModel('codex',accountCodex,'heavy'),{model:'gpt-6-astra',effort:'high'});
  assert.deepEqual(pickModel('codex',[gpt('gpt-6-luna','medium')],'light'),{model:'gpt-6-luna',effort:'medium'});
  const agyGroups=parseAntigravityModels([
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)'
  ].join('\n'));
  assert.deepEqual(pickModel('antigravity',agyGroups,'light'),{model:'gemini-4-hydrogen-low',effort:'low'});
  assert.deepEqual(pickModel('antigravity',agyGroups,'standard'),{model:'gemini-4-neon-medium',effort:'medium'});
  assert.deepEqual(pickModel('antigravity',agyGroups,'heavy'),{model:'gemini-4-carbon-high',effort:'high'});
  assert.deepEqual(pickModel('antigravity',[{name:'Nova',choices:[{model:'nova-low',effort:'low'}]}],'heavy'),{model:'nova-low',effort:'low'});
  assert.equal(pickModel('antigravity',[],'light'),null);
  const judge=createJudges({
    agyCommand:()=>[process.execPath,['-e',"const fs=require('node:fs');fs.readFileSync(0,'utf8');console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:JSON.stringify({kind:'fix',tier:'light',reason:process.argv.slice(1).join(' ')})}}))",'--']],
    agyModel:async()=>({model:'gemini-4-hydrogen-low',effort:'low'})
  });
  const judged=await judge.antigravity({request:'오타 수정',criteria:'x'});
  assert.deepEqual(judged,{kind:'fix',tier:'light',reason:'--model gemini-4-hydrogen-low'});
});

test('모델은 같은 프로젝트와 유형·난이도·추론 강도의 첫 테스트 결과로 비교한다', async t => {
  const f = await fixture(t, 'success', { difficulty: async () => ({ kind: 'fix', tier: 'standard', reason: '버그 수정' }) });
  const create = () => f.create({ worker: 'claude', auto: true, check: 'node' });
  const run = async task => {
    assert.equal((await f.api(`tasks/${task.id}/run`, {})).status, 202);
    for (let i = 0; i < 500; i++) {
      const result = (await f.api('tasks')).data.find(item => item.id === task.id);
      if (['completed', 'failed'].includes(result.status)) return result;
      await delay(20);
    }
    throw Error('테스트 작업이 끝나지 않았습니다.');
  };
  assert.equal((await run(await create())).runs[0].modelOutcome, undefined, '테스트 0개는 성과에 반영하지 않는다');
  writeFileSync(join(f.project, 'sample.test.cjs'), 'throw Error("fixture failure");\n');
  for (let i = 0; i < 2; i++) {
    const failed = await run(await create());
    const [first, retry] = failed.runs;
    assert.deepEqual([first.model, first.effort, first.tier, first.check, first.modelOutcome], ['sonnet', 'medium', 'standard', 'node', 'fail']);
    assert.equal(retry.modelOutcome, undefined);
  }
  writeFileSync(join(f.project, 'sample.test.cjs'), 'require("node:test")("pass", () => {});\n');
  const trial = await run(await create());
  assert.equal(trial.model, 'opus');
  assert.equal(trial.effort, 'medium');
  assert.match(trial.auto.modelBasis, /다른 모델 평가/);
  assert.equal(trial.runs[0].modelOutcome, 'pass');
  await run(await create());
  const result = await run(await create());
  assert.equal(result.model, 'opus');
  assert.match(result.auto.modelBasis, /2\/2 통과/);

  const preferred = { model: 'sonnet', effort: 'medium' };
  const groups = [{ name: 'Opus', choices: [{ model: 'opus', effort: 'medium' }] }];
  const records = (await f.api('tasks')).data;
  assert.equal(chooseVerifiedModel({ ...result, project: `${result.project}-other` }, 'standard', preferred, groups, records), null);
  assert.equal(chooseVerifiedModel(result, 'heavy', preferred, groups, records), null);
});

test('자동 작업은 단계를 올리고 다른 워커에게 넘기며 변경 형식 검사로 워커 순위를 올리지 않는다',async t=>{
  const f=await fixture(t,'success',{difficulty:async task=>task.request.includes('판단 실패')?null:{kind:'refactor',tier:'standard',reason:'구조 변경'}});
  const settled=async id=>{for(let i=0;i<500;i++){const task=(await f.api('tasks')).data.find(x=>x.id===id);if(task.auto?.tier)return task;await delay(20)}throw Error('판단이 끝나지 않았습니다.')};
  const base={title:'x',project:f.project,request:'r',criteria:'c'};
  assert.equal((await f.api('tasks',{...base,worker:'auto'})).status,400,'워커만 자동은 안 된다');
  assert.equal((await f.api('tasks',{...base,worker:'auto',auto:true,fast:true})).status,400);
  assert.equal((await f.api('tasks',{...base,worker:'claude',auto:true,model:'opus'})).status,400);
  writeFileSync(join(f.project,'sample.txt'),'after  \n'); // Claude 대역은 파일을 고치지 않으므로 git diff --check가 계속 실패한다.
  const task=await f.create({worker:'auto',auto:true});
  assert.equal(task.auto.tier,'','등록 응답은 판단을 기다리지 않는다');
  const judged=await settled(task.id);
  assert.equal(judged.worker,'claude');assert.equal(judged.model,'sonnet');assert.equal(judged.auto.kind,'refactor');assert.equal(judged.auto.basis,'강점표 1순위');
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  let done;
  for(let i=0;i<1000&&!(done?.runs.length===3&&['completed','failed','review'].includes(done.status));i++){await delay(20);done=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  assert.equal(done.status,'completed','세 번째 실행에서 Codex 대역이 고쳐 검증을 통과한다');
  assert.deepEqual(done.runs.map(r=>[r.worker,r.outcome]),[['claude','fail'],['claude','fail'],['codex','pass']]);
  assert.equal(done.runs[2].resume,'handoff');assert.equal(done.auto.retries,2);
  assert.equal(done.runs[1].resume,'handoff','단계를 올린 재시도도 실패한 세션을 이어 쓰지 않는다');
  const retried=readFileSync(join(f.project,'received.txt'),'utf8');
  assert.match(retried,/앞선 시도가 실패해 새로 맡깁니다/);assert.match(retried,/실패 원인: 검증이 실패했거나/);assert.match(retried,/검증 출력\(끝부분\):[\s\S]*git diff --check/);assert.match(retried,/sample\.txt/);
  assert.doesNotMatch(retried,/이전 실행 결과:|최근 로그:/,'앞선 워커의 보고서와 로그는 넘기지 않는다');
  assert.match(done.auto.note,/Claude Code에서 Codex CLI로/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.project,'claude-args.json'),'utf8')).slice(-4),['--model','opus','--effort','high'],'두 번째 실행은 한 단계 올린 모델로 돌았다');
  const next=await settled((await f.create({worker:'auto',auto:true})).id);
  assert.equal(next.worker,'claude');assert.equal(next.auto.basis,'강점표 1순위');
  const manual=await f.api(`tasks/${next.id}`,{worker:'claude',model:'haiku',effort:''},{},'PATCH');
  assert.equal(manual.data.auto,undefined,'직접 고르면 자동을 끈다');
  const fallback=await settled((await f.create({worker:'auto',auto:true,request:'README 오타 판단 실패',criteria:'오타만 고친다',check:''})).id);
  assert.equal(fallback.auto.kind,'docs');assert.equal(fallback.auto.tier,'light');assert.match(fallback.auto.reason,/규칙으로 판단/);
  assert.equal((await f.api('orchestrator')).data.judge,'claude');
  assert.equal((await f.api('orchestrator',{judge:'gpt'},{},'PATCH')).status,400);
  assert.equal((await f.api('orchestrator',{judge:'antigravity'},{},'PATCH')).data.judge,'antigravity');
  assert.equal(JSON.parse(readFileSync(join(f.dataDir,'orchestrator.json'),'utf8')).judge,'antigravity');
  assert.equal((await f.api('orchestrator')).data.fullAccess,false,'모든 권한 승인은 기본으로 꺼져 있다');
  assert.equal((await f.api('orchestrator',{fullAccess:'yes'},{},'PATCH')).status,400);
  const granted=(await f.api('orchestrator',{fullAccess:true},{},'PATCH')).data;
  assert.equal(granted.fullAccess,true);assert.equal(granted.judge,'antigravity','다른 설정은 그대로 둔다');
});

test('모든 권한 승인은 작업 폴더 안의 명령·네트워크만 열고 폴더 밖 쓰기 제한은 둔다', () => {
  assert.deepEqual(grantAll(['--print','--permission-mode','acceptEdits'],'claude'),['--print','--permission-mode','acceptEdits','--allowedTools','Bash','WebSearch','WebFetch'],'Claude는 acceptEdits(작업 폴더 안 수정)를 유지한다');
  const agy=grantAll(['--sandbox','--disable-slash-commands'],'antigravity');
  assert.ok(agy.includes('--sandbox'),'Antigravity 샌드박스는 유지한다');assert.ok(agy.includes('--dangerously-skip-permissions'));
  assert.deepEqual(grantAll(['exec','--sandbox','workspace-write','-'],'codex'),['exec','--sandbox','workspace-write','-c','sandbox_workspace_write.network_access=true','-']);
  assert.deepEqual(grantAll(['exec','resume','-c','sandbox_mode="workspace-write"','id','-'],'codex').slice(-4),['id','-c','sandbox_workspace_write.network_access=true','-']);
  assert.deepEqual(grantAll(['--print','--permission-mode','acceptEdits'],'claude',true),['--print','--permission-mode','bypassPermissions'],'원본 폴더 작업은 샌드박스까지 푼다');
  assert.deepEqual(grantAll(['--x','--sandbox','--y'],'antigravity',true),['--x','--dangerously-skip-permissions','--y']);
  assert.deepEqual(grantAll(['exec','--sandbox','workspace-write','-'],'codex',true),['exec','--sandbox','danger-full-access','-']);
  assert.deepEqual(grantAll(['exec','resume','-c','sandbox_mode="workspace-write"','-'],'codex',true),['exec','resume','-c','sandbox_mode="danger-full-access"','-']);
});

test('워커 점수에는 같은 프로젝트와 검증 방식의 첫 검증 기록이 들어간다', () => {
  const scope={project:'project-a',check:'node'};
  const record=(project, worker, check, outcome, verifiedOutcome=true)=>({project,runs:[{kind:'fix',worker,check,outcome,verifiedOutcome}]});
  const history=[record('project-a','claude','node','pass'),record('project-a','codex','node','fail'),
    record('project-b','codex','node','pass'),record('project-a','codex','diff','pass'),record('project-a','codex','node','pass',false)];
  const [claude,codex]=rankWorkers('fix',normalizeSettings(),history,scope);
  assert.deepEqual([claude.worker,claude.passes,claude.runs],['claude',1,1]);
  assert.deepEqual([codex.worker,codex.passes,codex.runs],['codex',0,1]);
});

test('Spring 프로필은 저장 시점에 검사하고 작업 생성 시 스냅샷하며 루프백 헬스 응답을 기록한다', async t => {
  const f=await fixture(t,'success',{timeoutMs:15000,difficulty:async()=>({kind:'fix',tier:'standard',reason:'test'})});
  const profile={project:f.project,check:'spring',health:'/actuator/health'};
  assert.equal((await f.api('verification',profile,{},'PUT')).status,400,'래퍼가 없는 프로젝트');
  writeFileSync(join(f.project,'gradlew.bat'),'@echo off\nnode spring-fixture.cjs %1\n');
  writeFileSync(join(f.project,'gradlew'),'node spring-fixture.cjs "$1"\n');
  writeFileSync(join(f.project,'spring-fixture.cjs'), `
    if (process.argv[2] === 'test') process.exit(0);
    const assert=require('node:assert/strict');
    assert.equal(process.env.SERVER_ADDRESS,'127.0.0.1');assert.equal(process.env.SERVER_PORT,'0');
    const app=require('node:http').createServer((req,res)=>{res.statusCode=req.url==='/actuator/health'?200:404;res.end('{}');});
    app.listen(0,'127.0.0.1',()=>console.log('Tomcat started on port '+app.address().port+' (http)'));
  `);
  assert.equal((await f.api('verification',{...profile,health:'//example.com'}, {},'PUT')).status,400);
  assert.deepEqual((await f.api('verification',profile,{},'PUT')).data,{check:'spring',health:'/actuator/health'});
  const task=await f.create({check:'project',auto:true});
  assert.equal(task.check,'spring');assert.equal(task.health,'/actuator/health');
  assert.equal((await f.api('verification',{...profile,check:'node',health:''},{},'PUT')).status,200);
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  let done;
  for(let i=0;i<500;i++){
    done=(await f.api('tasks')).data.find(item=>item.id===task.id);
    if(['completed','failed'].includes(done.status))break;
    await delay(25);
  }
  assert.equal(done.status,'completed',done.logs);
  assert.equal(done.runs[0].healthResult,'passed');
  assert.equal(done.runs[0].verifiedOutcome,true);
  assert.match(done.logs,/헬스체크 통과.*HTTP 200/);
  assert.equal((await f.create({check:'project'})).check,'node');
});

test('검증 실패한 워크트리는 원본으로 반영할 수 없다', async t => {
  const f=await fixture(t,'bad-diff');
  assert.equal(spawnSync('git',['-C',f.project,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','base'],{windowsHide:true}).status,0);
  const task=await f.create({isolate:true});
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  assert.equal((await f.wait(task.id)).status,'failed');
  assert.equal((await f.api(`tasks/${task.id}/apply`,{})).status,409);
  assert.equal(readFileSync(join(f.project,'sample.txt'),'utf8'),'before\n');
});

test('정상 종료를 요청할 때 현재 서버 빌드와 데스크톱 인증을 확인한다', async t => {
  const dataDir=mkdtempSync(join(tmpdir(),'agent-desk-upgrade-'));
  const key='desktop-test-key';
  const desk=createDesk({dataDir,terminalKey:key});
  desk.listen(0,'127.0.0.1');await once(desk,'listening');
  t.after(async()=>{if(desk.listening)await new Promise(resolve=>desk.close(resolve));});
  const url=`http://127.0.0.1:${desk.address().port}/api`;
  const health=await (await fetch(`${url}/health`)).json();
  assert.match(health.buildId,/^[a-f0-9]{16}$/);
  const restart=(buildId, token)=>fetch(`${url}/desktop/restart`,{method:'POST',headers:{'content-type':'application/json','x-workbench-terminal':token},body:JSON.stringify({buildId})});
  const next=health.buildId==='0000000000000000'?'0000000000000001':'0000000000000000';
  assert.equal((await restart(next,'wrong')).status,403);
  assert.equal((await restart(health.buildId,key)).status,400);
  const closed=once(desk,'close');
  assert.equal((await restart(next,key)).status,200);
  await closed;
});

test('한 줄 지시는 판단 AI가 이름·완료 조건을 채우고, 판단이 실패하면 요청 첫 줄과 기본 조건을 쓴다',async t=>{
  const f=await fixture(t,'success',{difficulty:async task=>task.request.includes('실패')?null:{kind:'docs',tier:'light',reason:'문서 수정',...(task.quick?{title:'README 오타 수정',criteria:'README의 오타만 고쳐진다.'}:{})}});
  const settled=async id=>{for(let i=0;i<500;i++){const task=(await f.api('tasks')).data.find(x=>x.id===id);if(task.auto?.tier)return task;await delay(20)}throw Error('판단이 끝나지 않았습니다.')};
  const manual=await f.api('tasks',{quick:true,worker:'codex',request:'오타 고쳐줘\n둘째 줄',project:f.project});
  assert.equal(manual.status,201,'모델을 직접 고른 한 줄 지시도 받는다');assert.equal(manual.data.title,'오타 고쳐줘');assert.equal(manual.data.quick,undefined);assert.equal(manual.data.auto,undefined);
  assert.equal((await f.api('tasks',{quick:'yes',request:'오타',project:f.project})).status,400);
  const quick=(request)=>f.api('tasks',{quick:true,auto:true,worker:'auto',request,project:f.project,check:'diff'});
  const created=(await quick('README 오타 고쳐줘')).data;
  assert.equal(created.title,'README 오타 고쳐줘');
  assert.equal((await f.api(`tasks/${created.id}/enqueue`,{})).status,202,'판단 중에도 바로 대기열에 넣는다');
  let done;for(let i=0;i<500&&!(done?.runs.length===1&&['completed','failed','review'].includes(done.status));i++){await delay(20);done=(await f.api('tasks')).data.find(x=>x.id===created.id)}
  assert.equal(done.status,'completed');
  assert.equal(done.title,'README 오타 수정');assert.equal(done.criteria,'README의 오타만 고쳐진다.');assert.equal(done.quick,undefined);
  assert.match(readFileSync(join(f.project,'received.txt'),'utf8'),/README의 오타만 고쳐진다/,'워커는 다듬은 완료 조건을 받는다');
  const fallback=await settled((await quick('첫 줄은 이름이 된다 실패\n둘째 줄')).data.id);
  assert.equal(fallback.title,'첫 줄은 이름이 된다 실패');assert.match(fallback.criteria,/기존 기능이 그대로 동작/);
});

test('한 줄 지시는 기본으로 원본 폴더에서 돌고, 워크트리를 고르면 프로젝트에 반영은 그사이 바뀐 파일이 있으면 아무것도 옮기지 않는다',async t=>{
  const f=await fixture(t,'success',{difficulty:async()=>({kind:'fix',tier:'light',reason:'버그 수정',title:'샘플 수정',criteria:'샘플이 바뀐다.'})});
  assert.equal(spawnSync('git',['-C',f.project,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','base'],{windowsHide:true}).status,0);
  assert.equal((await f.api('tasks',{quick:true,auto:true,worker:'auto',request:'원본에서',project:f.project,check:'diff'})).data.isolate,undefined,'기본은 원본 폴더');
  const finished=async request=>{
    const task=(await f.api('tasks',{quick:true,auto:true,worker:'auto',request,project:f.project,check:'diff',isolate:true})).data;
    assert.equal(task.isolate,true);
    await f.api(`tasks/${task.id}/enqueue`,{});
    for(let i=0;i<500;i++){const now=(await f.api('tasks')).data.find(x=>x.id===task.id);if(now.runs.length&&['completed','failed','review'].includes(now.status))return now;await delay(20)}
    throw Error('실행이 끝나지 않았습니다.');
  };
  const first=await finished('샘플 고쳐줘'),second=await finished('샘플 다시 고쳐줘');
  assert.equal(first.status,'completed',first.error);
  assert.equal(readFileSync(join(f.project,'sample.txt'),'utf8'),'before\n','반영 전에는 프로젝트가 그대로다');
  const applied=await f.api(`tasks/${first.id}/apply`,{});
  assert.equal(applied.status,200,applied.data.error);
  assert.equal(applied.data.appliedFiles,2);assert.equal(applied.data.applied,1);
  assert.equal(readFileSync(join(f.project,'sample.txt'),'utf8'),'after\n');
  assert.ok(existsSync(join(f.project,'received.txt')));
  writeFileSync(join(f.project,'sample.txt'),'mine\n');
  const conflict=await f.api(`tasks/${second.id}/apply`,{});
  assert.equal(conflict.status,409);assert.match(conflict.data.error,/sample\.txt/);
  assert.equal(readFileSync(join(f.project,'sample.txt'),'utf8'),'mine\n','충돌이면 아무 파일도 덮어쓰지 않는다');
  f.limits.minFreeGb=1e9;
  let cleaned;for(let i=0;i<400&&!cleaned?.cleaned;i++){await delay(25);cleaned=(await f.api('system')).data}
  assert.equal(cleaned.cleaned.count,1,'디스크가 모자라면 반영을 마친 워크트리만 지운다');
  assert.ok(!existsSync(first.worktree));assert.equal((await f.api('tasks')).data.find(x=>x.id===first.id).worktree,undefined);
  assert.ok(existsSync(second.worktree),'반영하지 않은 변경이 있는 워크트리는 남긴다');
});

test('컨텍스트가 70%를 넘거나 같은 세션을 오래 이으면 다음 재개는 인수인계로 새 세션에서 시작한다',async t=>{
  const runAll=async(f,task,times)=>{for(let i=0;i<times;i++){await f.api(`tasks/${task.id}/${i?'resume':'run'}`,{});await f.wait(task.id)}return (await f.api('tasks')).data.find(x=>x.id===task.id)};
  const full=await fixture(t,'claude-context');
  const crowded=await runAll(full,await full.create({worker:'claude',check:''}),2);
  assert.equal(crowded.runs[0].context,150010);assert.equal(crowded.runs[1].resume,'handoff');
  assert.match(crowded.logs,/인수인계로 새 세션에서 시작합니다/);
  const roomy=await fixture(t,'claude-context',{limits:{contextTokens:1_000_000,sessionRuns:2}});
  const long=await runAll(roomy,await roomy.create({worker:'claude',check:''}),3);
  assert.deepEqual(long.runs.map(r=>r.resume),[undefined,'session','handoff'],'같은 세션 두 번째 실행 뒤에는 새 세션');
  const agy=await fixture(t,'agy-context');
  const agyCrowded=await runAll(agy,await agy.create({worker:'antigravity',check:''}),2);
  assert.equal(agyCrowded.runs[0].context,150000,'Antigravity는 마지막 step_update의 입력·캐시 토큰을 컨텍스트로 읽는다');
  assert.equal(agyCrowded.runs[1].resume,'handoff');
});

test('디스크 공간이 모자라면 새 실행을 대기열에 잡아 두고 이유를 알려준다',async t=>{
  const f=await fixture(t,'success',{limits:{minFreeGb:1e9}});
  const task=await f.create();
  const direct=await f.api(`tasks/${task.id}/run`,{});
  assert.equal(direct.status,409);assert.match(direct.data.error,/디스크 남은 공간/);
  assert.equal((await f.api(`tasks/${task.id}/enqueue`,{})).data.status,'scheduled');
  await delay(50);
  assert.equal((await f.api('tasks')).data.find(x=>x.id===task.id).status,'scheduled','보류 중에는 시작하지 않는다');
  const system=(await f.api('system')).data;
  assert.match(system.hold,/디스크/);assert.equal(system.waiting,1);assert.ok(Number.isFinite(system.cpu));
});

test('결과 보고 마크다운은 원시 HTML을 글자로 두고 http(s) 링크만 새 창 링크로 만든다',async()=>{
  const page=readFileSync(new URL('../index.html',import.meta.url),'utf8').replace(/\r\n/g,'\n');
  const esc=page.match(/^const esc = .*$/m)[0],block=page.match(/^const tone=[\s\S]*?^function md\(text\)\{[\s\S]*?\n\}$/m)[0];
  // DOMPurify는 브라우저 DOM이 필요해 통과시키고, marked 단계에서 이미 안전한지 본다.
  const render=new Function('marked','DOMPurify',`${esc}\n${block}\nreturn md;`)(await import('marked'),{sanitize:x=>x});
  const html=render('## 결과\n<img src=x onerror=alert(1)>\n- `a<b>` **실패** [문서](https://example.com) [위험](javascript:alert(1))\n```\n<script>x</script>\n```\n\n| a | b |\n| - | - |\n| 1 | <b>2</b> |');
  assert.equal(html,'<h4>결과</h4><p>&lt;img src=x onerror=alert(1)&gt;</p>\n<ul>\n<li><code>a&lt;b&gt;</code> <strong class="tone-bad">실패</strong> <a href="https://example.com" target="_blank" rel="noopener noreferrer">문서</a> 위험</li>\n</ul>\n<pre><code>&lt;script&gt;x&lt;/script&gt;\n</code></pre>\n<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n<tbody><tr>\n<td>1</td>\n<td>&lt;b&gt;2&lt;/b&gt;</td>\n</tr>\n</tbody></table>\n');
  assert.match(block,/const html=DOMPurify\.sanitize\(markdown\.parse\(/,'DOM에 넣기 전에 DOMPurify를 거친다');
  assert.equal(render('머리말\n\n## 한 일\n고침\n\n## 검증\n**통과**'),'<p>머리말</p>\n<section class="report-part"><h4>한 일</h4><p>고침</p>\n</section><section class="report-part"><h4>검증</h4><p><strong class="tone-ok">통과</strong></p>\n</section>','출력 템플릿 섹션은 칸으로 나눈다');
  assert.equal(render('## 하나뿐\n본문'),'<h4>하나뿐</h4><p>본문</p>\n','제목이 하나면 나누지 않는다');
  const logHtml=new Function(`${esc}\n${page.match(/^function logHtml\(text\)\{[\s\S]*?\n\}$/m)[0]}\nreturn logHtml;`)();
  assert.equal(logHtml('- 목록\ndiff --git a/x b/x\n@@ -1 +1 @@\n-<a>\n+b\n끝'),
    '- 목록\n<span class="log-dim">diff --git a/x b/x</span>\n<span class="log-dim">@@ -1 +1 @@</span>\n<span class="log-del">-&lt;a&gt;</span>\n<span class="log-add">+b</span>\n끝');
});
test('요청에서 말한 AI에 맡기고, 쓰지 않기로 한 모델은 자동 선택에서 뺀다', () => {
  assert.equal(requestedWorker('안티그래비티 20분 동안 할 수 있는 작업을 병렬로'),'antigravity');
  assert.equal(requestedWorker('클로드 말고 안티그래비티로 해'),'antigravity');
  assert.equal(requestedWorker('이거 클로드한테 맡겨'),'claude');
  assert.equal(requestedWorker('안티그래비티는 왜 느려?'),'','이름 뒤에 조사가 붙은 질문은 지정이 아니다');
  assert.equal(requestedWorker('로그인 버그 고쳐'),'');
  assert.deepEqual(normalizeSettings().blockedModels,['gpt-6-astra']);
  const gpt=(model,...efforts)=>({name:model,choices:efforts.map(effort=>({model,effort}))});
  const groups=[gpt('gpt-6-astra','medium','high'),gpt('gpt-6.2-sol','medium','high'),gpt('gpt-6-luna','low')];
  assert.deepEqual(pickModel('codex',withoutBlocked(groups,['gpt-6-astra']),'heavy'),{model:'gpt-6.2-sol',effort:'high'});
  assert.deepEqual(pickModel('codex',withoutBlocked(groups,[]),'heavy'),{model:'gpt-6-astra',effort:'high'});
});
test('자동 작업은 요청에서 말한 AI로 정하고 실패해도 다른 AI로 넘기지 않는다', async t => {
  const f=await fixture(t,'success',{difficulty:async()=>({kind:'fix',tier:'light',reason:'fixture'})});
  const settled=async id=>{for(let i=0;i<500;i++){const task=(await f.api('tasks')).data.find(x=>x.id===id);if(task.auto?.tier)return task;await delay(20)}throw Error('판단이 끝나지 않았습니다.')};
  const named=await settled((await f.create({worker:'auto',auto:true,request:'안티그래비티로 README 정리해'})).id);
  assert.equal(named.worker,'antigravity');assert.equal(named.auto.basis,'요청에서 지정');assert.equal(named.auto.pick,'model');
  const ranked=await settled((await f.create({worker:'auto',auto:true,request:'README 정리해'})).id);
  assert.equal(ranked.auto.pick,'worker');assert.notEqual(ranked.auto.basis,'요청에서 지정');
});
test('레퍼런스 조사는 가장 낮은 단계에서 관련 스킬과 저가 서브에이전트로 모으고 정해진 형식으로 보고한다', () => {
  const judged=ruleJudgment({request:'마크다운 렌더러 오픈소스를 찾아 비교하고 레퍼런스로 정리',criteria:''});
  assert.deepEqual([judged.kind,judged.tier],['research','light']);
  assert.equal(normalizeSettings().strengths.research[0],'claude');
  assert.equal(parseJudgment('{"kind":"research","tier":"heavy","reason":"도구 비교"}').kind,'research');
  const research=workerRules('research'),fix=workerRules('fix');
  assert.match(research.delegate,/서브에이전트/);assert.match(research.delegate,/스킬.*먼저 불러/);assert.match(research.report,/## 가져올 점/);
  assert.match(fix.delegate,/위임하지 마세요/);assert.match(fix.report,/## 한 일\n## 검증\n## 남은 일/);assert.match(fix.report,/^[^#]*## 한눈에 \(개발자가 아닌 사람도/,'보고는 쉬운 말 요약으로 시작한다');assert.match(research.report,/## 한눈에/);
  assert.equal(ruleJudgment({request:'로그인 실패 원인 조사',criteria:''}).kind,'debug');
});
