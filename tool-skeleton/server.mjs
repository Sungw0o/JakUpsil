// 이 PC에서만 여는 로컬 도구다. 루프백 주소에만 바인딩하고 자격 증명을 저장하지 않는다.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const page = readFileSync(new URL('./index.html', import.meta.url));
const json = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };

export function createTool() {
  return createServer((req, res) => {
    const pathname = req.url.replace(/^https?:\/\/[^/?]*/i, '').split('?')[0] || '/'; // new URL은 '//' 같은 주소에서 예외를 던져 서버를 끝낸다.
    if (req.method === 'GET' && pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' }); return res.end(page); }
    if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true });
    json(res, 404, { error: '없는 주소입니다.' });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4400);
  createTool().listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}`));
}
