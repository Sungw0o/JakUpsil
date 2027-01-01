import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesk, installedSkills, prometheusText, searchTerms, handoff } from '../server.mjs';
import { pipelineTemplates, parsePlan } from '../pipelines.mjs';
import { fixture } from '../fixtures/desk.mjs';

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
  for(let i=0;i<1500;i++){parent=(await f.api('tasks')).data.find(task=>task.id===created.data.id);if(parent.status!=='running')break;await delay(20);}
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
  for(let i=0;i<1500;i++){parent=(await f.api('tasks')).data.find(task=>task.id===failing.id);if(parent.status!=='running')break;await delay(20);}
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
  for(let i=0;i<1500;i++){parent=await find();child=(await f.api('tasks')).data.find(task=>task.parent===id);if(child&&['review','completed'].includes(child.status)&&parent.pipeline.stages[0].note)break;await delay(20);}
  assert.equal(child.request,'쓰기: 계산기');
  await delay(100);parent=await find();
  assert.equal(parent.status,'running','확인 전에는 다음 단계로 넘어가지 않는다');assert.match(parent.pipeline.stages[0].note,/확인 완료/);
  const restarted=createDesk({dataDir:f.dataDir,quackUrl:'',pipelines});restarted.listen(0,'127.0.0.1');await once(restarted,'listening');
  const again=await (await fetch(`http://127.0.0.1:${restarted.address().port}/api/tasks`)).json();restarted.close();
  assert.equal(again.find(task=>task.id===id).status,'running','다시 켜도 확인을 기다리는 파이프라인은 끊기지 않는다');
  assert.equal((await f.api(`tasks/${child.id}`,{archived:true},{},'PATCH')).status,200);
  for(let i=0;i<1500;i++){parent=await find();if(parent.status!=='running')break;await delay(20);}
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
  for(let i=0;i<1500;i++){parent=await find();planTask=(await all()).find(task=>task.parent===id);if(planTask&&['review','completed'].includes(planTask.status)&&/확인 완료/.test(parent.pipeline.stages[0].note||''))break;await delay(20);}
  assert.match(planTask.request,/샘플 정리/);assert.match(planTask.request,/files가 겹치면 안 됩니다/);
  assert.match(parent.pipeline.stages[0].note,/계획 3단계/);
  assert.equal(parent.pipeline.stages.length,1,'확인 전에는 단계를 열지 않는다');
  assert.equal((await f.api(`tasks/${planTask.id}`,{archived:true},{},'PATCH')).status,200);
  for(let i=0;i<1500;i++){parent=await find();if(parent.status!=='running')break;await delay(20);}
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
  const settled=async id=>{for(let i=0;i<1500;i++){const p=(await f.api('tasks')).data.find(task=>task.id===id);if(p.status!=='running')return p;await delay(20);}throw Error('끝나지 않음');};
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

  // 방식을 정하지 않은 폴더는 작업에서 통과한 적 있는 테스트로 취합을 확인한다.
  await f.api('verification',{project:f.project,check:'tests',health:''},{},'PUT');
  writeFileSync(join(f.project,'package.json'),JSON.stringify({scripts:{test:'node --test'}}));
  const known=await f.create({check:'project'});await f.api(`tasks/${known.id}/run`,{});assert.equal((await f.wait(known.id)).status,'completed');
  parent=await settled(await run());
  assert.equal(parent.status,'completed',parent.error);assert.match(parent.pipeline.stages[0].note,/프로젝트 테스트 통과/);
  writeFileSync(file,"import test from 'node:test';test('합계',()=>{throw Error('깨짐')});");
  parent=await settled(await run());
  assert.equal(parent.status,'failed');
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
  for(let i=0;i<1500;i++){current=(await f.api('tasks')).data.find(item=>item.id===task.id);if(!['running','verifying','scheduled','stopping'].includes(current.status))break;await delay(20);}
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
  for(let i=0;i<1500;i++){current=(await f.api('tasks')).data.find(item=>item.id===task.id);if(!['running','verifying','scheduled','stopping'].includes(current.status))break;await delay(20);}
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
