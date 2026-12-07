import { randomUUID, timingSafeEqual } from 'node:crypto';
import { statSync, realpathSync, existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, win32 } from 'node:path';

export const terminalHeader = 'x-workbench-terminal';
const maxHistory = 262_144;
const maxSessions = 4;
const error = (status, message) => Object.assign(Error(message), {status});
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65_535;

// zsh(robbyrussell) 모양 프롬프트: ➜ 폴더 git:(브랜치) ✗. 직전 명령이 실패하면 화살표가 빨개진다.
// 사용자가 프로필에서 프롬프트를 이미 바꿨다면(oh-my-posh 등) 건드리지 않는다.
const zshPrompt = `
if ((Get-Content function:prompt) -match 'PS \\$\\(\\$executionContext') {
  $script:hasGit = [bool](Get-Command git -ErrorAction SilentlyContinue)
  function global:prompt {
    $ok = $?; $e = [char]27; $here = (Get-Location).Path
    $dir = if ($here -eq $HOME) { '~' } else { Split-Path -Leaf $here }
    if (-not $dir) { $dir = $here }
    $git = ''
    if ($script:hasGit) {
      $branch = git rev-parse --abbrev-ref HEAD 2>$null
      if ($branch) {
        $dirty = if (git status --porcelain 2>$null) { " $e[33m✗" } else { '' }
        $git = " $e[1;34mgit:($e[31m$branch$e[1;34m)$dirty"
      }
    }
    $arrow = if ($ok) { "$e[1;32m" } else { "$e[1;31m" }
    "$arrow➜  $e[36m$dir$git$e[0m "
  }
}`;

export function terminalCommand(input, platform = process.platform) {
  if (input.kind === 'local') {
    if (platform === 'win32') return {command:'powershell.exe',args:['-NoLogo','-NoExit','-EncodedCommand',Buffer.from(zshPrompt,'utf16le').toString('base64')],name:'PowerShell'};
    const command = process.env.SHELL && isAbsolute(process.env.SHELL) && existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/bash';
    return {command,args:['-l'],name:'로컬 셸'};
  }
  if (input.kind !== 'ssh') throw error(400,'터미널 종류를 확인하세요.');
  const {host, user = '', port} = input;
  if (typeof host !== 'string' || (!isIP(host) && !/^[a-z\d][a-z\d.-]{0,252}$/i.test(host))) {
    throw error(400,'SSH 호스트 이름이나 IP 주소를 입력하세요.');
  }
  if (typeof user !== 'string' || (user && !/^[a-z\d_][a-z\d_.-]{0,63}$/i.test(user)) || (port!==undefined&&!validPort(port))) {
    throw error(400,'SSH 사용자와 포트를 확인하세요.');
  }
  const command = platform==='win32'
    ? win32.join(process.env.SystemRoot||'C:\\Windows','System32','OpenSSH','ssh.exe')
    : '/usr/bin/ssh';
  return {command,args:[...(port===undefined?[]:['-p',String(port)]),...(user?['-l',user]:[]),'--',host],name:user?`${user}@${host}`:host};
}

