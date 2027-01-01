// containers.mjs가 작은 컨테이너 안에서 돌리는 문지기 두 개. 이 PC에서 직접 실행하지 않는다.
// proxy: 의존성을 받을 때 아래 저장소로만 내보낸다. gate: Testcontainers에 Docker 소켓 대신 DB만 띄울 수 있는 소켓을 준다.
import { chmodSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';

// ponytail: 공개 저장소만 연다. 사내 저장소가 필요해지면 폴더 설정으로 뺀다. github 쪽은 Gradle 배포 파일이 넘겨주는 주소다.
const hosts = new Set(['repo.maven.apache.org', 'repo1.maven.org', 'repo.spring.io', 'plugins.gradle.org', 'plugins-artifacts.gradle.org', 'services.gradle.org', 'downloads.gradle.org', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

function proxy() {
  http.createServer((req, res) => { res.writeHead(403); res.end(); }).on('connect', (req, socket, head) => {
    socket.on('error', () => {});
    const [host, port] = req.url.split(':');
    if (!hosts.has(host) || port !== '443') { console.log(`막음 ${req.url}`); return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
    const out = net.connect(443, host, () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); out.write(head); out.pipe(socket).pipe(out); });
    out.on('error', () => socket.destroy()); socket.on('close', () => out.destroy());
  }).listen(3128, '0.0.0.0');
}

// 적어 둔 요청만 넘기고, 컨테이너를 만드는 요청은 필요한 값만 골라 새로 쓴다. 폴더 연결·권한·네트워크는 무엇을 적어도 전달되지 않는다.
// ponytail: DB들이 한 네트워크를 함께 쓰므로 같은 포트를 쓰는 DB 두 개를 동시에 띄우지 못한다. 필요해지면 포트를 바꿔 중계한다.
// docker와 listen은 시험할 때만 바꾼다.
function gate({ target, labels, images, docker = '/var/run/docker.sock', listen = '/gate/docker.sock' }) {
  const allowed = new Set(images), ports = new Map(), execs = new Set();
  let making = 0; // 만드는 중인 것도 한도에 넣는다.
  const call = (method, path, body, headers = {}) => new Promise((done, failed) => {
    const data = body === undefined || Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request({ socketPath: docker, method, path, headers: { host: 'docker', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, done).on('error', failed);
    req.end(data);
  });
  const read = async stream => { const parts = []; let size = 0; for await (const part of stream) { if ((size += part.length) > 64 << 20) throw Error('요청이 너무 큽니다.'); parts.push(part); } return Buffer.concat(parts); };
  const parse = async stream => JSON.parse((await read(stream)).toString() || '{}');
  const send = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  const pass = (from, res) => { res.writeHead(from.statusCode, from.headers['content-type'] ? { 'content-type': from.headers['content-type'] } : {}); res.flushHeaders(); from.on('error', () => res.destroy()).pipe(res); res.on('close', () => from.destroy()); };
  const route = async (req, res) => {
    const [, version = '', path, query = ''] = /^(\/v\d+\.\d+)?(\/[^?]*)(\?.*)?$/.exec(req.url) || [], method = req.method;
    if (!path) return false;
    const own = /^\/containers\/([0-9a-f]{64})(?:\/([a-z]+))?$/.exec(path), id = own && ports.has(own[1]) ? own[1] : '', action = own?.[2] || '';
    if (['GET', 'HEAD'].includes(method) && path === '/_ping' || method === 'GET' && path === '/version') return pass(await call(method, version + path), res);
    if (method === 'GET' && path === '/info') {
      const info = await parse(await call('GET', `${version}/info`));
      return send(res, 200, Object.fromEntries(['ServerVersion', 'OperatingSystem', 'OSType', 'Architecture', 'NCPU', 'MemTotal'].map(key => [key, info[key]])));
    }
    // 목록은 이 PC의 것을 보여 주지 않고 비워 준다. Testcontainers가 끝날 때 하는 청소도 작업실이 대신하므로 했다고만 답한다.
    if (method === 'GET' && ['/images/json', '/containers/json'].includes(path)) return send(res, 200, []);
    if (method === 'POST' && /^\/(?:containers|networks|volumes|images)\/prune$/.test(path)) return send(res, 200, { SpaceReclaimed: 0 });
    const image = /^\/images\/(.+)\/json$/.exec(path)?.[1];
    if (method === 'GET' && image && allowed.has(decodeURIComponent(image))) return pass(await call('GET', `${version}/images/${decodeURIComponent(image)}/json`), res);
    if (method === 'POST' && path === '/containers/create') {
      const want = await parse(req), exposed = Object.keys(want.ExposedPorts || {});
      if (!allowed.has(want.Image)) return send(res, 403, { message: `작업실이 허용하지 않은 이미지입니다: ${want.Image}` });
      if (ports.size + making >= 5) return send(res, 403, { message: '테스트 하나에서 컨테이너는 5개까지 띄울 수 있습니다.' });
      const { Image, Env, Cmd, Entrypoint, User, WorkingDir } = want;
      making++;
      try {
        const made = await call('POST', `${version}/containers/create`, { Image, Env, Cmd, Entrypoint, User, WorkingDir, Labels: labels, HostConfig: {
          NetworkMode: `container:${target}`, Memory: 1 << 30, MemorySwap: 1 << 30, NanoCpus: 1e9, PidsLimit: 512, ShmSize: 256 << 20, Tmpfs: want.HostConfig?.Tmpfs,
          CapDrop: ['ALL'], CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'], SecurityOpt: ['no-new-privileges'] } });
        const data = await parse(made); if (made.statusCode === 201) ports.set(data.Id, exposed);
        return send(res, made.statusCode, data);
      } finally { making--; }
    }
    if (id && method === 'GET' && action === 'json') {
      const from = await call('GET', `${version}/containers/${id}/json`), data = await parse(from), bound = Object.fromEntries(ports.get(id).map(port => [port, [{ HostIp: '0.0.0.0', HostPort: port.split('/')[0] }]]));
      if (from.statusCode === 200) { data.NetworkSettings.Ports = bound; data.Config.ExposedPorts = Object.fromEntries(ports.get(id).map(port => [port, {}])); }
      return send(res, from.statusCode, data);
    }
    if (id && method === 'POST' && action === 'exec') {
      const { Cmd, Env, User, WorkingDir } = await parse(req), made = await call('POST', `${version}/containers/${id}/exec`, { AttachStdout: true, AttachStderr: true, Cmd, Env, User, WorkingDir }), data = await parse(made);
      if (data.Id) execs.add(data.Id);
      return send(res, made.statusCode, data);
    }
    if (id && method === 'PUT' && action === 'archive') return pass(await call('PUT', `${version}/containers/${id}/archive${query}`, await read(req), { 'content-type': 'application/x-tar' }), res);
    if (id && (method === 'GET' && action === 'logs' || method === 'POST' && ['start', 'stop', 'kill', 'wait'].includes(action) || method === 'DELETE' && !action)) {
      const from = await call(method, `${version}/containers/${id}${action && `/${action}`}${query}`);
      if (method === 'DELETE' && from.statusCode === 204) ports.delete(id);
      return pass(from, res);
    }
    const exec = /^\/exec\/([0-9a-f]{64})\/(start|json)$/.exec(path);
    if (exec && execs.has(exec[1]) && method === (exec[2] === 'start' ? 'POST' : 'GET')) return pass(await call(method, version + path, method === 'POST' ? { Detach: (await parse(req)).Detach === true, Tty: false } : undefined), res);
    return false;
  };
  http.createServer((req, res) => {
    route(req, res).then(done => { if (done === false) { console.log(`막음 ${req.method} ${req.url}`); send(res, 403, { message: `작업실이 허용하지 않은 Docker 요청입니다: ${req.method} ${req.url}` }); } })
      .catch(error => { if (res.headersSent) res.destroy(); else send(res, 500, { message: error.message }); });
  }).listen(listen, () => { if (process.platform !== 'win32') chmodSync(listen, 0o666); });
}

const [mode, options] = process.argv.slice(-2);
if (mode === 'proxy') proxy(); else gate(JSON.parse(options));
