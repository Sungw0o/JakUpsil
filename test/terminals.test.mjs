import test from 'node:test';
process.env.AGENT_DESK_QMD = 'off'; // 테스트가 이 PC의 실제 qmd 색인을 건드리지 않게 한다.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createDesk } from '../server.mjs';
import { terminalCommand, terminalHeader } from '../terminals.mjs';

test('SSH 정보는 로컬 OpenSSH 인자로 분리하고 옵션으로 해석될 호스트를 거부한다',()=>{
  assert.deepEqual(terminalCommand({kind:'ssh',host:'dev.example.com',user:'dev',port:2222},'darwin'),{
    command:'/usr/bin/ssh',args:['-p','2222','-l','dev','--','dev.example.com'],name:'dev@dev.example.com'
  });
  assert.match(terminalCommand({kind:'ssh',host:'localhost'},'win32').command,/\\System32\\OpenSSH\\ssh\.exe$/);
  assert.deepEqual(terminalCommand({kind:'ssh',host:'::1'}).args,['--','::1']);
  for(const data of [{host:'-oProxyCommand=x'},{host:'dev; cmd'},{host:'host',user:'dev@other'},{host:'host',port:0}]){
    assert.throws(()=>terminalCommand({kind:'ssh',...data}),{status:400});
  }
});

test('Windows 로컬 터미널은 기본 프롬프트를 zsh 모양으로 바꾼다',{skip:process.platform!=='win32'},()=>{
  const {args}=terminalCommand({kind:'local'},'win32');
  const script=Buffer.from(args.at(-1),'base64').toString('utf16le');
  const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script+'\nprompt','utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});
  assert.equal(run.status,0,run.stderr);
  // 폴더 이름은 받은 위치마다 다르다(README대로 받으면 JakUpsil).
  const folder=basename(process.cwd()).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  assert.match(run.stdout,new RegExp(`\\x1b\\[36m${folder} \\x1b\\[1;34mgit:\\(\\x1b\\[31m.+\\x1b\\[1;34m\\)`));
});

test('터미널 새로 연결 시 같은 PTY에 입력과 최근 출력이 이어진다',{timeout:20_000},async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'workbench-pty-test-'));
  const key='ab'.repeat(24);
  const server=createDesk({dataDir,terminalKey:key});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>{server.once('close',resolve);server.closeDesk();server.closeAllConnections();});
    rmSync(dataDir,{recursive:true,force:true,maxRetries:12,retryDelay:80});
  });
  const url='http://127.0.0.1:'+server.address().port+'/api/terminals';
  const headers={[terminalHeader]:key};
  const post=(path,data)=>fetch(url+path,{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await fetch(url)).status,403);
  assert.equal((await fetch(url,{headers:{...headers,Origin:'https://example.invalid'}})).status,403);
  const created=await post('',{kind:'local'});
  assert.equal(created.status,201,await created.clone().text());
  const {id}=await created.json();
  const base='/'+id;
  function attach(){
    const controller=new AbortController();
    return {
      controller,
      async waitFor(needle){
        const r=await fetch(url+base+'/stream',{headers,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(6000)])});
        assert.equal(r.status,200);
        const decoder=new TextDecoder();let output='';
        for await(const data of r.body){
          output+=decoder.decode(data,{stream:true});
          if(output.includes(needle))return output;
        }
        throw new Error('터미널 출력이 종료되었습니다.');
      }
    };
  }
  const first=attach();
  const a=first.waitFor('workbench-first');
  const ps=process.platform==='win32';
  assert.equal((await post(base+'/input',{data:ps?"$flag='kept'; 'workbench-'+'first'\r":"flag=kept; printf 'workbench-%s\\n' first\r"})).status,200);
  await a;
  first.controller.abort();
  assert.equal((await (await fetch(url,{headers})).json())[0].id,id);
  const second=attach();
  const b=second.waitFor('workbench-kept');
  assert.equal((await post(base+'/resize',{cols:90,rows:30})).status,200);
  assert.equal((await post(base+'/input',{data:ps?"'workbench-'+$flag\r":"printf 'workbench-%s\\n' \"$flag\"\r"})).status,200);
  assert.match(await b,/workbench-first/);
  second.controller.abort();
  assert.equal((await post(base+'/close',{})).status,200);
  assert.deepEqual(await (await fetch(url,{headers})).json(),[]);
});
