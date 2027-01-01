// 계속 떠 있는 컨테이너(꽥, BeanStack 등)를 묶음마다 켜고 끈다. 안 쓰는 묶음은 멈추고, 열면 다시 켠다.
// 멈출 때는 docker stop만 쓴다. 컨테이너와 볼륨은 지우지 않으므로 데이터가 그대로 남는다. 테스트용 컨테이너는 containers.mjs가 맡는다.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { docker as runDocker, ensureEngine } from './containers.mjs';

export const idleChoices = [0, 15, 30, 60]; // 분. 0은 자동으로 끄지 않는다.
const tightMinutes = 5; // 메모리가 모자랄 때
const isDatabase = image => /(?:^|\/)(?:postgres|mysql|mariadb|mongo|redis|rabbitmq|pgvector|postgis|elasticsearch|qdrant|chroma)(?:[:@]|$)/.test(image);
const bytes = text => { const [, value, unit] = /^([\d.]+)\s*([KMGT]?)i?B/i.exec(text) || [, 0, '']; return Math.round(value * 1024 ** ' KMGT'.indexOf(unit.toUpperCase() || ' ')); };
const own = value => Object.assign(Object.create(null), value); // 묶음 이름이 constructor여도 물려받은 값을 읽지 않는다.
const answers = url => fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'manual' }).then(res => { void res.body?.cancel(); return res.status < 500; }, () => false);

// 컨테이너가 받은 연결 수와, 이 PC에서 와서 지금 붙어 있는 연결. 짧은 요청은 연결 목록에 남지 않아 누적 수로 본다.
export function readUse(text, ports, gateways) {
  const rows = text.split('\n').filter(line => line.startsWith('Tcp:')).map(line => line.trim().split(/\s+/)), at = rows[0]?.indexOf('PassiveOpens') ?? -1;
  if (at < 0 || !rows[1]) return null;
  const open = ports.map(port => port.toString(16).toUpperCase().padStart(4, '0')), from = gateways.map(ip => ip.split('.').reverse().map(part => Number(part).toString(16).toUpperCase().padStart(2, '0')).join(''));
  const attached = text.split('\n').map(line => line.trim().split(/\s+/)).some(part => /^\d+:$/.test(part[0]) && part[3] === '01' && open.includes(part[1].split(':')[1]) && from.some(ip => part[2].split(':')[0].endsWith(ip)));
  return { opens: Number(rows[1][at]), attached };
}

