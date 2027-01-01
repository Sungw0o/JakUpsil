import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesk, grantAll, createJudges, handoff, pickModel, parseAntigravityModels } from '../server.mjs';
import { parseJudgment, ruleJudgment, normalizeSettings, rankWorkers, basis, chooseVerifiedModel, nextAttempt, workerRules, requestedWorker, withoutBlocked } from '../orchestrator.mjs';
import { fixture } from '../fixtures/desk.mjs';

test('실행 중에 쌓아 둔 지시는 끝난 뒤 들어온 순서대로 하나씩 실행하고, 취소한 지시는 빼다', async t => {
  const f=await fixture(t,'success');
  const task=await f.create({check:''});
  assert.equal((await f.api(`tasks/${task.id}/run`,{})).status,202);
  for(const followUp of ['첫째','취소할 지시','둘째'])assert.equal((await f.api(`tasks/${task.id}/enqueue`,{followUp})).status,202);
  let current=(await f.api('tasks')).data.find(item=>item.id===task.id);
  assert.deepEqual(current.queue.map(item=>item.text),['첫째','취소할 지시','둘째']);
  assert.equal((await f.api(`tasks/${task.id}/queue/${current.queue[1].id}`,{},{},'DELETE')).status,200);
  assert.equal((await f.api(`tasks/${task.id}/queue/${current.queue[1].id}`,{},{},'DELETE')).status,404);
  for(let i=0;i<1500;i++){current=(await f.api('tasks')).data.find(item=>item.id===task.id);if(current.runs.length===3&&!['running','verifying','scheduled','stopping'].includes(current.status))break;await delay(20);}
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
  const settled=async id=>{for(let i=0;i<1500;i++){const task=(await f.api('tasks')).data.find(x=>x.id===id);if(task.auto?.tier)return task;await delay(20)}throw Error('판단이 끝나지 않았습니다.')};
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
  // 처음 맡기는 폴더는 다른 폴더의 확인 기록을 절반만 쳐서 고른다.
  const elsewhere=['pass','pass','pass'].map(outcome=>record('project-b','claude','node',outcome));
  const [first]=rankWorkers('fix',normalizeSettings(),elsewhere,{project:'new',check:'tests'});
  assert.deepEqual([first.worker,first.runs,first.otherRuns,first.score],['claude',0,3,(1.5+1)/(1.5+2)]);assert.equal(basis(first),'다른 폴더·확인 방식의 테스트 3/3 통과');
  assert.equal(rankWorkers('fix',normalizeSettings(),[1,2,3].map(()=>record('project-b','claude','first_run','pass')),{project:'new',check:'tests'})[0].worker,'codex','문서 형식만 본 기록은 테스트로 세지 않는다');
  assert.equal(rankWorkers('fix',normalizeSettings(),[record('project-b','claude','diff','pass',false)],{project:'new',check:'tests'})[0].worker,'codex','테스트로 확인하지 않은 기록은 세지 않는다');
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
  for(let i=0;i<1500;i++){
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
  const settled=async id=>{for(let i=0;i<1500;i++){const task=(await f.api('tasks')).data.find(x=>x.id===id);if(task.auto?.tier)return task;await delay(20)}throw Error('판단이 끝나지 않았습니다.')};
  const manual=await f.api('tasks',{quick:true,worker:'codex',request:'오타 고쳐줘\n둘째 줄',project:f.project});
  assert.equal(manual.status,201,'모델을 직접 고른 한 줄 지시도 받는다');assert.equal(manual.data.title,'오타 고쳐줘');assert.equal(manual.data.quick,undefined);assert.equal(manual.data.auto,undefined);
  assert.equal((await f.api('tasks',{quick:'yes',request:'오타',project:f.project})).status,400);
  const quick=(request)=>f.api('tasks',{quick:true,auto:true,worker:'auto',request,project:f.project,check:'diff'});
  const created=(await quick('README 오타 고쳐줘')).data;
  assert.equal(created.title,'README 오타 고쳐줘');
  assert.equal((await f.api(`tasks/${created.id}/enqueue`,{})).status,202,'판단 중에도 바로 대기열에 넣는다');
  let done;for(let i=0;i<1500&&!(done?.runs.length===1&&['completed','failed','review'].includes(done.status));i++){await delay(20);done=(await f.api('tasks')).data.find(x=>x.id===created.id)}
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
    for(let i=0;i<1500;i++){const now=(await f.api('tasks')).data.find(x=>x.id===task.id);if(now.runs.length&&['completed','failed','review'].includes(now.status))return now;await delay(20)}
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
  const settled=async id=>{for(let i=0;i<1500;i++){const task=(await f.api('tasks')).data.find(x=>x.id===id);if(task.auto?.tier)return task;await delay(20)}throw Error('판단이 끝나지 않았습니다.')};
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
