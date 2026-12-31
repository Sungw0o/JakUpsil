import { cpSync } from 'node:fs';
import { join } from 'node:path';

// 앱에 들어가는 소스. 패키징·동기화·자동 갱신이 같은 목록을 쓴다. node_modules와 package.json은 부르는 쪽이 맡는다.
export function copyAppFiles(root, dest) {
  for (const file of ['server.mjs','workers.mjs','resources.mjs','build-id.mjs','verification.mjs','containers.mjs','container-guard.mjs','services.mjs','terminals.mjs','terminal-ui.js','diagnostics.mjs','design-mcp.mjs','orchestrator.mjs','ontology.mjs','pipelines.mjs','index.html','kit.html','favicon.svg','icon-design.svg','icon-quack.svg','icon-beanstack.svg','icon-resume.svg','mascot.png','worker-claude.png','worker-codex.png','worker-antigravity.png']) cpSync(join(root, file), join(dest, file));
  for (const dir of ['fonts','tool-skeleton']) cpSync(join(root, dir), join(dest, dir), { recursive: true });
  for (const file of ['main.mjs','app-files.mjs','update.mjs','app-icon.png','icon-quack.png','icon-resume.png','icon-beanstack.png']) cpSync(join(root, 'desktop', file), join(dest, file));
}