export function createTerminals({key='', json, body, loadPty=()=>import('node-pty')}){
  const sessions=new Map();
  let ptyModule;
  let closed=false;
  const safe = session => ({id:session.id,name:session.name,kind:session.kind,cwd:session.cwd,exitCode:session.exitCode});
  const requireKey = req => {
    if(!key)throw error(403,'작업실 데스크톱 앱에서 터미널을 여세요.');
    const given=req.headers[terminalHeader];
    if(typeof given!=='string'||!/^[a-f0-9]+$/.test(given)||given.length!==key.length||!timingSafeEqual(Buffer.from(given),Buffer.from(key))) {
      throw error(403,'이 작업실 창에는 터미널 접근 권한이 없습니다.');
    }
  };
  function publish(session, data, type='data') {
    const event={id:++session.sequence,type,data};
    session.history.push(event);
    session.historySize+=data.length;
    while(session.historySize>maxHistory && session.history.length>1)session.historySize-=session.history.shift().data.length;
    for(const stream of session.streams)writeEvent(stream,event);
  }
  function writeEvent(stream,event) {
    if(stream.writableLength>maxHistory*4){stream.destroy();return;}
    if(!stream.writableEnded&&!stream.destroyed)stream.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
  }
  function attach(req,res,session){
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.write(': 연결\n\n');
    const after=Number(req.headers['last-event-id'])||0;
    for(const event of session.history)if(event.id>after)writeEvent(res,event);
    session.streams.add(res);
    const heartbeat=setInterval(()=>res.write(': keep-alive\n\n'),15_000);
    res.on('close',()=>{clearInterval(heartbeat);session.streams.delete(res);});
  }
  async function start(input) {
    if(sessions.size>=maxSessions)throw error(409,`열린 터미널을 닫은 뒤 다시 만드세요. 최대 ${maxSessions}개입니다.`);
    const {command,args,name}=terminalCommand(input);
    const folder=input.cwd||homedir();
    if(typeof folder!=='string'||!isAbsolute(folder))throw error(400,'작업 폴더의 절대 경로를 입력하세요.');
    let cwd;
    try{cwd=realpathSync(folder);if(!statSync(cwd).isDirectory())throw Error();}
    catch{throw error(400,'작업 폴더를 찾을 수 없습니다.');}
    let mod;
    try{mod=await (ptyModule ||= loadPty());}
    catch{throw error(503,'터미널을 시작할 수 없습니다. 작업실의 터미널 모듈을 확인하세요.');}
    if(closed||sessions.size>=maxSessions)throw error(409,'터미널을 더 이상 시작할 수 없습니다.');
    const env={...process.env,TERM:'xterm-256color',COLORTERM:'truecolor'};
    delete env.AGENT_DESK_TERMINAL;
    let pty;
    try{pty=mod.spawn(command,args,{name:'xterm-256color',cwd,env,cols:80,rows:24});}
    catch{throw error(422,input.kind==='ssh'?'시스템 OpenSSH 클라이언트를 실행하지 못했습니다.':'로컬 셸을 실행하지 못했습니다.');}
    const session={id:randomUUID(),name,kind:input.kind,cwd,exitCode:null,pty,streams:new Set(),history:[],historySize:0,sequence:0};
    sessions.set(session.id,session);
    pty.onData(data=>publish(session,data));
    pty.onExit(({exitCode})=>{session.exitCode=exitCode;publish(session,String(exitCode),'exit');});
    return safe(session);
  }
  function stop(session){
    for(const stream of session.streams){if(!stream.destroyed){stream.write('event: closed\ndata: null\n\n');stream.end();}}
    if(session.exitCode===null)try{session.pty.kill();}catch{}
    sessions.delete(session.id);
  }
  return {
    async route(req,res,url){
      requireKey(req);
      if(url.pathname==='/api/terminals'){
        if(req.method==='GET')return json(res,200,[...sessions.values()].map(safe));
        if(req.method==='POST')return json(res,201,await start(await body(req)));
      }
      const match=url.pathname.match(/^\/api\/terminals\/([a-f0-9-]+)\/(stream|input|resize|close)$/);
      const session=match&&sessions.get(match[1]);
      if(!session)throw error(404,'터미널 세션을 찾을 수 없습니다.');
      const action=match[2];
      if(req.method==='GET'&&action==='stream')return attach(req,res,session);
      if(req.method!=='POST')throw error(405,'지원하지 않는 터미널 요청입니다.');
      const input=await body(req);
      if(action==='close'){stop(session);return json(res,200,{ok:true});}
      if(session.exitCode!==null)throw error(409,'종료된 터미널입니다.');
      if(action==='input'){
        if(typeof input.data!=='string'||input.data.length>12_000)throw error(400,'터미널 입력이 너무 큽니다.');
        session.pty.write(input.data);
      }else if(action==='resize'){
        const {cols,rows}=input;
        if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<2||cols>500||rows<2||rows>300)throw error(400,'터미널 크기가 올바르지 않습니다.');
        session.pty.resize(cols,rows);
      }else throw error(405,'지원하지 않는 터미널 요청입니다.');
      return json(res,200,{ok:true});
    },
    count(){return sessions.size;},
    close(){closed=true;for(const session of sessions.values())stop(session);}
  };
}
