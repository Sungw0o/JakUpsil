import { packager } from '@electron/packager';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here=dirname(fileURLToPath(import.meta.url));
const root=dirname(here);
const output=join(here,'dist');
const [platform=process.platform,arch=process.arch]=process.argv.slice(2);
if (!['win32','darwin'].includes(platform)||!['x64','arm64'].includes(arch)) throw Error('Use win32|darwin and x64|arm64');
const source=join(output,`source-${platform}-${arch}`);
mkdirSync(source,{recursive:true});
for(const file of ['server.mjs','build-id.mjs','verification.mjs','terminals.mjs','terminal-ui.js','diagnostics.mjs','design-mcp.mjs','orchestrator.mjs','index.html','favicon.svg','icon-design.svg','icon-quack.svg','icon-resume.svg','mascot.png','worker-claude.png','worker-codex.png','worker-antigravity.png'])cpSync(join(root,file),join(source,file));
cpSync(join(root,'fonts'),join(source,'fonts'),{recursive:true});
cpSync(join(root,'node_modules'),join(source,'node_modules'),{recursive:true});
for(const file of ['main.mjs','app-icon.png','icon-quack.png','icon-resume.png'])cpSync(join(here,file),join(source,file));
const manifest=JSON.parse(readFileSync(join(here,'package.json'),'utf8'));
writeFileSync(join(source,'package.json'),JSON.stringify({name:manifest.name,productName:'작업실',version:manifest.version,type:'module',main:'main.mjs'}));
const bundles=await packager({dir:source,out:output,name:'Workbench',platform,arch,electronVersion:manifest.devDependencies.electron,
  appBundleId:'local.workbench.desktop',asar:false,overwrite:true,prune:false,...(platform==='win32'?{icon:join(here,'app-icon.ico')}:{})});
if (!bundles.length) throw Error(`No package produced for ${platform}/${arch}`);
console.log(bundles.join('\n'));
