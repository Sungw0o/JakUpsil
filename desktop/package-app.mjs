import { packager } from '@electron/packager';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here=dirname(fileURLToPath(import.meta.url));
const root=dirname(here);
const output=join(here,'dist');
// --sync: 패키징 없이 이미 만든 앱(resources/app)에 소스만 덮어쓴다. 손으로 복사하다 생성된 package.json을 덮어쓰는 실수를 막는다.
const sync=process.argv.includes('--sync');
const [platform=process.platform,arch=process.arch]=process.argv.slice(2).filter(arg=>arg!=='--sync');
if (!['win32','darwin'].includes(platform)||!['x64','arm64'].includes(arch)) throw Error('Use win32|darwin and x64|arm64');
const source=join(output,`source-${platform}-${arch}`);
mkdirSync(source,{recursive:true});
for(const file of ['server.mjs','workers.mjs','resources.mjs','build-id.mjs','verification.mjs','terminals.mjs','terminal-ui.js','diagnostics.mjs','design-mcp.mjs','orchestrator.mjs','ontology.mjs','pipelines.mjs','index.html','kit.html','favicon.svg','icon-design.svg','icon-quack.svg','icon-beanstack.svg','icon-resume.svg','mascot.png','worker-claude.png','worker-codex.png','worker-antigravity.png'])cpSync(join(root,file),join(source,file));
cpSync(join(root,'fonts'),join(source,'fonts'),{recursive:true});
cpSync(join(root,'tool-skeleton'),join(source,'tool-skeleton'),{recursive:true});
cpSync(join(root,'node_modules'),join(source,'node_modules'),{recursive:true});
for(const file of ['main.mjs','app-icon.png','icon-quack.png','icon-resume.png','icon-beanstack.png'])cpSync(join(here,file),join(source,file));
const manifest=JSON.parse(readFileSync(join(here,'package.json'),'utf8'));
writeFileSync(join(source,'package.json'),JSON.stringify({name:manifest.name,productName:'작업실',version:manifest.version,type:'module',main:'main.mjs'}));
if(sync){
  const app=join(output,`Workbench-${platform}-${arch}`,'resources','app');
  if(!existsSync(app))throw Error(`${app}이 없습니다. 먼저 npm run package로 앱을 만드세요.`);
  // 내용이 같은 파일은 건너뛴다. 실행 중인 서버가 잡고 있는 node-pty 바이너리를 덮어쓰다 막히지 않게 한다.
  const changed=(src,dest)=>{const a=statSync(src);if(a.isDirectory()||!existsSync(dest))return true;return a.size!==statSync(dest).size||!readFileSync(src).equals(readFileSync(dest))};
  cpSync(source,app,{recursive:true,filter:changed});
  console.log(`동기화: ${app}\n작업실을 다시 열면 빌드가 바뀐 서버로 재시작합니다.`);
  process.exit(0);
}
const bundles=await packager({dir:source,out:output,name:'Workbench',platform,arch,electronVersion:manifest.devDependencies.electron,
  appBundleId:'local.workbench.desktop',asar:false,overwrite:true,prune:false,...(platform==='win32'?{icon:join(here,'app-icon.ico')}:{})});
if (!bundles.length) throw Error(`No package produced for ${platform}/${arch}`);
console.log(bundles.join('\n'));
