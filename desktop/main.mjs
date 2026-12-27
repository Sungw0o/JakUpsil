import { app, BrowserWindow, dialog, globalShortcut, nativeImage, session, shell } from 'electron';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { applyUpdate, findUpdate } from './update.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = existsSync(join(here,'server.mjs')) ? here : dirname(here);
const smoke = process.argv.includes('--smoke');
if (smoke) app.setPath('userData',join(app.getPath('temp'),`workbench-smoke-${process.pid}`));
app.setName('작업실');
app.enableSandbox();
app.setAppUserModelId('local.workbench.desktop');
if(process.platform==='darwin')process.env.PATH=[loginPath(),process.env.PATH,'/opt/homebrew/bin','/usr/local/bin'].filter(Boolean).join(delimiter);

let backend, window, address, terminalKey;
const windows = new Map();
const localTools=new Map([[8765,'꽥'],[4343,'리쥬메'],[8082,'BeanStack']]);
const toolIcons=new Map([['꽥','icon-quack.png'],['리쥬메','icon-resume.png'],['BeanStack','icon-beanstack.png']]);

function openWindow(url, label, options = {}) {
  if (windows.has(label)) { windows.get(label).focus(); return windows.get(label); }
  const origin = new URL(url).origin;
  const view = new BrowserWindow({title:label,width:1260,height:860,minWidth:600,minHeight:520,show:!smoke,...options,
    autoHideMenuBar:process.platform==='win32',backgroundColor:'#f7f7f5',icon:join(here,toolIcons.get(label)||'app-icon.png'),webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:label==='작업실'}});
  windows.set(label,view);
  view.on('closed',()=>windows.delete(label));
  function openLink(target) {
    const next = URL.parse(target);
    if (!next || next.username || next.password) return;
    const localLabel=next.protocol==='http:' && ['localhost','127.0.0.1'].includes(next.hostname) && localTools.get(Number(next.port));
    if(address && next.origin===new URL(address).origin && window && !window.isDestroyed()){window.show();window.focus();}
    else if(localLabel)openWindow(next.href,localLabel);
    else if(next.protocol==='https:')void shell.openExternal(next.href).catch(()=>{});
  }
  view.webContents.on('will-navigate',(event,target)=>{
    if (URL.parse(target)?.origin !== origin) { event.preventDefault(); openLink(target); }
  });
  view.webContents.on('will-redirect',(event,target)=>{ if (URL.parse(target)?.origin !== origin) event.preventDefault(); });
  view.webContents.setWindowOpenHandler(({url:target})=>{ openLink(target); return {action:'deny'}; });
  void view.loadURL(url).catch(()=>{if(!smoke)dialog.showErrorBox(label,'로컬 서버에 연결하지 못했습니다.');});
  return view;
}

// 내장 브라우저(<webview>)는 작업실 창에서만 붙인다. 작업실과 따로 쓰는 세션(persist:browser)에 preload·Node 없이 샌드박스로 띄우고,
// http·https만 열며, 카메라·알림 같은 권한은 모두 거절한다. 터미널 키를 붙이는 기본 세션과도 분리된다.
const browserPartition='persist:browser';
const webPage=target=>['http:','https:'].includes(URL.parse(target)?.protocol);
app.on('web-contents-created',(event,contents)=>{
  contents.on('will-attach-webview',(attach,prefs,params)=>{
    // 세션은 이 이벤트 전에 정해져 여기서 바꿀 수 없다. 다른 세션을 요청하면 붙이지 않는다.
    if(contents!==window?.webContents||params.partition!==browserPartition||!webPage(params.src||'about:blank')&&params.src)return attach.preventDefault();
    delete prefs.preload;
    Object.assign(prefs,{nodeIntegration:false,nodeIntegrationInSubFrames:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false});
  });
  if(contents.getType()!=='webview')return;
  // 새 창 열기는 같은 브라우저 화면에서 연다.
  contents.setWindowOpenHandler(({url:target})=>{ if(webPage(target))void contents.loadURL(target).catch(()=>{}); return {action:'deny'}; });
  contents.on('will-navigate',(navigate,target)=>{ if(!webPage(target))navigate.preventDefault(); });
});

function startSmokeBackend(env) {
  return new Promise((resolve,reject)=>{
    backend=spawn('node',[join(root,'server.mjs')],{cwd:root,windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],env:{...env,AGENT_DESK_PORT:'0'}});
    const timer=setTimeout(()=>{backend.kill();reject(Error('서버 시작 시간 초과'));},8000);
    backend.once('message',message=>{clearTimeout(timer);resolve(`http://127.0.0.1:${message.port}/`);});
    backend.once('error',error=>{clearTimeout(timer);reject(error);});
    backend.once('exit',()=>{clearTimeout(timer);reject(Error('로컬 서버를 시작하지 못했습니다. Node와 8769 포트를 확인하세요.'));});
  });
}

