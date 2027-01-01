import { packager } from '@electron/packager';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyAppFiles } from './app-files.mjs';

const here=dirname(fileURLToPath(import.meta.url));
const root=dirname(here);
const output=join(here,'dist');
// --sync: 패키징 없이 이미 만든 앱(resources/app)에 소스만 덮어쓴다. 손으로 복사하다 생성된 package.json을 덮어쓰는 실수를 막는다.
const sync=process.argv.includes('--sync');
const [platform=process.platform,arch=process.arch]=process.argv.slice(2).filter(arg=>arg!=='--sync');
if (!['win32','darwin'].includes(platform)||!['x64','arm64'].includes(arch)) throw Error('Use win32|darwin and x64|arm64');
const source=join(output,`source-${platform}-${arch}`);
mkdirSync(source,{recursive:true});
copyAppFiles(root,source);
cpSync(join(root,'node_modules'),join(source,'node_modules'),{recursive:true});
// 앱이 스스로 갱신할 때 어디까지 들어 있는지 안다.
const commit=execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim();
const manifest=JSON.parse(readFileSync(join(here,'package.json'),'utf8'));
writeFileSync(join(source,'package.json'),JSON.stringify({name:manifest.name,productName:'작업실',version:manifest.version,type:'module',main:'main.mjs',commit}));
if(sync){
  const app=join(output,`Workbench-${platform}-${arch}`,'resources','app');
  if(!existsSync(app))throw Error(`${app}이 없습니다. 먼저 npm run package로 앱을 만드세요.`);
  // 내용이 같은 파일은 건너뛴다. 실행 중인 서버가 잡고 있는 node-pty 바이너리를 덮어쓰다 막히지 않게 한다.
  const changed=(src,dest)=>{const a=statSync(src);if(a.isDirectory()||!existsSync(dest))return true;return a.size!==statSync(dest).size||!readFileSync(src).equals(readFileSync(dest))};
  // package.json에 적힌 커밋은 마지막에 넣는다. 중간에 막히면 새 버전으로 보이지 않고, 다시 실행하면 이어서 끝난다. Windows의 cpSync는 src 앞에 \\?\를 붙이므로 끝부분으로 비교한다.
  cpSync(source,app,{recursive:true,filter:(src,dest)=>!src.endsWith(join(basename(source),'package.json'))&&changed(src,dest)});
  cpSync(join(source,'package.json'),join(app,'package.json'));
  console.log(`동기화: ${app}\n작업실을 다시 열면 빌드가 바뀐 서버로 재시작합니다.`);
  process.exit(0);
}
const bundles=await packager({dir:source,out:output,name:'Workbench',platform,arch,electronVersion:manifest.devDependencies.electron,
  appBundleId:'local.workbench.desktop',asar:false,overwrite:true,prune:false,...(platform==='win32'?{icon:join(here,'app-icon.ico')}:{})});
if (!bundles.length) throw Error(`No package produced for ${platform}/${arch}`);
console.log(bundles.join('\n'));
