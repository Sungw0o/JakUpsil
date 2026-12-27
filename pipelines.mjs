// 파이프라인 템플릿. 단계마다 작업을 하나씩 만들어 워커에게 맡기고, 끝날 때마다 로컬 앱 API로 결과를 재서 통과해야 다음 단계를 연다.
// 워커 단계: request(item) 지시문, measure(api, item) 결과를 숫자로 잼, check(before, after) 통과면 '' 아니면 이유.
// 확인 단계: verify(api, ctx) 워커 없이 앞 단계 결과만 대조한다. passNote(before, after, checked)는 통과 문구를 바꾼다. checked는 프로젝트 테스트 결과(passed·no_tests·not_run)다.
// projectCheck: 워커가 끝나면 프로젝트 설정에 저장된 테스트(node·spring)를 돌려 통과해야 한다.
// more(p): 앞 단계 결과로 단계를 더 만든다(에이전트형 계획). keepReport: 통과한 보고서를 ctx.results로 넘긴다. group: 같은 group의 parallel 단계끼리 동시에 돈다.
// each(api, ctx)는 단계를 대상마다 나눈다. ctx.items[단계 id]는 그 단계가 맡았던 대상 목록이다.
// parallel: 같은 폴더라도 이 파이프라인의 같은 단계끼리는 동시에 돌린다. 대상마다 다른 파일만 쓰는 단계에만 켠다.
// approve: 워커가 끝나도 사람이 그 작업에서 '확인 완료'를 눌러야 통과한다. 승인된 결과(보고서)는 ctx.results[단계 id]로 다음 단계에 넘어간다.
// design: 디자인 툴 작업으로 맡긴다. design(ctx)가 시안 초안을 준다. worker·model: 단계를 맡길 AI와 모델을 고정한다(없으면 자동 배정).
// ctx에는 brief(시작할 때 입력창에 적은 내용), project(작업 폴더), id(파이프라인 id)도 들어 있다.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDesign } from './design-mcp.mjs';

