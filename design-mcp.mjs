import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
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

// 처음 열 때 넣는 레퍼런스 시안. 문구는 작업실·꽥·리쥬메의 실제 기능만 쓴다.
const references = [
  ['작업실 · Git 변경 검토', {eyebrow:'작업실', heading:'Git 변경 검토', description:'수정된 파일 목록과 Git diff를 확인합니다.', cta:'변경 파일 보기', background:'#0a0a0a', accent:'#ffffff', layout:'left'}],
  ['작업실 · 작업 요청', {eyebrow:'작업실', heading:'요청부터 검증까지 한 작업에서', description:'워커에 작업을 맡기고 실행 기록과 검증 결과를 같은 화면에서 확인합니다.', cta:'새 작업', background:'#0f172a', accent:'#38bdf8', layout:'left'}],
  ['작업실 · 인수인계', {eyebrow:'작업실', heading:'끊긴 작업을 이어받기', description:'보고서와 변경 파일, 실행 이력을 Markdown 인수인계 문서로 복사합니다.', cta:'인수인계 복사', background:'#ecfdf5', accent:'#047857', layout:'center'}],
  ['꽥 · 티켓과 지식', {eyebrow:'꽥', heading:'티켓과 지식을 한곳에서', description:'개발 이슈를 티켓으로 관리하고 해결한 방법을 지식 문서로 남깁니다.', cta:'이슈 보기', background:'#fffbeb', accent:'#1d4ed8', layout:'left'}],
  ['리쥬메 · 지원 현황', {eyebrow:'리쥬메', heading:'이력서와 지원 현황을 한 화면에서', description:'경험 카드로 이력서를 쓰고 공고별 지원 단계를 관리합니다.', cta:'지원 현황 열기', background:'#ffffff', accent:'#4338ca', layout:'center'}]
];
const fileId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const purposeKeys = ['eyebrow', 'heading', 'description', 'cta'];
const referencePurposes = [
  ['작업실 화면임을 알린다.', '검토자가 현재 변경을 살필 수 있다고 안내한다.', '변경 파일 목록과 Git diff를 확인할 수 있다고 설명한다.', '변경 파일 목록을 열게 한다.'],
  ['작업실 화면임을 알린다.', '작업 요청부터 검증까지 이어지는 흐름을 알린다.', '실행 기록과 검증 결과를 어디서 확인하는지 알려 준다.', '첫 작업 요청을 시작하게 한다.'],
  ['작업실 화면임을 알린다.', '중단된 작업을 넘겨받을 수 있다고 알린다.', '인수인계에 포함되는 보고서와 변경 파일, 실행 이력을 알린다.', '인수인계 내용을 복사하게 한다.'],
  ['꽥 화면임을 알린다.', '개발 이슈와 관련 지식을 한곳에서 찾을 수 있다고 안내한다.', '티켓 기록을 문제 해결 문서로 이어가는 흐름을 보여 준다.', '이슈 목록을 열게 한다.'],
  ['리쥬메 화면임을 알린다.', '지원자가 이력서와 공고별 지원 단계를 살필 수 있다고 알린다.', '경험 카드와 지원 단계가 어떻게 쓰이는지 안내한다.', '지원 현황을 열게 한다.']
];

function purposesForReference(name, design) {
  const index = references.findIndex(([label, sample]) => name === label && keys.every(key => design[key] === sample[key]));
  if (index === -1) return {};
  return Object.fromEntries(purposeKeys.map((key, i) => [key, referencePurposes[index][i]]));
}

function validatePurposes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).some(key => !purposeKeys.includes(key))) return null;
  const entries = Object.entries(value);
  if (entries.some(([, purpose]) => typeof purpose !== 'string' || purpose.length > 170)) return null;
  return Object.fromEntries(entries.map(([key, purpose]) => [key, purpose.trim()]));
}

export function createDesignFiles(directory) {
  const write = record => {
    const file = join(directory, `${record.id}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(record, null, 2), 'utf8');
    renameSync(`${file}.tmp`, file);
    return record;
  };
  const create = (name, value, purposes = {}) => {
    const design = validateDesign(value);
    const validated = validatePurposes(purposes);
    if (typeof name !== 'string' || !name.trim() || name.length > 60 || !design || !validated) return null;
    return write({id:randomUUID(), name:name.trim(), design, purposes:validated, updatedAt:new Date().toISOString()});
  };
  if (!existsSync(directory)) {
    mkdirSync(directory, {recursive:true});
    for (const [name, design] of references) create(name, design, purposesForReference(name, design));
  }
  return {
    list: () => readdirSync(directory).filter(name => name.endsWith('.json')).flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(directory, name), 'utf8'));
        const design = validateDesign(record.design);
        return design && fileId.test(record.id) && typeof record.name === 'string' ?
          [{...record, design, purposes:validatePurposes(record.purposes) ?? purposesForReference(record.name, design)}] : [];
      } catch { return []; }
    }).sort((a, b) => a.name.localeCompare(b.name, 'ko')),
    create,
    remove: id => {
      if (!fileId.test(id) || !existsSync(join(directory, `${id}.json`))) return false;
      rmSync(join(directory, `${id}.json`));
      return true;
    }
  };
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
