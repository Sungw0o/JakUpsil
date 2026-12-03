import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, diagnose, diagnosticMarkdown } from '../diagnostics.mjs';

test('실패 원인을 구분하고 상태 DB 접근 거부를 로그인 실패로 오인하지 않는다', () => {
  assert.equal(classifyFailure('failed to open state db ... state_5.sqlite: unable to open database file').code,'state_access');
  assert.equal(classifyFailure('Not logged in').code,'auth');
  assert.equal(classifyFailure('model_not_in_accessible_catalog').code,'model');
  assert.equal(classifyFailure('fetch failed').code,'connection');
  assert.equal(classifyFailure('', 'ETIMEDOUT').code,'connection');
  assert.equal(classifyFailure('', 'EACCES').code,'permission');
  assert.equal(classifyFailure('', 'ENOENT').code,'missing');
  assert.equal(classifyFailure('unexpected exit').code,'unknown');
});

test('기본 진단은 설치·로그인만 검사하고 원시 출력은 내보내지 않는다', () => {
  const calls=[];
  const result=diagnose(['node',['codex.js','exec','--json']],{run:(cmd,args)=>{
    calls.push([cmd,args]);return args.includes('--version')?{status:0,stdout:'codex-cli 0.154.0\n',stderr:''}:{status:0,stdout:'Logged in using ChatGPT\nPRIVATE_VALUE_NOT_EXPORTED',stderr:''};
  }});
  assert.equal(calls.length,2);assert.deepEqual(calls[1],['node',['codex.js','login','status']]);
  assert.equal(result.login.code,'ok');assert.equal(result.probe.code,'not_run');
  assert.ok(!diagnosticMarkdown(result).includes('PRIVATE_VALUE_NOT_EXPORTED'));
});

test('미설치이면 나머지 검사를 실행하지 않는다', () => {
  let calls=0;const result=diagnose(['codex',['exec']],{run:()=>{calls++;return {status:null,error:{code:'ENOENT'}}}});
  assert.equal(calls,1);assert.equal(result.cli.code,'missing');assert.equal(result.login.code,'unchecked');
});

test('명시한 모델 검사는 읽기 전용이며 예상 응답과 turn 완료가 모두 필요하다', () => {
  const calls=[];
  const run=(cmd,args,options)=>{calls.push({args,options});return args.includes('exec')?{status:0,stdout:'{"type":"item.completed","item":{"type":"agent_message","text":"AGENT_DESK_OK"}}\n{"type":"turn.completed"}\n',stderr:''}:args.includes('--version')?{status:0,stdout:'codex-cli 1.0',stderr:''}:{status:0,stdout:'Logged in using ChatGPT',stderr:''}};
  const result=diagnose(['codex',['exec','--model','test-model','-']],{run,probe:true,project:'project'});
  assert.equal(result.probe.code,'ok');assert.ok(calls[2].args.includes('read-only'));assert.equal(calls[2].options.timeout,20000);
  assert.deepEqual(calls[2].args.slice(-3),['--model','test-model','-']);
  assert.ok(!calls[2].args.some(arg=>arg.includes('bypass')));
  const failed=diagnose(['codex',['exec']],{probe:true,run:(cmd,args)=>args.includes('exec')?{status:0,stdout:'{"type":"item.completed","item":{"type":"agent_message","text":"AGENT_DESK_OK"}}',stderr:''}:run(cmd,args,{})});
  assert.equal(failed.probe.code,'unknown');
});

test('로그인해도 모델 초기화가 실패하면 연결 성공으로 표시하지 않는다', () => {
  const result=diagnose(['codex',['exec']],{probe:true,run:(cmd,args)=>args.includes('exec')?{status:1,stdout:'',stderr:'failed to open state db at state_5.sqlite: unable to open database file'}:args.includes('--version')?{status:0,stdout:'codex-cli 1.0'}:{status:0,stdout:'Logged in using ChatGPT'}});
  assert.equal(result.login.code,'ok');assert.equal(result.probe.code,'state_access');
  assert.match(diagnosticMarkdown(result),/로그인 성공은 작업 성공을 뜻하지 않는다/);
});
