import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createTool } from '../server.mjs';

test('루프백에서 화면과 상태 확인 주소를 연다', async t => {
  const server = createTool().listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.match(await (await fetch(base)).text(), /<html lang="ko">/);
  assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { ok: true });
});
