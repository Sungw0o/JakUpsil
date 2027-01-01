// 임시 Git 저장소·가짜 워커·작업실 서버를 만드는 공용 준비물. test 폴더에 두면 node --test가 테스트 파일로 센다.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesk } from '../server.mjs';
process.env.AGENT_DESK_QMD = 'off'; // 테스트가 이 PC의 실제 qmd 색인을 건드리지 않게 한다.

export async function fixture(t, mode = 'success', options = {}) {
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
      fs.writeFileSync('claude-model.txt', process.env.ANTHROPIC_DEFAULT_SONNET_MODEL || '');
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
    for (let i=0;i<1500;i++) { const result = (await api('tasks')).data.find(t=>t.id===id); if(!['running','verifying','stopping'].includes(result.status))return result;await delay(20); }
    throw Error('작업이 종료되지 않았습니다.');
  };
  return { api,create,wait,project,dataDir,root,limits,base:`http://127.0.0.1:${server.address().port}` };
}
