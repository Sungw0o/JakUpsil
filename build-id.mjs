import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const hash = createHash('sha256');
for (const file of ['server.mjs', 'verification.mjs', 'containers.mjs', 'container-guard.mjs', 'services.mjs', 'orchestrator.mjs', 'ontology.mjs', 'pipelines.mjs', 'workers.mjs', 'resources.mjs', 'index.html', 'terminal-ui.js', 'terminals.mjs', 'diagnostics.mjs', 'design-mcp.mjs']) {
  hash.update(readFileSync(new URL(file, import.meta.url)));
}
export const buildId = hash.digest('hex').slice(0, 16);
