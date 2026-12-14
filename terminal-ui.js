(() => {
  const get=id=>document.getElementById(id);
  const section=get('terminalStudio');
  const grid=get('terminalGrid');
  const status=get('terminalStatus');
  const form=get('terminalForm');
  const dialog=get('terminalDialog');
  const panes=new Map();
  let initialized=false;
  let available=false;
  let layout='columns';
  try{layout=localStorage.getItem('agent-desk.terminal-layout')==='rows'?'rows':'columns';}catch{}
  grid.dataset.layout=layout;

  async function request(path='',data){
    const res=await fetch('/api/terminals'+path,data===undefined?{}:{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)
    });
    const value=await res.json();
    if(!res.ok)throw Error(value.error||'터미널 요청에 실패했습니다.');
    return value;
  }
  function statusMessage(message){status.textContent=message;}
  function fitVisible(){
    if(section.hidden)return;
    for(const {fit} of panes.values())fit.fit();
  }
  function addPane(info){
    if(panes.has(info.id))return;
    const pane=document.createElement('article');
    pane.className='terminal-pane';
    const bar=document.createElement('div');bar.className='terminal-pane-bar';
    const name=document.createElement('strong');name.textContent=info.name;name.title=info.cwd;
    const connection=document.createElement('span');connection.className='muted';connection.textContent='연결 중';
    const close=document.createElement('button');close.type='button';close.textContent='종료';
    close.setAttribute('aria-label',info.name+' 세션 종료');
    const viewport=document.createElement('div');viewport.className='terminal-viewport';
    bar.append(name,connection,close);pane.append(bar,viewport);grid.append(pane);
    const terminal=new window.Terminal({fontFamily:'SFMono-Regular, JetBrains Mono, Cascadia Mono, Consolas, monospace',fontSize:13,lineHeight:1.25,cursorBlink:true,
      scrollback:5000,theme:{background:'#191919',foreground:'#e6e6e4',cursor:'#2383e2',cursorAccent:'#191919',selectionBackground:'#2383e24d',
        black:'#2f2f2f',red:'#f28b82',green:'#6cc08b',yellow:'#e5b567',blue:'#6eb3f7',magenta:'#b695f8',cyan:'#5bc2c7',white:'#d4d3cf',
        brightBlack:'#8a8984',brightRed:'#ff9b93',brightGreen:'#8bd6a6',brightYellow:'#f0c980',brightBlue:'#8ec5fc',brightMagenta:'#cbb0fc',brightCyan:'#7dd6da',brightWhite:'#ffffff'}});
    const fit=new window.FitAddon.FitAddon();
    terminal.loadAddon(fit);
    terminal.open(viewport);
    const base='/'+info.id;
    const stream=new EventSource('/api/terminals'+base+'/stream');
    let ended=info.exitCode!==null;
    let sending=Promise.resolve();
    const setEnded=code=>{
      ended=true;terminal.options.disableStdin=true;connection.textContent='종료 '+code;
      stream.close();
    };
    stream.onopen=()=>{connection.textContent=ended?'종료 '+info.exitCode:'연결됨';};
    stream.onerror=()=>{if(!ended)connection.textContent='다시 연결 중';};
    stream.addEventListener('data',e=>terminal.write(JSON.parse(e.data)));
    stream.addEventListener('exit',e=>setEnded(JSON.parse(e.data)));
    stream.addEventListener('closed',()=>setEnded(''));
    terminal.onData(data=>{
      if(ended)return;
      for(let i=0;i<data.length;i+=8000){
        const chunk=data.slice(i,i+8000);
        sending=sending.then(()=>request(base+'/input',{data:chunk})).catch(error=>statusMessage(error.message));
      }
    });
    terminal.onResize(({cols,rows})=>{
      if(!ended)request(base+'/resize',{cols,rows}).catch(error=>{if(!ended)statusMessage(error.message);});
    });
    const observer=new ResizeObserver(()=>{if(!section.hidden)fit.fit();});
    observer.observe(viewport);
    close.onclick=async()=>{
      if(!ended&&!confirm(info.name+' 세션과 실행 중인 명령을 종료할까요?'))return;
      close.disabled=true;
      try{
        await request(base+'/close',{});
        stream.close();observer.disconnect();terminal.dispose();pane.remove();panes.delete(info.id);
        if(!panes.size)statusMessage('열린 터미널이 없습니다.');
      }catch(error){statusMessage(error.message);close.disabled=false;}
    };
    panes.set(info.id,{fit});
    fitVisible();
    if(!ended)terminal.focus();
  }
  function open(kind){
    form.reset();get('terminalFormKind').value=kind;
    dialog.querySelector('h2').textContent=kind==='ssh'?'SSH 연결':'새 터미널';
    const ssh=kind==='ssh';
    get('sshFields').hidden=!ssh;
    get('sshHost').required=ssh;
    get('terminalFormError').textContent='';
    dialog.showModal();
    get(ssh?'sshHost':'terminalCwd').focus();
  }
  get('newLocalTerminal').onclick=()=>open('local');
  get('newSshTerminal').onclick=()=>open('ssh');
  get('terminalDialogCancel').onclick=()=>dialog.close();
  get('terminalSplit').onclick=()=>{
    layout=layout==='columns'?'rows':'columns';
    grid.dataset.layout=layout;
    try{localStorage.setItem('agent-desk.terminal-layout',layout);}catch{}
    get('terminalSplit').textContent=layout==='columns'?'좌우 분할':'위아래 분할';
    fitVisible();
  };
  get('terminalSplit').textContent=layout==='columns'?'좌우 분할':'위아래 분할';
  form.onsubmit=async e=>{
    e.preventDefault();
    const values=Object.fromEntries(new FormData(form));
    const command={kind:values.kind,cwd:values.cwd.trim()};
    if(values.kind==='ssh'){
      Object.assign(command,{host:values.host.trim(),user:values.user.trim()});
      if(values.port)command.port=Number(values.port);
    }
    e.submitter.disabled=true;
    try{
      addPane(await request('',command));
      statusMessage('');dialog.close();
    }catch(error){get('terminalFormError').textContent=error.message;}
    finally{e.submitter.disabled=false;}
  };
  window.openTerminalStudio=async()=>{
    if(initialized){fitVisible();return;}
    initialized=true;
    try{
      const sessions=await request();
      if(!window.Terminal||!window.FitAddon)throw Error('터미널 화면 모듈을 읽지 못했습니다.');
      available=true;
      sessions.forEach(addPane);
      statusMessage(sessions.length?'':'열린 터미널이 없습니다.');
    }catch(error){statusMessage(error.message);}
    for(const id of ['newLocalTerminal','newSshTerminal','terminalSplit'])get(id).disabled=!available;
  };
})();