// macOS에서 Finder로 연 앱은 셸 설정의 PATH(nvm·Homebrew·~/.local/bin)를 못 받는다. 로그인 셸에 한 번 물어 node·codex·claude를 찾게 한다.
function loginPath(){
  if(process.platform!=='darwin')return '';
  try{return execFileSync(process.env.SHELL||'/bin/zsh',['-ilc','printf %s "$PATH"'],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}).trim();}
  catch{return '';}
}

async function startBackend() {
  const home=homedir();
  const path=[process.env.PATH,join(home,'.local','bin'),join(home,'.gemini','bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'].filter(Boolean).join(delimiter);
  const dataDir=join(app.getPath('userData'),'tasks');
  const keyFile=join(dataDir,'terminal-access.key');
  mkdirSync(dataDir,{recursive:true});
  if(!existsSync(keyFile))writeFileSync(keyFile,randomBytes(24).toString('hex'),{mode:0o600,flag:'wx'});
  terminalKey=readFileSync(keyFile,'utf8').trim();
  if(!/^[a-f0-9]{48}$/.test(terminalKey))throw Error('작업실 터미널 접근 설정을 확인하세요.');
  const env={...process.env,PATH:path,AGENT_DESK_PORT:'8769',AGENT_DESK_DATA_DIR:dataDir,AGENT_DESK_DESKTOP:'1',AGENT_DESK_TERMINAL:'1'};
  if(smoke)return startSmokeBackend(env);
  const url='http://127.0.0.1:8769/';
  const probe=async()=>{
    let response;
    try{response=await fetch(url+'api/health',{signal:AbortSignal.timeout(600),redirect:'error'});}
    catch{return null;}
    try{return await response.json();}catch{return {};}
  };
  // 진행 중인 작업이나 터미널이 있으면 서버가 거절한다. 그때는 false.
  const stopServer=async next=>{
    const stopped=await fetch(url+'api/desktop/restart',{
      method:'POST', headers:{'x-workbench-terminal':terminalKey,'content-type':'application/json'},
      body:JSON.stringify({buildId:next}),signal:AbortSignal.timeout(2000),redirect:'error',
    });
    if(!stopped.ok)return false;
    for(let attempt=0;attempt<20 && await probe();attempt++)await delay(150);
    if(await probe())throw Error('이전 작업실 서버 종료를 확인할 수 없습니다.');
    return true;
  };
  // 저장소의 origin/master에 새로 합쳐진 것이 있으면 앱을 바꾸고 다시 연다. 바꾸지 못해도 지금 버전으로 연다.
  const update=app.isPackaged?findUpdate(here):'';
  if(update)try{
    const old=await probe();
    if(!old || old.service==='agent-desk' && old.buildId && await stopServer(update.slice(0,16))){
      await applyUpdate(here,update);
      app.relaunch(); app.exit(0);
      return new Promise(()=>{});
    }
  }catch(error){console.error('작업실을 갱신하지 못했습니다.',error.message);}
  const { buildId } = await import(new URL('./build-id.mjs', pathToFileURL(join(root, 'server.mjs'))));
  const existing=await probe();
  if(existing?.buildId===buildId){
    const terminal=await fetch(url+'api/terminals',{headers:{'x-workbench-terminal':terminalKey},signal:AbortSignal.timeout(1000),redirect:'error'});
    if(terminal.ok)return url;
    throw Error('기존 서버의 작업실 데이터 폴더가 다릅니다. 기존 서버를 종료한 뒤 다시 여세요.');
  }
  if(existing?.service==='agent-desk' && existing.buildId){
    if(!await stopServer(buildId))throw Error('기존 작업실의 실행·대기 작업과 터미널을 정리한 뒤 다시 여세요.');
  }else if(existing)throw Error('8769 포트를 쓰는 이전 작업실 또는 다른 서버를 종료한 뒤 다시 여세요.');
  let startupError;
  const log=openSync(join(dataDir,'server.log'),'a');  // 서버가 죽으면 이유가 여기에 남는다
  backend=spawn('node',[join(root,'server.mjs')],{cwd:root,windowsHide:true,detached:true,stdio:['ignore',log,log],env});
  backend.once('error',error=>{startupError=error;});
  backend.unref();
  for(let attempt=0;attempt<32;attempt++){
    if(startupError)throw startupError;
    if((await probe())?.buildId===buildId)return url;
    if(backend.exitCode!==null)break;
    await delay(250);
  }
  throw Error('작업실 서버에 연결하지 못했습니다. Node와 8769 포트를 확인하세요.');
}

// 꽥·리쥬메를 작업실과 함께 켠다. Resume.exe·Quack.exe 실행기와 같은 방식: 이미 켜져 있으면 두고, 끌 때도 같이 끄지 않는다.
// ponytail: 경로는 이 PC 배치(다운로드\이력서 & 포트폴리오, 바탕화면\Queck)에 고정. 다른 PC면 이 두 줄만 고친다.
const answers=url=>fetch(url,{signal:AbortSignal.timeout(1500),redirect:'manual'}).then(()=>true,()=>false);
const exitCode=(command,args,cwd,env)=>new Promise(resolve=>{
  const child=spawn(command,args,{cwd,windowsHide:true,stdio:'ignore',...(env?{env:{...process.env,...env}}:{})});
  child.once('error',()=>resolve(-1)); child.once('exit',code=>resolve(code));
});
async function startTools(){
  const resume=join(app.getPath('downloads'),'이력서 & 포트폴리오');
  if(existsSync(join(resume,'scripts','career-workspace.mjs')) && !await answers('http://127.0.0.1:4343/')){
    const logDir=join(resume,'.career-workspace','automation'); mkdirSync(logDir,{recursive:true});
    const log=openSync(join(logDir,'server.log'),'a');
    spawn('node',['scripts/career-workspace.mjs'],{cwd:resume,windowsHide:true,detached:true,stdio:['ignore',log,log]}).on('error',()=>{}).unref();
  }
  // 꽥과 BeanStack은 Docker로 돈다. BeanStack은 8080을 이 PC의 다른 Java 앱이 써서 APP_PORT=8082로 띄운다(BeanStack.exe와 같음).
  const desk=app.getPath('desktop');
  const stacks=[{dir:join(desk,'Queck'),url:'http://localhost:8765/api/stages'},{dir:join(desk,'BeanStack'),url:'http://localhost:8082/',env:{APP_PORT:'8082'}}];
  const down=[];
  for(const s of stacks)if(existsSync(join(s.dir,'docker-compose.yml')) && !await answers(s.url))down.push(s);
  if(!down.length)return;
  if(await exitCode('docker',['info'],down[0].dir)!==0){
    const docker=join(process.env.ProgramFiles||'C:\\Program Files','Docker','Docker','Docker Desktop.exe');
    if(process.platform==='darwin')spawn('open',['-a','Docker'],{detached:true,stdio:'ignore'}).on('error',()=>{}).unref();
    else if(process.platform==='win32' && existsSync(docker))spawn(docker,[],{detached:true,stdio:'ignore'}).on('error',()=>{}).unref();
    else return;
    for(let i=0;i<120 && await exitCode('docker',['info'],down[0].dir)!==0;i++)await delay(2000);
  }
  for(const s of down)await exitCode('docker',['compose','up','-d'],s.dir,s.env);
}

if (!smoke && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance',()=>{if(window && !window.isDestroyed())window.focus();});
  app.on('before-quit',()=>{if(smoke&&backend?.connected)backend.disconnect();});
  app.on('will-quit',()=>globalShortcut.unregisterAll());
  app.on('window-all-closed',()=>{if(process.platform!=='darwin' || smoke)app.quit();});
  app.on('activate',()=>{if(address && windows.size===0)window=openWindow(address,'작업실');});
  app.whenReady().then(async()=>{
    if(process.platform==='darwin') app.dock?.setIcon(nativeImage.createFromPath(join(here,'app-icon.png')));
    const browserSession=session.fromPartition(browserPartition);
    browserSession.setPermissionRequestHandler((contents,permission,done)=>done(false));
    browserSession.setPermissionCheckHandler(()=>false);
    if(!smoke)void startTools().catch(()=>{});
    address=await startBackend();
    session.defaultSession.webRequest.onBeforeSendHeaders({urls:[address+'api/terminals*']},(details,callback)=>{
      if(details.webContentsId===window?.webContents.id)details.requestHeaders['X-Workbench-Terminal']=terminalKey;
      callback({requestHeaders:details.requestHeaders});
    });
    window=openWindow(address,'작업실');
    // 작업실 키트(QK-1415): 어디서든 Ctrl+Alt+K로 입력창만 있는 작은 창을 열고, 다시 누르면 닫는다.
    if(!smoke)globalShortcut.register('CommandOrControl+Alt+K',()=>{
      const kit=windows.get('작업실 키트');
      if(kit?.isFocused())kit.close();
      else openWindow(address+'kit','작업실 키트',{width:440,height:640,minWidth:360,minHeight:420,alwaysOnTop:true});
    });
    window.webContents.session.setPermissionRequestHandler((contents,permission,callback,details)=>{
      callback(permission==='clipboard-sanitized-write' && details.isMainFrame && URL.parse(contents.getURL())?.origin===new URL(address).origin);
    });
    if (smoke) window.webContents.once('did-finish-load',async()=>{
      try {
        const result=await window.webContents.executeJavaScript(`Promise.all([fetch('/api/health').then(r=>r.json()),fetch('/mascot.png').then(r=>r.ok),document.title,!!document.querySelector('a[href="#resume"]'),!!document.getElementById('taskFast'),fetch('/api/terminals').then(r=>r.ok)])`);
        if(result[0].service!=='agent-desk'||!result[1]||result[2]!=='작업실'||!result[3]||!result[4]||!result[5])throw Error('작업실 화면 또는 터미널 연결 검사 실패');
        console.log('Desktop smoke passed'); app.quit();
      } catch(error){console.error(error);app.exit(1);}
    });
  }).catch(error=>{
    if(smoke){console.error(error);app.exit(1);}
    else{dialog.showErrorBox('작업실 시작 실패',error.message);app.quit();}
  });
}
