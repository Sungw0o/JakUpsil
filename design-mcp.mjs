import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const properties = {
  eyebrow: { type:'string', maxLength:36 }, heading: { type:'string', minLength:1, maxLength:80 },
  description: { type:'string', maxLength:220 }, cta: { type:'string', maxLength:24 },
  background: { type:'string', pattern:'^#[0-9a-fA-F]{6}$' }, accent: { type:'string', pattern:'^#[0-9a-fA-F]{6}$' },
  layout: { type:'string', enum:['left','center'] }
};
const keys = Object.keys(properties);
export function validateDesign(value, draft = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  for (const key of keys) {
    const field = value[key], rule = properties[key];
    if (typeof field !== 'string' || field.length > (rule.maxLength ?? 80) ||
        (rule.minLength && !draft && !field.trim()) || (rule.pattern && !new RegExp(rule.pattern).test(field)) ||
        (rule.enum && !rule.enum.includes(field))) return null;
  }
  return Object.fromEntries(keys.map(key=>[key,value[key]]));
}

const list = [
  { name:'read_design_brief', description:'Read the current design draft and the requested revision for this job.', inputSchema:{type:'object',properties:{},additionalProperties:false}, annotations:{readOnlyHint:true} },
  { name:'submit_design_proposal', description:'Save a complete proposed design for human review. Only the proposal is saved. This does not apply it to the draft.',
    inputSchema:{type:'object',properties,required:keys,additionalProperties:false}, annotations:{destructiveHint:false,idempotentHint:true,openWorldHint:false} }
];

export function designMcp(directory, message) {
  const { id, method, params } = message;
  if (id === undefined) return;
  const answer = result => ({jsonrpc:'2.0',id,result});
  const content = (text, isError = false) => answer({content:[{type:'text',text}], ...(isError ? {isError:true} : {})});
  if (method === 'initialize') {
    const versions = ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'];
    const protocolVersion = versions.includes(params?.protocolVersion) ? params.protocolVersion : '2025-06-18';
    return answer({protocolVersion,capabilities:{tools:{}},serverInfo:{name:'agent-desk-design',version:'1.0.0'}});
  }
  if (method === 'ping') return answer({});
  if (method === 'tools/list') return answer({tools:list});
  if (method === 'tools/call') {
    if (params?.name === 'read_design_brief') return content(readFileSync(join(directory,'brief.json'),'utf8'));
    if (params?.name === 'submit_design_proposal') {
      const proposal = validateDesign(params.arguments);
      if (!proposal) return content('Invalid design. Check the tool schema and submit all seven fields.',true);
      writeFileSync(join(directory,'proposal.json'),JSON.stringify(proposal),'utf8');
      return content('Proposal saved for human review.');
    }
    return content('Unknown design tool.',true);
  }
  return {jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.argv[2];
  for await (const line of createInterface({input:process.stdin,crlfDelay:Infinity})) {
    let message;
    try { message=JSON.parse(line); } catch {
      console.log(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}}));
      continue;
    }
    try {
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw Error('Invalid message');
      const response=designMcp(directory,message);
      if (response) console.log(JSON.stringify(response));
    } catch {
      console.log(JSON.stringify({jsonrpc:'2.0',id:message?.id ?? null,error:{code:-32603,message:'Design MCP could not process the request'}}));
    }
  }
}
