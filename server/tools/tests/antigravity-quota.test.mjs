// Antigravity 配额：hub 文件发现 + 带 CSRF 令牌请求 + agy -p /usage 限频。运行：node tools/tests/antigravity-quota.test.mjs
import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import http from 'node:http'; import { spawnSync } from 'node:child_process';
const ag = await import(new URL('../../adapters/antigravity.mjs', import.meta.url).href);

const D = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-quota-'));
const dirA = path.join(D, 'antigravity', 'daemon'), dirB = path.join(D, 'antigravity-cli', 'daemon');
fs.mkdirSync(dirA, { recursive: true }); fs.mkdirSync(dirB, { recursive: true });
const deadPid = spawnSync('/usr/bin/true').pid; // 已退出的进程号
const TOKEN = 'test-token-123';
const groups = [
  { displayName: 'Gemini Models', buckets: [
    { window: 'weekly', remainingFraction: 0.42, resetTime: new Date(Date.now() + 3 * 86400e3).toISOString() },
    { window: '5h', remainingFraction: 0.55, resetTime: new Date(Date.now() + 2 * 3600e3).toISOString() }] },
  { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 1 }] },
];

// 本地假 hub：没有正确令牌就 401；必须带 forceRefresh:true（否则 hub 返回的是缓存旧配额，与客户端弹窗不一致）
let hits = 0;
const server = http.createServer((req, res) => {
  hits++;
  if (req.headers['x-codeium-csrf-token'] !== TOKEN) { res.writeHead(401); return res.end('{"code":"unauthenticated"}'); }
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch {}
    if (body.forceRefresh !== true) { res.writeHead(400); return res.end('{"code":"invalid_argument","message":"forceRefresh required"}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ response: { groups } }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const goodPort = server.address().port;
const closed = http.createServer(); await new Promise((r) => closed.listen(0, '127.0.0.1', r));
const closedPort = closed.address().port; await new Promise((r) => closed.close(r)); // 端口已关

const write = (dir, name, obj, ageSec = 0) => {
  const f = path.join(dir, name); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj));
  const t = Date.now() / 1000 - ageSec; fs.utimesSync(f, t, t);
};
write(dirA, 'hub_1.json', { pid: process.pid, httpPort: goodPort, csrfToken: TOKEN }, 60);
write(dirA, 'hub_2.json', { pid: deadPid, httpPort: goodPort, csrfToken: TOKEN });        // 进程已退出
write(dirA, 'hub_3.json', { pid: process.pid, httpPort: goodPort });                      // 没令牌
write(dirA, 'hub_4.json', '{ broken');                                                     // 写了一半
write(dirA, 'other.json', { pid: process.pid, httpPort: goodPort, csrfToken: TOKEN });     // 不是 hub_*.json
write(dirB, 'hub_5.json', { pid: process.pid, httpPort: closedPort, csrfToken: TOKEN }, 0); // 最新但不通

// 1) 发现：只留活着、有令牌、端口合法的，最新的排前面
const cands = ag.hubCandidates([dirA, dirB, path.join(D, 'missing')]);
assert.deepEqual(cands.map((c) => c.port), [closedPort, goodPort], '跳过已退出/无令牌/损坏/非 hub 文件，按 mtime 新→旧');

// 2) 请求：不通的跳过，带令牌拿到窗口
const q = await ag.fetchQuotaFromHub([dirA, dirB]);
assert.equal(q.source, 'hub');
assert.deepEqual(q.windows.map((w) => w.label), ['Gemini 7天', 'Gemini 5小时', 'Claude/GPT 5小时']);
assert.equal(q.windows[0].usedPct, 58);

// 3) 令牌不对 → 401 → 抛错（由调用方退回 agy）
write(dirB, 'hub_5.json', { pid: process.pid, httpPort: goodPort, csrfToken: 'wrong' }, 120);
fs.rmSync(path.join(dirA, 'hub_1.json'));
await assert.rejects(ag.fetchQuotaFromHub([dirA, dirB]), /unreachable/);
await assert.rejects(ag.fetchQuotaFromHub([path.join(D, 'missing')]), /no Antigravity hub/);

// 4) agy -p /usage 限频：10 分钟内只真正跑一次，中间复用并照常给出窗口
ag.resetPrintThrottle();
let runs = 0;
const run = async () => { runs++; return groups; };
const p1 = await ag.fetchQuotaFromPrint(run), p2 = await ag.fetchQuotaFromPrint(run), p3 = await ag.fetchQuotaFromPrint(run);
assert.equal(runs, 1, '三次查询只启动一次 agy');
assert.equal(p3.source, 'cli-print'); assert.deepEqual(p3.windows.map((w) => w.label), p1.windows.map((w) => w.label));
assert.ok(p2.windows[1].resetInSec <= p1.windows[1].resetInSec, '复用时倒计时按当前时间重算');

// 5) 失败也限频：不会变成每分钟重启一次
ag.resetPrintThrottle();
let fails = 0;
const bad = async () => { fails++; throw new Error('agy usage report failed'); };
await assert.rejects(ag.fetchQuotaFromPrint(bad), /failed/);
await assert.rejects(ag.fetchQuotaFromPrint(bad), /failed/);
assert.equal(fails, 1, '失败后 10 分钟内不再启动 agy');

server.close(); fs.rmSync(D, { recursive: true, force: true });
console.log(`antigravity-quota: 全部通过（假 hub 收到 ${hits} 次请求）`);