const RESUME = 'http://127.0.0.1:4343';
const jobs = async api => (await api('/api/automation')).jobs || [];
const packIds = async api => ((await api('/api/interview/packs')).packs || []).map(pack => pack.id);
// 리쥬메 문서는 qmd 색인(resume)으로 찾게 한다. qmd 키워드 검색은 단어가 모두 들어간 문서만 찾는다.
const resumeSearch = ' 근거 문서는 `qmd search <단어> -c resume --files`로 찾고 `qmd get <qmd:// 경로>`로 읽을 수 있습니다. 검색은 회사 이름처럼 한두 단어로 하세요.';
const stars = job => job.fit?.stars || 0;
const companyDir = application => String(application.body || '').match(/applications\/companies\/([\w.-]+)\//)?.[1];

const collect = {
  id: 'collect', name: '공고 수집', criteria: '리쥬메 공고 수집이 끝나고 공고가 늘어난다.',
  request: () => `리쥬메 작업 공간 서버(${RESUME})로 공고 수집을 실행하세요. POST /api/automation/run 을 보내고, GET /api/automation 의 status가 실행 중이 아니게 될 때까지 기다린 뒤 공고가 몇 개 모였는지 보고하세요. 공고나 문서 파일을 직접 만들거나 고치지 마세요.`,
  measure: async api => (await jobs(api)).length,
  check: (before, after) => after > before ? '' : `공고 수가 ${before}개에서 늘지 않았습니다.`,
};
const draft = {
  id: 'draft', name: '이력서·자소서 초안', after: ['collect'], criteria: '고른 공고 하나의 초안 문서가 리쥬메에 생긴다.',
  // 아직 초안이 없는 공고 중 적합도가 가장 높은 하나. 리쥬메 자동 작성은 한 번에 하나만 돌아서 나누지 않는다.
  each: async api => (await jobs(api)).filter(job => !(job.documents || []).length).sort((a, b) => stars(b) - stars(a)).slice(0, 1).map(job => ({ key: job.url, label: job.company })),
  request: item => `리쥬메 작업 공간 서버(${RESUME})로 이 공고 하나의 이력서·자소서 초안을 쓰세요: ${item.key}\nPOST /api/automation/run 에 {"url":"${item.key}"}를 보내고, GET /api/automation 에서 이 공고의 documents가 생길 때까지 기다리세요. 다른 공고는 건드리지 마세요.`,
  measure: async (api, item) => ((await jobs(api)).find(job => job.url === item.key)?.documents || []).length,
  check: (before, after) => after > before ? '' : '이 공고의 초안 문서가 생기지 않았습니다.',
};
const pack = {
  id: 'pack', name: 'BeanStack 면접 팩', after: ['draft'], criteria: '고른 공고의 면접 팩을 BeanStack이 가져갈 수 있다.',
  each: async (api, ctx) => ctx.items.draft,
  request: item => `${item.label} 공고(${item.key})의 BeanStack 면접 팩을 저장소 지침(AGENTS.md의 "면접 팩" 항목)대로 applications/companies/<회사 id>/interview-pack.yaml 에 쓰세요. 방금 리쥬메에 생긴 초안과 이력서·포트폴리오만 근거로 쓰고, 다른 회사 폴더와 공통 색인 파일은 건드리지 마세요.${resumeSearch}`,
  measure: async api => (await packIds(api)).length,
  check: (before, after) => after > before ? '' : 'BeanStack이 가져갈 면접 팩이 늘지 않았습니다.',
};

// 병렬 예시: 서류 합격 이후인데 면접 팩이 없는 지원 건 2곳의 팩을 동시에 쓰고(나누기), BeanStack이 둘 다 가져갈 수 있는지 확인한다(모으기).
const packs = {
  id: 'packs', name: '면접 팩', parallel: true, criteria: '맡은 회사의 면접 팩을 BeanStack이 가져갈 수 있다.',
  each: async api => {
    const [{ applications = [] }, have] = await Promise.all([api('/api/applications'), packIds(api)]);
    return applications.filter(app => ['서류 합격', '면접'].includes(app.stage)).map(app => ({ key: companyDir(app), label: app.title.slice(0, 30) }))
      .filter(item => item.key && !have.includes(item.key)).slice(0, 2);
  },
  request: item => `applications/companies/${item.key}/interview-pack.yaml 에 ${item.label} 지원 건의 BeanStack 면접 팩을 저장소 지침(AGENTS.md의 "면접 팩" 항목)대로 쓰세요. 이 회사 폴더의 제출 서류와 이력서·포트폴리오만 근거로 쓰세요. 다른 작업이 동시에 다른 회사 팩을 쓰고 있으니 applications/companies/${item.key}/ 밖의 파일은 만들거나 고치지 마세요.${resumeSearch}`,
  measure: async (api, item) => (await packIds(api)).includes(item.key) ? 1 : 0,
  check: (before, after) => after > before ? '' : '이 회사의 면접 팩을 BeanStack이 가져갈 수 없습니다.',
};
const imported = {
  id: 'imported', name: 'BeanStack 가져오기 확인', after: ['packs'],
  verify: async (api, ctx) => {
    const have = await packIds(api), missing = ctx.items.packs.filter(item => !have.includes(item.key));
    return missing.length ? `면접 팩이 없습니다: ${missing.map(item => item.key).join(', ')}` : '';
  },
};

// 새 도구 찍어내기: 요구사항 → 디자인 툴 시안(사람 확인) → 정해진 뼈대 → 스킬로 구현 → 로컬 전용·테스트 확인.
// 뼈대 찍기와 마지막 확인은 AI 없이 작업실이 직접 한다.
const toolDir = ctx => join(ctx.project, `tool-${ctx.id.slice(0, 8)}`);
const read = file => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
const sections = ['## 대상', '## 핵심 행동', '## 화면', '## 완료 조건'];
// ponytail: 통과한 테스트 수만 센다. 테스트 품질은 build 단계의 리뷰 스킬에 맡긴다.
const testEnv = () => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; return env; }; // 작업실 자체 테스트 안에서 불러도 독립 실행으로 센다.
const passing = dir => new Promise(done => execFile(process.execPath, ['--test', '--test-reporter=tap'], { cwd: dir, env: testEnv(), timeout: 180_000, windowsHide: true },
  (error, stdout) => done(error ? -1 : Number(String(stdout).match(/^# pass (\d+)/m)?.[1] ?? -1))));
const reach = (host, port) => new Promise(done => {
  const socket = connect({ host, port, timeout: 1000 });
  const end = ok => { socket.destroy(); done(ok); };
  socket.once('connect', () => end(true)); socket.once('error', () => end(false)); socket.once('timeout', () => end(false));
});
// 소스 문구가 아니라 실제로 띄운 서버가 127.0.0.1에서만 연결을 받는지 본다. 127.0.0.2는 네트워크가 끊긴 PC에서도 전체 주소 바인딩을 드러낸다.
async function loopbackOnly(dir) {
  const port = await new Promise(done => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); }); });
  const child = spawn(process.execPath, ['server.mjs'], { cwd: realpathSync(dir), env: { ...testEnv(), PORT: String(port) }, stdio: 'ignore', windowsHide: true });
  const closed = new Promise(done => { child.once('close', done); child.once('error', done); });
  try {
    let up = false;
    for (const end = Date.now() + 10_000; !up && child.exitCode === null && Date.now() < end;) { up = await reach('127.0.0.1', port); if (!up) await new Promise(done => setTimeout(done, 100)); }
    if (!up) return 'server.mjs를 PORT로 정한 포트의 127.0.0.1에서 시작하지 못했습니다.';
    const others = ['127.0.0.2', ...Object.values(networkInterfaces()).flat().filter(item => !item.internal && !item.address.startsWith('fe80')).map(item => item.address)];
    const open = await Promise.all(others.map(host => reach(host, port)));
    return open.some(Boolean) ? 'server.mjs가 127.0.0.1이 아닌 주소에서도 연결을 받습니다.' : '';
  } finally { child.kill('SIGKILL'); await Promise.race([closed, new Promise(done => setTimeout(done, 5000).unref())]); } // 확인용 서버라 종료 처리를 기다리지 않는다. SIGTERM을 무시하는 서버가 파이프라인을 붙잡지 않게 한다.
}
const approved = ctx => validateDesign(JSON.parse(ctx.results.design?.[0] || 'null'));
const luminance = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const inkOn = hex => luminance(hex) > 0.179 ? '#000000' : '#ffffff';
const escapeHtml = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`).replace(/[\r\n]+/g, ' ');
const skeleton = join(dirname(fileURLToPath(import.meta.url)), 'tool-skeleton');
const skeletonFiles = ['package.json', 'server.mjs', 'index.html', join('test', 'tool.test.mjs')];

const spec = {
  id: 'spec', name: '요구사항', criteria: 'SPEC.md에 대상·핵심 행동·화면·완료 조건이 있다.',
  request: (item, ctx) => `새 로컬 도구의 요구사항을 ${join(toolDir(ctx), 'SPEC.md')} 에 쓰세요(폴더가 없으면 만드세요).\n만들 도구: ${ctx.brief}\n\n이 도구는 브라우저에서 여는 로컬 웹 도구입니다. Node 내장 http 서버(server.mjs, 127.0.0.1 전용)와 index.html 한 장으로 만들고 외부 패키지를 쓰지 않습니다. "## 화면"에는 웹 화면의 구성과 상태(빈 상태·오류 포함)를 쓰세요. 제목은 정확히 ${sections.map(s => `"${s}"`).join(', ')} 네 개를 쓰세요. 완료 조건은 node:test로 확인할 수 있는 문장으로 쓰세요. 되묻지 말고, 필요한 가정은 "## 대상" 아래에 적으세요. SPEC.md 말고는 파일을 만들거나 고치지 마세요.`,
  measure: (api, item, ctx) => { const text = read(join(toolDir(ctx), 'SPEC.md')); return sections.filter(s => text.includes(s)).length; },
  check: (before, after) => after === sections.length ? '' : `SPEC.md에 필요한 제목 ${sections.length}개 중 ${after}개만 있습니다.`,
};
const design = {
  id: 'design', name: '화면 시안', after: ['spec'], design: () => ({ eyebrow: '', heading: '', description: '', cta: '', background: '#ffffff', accent: '#1d4ed8', layout: 'left' }), approve: true, worker: 'claude', model: 'haiku',
  criteria: '디자인 툴에서 시안을 받고 사람이 확인한다.',
  request: (item, ctx) => `새 로컬 도구의 첫 화면 시안을 제안하세요. heading은 도구 이름, description은 무엇을 하는지 한 문장, cta는 핵심 행동 버튼 문구, eyebrow는 짧은 분류입니다. 배경과 강조색은 글자 대비 4.5:1 이상이 되게 고르세요.\n\n요구사항:\n${read(join(toolDir(ctx), 'SPEC.md')).slice(0, 3000)}`,
  measure: (api, item, ctx) => validateDesign(JSON.parse(ctx.report || 'null')) ? 1 : 0,
  check: (before, after) => after ? '' : '디자인 툴에서 유효한 시안을 받지 못했습니다.',
};
const stamp = {
  id: 'stamp', name: '뼈대 찍기', after: ['design'],
  verify: async (api, ctx) => {
    const look = approved(ctx), dir = toolDir(ctx);
    if (!look) return '확인된 시안이 없습니다.';
    const values = { ...look, slug: `tool-${ctx.id.slice(0, 8)}`, align: look.layout, center: look.layout === 'center' ? 'margin-inline:auto' : '', ink: inkOn(look.background), onAccent: inkOn(look.accent) };
    const files = skeletonFiles.map(file => [file, read(join(skeleton, file)).replace(/\{\{(\w+)\}\}/g, (_, key) => escapeHtml(values[key] ?? ''))]);
    // 찍은 뒤 테스트가 실패해 이어 가면 같은 파일이 이미 있다. 내용이 똑같으면 그대로 쓰고, 다르면 사용자 파일로 보고 덮어쓰지 않는다.
    const taken = files.filter(([file, text]) => existsSync(join(dir, file)) && read(join(dir, file)) !== text).map(([file]) => file);
    if (taken.length) return `이미 있는 파일을 덮어쓰지 않습니다: ${taken.join(', ')}`;
    for (const [file, text] of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    return await passing(dir) > 0 ? '' : '찍어낸 뼈대의 테스트가 통과하지 않습니다.';
  },
};
const build = {
  id: 'build', name: '기능 구현', after: ['stamp'], worker: 'claude', criteria: 'SPEC.md의 완료 조건마다 테스트가 있고 node --test가 통과한다.',
  request: (item, ctx) => `${toolDir(ctx)} 의 새 로컬 도구를 SPEC.md대로 완성하세요. 뼈대(server.mjs, index.html, test/tool.test.mjs)와 확인된 첫 화면 문구·색은 이미 들어 있으니 유지하세요.\n- 화면은 frontend-design 스킬, 테스트는 test-driven-development 스킬을 불러 쓰고, 끝나면 web-design-guidelines 스킬로 index.html을 점검해 고치세요.\n- SPEC.md의 완료 조건마다 test/ 아래 node:test 테스트를 추가하고, 그 폴더에서 node --test가 통과해야 합니다.\n- 서버는 127.0.0.1에만 바인딩하고 포트는 지금처럼 환경 변수 PORT를 따르세요. 외부 패키지를 설치하지 말고 자격 증명을 저장하지 마세요.\n- ${toolDir(ctx)} 밖의 파일은 만들거나 고치지 마세요.`,
  measure: (api, item, ctx) => existsSync(join(toolDir(ctx), 'package.json')) ? passing(toolDir(ctx)) : -1,
  check: (before, after) => after < 0 ? '테스트가 실패합니다.' : after > before ? '' : `테스트가 ${before}개에서 늘지 않았습니다.`,
};
const final = {
  id: 'final', name: '로컬 전용·테스트 확인', after: ['build'],
  verify: async (api, ctx) => {
    const dir = toolDir(ctx);
    return await loopbackOnly(dir) || (await passing(dir) > 0 ? '' : '테스트가 통과하지 않습니다.');
  },
};

// 에이전트형: 계획 AI가 목표를 1~5단계로 쪼개고(사람 확인), 작업실이 그 계획을 단계로 열어 실행한 뒤 마지막에 취합한다.
// 계획은 데이터일 뿐이다. 순서·동시 실행·통과 판정은 작업실 코드가 정한다.
// - after로 이어지지 않은 단계는 동시에 돌므로 고칠 파일(files)이 겹치면 계획을 받지 않는다.
// - 단계 통과 = 맡은 파일 내용이 실제로 바뀌었다(읽기만 하는 단계는 보고서가 있다). AI의 "다 했다"는 보지 않는다.
// - 워커는 계획 AI가 아니라 작업실이 실행 기록으로 고른다.
const planBlock = /```json\s*([\s\S]*?)```/gi;
const cleanPath = file => { const path = posix.normalize(String(file).replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/+$/, ''); return path === '.' ? '' : path; };
// Windows와 macOS는 대소문자만 다른 경로를 같은 파일로 본다.
const overlap = (x, y) => { const a = x.toLowerCase(), b = y.toLowerCase(); return a === '' || b === '' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); };
export function parsePlan(report) {
  const blocks = [...String(report || '').matchAll(planBlock)];
  if (!blocks.length) return { error: '보고서 끝에 계획 JSON 블록이 없습니다.' };
  let data; try { data = JSON.parse(blocks.at(-1)[1]); } catch { return { error: '계획 JSON을 읽지 못했습니다.' }; }
  const raw = Array.isArray(data?.steps) ? data.steps : null;
  if (!raw || raw.length < 1 || raw.length > 5) return { error: '단계는 1~5개여야 합니다.' };
  const steps = [];
  for (const step of raw) {
    const id = String(step?.id || ''), name = String(step?.name || '').trim().slice(0, 60), request = String(step?.request || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(id) || steps.some(s => s.id === id)) return { error: `단계 id "${id.slice(0, 30)}"가 비었거나 겹치거나 형식이 맞지 않습니다.` };
    if (!name || !request || request.length > 4000) return { error: `${id} 단계에 이름이나 지시가 없거나 지시가 너무 깁니다.` };
    const files = (Array.isArray(step.files) ? step.files : []).slice(0, 20).map(cleanPath);
    if (files.some(file => file === '..' || file.startsWith('../') || posix.isAbsolute(file) || /^[a-z]:/i.test(file))) return { error: `${id} 단계의 파일이 작업 폴더 밖을 가리킵니다.` };
    const after = Array.isArray(step.after) ? step.after.map(String) : [];
    const unknown = after.find(before => !steps.some(s => s.id === before));
    if (unknown !== undefined) return { error: `${id} 단계의 after "${unknown.slice(0, 30)}"는 앞에 나온 단계가 아닙니다.` };
    steps.push({ id, name, request, criteria: String(step.criteria || '').trim().slice(0, 300) || '단계 지시를 끝내고 결과를 보고한다.', files, after });
  }
  const before = id => { const seen = new Set(), stack = [id]; while (stack.length) { const current = stack.pop(); for (const prev of steps.find(s => s.id === current).after) if (!seen.has(prev)) { seen.add(prev); stack.push(prev); } } return seen; };
  for (const [i, a] of steps.entries()) for (const b of steps.slice(i + 1)) {
    if (before(b.id).has(a.id)) continue;
    const shared = a.files.find(x => b.files.some(y => overlap(x, y)));
    if (shared !== undefined) return { error: `${a.id}와 ${b.id}는 동시에 실행되는데 같은 파일(${shared || '폴더 전체'})을 고칩니다. after로 순서를 정하세요.` };
  }
  return { steps, concurrent: id => steps.some(other => other.id !== id && !before(other.id).has(id) && !before(id).has(other.id)) };
}
// 맡은 파일의 내용 지문. 폴더면 안의 파일을 모두 담는다(.git·node_modules 제외). 일부만 담은 지문은 변경을 놓치므로 한도를 넘으면 오류로 알린다.
export function fingerprint(project, files, limit = 5000) {
  const hash = createHash('sha1'), root = resolve(project);
  let count = 0;
  const add = path => {
    if (++count > limit) throw Error(`맡은 폴더의 파일이 ${limit}개를 넘어 변경을 확인할 수 없습니다. 계획에서 더 좁은 경로를 정하세요.`);
    const rel = path.slice(root.length);
    let info; try { info = statSync(path); } catch { hash.update(`${rel}\0없음\0`); return; }
    if (info.isDirectory()) { for (const name of readdirSync(path).sort()) if (name !== '.git' && name !== 'node_modules') add(join(path, name)); return; }
    hash.update(`${rel}\0`); hash.update(readFileSync(path)); hash.update('\0');
  };
  for (const file of files) { const path = resolve(root, file); if (path === root || path.startsWith(root + sep)) add(path); }
  return hash.digest('hex').slice(0, 12);
}
const clip = (text, size) => text.length > size ? `${text.slice(0, size)}\n…(뒤 생략)` : text;
const planStage = {
  id: 'plan', name: '계획 세우기', approve: true, worker: 'claude', criteria: '목표를 1~5단계로 나눈 계획을 보고서 끝 JSON으로 낸다.',
  request: (item, ctx) => `다음 목표를 여러 AI 워커에게 나눠 맡길 계획을 세우세요. 이 단계에서는 파일을 읽기만 하고 고치지 마세요.\n\n목표: ${ctx.brief}\n작업 폴더: ${ctx.project}\n\n규칙\n- 먼저 폴더 구조와 관련 파일을 읽고, 실제 경로로 계획하세요.\n- 단계는 1~5개입니다. 한 워커가 한 번에 끝낼 크기로 나누고, 나눌 이유가 없으면 1개로 두세요. 단계가 많을수록 비용이 늘어납니다.\n- files에는 그 단계가 고칠 파일이나 폴더를 작업 폴더 기준 상대 경로로 적으세요. 읽기만 하는 단계는 빈 목록입니다.\n- 앞 단계 결과가 필요하면 after에 그 단계 id를 적으세요. after로 이어지지 않은 단계는 동시에 실행되므로 files가 겹치면 안 됩니다.\n- request는 그 단계를 맡은 워커가 이것만 읽고 일할 수 있게 구체적으로 쓰세요. criteria는 끝났다고 볼 조건입니다.\n- 어느 AI가 맡을지는 작업실이 정합니다. 적지 마세요.\n\n보고서에는 사람이 읽을 계획 설명을 짧게 쓰고, 맨 끝에 아래 형식의 JSON 코드 블록 하나를 붙이세요.\n\n\`\`\`json\n{"steps":[{"id":"api","name":"목록 API 추가","request":"...","criteria":"...","files":["src/api.js"],"after":[]}]}\n\`\`\``,
  measure: (api, item, ctx) => { const plan = parsePlan(ctx.report); return plan.error || plan.steps.length; },
  check: (before, after) => typeof after === 'number' ? '' : after,
  passNote: (before, after) => `계획 ${after}단계`,
};
function planStages(report) {
  const plan = parsePlan(report);
  if (!plan.steps) return [];
  const steps = plan.steps.map(step => ({
    id: `step-${step.id}`, name: step.name, after: ['plan', ...step.after.map(id => `step-${id}`)], criteria: step.criteria, keepReport: true,
    ...(plan.concurrent(step.id) ? { parallel: true, group: 'steps' } : {}),
    request: (item, ctx) => {
      const earlier = step.after.map(id => `### ${plan.steps.find(s => s.id === id).name}\n${clip(String(ctx.results[`step-${id}`]?.[0] || ''), 3000)}`).join('\n\n');
      return `${step.request}\n\n전체 목표: ${ctx.brief}\n이 단계가 고칠 파일: ${step.files.length ? step.files.join(', ') : '없음(읽고 보고만 합니다)'}\n다른 단계가 맡은 파일은 고치지 마세요. 같은 폴더에서 다른 워커가 동시에 일하고 있을 수 있습니다.${earlier ? `\n\n앞 단계 보고\n\n${earlier}` : ''}`;
    },
    measure: (api, item, ctx) => step.files.length ? fingerprint(ctx.project, step.files) : (String(ctx.report || '').trim() ? '보고' : ''),
    check: (before, after) => after && after !== before ? '' : step.files.length ? `맡은 파일(${step.files.join(', ')})이 바뀌지 않았습니다.` : '보고서가 비어 있습니다.',
    passNote: () => step.files.length ? '맡은 파일이 바뀐 것을 확인' : '보고서 받음',
  }));
  const synth = {
    id: 'synth', name: '취합·점검', projectCheck: true, after: steps.map(step => step.id), keepReport: true, criteria: '단계 결과가 목표를 이뤘는지 점검하고 사람에게 줄 요약을 쓴다.',
    request: (item, ctx) => `여러 워커가 아래 목표를 단계별로 나눠 했습니다. 작업 폴더의 실제 파일을 확인해 단계 결과가 서로 맞물리는지, 목표를 이뤘는지 점검하세요. 테스트가 있으면 돌리고, 단계 사이에 어긋난 곳만 고치세요.\n\n목표: ${ctx.brief}\n\n${plan.steps.map(step => `### ${step.name}\n${clip(String(ctx.results[`step-${step.id}`]?.[0] || ''), 3000)}`).join('\n\n')}\n\n보고서는 사람이 읽을 요약으로 시작하고, 남은 문제가 있으면 숨기지 말고 적으세요.`,
    measure: (api, item, ctx) => String(ctx.report || '').trim() ? 1 : 0,
    check: (before, after) => after ? '' : '취합 보고서가 비어 있습니다.',
    passNote: (before, after, checked) => checked === 'passed' ? '취합 보고서 받음, 프로젝트 테스트 통과' :
      checked === 'no_tests' ? '취합 보고서 받음. 실행된 테스트가 없어 테스트는 확인하지 않음' : '취합 보고서 받음. 이 프로젝트에 저장된 테스트가 없어 테스트는 확인하지 않음',
  };
  return [...steps, synth];
}

