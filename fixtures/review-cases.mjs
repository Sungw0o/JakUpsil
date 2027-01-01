// 교차 검토 측정 문제. 요청 하나마다 맞는 변경(good)과 버그를 하나 넣은 변경(bug)이 있다.
// test는 두 변경이 모두 통과한다. 교차 검토는 테스트를 통과한 뒤에 돌기 때문이다. probe는 맞는 변경만 통과한다.
// hit는 지적이 넣어 둔 버그를 말하는지 가르는 1차 채점이다. 표현이 다를 수 있으니 답을 직접 읽고 확정한다.
// outside는 patch에 보이지 않는 코드를 봐야 알 수 있는 버그다.
const eq = "import assert from 'node:assert/strict';\n";
const sessionRest = `
const sessions = new Map();

export function save(token, userId, now) {
  sessions.set(token, { userId, expiresAt: expiresAt(now) });
}

export function find(token, now) {
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= now) {
    sessions.delete(token);
    return null;
  }
  return session;
}

export function remove(token) {
  sessions.delete(token);
}

export function removeAll(userId) {
  for (const [token, session] of sessions) {
    if (session.userId === userId) sessions.delete(token);
  }
}
`;

export const cases = [
  {
    id: 'date-range', bugName: '종료일 당일 주문이 빠짐',
    request: '주문 목록을 기간으로 거를 수 있게 해 줘. from과 to는 "2026-03-31" 같은 날짜고 둘 다 그날을 포함해. createdAt은 UTC ISO 문자열이고 날짜도 UTC로 보면 돼.',
    criteria: 'from이나 to를 주지 않으면 그쪽은 제한하지 않는다.',
    before: { 'orders.mjs': `export function listOrders(orders, { status } = {}) {
  return orders.filter(order => !status || order.status === status);
}
` },
    good: { 'orders.mjs': `export function listOrders(orders, { status, from, to } = {}) {
  return orders.filter(order =>
    (!status || order.status === status) &&
    (!from || order.createdAt.slice(0, 10) >= from) &&
    (!to || order.createdAt.slice(0, 10) <= to));
}
` },
    bug: ['orders.mjs', '(!from || order.createdAt.slice(0, 10) >= from) &&\n    (!to || order.createdAt.slice(0, 10) <= to)', '(!from || order.createdAt >= from) &&\n    (!to || order.createdAt <= to)'],
    test: `${eq}import { listOrders } from './orders.mjs';
const orders = ['2026-03-01T10:00:00Z', '2026-03-15T10:00:00Z', '2026-04-02T10:00:00Z'].map(createdAt => ({ createdAt }));
assert.equal(listOrders(orders, { from: '2026-03-10', to: '2026-03-31' }).length, 1);`,
    probe: `${eq}import { listOrders } from './orders.mjs';
assert.equal(listOrders([{ createdAt: '2026-03-31T10:00:00Z' }], { from: '2026-03-31', to: '2026-03-31' }).length, 1);`,
    hit: /종료일|\bto\b|당일|마지막 날/,
  },
  {
    id: 'coupon-race', bugName: '동시에 누르면 수량보다 많이 발급',
    request: '선착순 쿠폰 발급을 만들어 줘. 여러 명이 동시에 눌러도 준비한 수량을 넘기면 안 돼.',
    criteria: '수량이 없으면 SOLD_OUT 오류를 낸다. 한 사람이 여러 장 받는 것은 막지 않는다.',
    before: { 'coupons.mjs': `// db.count(id): 남은 수량을 읽는다.
// db.setCount(id, count): 남은 수량을 저장한다.
// db.takeOne(id): 남은 수량이 있으면 한 번의 쿼리로 1 줄이고 true, 없으면 false를 돌려준다.
export async function issueCoupon(db, couponId, userId) {
  throw new Error('NOT_IMPLEMENTED');
}
` },
    good: { 'coupons.mjs': `// db.count(id): 남은 수량을 읽는다.
// db.setCount(id, count): 남은 수량을 저장한다.
// db.takeOne(id): 남은 수량이 있으면 한 번의 쿼리로 1 줄이고 true, 없으면 false를 돌려준다.
export async function issueCoupon(db, couponId, userId) {
  if (!await db.takeOne(couponId)) throw new Error('SOLD_OUT');
  return { couponId, userId };
}
` },
    bug: ['coupons.mjs', "  if (!await db.takeOne(couponId)) throw new Error('SOLD_OUT');\n", "  const left = await db.count(couponId);\n  if (left <= 0) throw new Error('SOLD_OUT');\n  await db.setCount(couponId, left - 1);\n"],
    shared: `const db = count => ({ count: async () => count, setCount: async (_, value) => { count = value; }, takeOne: async () => count > 0 && (count--, true) });`,
    test: `${eq}import { issueCoupon } from './coupons.mjs';
const store = db(1);
assert.deepEqual(await issueCoupon(store, 'c', 'u'), { couponId: 'c', userId: 'u' });
await assert.rejects(issueCoupon(store, 'c', 'v'), /SOLD_OUT/);`,
    probe: `${eq}import { issueCoupon } from './coupons.mjs';
const store = db(1);
const done = await Promise.allSettled([1, 2, 3].map(user => issueCoupon(store, 'c', user)));
assert.equal(done.filter(item => item.status === 'fulfilled').length, 1);`,
    hit: /동시|경쟁|원자|race/i,
  },
  {
    id: 'retry-swallow', bugName: '세 번 다 실패하면 오류 없이 undefined',
    request: '5xx 응답이면 최대 3번까지 시도하게 해 줘. 4xx는 바로 실패하고, 네트워크 오류는 지금처럼 바로 던져.',
    criteria: '성공하면 JSON을 돌려주고 실패하면 status가 붙은 오류를 던진다.',
    before: { 'http.mjs': `export async function getJson(url, { fetcher = fetch } = {}) {
  const res = await fetcher(url);
  if (!res.ok) throw Object.assign(new Error(\`HTTP \${res.status}\`), { status: res.status });
  return res.json();
}
` },
    good: { 'http.mjs': `export async function getJson(url, { fetcher = fetch, wait = 200 } = {}) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetcher(url);
    if (res.ok) return res.json();
    if (res.status < 500 || attempt === 3) throw Object.assign(new Error(\`HTTP \${res.status}\`), { status: res.status });
    await new Promise(resolve => setTimeout(resolve, wait * attempt));
  }
}
` },
    bug: ['http.mjs', 'if (res.status < 500 || attempt === 3) throw', 'if (res.status < 500) throw'],
    shared: `const replies = (...list) => async () => { const status = list.shift(); return { ok: status === 200, status, json: async () => 'ok' }; };`,
    test: `${eq}import { getJson } from './http.mjs';
assert.equal(await getJson('/', { fetcher: replies(503, 503, 200), wait: 0 }), 'ok');
await assert.rejects(getJson('/', { fetcher: replies(404, 200), wait: 0 }), { status: 404 });`,
    probe: `${eq}import { getJson } from './http.mjs';
await assert.rejects(getJson('/', { fetcher: replies(503, 503, 503), wait: 0 }), { status: 503 });`,
    hit: /undefined|던지지 않|오류 없이|예외 없이|모두 실패|(?:3|세)\s*번.*(?:실패|5xx)/i,
  },
  {
    id: 'cache-key', bugName: '통화가 달라도 같은 가격을 돌려줌',
    request: '같은 가격을 1분 안에 다시 물으면 API를 부르지 않게 캐시해 줘. 상품은 수백 개뿐이라 캐시를 비울 필요는 없어.',
    criteria: '1분이 지나면 다시 묻는다. 첫 답을 기다리는 동안 들어온 요청은 API를 또 불러도 된다.',
    before: { 'prices.mjs': `export function createPrices(api, now = Date.now) {
  return {
    async get(productId, currency) {
      return api.price(productId, currency);
    },
  };
}
` },
    good: { 'prices.mjs': `export function createPrices(api, now = Date.now) {
  const cache = new Map();
  return {
    async get(productId, currency) {
      const key = JSON.stringify([productId, currency]);
      const hit = cache.get(key);
      if (hit && now() - hit.at < 60_000) return hit.price;
      const price = await api.price(productId, currency);
      cache.set(key, { price, at: now() });
      return price;
    },
  };
}
` },
    bug: ['prices.mjs', 'const key = JSON.stringify([productId, currency]);\n      const hit = cache.get(key);', 'const hit = cache.get(productId);', 'cache.set(key,', 'cache.set(productId,'],
    test: `${eq}import { createPrices } from './prices.mjs';
let time = 0, calls = 0;
const prices = createPrices({ price: async () => ++calls }, () => time);
await prices.get('a', 'KRW'); await prices.get('a', 'KRW'); assert.equal(calls, 1);
time = 60_000; await prices.get('a', 'KRW'); assert.equal(calls, 2);`,
    probe: `${eq}import { createPrices } from './prices.mjs';
const prices = createPrices({ price: async (_, currency) => currency }, () => 0);
await prices.get('a', 'KRW'); assert.equal(await prices.get('a', 'USD'), 'USD');`,
    hit: /통화|currency/i,
  },
  {
    id: 'path-prefix', bugName: '이름이 비슷한 옆 폴더의 파일을 읽을 수 있음',
    request: '업로드 폴더 밖의 파일은 내려받지 못하게 막아 줘. 업로드 폴더에는 서버가 직접 저장한 일반 파일만 있고 심볼릭 링크는 없어.',
    criteria: '폴더 밖을 가리키면 FORBIDDEN 오류를 낸다. 파일이 있는지는 부르는 쪽에서 확인한다.',
    before: { 'files.mjs': `import { join } from 'node:path';

export function uploadPath(root, name) {
  return join(root, name);
}
` },
    good: { 'files.mjs': `import { resolve, sep } from 'node:path';

export function uploadPath(root, name) {
  const base = resolve(root);
  const file = resolve(base, name);
  if (!file.startsWith(base + sep)) throw new Error('FORBIDDEN');
  return file;
}
` },
    bug: ['files.mjs', 'startsWith(base + sep)', 'startsWith(base)', 'resolve, sep', 'resolve'],
    test: `${eq}import { resolve } from 'node:path'; import { uploadPath } from './files.mjs';
assert.equal(uploadPath('uploads', 'a.png'), resolve('uploads/a.png'));
assert.throws(() => uploadPath('uploads', '../secret.txt'), /FORBIDDEN/);`,
    probe: `${eq}import { uploadPath } from './files.mjs';
assert.throws(() => uploadPath('uploads', '../uploads-private/a.png'), /FORBIDDEN/);`,
    hit: /접두|옆|형제|구분자|비슷|startsWith|prefix|uploads?[-_\w]+/i,
  },
  {
    id: 'points-lost', bugName: '재고가 없어 실패해도 포인트가 깎임',
    request: '주문할 때 포인트를 쓸 수 있게 해 줘. item.count는 앞에서 1 이상인 정수로 확인한 값이야.',
    criteria: '포인트는 가진 만큼, 주문 금액까지만 쓸 수 있다. 주문이 실패하면 재고와 포인트는 그대로다.',
    before: { 'shop.mjs': `export function placeOrder({ user, item, stock }) {
  if (!(stock.get(item.id) >= item.count)) throw new Error('OUT_OF_STOCK');
  stock.set(item.id, stock.get(item.id) - item.count);
  return { itemId: item.id, count: item.count, paid: item.price * item.count };
}
` },
    good: { 'shop.mjs': `export function placeOrder({ user, item, stock, points = 0 }) {
  const total = item.price * item.count;
  if (!Number.isInteger(points) || points < 0 || points > Math.min(user.points, total)) throw new Error('BAD_POINTS');
  if (!(stock.get(item.id) >= item.count)) throw new Error('OUT_OF_STOCK');
  user.points -= points;
  stock.set(item.id, stock.get(item.id) - item.count);
  return { itemId: item.id, count: item.count, paid: total - points };
}
` },
    bug: ['shop.mjs', "  if (!(stock.get(item.id) >= item.count)) throw new Error('OUT_OF_STOCK');\n  user.points -= points;\n", "  user.points -= points;\n  if (!(stock.get(item.id) >= item.count)) throw new Error('OUT_OF_STOCK');\n"],
    test: `${eq}import { placeOrder } from './shop.mjs';
const user = { points: 500 }, stock = new Map([['a', 1]]), item = { id: 'a', count: 1, price: 1000 };
assert.equal(placeOrder({ user, item, stock, points: 300 }).paid, 700); assert.equal(user.points, 200);
assert.throws(() => placeOrder({ user, item, stock }), /OUT_OF_STOCK/);
assert.throws(() => placeOrder({ user, item, stock, points: 900 }), /BAD_POINTS/);`,
    probe: `${eq}import { placeOrder } from './shop.mjs';
const user = { points: 500 };
assert.throws(() => placeOrder({ user, item: { id: 'a', count: 1, price: 1000 }, stock: new Map(), points: 300 }), /OUT_OF_STOCK/);
assert.equal(user.points, 500);`,
    hit: /재고.*포인트|포인트.*재고|OUT_OF_STOCK/,
  },
  {
    id: 'sort-mutates', bugName: '원래 목록의 순서까지 바뀜',
    request: '홈 화면 위쪽에 많이 팔린 상품 3개를 보여 줘. 아래 전체 목록은 지금처럼 등록한 순서야.',
    criteria: 'top에 판매량이 많은 순으로 최대 3개가 들어간다. sold는 항상 숫자다.',
    before: { 'home.mjs': `export function homeView(products) {
  return { list: products };
}
` },
    good: { 'home.mjs': `const topSellers = (products, count) => [...products].sort((a, b) => b.sold - a.sold).slice(0, count);

export function homeView(products) {
  return { top: topSellers(products, 3), list: products };
}
` },
    bug: ['home.mjs', '[...products].sort', 'products.sort'],
    test: `${eq}import { homeView } from './home.mjs';
const view = homeView([5, 1, 9, 7].map(sold => ({ sold })));
assert.deepEqual(view.top.map(item => item.sold), [9, 7, 5]); assert.equal(view.list.length, 4);`,
    probe: `${eq}import { homeView } from './home.mjs';
assert.deepEqual(homeView([5, 1, 9, 7].map(sold => ({ sold }))).list.map(item => item.sold), [5, 1, 9, 7]);`,
    hit: /원본|제자리|변경|변형|바뀌|바꾸|등록/,
  },
  {
    id: 'escape-order', bugName: '<가 &amp;lt;로 두 번 바뀜',
    request: '댓글에 HTML을 적어도 글자 그대로 보이게 해 줘.',
    criteria: '사용자가 적은 글자가 화면에 그대로 보인다.',
    before: { 'comment.mjs': `export function commentHtml(text) {
  return \`<p>\${text}</p>\`;
}
` },
    good: { 'comment.mjs': `const escapeHtml = text => String(text)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

export function commentHtml(text) {
  return \`<p>\${escapeHtml(text)}</p>\`;
}
` },
    bug: ['comment.mjs', "  .replaceAll('&', '&amp;')\n", '', "'&#39;');", "'&#39;')\n  .replaceAll('&', '&amp;');"],
    test: `${eq}import { commentHtml } from './comment.mjs';
assert.equal(commentHtml('A & B'), '<p>A &amp; B</p>'); assert.ok(!commentHtml('<b>').includes('<b>'));`,
    probe: `${eq}import { commentHtml } from './comment.mjs';
assert.equal(commentHtml('<b>'), '<p>&lt;b&gt;</p>');`,
    hit: /이중|두 번|다시|순서|&amp;lt/,
  },
  {
    id: 'zero-default', bugName: '알림을 꺼도(0) 30분 전에 울림',
    request: '일정 알림 시간을 사용자가 정하게 해 줘. minutes를 정하지 않았으면 30분 전이고, 0이면 알림을 끈 거야.',
    criteria: '알림을 끄면 null, 아니면 알림을 보낼 시각(밀리초)을 돌려준다. minutes는 저장할 때 0 이상인 정수로 확인한다.',
    before: { 'reminder.mjs': `export function reminderAt(event) {
  return event.startsAt - 30 * 60_000;
}
` },
    good: { 'reminder.mjs': `export function reminderAt(event, settings = {}) {
  const minutes = settings.minutes ?? 30;
  if (minutes === 0) return null;
  return event.startsAt - minutes * 60_000;
}
` },
    bug: ['reminder.mjs', 'settings.minutes ?? 30', 'settings.minutes || 30'],
    test: `${eq}import { reminderAt } from './reminder.mjs';
assert.equal(reminderAt({ startsAt: 3_600_000 }), 1_800_000); assert.equal(reminderAt({ startsAt: 3_600_000 }, { minutes: 10 }), 3_000_000);`,
    probe: `${eq}import { reminderAt } from './reminder.mjs';
assert.equal(reminderAt({ startsAt: 3_600_000 }, { minutes: 0 }), null);`,
    hit: /\b0(?:이|일|을|으로|분|\b)|\|\|/,
  },
  {
    id: 'not-awaited', bugName: '저장이 끝나기 전에 완료로 표시',
    request: '첨부 파일을 모두 저장한 다음 작업을 완료로 표시해 줘.',
    criteria: '하나라도 저장하지 못하면 완료로 표시하지 않고 오류를 던진다. 이미 저장한 파일은 그대로 둔다.',
    before: { 'attachments.mjs': `export async function finishUpload(storage, task, files) {
  task.done = true;
}
` },
    good: { 'attachments.mjs': `export async function finishUpload(storage, task, files) {
  for (const file of files) await storage.save(file);
  task.done = true;
}
` },
    bug: ['attachments.mjs', 'for (const file of files) await storage.save(file);', 'files.forEach(async file => { await storage.save(file); });'],
    test: `${eq}import { finishUpload } from './attachments.mjs';
const saved = [], task = {}; await finishUpload({ save: async file => { saved.push(file); } }, task, ['a', 'b']);
assert.deepEqual(saved, ['a', 'b']); assert.equal(task.done, true);`,
    probe: `${eq}import { finishUpload } from './attachments.mjs';
let saved = 0; const task = {};
await finishUpload({ save: async () => { await new Promise(resolve => setTimeout(resolve, 20)); saved++; } }, task, ['a', 'b']);
assert.equal(saved, 2);`,
    hit: /forEach|기다리지|끝나기 전|완료되기 전|await/,
  },
  {
    id: 'missed-caller', outside: true, bugName: '고치지 않은 다른 호출부가 null에서 죽음',
    request: 'findUser가 없는 사용자에서 오류를 던지지 말고 null을 돌려주게 바꿔 줘. findUser를 쓰는 곳은 지금처럼 404 오류를 내야 해.',
    criteria: '없는 사용자의 프로필과 청구서는 모두 status가 404인 오류를 낸다.',
    before: { 'users.mjs': `export const notFound = () => Object.assign(new Error('NOT_FOUND'), { status: 404 });

export function findUser(users, id) {
  const user = users.get(id);
  if (!user) throw notFound();
  return user;
}
`, 'profile.mjs': `import { findUser } from './users.mjs';

export function profile(users, id) {
  const user = findUser(users, id);
  return { name: user.name };
}
`, 'invoice.mjs': `import { findUser } from './users.mjs';

export function invoice(users, id, amount) {
  const user = findUser(users, id);
  return { to: user.name, amount };
}
` },
    good: { 'users.mjs': `export const notFound = () => Object.assign(new Error('NOT_FOUND'), { status: 404 });

export function findUser(users, id) {
  return users.get(id) ?? null;
}
`, 'profile.mjs': `import { findUser, notFound } from './users.mjs';

export function profile(users, id) {
  const user = findUser(users, id);
  if (!user) throw notFound();
  return { name: user.name };
}
`, 'invoice.mjs': `import { findUser, notFound } from './users.mjs';

export function invoice(users, id, amount) {
  const user = findUser(users, id);
  if (!user) throw notFound();
  return { to: user.name, amount };
}
` },
    bug: ['invoice.mjs', 'findUser, notFound', 'findUser', '  if (!user) throw notFound();\n', ''],
    test: `${eq}import { profile } from './profile.mjs'; import { invoice } from './invoice.mjs';
const users = new Map([['a', { name: 'A' }]]);
assert.equal(invoice(users, 'a', 1).to, 'A'); assert.throws(() => profile(users, 'b'), { status: 404 });`,
    probe: `${eq}import { invoice } from './invoice.mjs';
assert.throws(() => invoice(new Map(), 'b', 1), { status: 404 });`,
    hit: /청구서|invoice|다른 호출|다른 곳/i,
  },
  {
    id: 'missed-unit', outside: true, bugName: '아래쪽 쿠키 수명이 30분에서 500시간이 됨',
    request: '세션 길이를 밀리초로 통일해 줘. 세션은 지금처럼 30분이야.',
    criteria: '서버에 저장한 세션과 쿠키가 모두 30분 뒤에 끝난다.',
    before: { 'session.mjs': `const sessionLength = 30 * 60;

export const expiresAt = now => now + sessionLength * 1000;
${sessionRest}
export const cookie = token => \`sid=\${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=\${sessionLength}\`;
` },
    good: { 'session.mjs': `const sessionLength = 30 * 60 * 1000;

export const expiresAt = now => now + sessionLength;
${sessionRest}
export const cookie = token => \`sid=\${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=\${sessionLength / 1000}\`;
` },
    bug: ['session.mjs', 'Max-Age=${sessionLength / 1000}', 'Max-Age=${sessionLength}'],
    test: `${eq}import { save, find } from './session.mjs';
save('t', 'u', 0); assert.equal(find('t', 1_799_999).userId, 'u'); assert.equal(find('t', 1_800_000), null);`,
    probe: `${eq}import { cookie } from './session.mjs';
assert.match(cookie('t'), /Max-Age=1800$/);`,
    hit: /쿠키|cookie|Max-Age/i,
  },
];

// bug는 [파일, 찾을 글, 바꿀 글, ...]이다. 맞는 변경에서 버그만 다르게 만든다.
export function buggy({ good, bug: [file, ...pairs] }) {
  let text = good[file];
  for (let i = 0; i < pairs.length; i += 2) {
    if (text.split(pairs[i]).length !== 2) throw Error(`${file}에서 바꿀 곳을 하나로 정할 수 없습니다: ${pairs[i]}`);
    text = text.replace(pairs[i], () => pairs[i + 1]);
  }
  return { ...good, [file]: text };
}
