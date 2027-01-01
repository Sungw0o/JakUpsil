import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { parseClaudeContext, codexContextBreakdown, skillsIn, codexCommand, antigravityCommand, claudeCommand, handoff, parseAntigravityQuota, parseClaudeQuota, parseAntigravityModels, claudeAuthState } from '../server.mjs';
import { fixture } from '../fixtures/desk.mjs';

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
  assert.equal(readFileSync(join(f.project,'claude-model.txt'),'utf8'),process.env.ANTHROPIC_DEFAULT_SONNET_MODEL||'claude-sonnet-5-6','sonnet 별칭이 가리킬 모델을 정해 준다');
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
  for(let i=0;i<1500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  assert.equal(judged.worker,'claude');
  assert.deepEqual([judged.auto.tier,judged.model],['light','haiku'],'판단 AI가 heavy라고 해도 가장 낮은 모델로 시작한다');
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<1500&&!existsSync(join(f.project,'claude-args.json'));i++) await delay(20);
  const args=JSON.parse(readFileSync(join(f.project,'claude-args.json'),'utf8'));
  assert.deepEqual(args.slice(args.indexOf('--allowedTools'),args.indexOf('--allowedTools')+3),['--allowedTools','WebSearch','WebFetch']);
  assert.ok(!args.includes('--mcp-config'),'조사 작업에는 브라우저 조작을 붙이지 않는다');
  await f.wait(task.id);
});
test('화면 작업을 맡은 Claude 워커만 로컬 주소로 제한한 브라우저를 받는다', async t => {
  const f=await fixture(t,'success',{difficulty:async()=>({kind:'ui',tier:'standard',reason:'화면'})});
  const task=await f.create({worker:'claude',auto:true,check:''});
  let judged;
  for(let i=0;i<1500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  assert.equal(judged.worker,'claude');
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<1500&&!existsSync(join(f.project,'claude-args.json'));i++) await delay(20);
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
  for(let i=0;i<1500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<1500&&!existsSync(join(f.project,'codex-args.json'));i++) await delay(20);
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
  for(let i=0;i<1500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
  await f.api(`tasks/${task.id}/run`,{});
  for(let i=0;i<1500&&!existsSync(join(f.project,'codex-args.json'));i++) await delay(20);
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
  for(let i=0;i<1500&&!judged?.auto?.tier;i++){await delay(20);judged=(await f.api('tasks')).data.find(x=>x.id===task.id)}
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