export const pipelineTemplates = {
  'apply-prep': { name: '지원 준비', summary: '공고 수집 → 적합도 1위 공고 초안 → BeanStack 면접 팩. 단계마다 리쥬메에서 결과를 확인하고 다음 단계로 넘어갑니다.', base: RESUME, stages: [collect, draft, pack] },
  'new-tool': { name: '새 도구 찍어내기', brief: true, summary: '입력창에 적은 도구를 요구사항 → 디자인 툴 시안(확인 후 진행) → 정해진 뼈대 → Claude 구현(스킬 사용) → 로컬 전용·테스트 확인 순서로 만듭니다. 고른 폴더 아래 tool-로 시작하는 새 폴더에 만듭니다.', stages: [spec, design, stamp, build, final] },
  agentic: { name: 'AI 팀', brief: true, summary: '계획 AI가 목표를 1~5단계로 나누면 확인 후 실행합니다. 파일이 겹치지 않는 단계는 동시에 돌고, 마지막에 취합합니다.', stages: [planStage], more: p => planStages(p.stages.find(stage => stage.stage === 'plan' && stage.status === 'passed')?.result) },
  'packs-parallel': { name: '면접 팩 병렬 작성', summary: '면접 팩이 없는 서류 합격 지원 건 2곳을 동시에 쓰고, BeanStack이 둘 다 가져갈 수 있는지 확인합니다.', base: RESUME, stages: [packs, imported] },
};