// tools: [{ group, name, dir, url, port }]. group은 compose 프로젝트 이름이다. port({ env, inside })는 compose에서 바꿀 수 있는 포트의 환경 변수와 컨테이너 안의 포트다.
export function createServices({ file, tools = [], pressed = () => false, docker = runDocker, engine = ensureEngine, clock = Date.now, alive = answers, pause = delay }) {
  let saved = {}; try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 처음이거나 읽을 수 없으면 기본값을 쓴다. */ }
  const state = { minutes: idleChoices.includes(saved.minutes) ? saved.minutes : 30, auto: own(saved.auto), asleep: own(saved.asleep) };
  const save = () => { writeFileSync(file + '.tmp', JSON.stringify(state, null, 2)); renameSync(file + '.tmp', file); };
  const seen = new Map(), busy = new Map(), tool = group => tools.find(item => item.group === group), isAuto = group => state.auto[group] ?? Boolean(tool(group));
  const must = async (what, args, options) => { const result = await docker(args, options); if (result.code !== 0) throw Error(`${what}: ${result.output.trim().split('\n').at(-1).slice(0, 200)}`); return result.output; };

  // 떠 있는 컨테이너를 compose 프로젝트별로 묶는다. 엔진이 꺼져 있으면 null이다.
  const running = async () => {
    const result = await docker(['ps', '--no-trunc', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "agent-desk.run"}}\t{{.Label "agent-desk.owner"}}'], { limitMs: 15_000 });
    if (result.code !== 0) return null;
    const groups = new Map();
    for (const line of result.output.split('\n').filter(item => item.includes('\t'))) {
      const [id, name, image, published, project, run, owner] = line.split('\t'), test = Boolean(run || owner), group = test ? 'agent-desk' : project || name;
      if (!groups.has(group)) groups.set(group, { group, test, items: [] });
      groups.get(group).items.push({ id, name, image, database: isDatabase(image), ports: [...new Set([...published.matchAll(/->(\d+)\/tcp/g)].map(match => Number(match[1])))] });
    }
    return groups;
  };
  // 밖으로 연 포트에 새 연결이 왔는지 본다. DB는 같은 묶음의 앱이 늘 붙어 있으므로 이 PC에서 직접 붙은 연결만 센다. 알 수 없으면 쓰는 중으로 본다.
  const used = async (items, last) => {
    const fronts = items.filter(item => item.ports.length), opens = {};
    if (!fronts.length) return { used: true, opens };
    const flags = await Promise.all(fronts.map(async item => {
      const [text, networks] = await Promise.all([docker(['exec', item.id, 'cat', '/proc/net/snmp', '/proc/net/tcp', '/proc/net/tcp6'], { limitMs: 10_000 }), docker(['inspect', item.id, '--format', '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}'], { limitMs: 10_000 })]);
      const use = readUse(text.output, item.ports, networks.output.split(/\s+/).filter(Boolean));
      if (!use || networks.code !== 0) return true;
      opens[item.id] = use.opens;
      return use.attached || !item.database && last?.[item.id] !== use.opens;
    }));
    return { used: flags.some(Boolean), opens };
  };

  // 적어 둔 컨테이너 가운데 아직 있는 것. 다른 곳에서 지우거나 새로 만들어 번호가 바뀐 것은 빠진다. 알 수 없으면 모두 있다고 본다.
  const existing = async ids => { const result = await docker(['ps', '-a', '--no-trunc', '--format', '{{.ID}}'], { limitMs: 15_000 }), all = new Set(result.output.split(/\s+/)); return result.code === 0 ? ids.filter(id => all.has(id)) : ids; };
  const stop = async (group, why) => {
    const found = (await running())?.get(group);
    if (!found) return;
    if (found.test) throw Error('테스트용 컨테이너는 작업을 중단하면 함께 멈춥니다.');
    const [apps, databases] = [false, true].map(kind => found.items.filter(item => item.database === kind).map(item => item.id)), before = state.asleep[group];
    // 멈추다 실패해도 이미 멈춘 것을 다시 켤 수 있게 먼저 적는다. 앞서 다 멈추지 못했으면 그때 멈춘 것과 합친다.
    const merge = async (old = [], now) => [...new Set([...old.length ? await existing(old) : [], ...now])];
    state.asleep[group] = { databases: await merge(before?.databases, databases), apps: await merge(before?.apps, apps), why, at: new Date(clock()).toISOString() }; save();
    for (const ids of [apps, databases]) if (ids.length) await must('컨테이너를 멈추지 못했습니다', ['stop', ...ids], { limitMs: 60_000 });
    seen.delete(group);
  };
  const settled = async (check, limitMs) => { for (const end = clock() + limitMs; ;) { if (await check()) return true; if (clock() >= end) return false; await pause(1000); } };
  // 사용자가 다른 포트로 띄워 뒀으면 그 주소를 쓴다. 꺼진 컨테이너에서도 읽고, 아직 없거나 읽을 수 없으면 기본 주소다.
  const address = async item => {
    if (!item.port) return item.url;
    const made = await docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${item.group}`], { limitMs: 5000 }), ids = made.code === 0 ? made.output.split(/\s+/).filter(Boolean) : [];
    const found = ids.length ? await docker(['inspect', ...ids, '--format', '{{json .HostConfig.PortBindings}}'], { limitMs: 5000 }) : null;
    const ports = found?.code === 0 ? found.output.split('\n').map(line => { try { return JSON.parse(line)?.[`${item.port.inside}/tcp`]?.[0]?.HostPort; } catch { return ''; } }) : [];
    return Object.assign(new URL(item.url), { port: ports.find(port => /^[1-9]\d*$/.test(port)) || new URL(item.url).port }).href;
  };
  const composeUp = (item, url) => must(`${item.name} 컨테이너를 켜지 못했습니다`, ['compose', 'up', '-d'], { cwd: item.dir, env: item.port && { [item.port.env]: new URL(url).port || '80' }, limitMs: 10 * 60_000 });
  const start = async group => {
    const item = tool(group), rest = state.asleep[group]; let url = item && await address(item);
    if (item && await alive(url)) {
      if (!rest) return;
      // 밖에서 앱만 켰을 수 있다. 함께 꺼 둔 나머지도 켠 뒤에 기록을 지운다. 이미 켜진 것은 그대로다.
      for (const ids of [await existing(rest.databases), await existing(rest.apps)]) if (ids.length) await must('함께 꺼 둔 컨테이너를 켜지 못했습니다', ['start', ...ids]);
      delete state.asleep[group]; save(); return;
    }
    if (!rest && !item) throw Error('작업실이 멈춘 컨테이너만 다시 켤 수 있습니다.');
    if (!await engine(240_000)) throw Error('컨테이너 엔진을 켜지 못했습니다. Docker Desktop이나 OrbStack을 켠 뒤 다시 시도하세요.');
    if (item) url = await address(item); // 엔진이 꺼져 있었으면 이제 읽을 수 있다.
    if (rest) try {
      // DB가 준비된 뒤에 앱을 켠다.
      if (rest.databases.length) {
        await must('DB를 켜지 못했습니다', ['start', ...rest.databases]);
        await settled(async () => !/starting/.test((await docker(['inspect', ...rest.databases, '--format', '{{if .State.Health}}{{.State.Health.Status}}{{end}}'])).output), 60_000);
      }
      if (rest.apps.length) await must('컨테이너를 켜지 못했습니다', ['start', ...rest.apps]);
    } catch (error) { if (!item) throw error; await composeUp(item, url); } // 그 사이에 다시 만들어 번호가 바뀌었다.
    else await composeUp(item, url);
    if (item && !await settled(() => alive(url), 90_000)) {
      // 떠 있는데 응답이 없으면 한 번만 다시 시작한다.
      const apps = (await running())?.get(group)?.items.filter(one => !one.database).map(one => one.id) || [];
      if (apps.length) await must('컨테이너를 다시 시작하지 못했습니다', ['restart', ...apps], { limitMs: 60_000 });
      if (!await settled(() => alive(url), 90_000)) throw Error(`${item.name} 컨테이너가 켜졌지만 응답하지 않습니다. Docker에서 로그를 확인하세요.`);
    }
    delete state.asleep[group]; seen.set(group, { at: clock() }); save();
  };
  // 같은 묶음의 켜기와 끄기가 겹치지 않게 차례로 하고, 같은 일을 하는 중이면 함께 기다린다.
  const inTurn = (group, action, work) => {
    const now = busy.get(group);
    if (now?.action === action) return now.done;
    const done = (now ? now.done.catch(() => {}) : Promise.resolve()).then(work).finally(() => { if (busy.get(group)?.done === done) busy.delete(group); });
    busy.set(group, { action, done, stop: action === 'stop' ? done : now?.stop }); return done; // stop은 대기열에 있는 마지막 끄기다.
  };

  const services = {
    start: group => inTurn(group, 'start', () => start(group)),
    stop: (group, why = '직접 끔') => inTurn(group, 'stop', () => stop(group, why)),
    // 자동으로 꺼 둔 것만 깨운다. 꽥에 기록할 일이 생겼을 때처럼 화면을 열지 않고 쓸 때 부른다.
    // 대기열에 끄기가 있으면 뒤에 켜기가 예약돼 있어도 다 꺼진 뒤에 본다. 처음 켜는 것은 이미지를 만드느라 오래 걸릴 수 있어 기다리지 않는다.
    wake: async group => { await busy.get(group)?.stop?.catch(() => {}); if (state.asleep[group]) await services.start(group); },
    // 앱을 열 때 도구를 켠다. 안 써서 꺼 둔 것은 열 때까지 그대로 둔다.
    launch: () => Promise.all(tools.filter(item => existsSync(join(item.dir, 'docker-compose.yml')) && !state.asleep[item.group]).map(item => services.start(item.group).catch(error => console.warn(error.message)))),
    configure({ minutes, group, auto }) { if (minutes !== undefined) state.minutes = minutes; if (group !== undefined) state.auto[group] = auto; save(); },
    // 도구마다 지금 쓰는 주소. 화면과 데스크톱 앱이 이 주소로 연다.
    urls: async () => Object.fromEntries(await Promise.all(tools.map(async item => [item.group, new URL(await address(item)).origin]))),
    known: async group => Boolean(state.asleep[group] || tool(group) || (await running())?.has(group)),
    async tick() {
      if (!state.minutes || !tools.length && !Object.values(state.auto).includes(true)) return;
      const groups = await running(); if (!groups) return;
      // 다른 곳에서 켰으면 기록을 지운다. 일부만 켜졌으면 나머지를 다시 켤 수 있게 남긴다.
      for (const [group, rest] of Object.entries(state.asleep)) if (groups.has(group) && !busy.has(group)) {
        const up = new Set(groups.get(group).items.map(item => item.id)), down = [...rest.databases, ...rest.apps].filter(id => !up.has(id));
        if ((!down.length || !(await existing(down)).length) && !busy.has(group) && state.asleep[group] === rest) { delete state.asleep[group]; save(); } // 기다리는 사이에 다시 껐으면 새 기록이다.
      }
      for (const { group, test, items } of groups.values()) {
        if (test || !isAuto(group) || busy.has(group)) continue;
        const last = seen.get(group), use = await used(items, last?.opens), at = use.used || !last ? clock() : last.at;
        seen.set(group, { at, opens: use.opens });
        const limit = pressed() ? Math.min(tightMinutes, state.minutes) : state.minutes;
        if (clock() - at >= limit * 60_000) await services.stop(group, pressed() ? '메모리가 모자라 끔' : `${limit}분 동안 쓰지 않아 끔`).catch(error => console.warn(error.message));
      }
    },
    async view() {
      const [groups, stats] = await Promise.all([running(), docker(['stats', '--no-stream', '--no-trunc', '--format', '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}'], { limitMs: 15_000 })]);
      const load = new Map(stats.output.split('\n').map(line => line.split('\t')).filter(part => part.length === 3).map(([id, cpu, memory]) => [id, { cpu: parseFloat(cpu) / cpus().length, memory: bytes(memory) }]));
      const label = group => tool(group)?.name || (group === 'agent-desk' ? 'AI 작업 테스트' : group), sum = (items, key) => items.reduce((total, item) => total + (load.get(item.id)?.[key] || 0), 0);
      const shown = [...groups?.values() || []].map(({ group, test, items }) => ({ group, name: label(group), state: busy.get(group)?.action || 'running', test, count: items.length, cpu: Math.round(sum(items, 'cpu')), memory: sum(items, 'memory'), auto: isAuto(group), idle: seen.has(group) ? Math.floor((clock() - seen.get(group).at) / 60_000) : 0 }));
      for (const [group, rest] of Object.entries(state.asleep)) if (!groups?.has(group)) shown.push({ group, name: label(group), state: busy.get(group)?.action || 'asleep', test: false, count: rest.apps.length + rest.databases.length, cpu: 0, memory: 0, auto: isAuto(group), why: rest.why });
      return { engine: groups !== null, minutes: state.minutes, tight: pressed() ? tightMinutes : 0, groups: shown.sort((a, b) => b.memory - a.memory) };
    },
  };
  return services;
}
