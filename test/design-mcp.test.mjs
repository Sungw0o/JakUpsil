import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('디자인 MCP는 현재 요청을 읽고 유효한 제안만 별도 파일에 저장한다', t => {
  const dir = mkdtempSync(join(tmpdir(),'desk-mcp-test-'));
  const brief = join(dir,'brief.json'), proposal = join(dir,'proposal.json');
  t.after(() => { rmSync(brief,{force:true}); rmSync(proposal,{force:true}); rmdirSync(dir); });
  const draft = {eyebrow:'',heading:'초안',description:'',cta:'시작',background:'#15171b',accent:'#d2a679',layout:'left'};
  const saved = JSON.stringify({draft,request:'문구만 바꾸기'});
  writeFileSync(brief,saved);
  const request = (id,method,params) => ({jsonrpc:'2.0',id,method,params});
  const call = (id,name,args) => request(id,'tools/call',{name,arguments:args});
  const exchange = messages => {
    const command = fileURLToPath(new URL('../design-mcp.mjs',import.meta.url));
    const result = spawnSync(process.execPath,[command,dir],{input:messages.map(m=>JSON.stringify(m)).join('\n')+'\n',encoding:'utf8',timeout:4000});
    assert.equal(result.status,0,result.stderr);
    return result.stdout.trim().split('\n').map(line=>JSON.parse(line));
  };
  const [init,list,read,invalid] = exchange([
    request(1,'initialize',{protocolVersion:'2025-06-18'}), request(undefined,'notifications/initialized'), request(2,'tools/list'),
    call(3,'read_design_brief',{}), call(4,'submit_design_proposal',{...draft,background:'red'})
  ]);
  assert.equal(init.result.protocolVersion,'2025-06-18');
  assert.equal(list.result.tools.length,2);
  assert.equal(read.result.content[0].text,saved);
  assert.equal(invalid.result.isError,true);
  assert.equal(existsSync(proposal),false);
  const next = {...draft,heading:'새 헤드라인'};
  const [result] = exchange([call(5,'submit_design_proposal',next)]);
  assert.equal(result.result.isError,undefined);
  assert.deepEqual(JSON.parse(readFileSync(proposal,'utf8')),next);
  assert.equal(readFileSync(brief,'utf8'),saved);
});

test('디자인 파일은 레퍼런스로 시작하고 유효한 시안만 저장·삭제한다', async t => {
  const { createDesignFiles } = await import('../design-mcp.mjs');
  const dir = join(mkdtempSync(join(tmpdir(),'desk-files-test-')),'designs');
  t.after(() => rmSync(dirname(dir),{recursive:true,force:true}));
  const files = createDesignFiles(dir);
  assert.equal(files.list().length, 5);
  const design = {eyebrow:'',heading:'새 시안',description:'',cta:'',background:'#ffffff',accent:'#000000',layout:'center'};
  assert.equal(files.create('', design), null);
  assert.equal(files.create('빈 헤드라인', {...design,heading:' '}), null);
  assert.equal(files.create('잘못된 블록', design, {other:'용도'}), null);
  assert.equal(files.create('너무 긴 용도', design, {heading:'가'.repeat(171)}), null);
  const saved = files.create('  내 시안 ', design, {heading:'  주된 작업을 안내한다.  ',cta:'작업 시작'});
  assert.equal(saved.name, '내 시안');
  const legacy = files.list().find(file => file.name === '작업실 · Git 변경 검토');
  const { purposes, ...legacyRecord } = legacy;
  writeFileSync(join(dir,`${legacy.id}.json`), JSON.stringify(legacyRecord));
  const reopened = createDesignFiles(dir).list();
  assert.equal(reopened.length, 6, '이미 있는 폴더에는 레퍼런스를 다시 넣지 않는다');
  assert.deepEqual(reopened.find(file => file.id === saved.id).purposes, {heading:'주된 작업을 안내한다.',cta:'작업 시작'});
  assert.deepEqual(reopened.find(file => file.id === legacy.id).purposes, purposes);
  assert.equal(files.remove('../tasks'), false);
  assert.equal(files.remove(saved.id), true);
  assert.equal(files.list().some(file => file.id === saved.id), false);
});
