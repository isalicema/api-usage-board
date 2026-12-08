// Grok Build token：逐轮用量记录、快照估算兜底、旧归档升级迁移。数值均为合成数据。运行：node server/tools/tests/grok-usage.test.mjs
import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const { scan, scanDesktop, DESKTOP_CWD } = await import(new URL('../../adapters/grok.mjs', import.meta.url).href);
const { createArchive } = await import(new URL('../../history-archive.mjs', import.meta.url).href);

const D = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-usage-'));
const day = (ago) => { const d = new Date(Date.now() - ago * 86400_000); d.setHours(12, 0, 0, 0); return d; };
const iso = (ago) => { const d = day(ago); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const ts = (ago) => Math.floor(day(ago).getTime() / 1000);
const snap = (ago, k) => JSON.stringify({ timestamp: ts(ago), params: { _meta: { totalTokens: k }, update: {} } });
const turn = (ago, inp, cached, out, extra = {}) => JSON.stringify({ timestamp: ts(ago), params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: inp, cachedReadTokens: cached, outputTokens: out, totalTokens: inp + out, ...extra } } } });
function env(name) {
  const sessionsDir = path.join(D, name, 'sessions'), cacheFile = path.join(D, name, 'cache.json'), archiveFile = path.join(D, name, 'archive.json');
  const write = (cwd, id, lines) => { const dir = path.join(sessionsDir, encodeURIComponent(cwd), id); fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, 'updates.jsonl'); fs.writeFileSync(f, lines.join('\n') + '\n'); return f; };
  const archive = () => createArchive({ file: archiveFile, cacheDir: null, flushMs: 0 });
  return { sessionsDir, cacheFile, archiveFile, write, archive, run: (a) => scan({ sessionsDir, cacheFile, archive: a }) };
}
const sum = (rows, f = () => true) => rows.filter(f).reduce((s, r) => s + r.input + r.output + r.cacheRead + r.cacheWrite, 0);

// 1) 逐轮记录：拆缓存、按模型分行、幂等、增量、重写
{
  const e = env('basic');
  const file = e.write('/p/demo', 's1', [snap(1, 999999), turn(1, 1000, 800, 10), snap(1, 999999), turn(1, 2000, 1500, 20, { modelUsage: { 'grok-x': { inputTokens: 2000, cachedReadTokens: 1500, outputTokens: 20 } } })]);
  const rows = e.run();
  assert.deepEqual(rows.map((r) => [r.model, r.input, r.cacheRead, r.output, r.cwd]).sort(), [['grok', 200, 800, 10, '/p/demo'], ['grok-x', 500, 1500, 20, '/p/demo']], '有逐轮记录时不再加快照');
  assert.equal(sum(e.run()), 3030, '重复扫描不重复计');
  fs.appendFileSync(file, turn(1, 100, 0, 1) + '\n' + turn(1, 50, 0, 5).slice(0, 40));
  assert.equal(sum(e.run()), 3131, '只增量读完整的行');
  fs.writeFileSync(file, turn(1, 300, 100, 3) + '\n');
  assert.equal(sum(e.run()), 303, '文件被重写：整份重算');
}
// 2) 没有逐轮记录：退回快照估算（分轮取峰值求和，与旧版口径相同）
{
  const e = env('estimate');
  e.write('/p/old', 's1', [snap(1, 100), snap(1, 500), snap(1, 200), snap(1, 300)]);
  assert.equal(sum(e.run()), 800); assert.equal(sum(e.run()), 800, '估算也不重复计');
}
// 3) 从旧版升级：能重算的换成真实值，会话已删除的保留旧估值，只迁一次
{
  const e = env('upgrade');
  const oldRow = (ago, cwd, input) => ({ date: iso(ago), model: 'grok', cwd, input, output: 0, cacheRead: 0, cacheWrite: 0 });
  const before = e.archive();
  before.merge('grok', [oldRow(10, '/p/demo', 50), oldRow(9, '/p/demo', 70), oldRow(10, '/p/deleted', 40), oldRow(200, '/p/demo', 30)]); before.flush();
  e.write('/p/demo', 's1', [snap(10, 50), turn(10, 1000, 0, 0), snap(9, 70), turn(9, 2000, 0, 0)]);
  const a = e.archive();
  const merged = a.merge('grok', e.run(a));
  assert.equal(sum(merged, (r) => r.cwd === '/p/demo' && r.date === iso(10)), 1000, '旧估值不叠加');
  assert.equal(sum(merged, (r) => r.cwd === '/p/demo' && r.date === iso(9)), 2000);
  assert.equal(sum(merged, (r) => r.cwd === '/p/deleted'), 40, '会话已删除：保留旧估值');
  assert.equal(sum(merged, (r) => r.date === iso(200)), 30, '超出扫描窗口：保留旧估值');
  a.flush();
  const again = e.archive();
  assert.equal(sum(again.merge('grok', e.run(again))), 3070, '重启后再扫结果不变');
}
// 4) 会话目录暂时读不到：先不迁移，读到后再迁
{
  const e = env('later');
  const a = e.archive();
  a.merge('grok', [{ date: iso(10), model: 'grok', cwd: '/p/demo', input: 50, output: 0, cacheRead: 0, cacheWrite: 0 }]); a.flush();
  assert.equal(sum(a.merge('grok', e.run(a))), 50);
  e.write('/p/demo', 's1', [snap(10, 50), turn(10, 1000, 0, 0)]);
  assert.equal(sum(a.merge('grok', e.run(a))), 1000);
}
{
  // 桌面版：后台日志一行一次请求
  const log = path.join(D, 'daemon.log'), dc = path.join(D, 'desktop.json');
  const at = (ms) => new Date(ms).toISOString();
  const req = (ms, inp, cr, out, model = 'grok-4.7') => `${at(ms)} DEBUG Setting token details for client token ring meta={modelName: "${model}", usedTokens: ${inp + out}, maxTokens: 256000, inputTokens: ${inp}, outputTokens: ${out}, cacheReadTokens: ${cr}, cacheWriteTokens: 0}`;
  const now = Date.now();
  const desk = () => scanDesktop({ logFile: log, cacheFile: dc }).reduce((s, r) => ({ input: s.input + r.input, cacheRead: s.cacheRead + r.cacheRead, output: s.output + r.output }), { input: 0, cacheRead: 0, output: 0 });
  assert.deepEqual(desk(), { input: 0, cacheRead: 0, output: 0 }, '没有日志时为空');
  fs.writeFileSync(log, [`${at(now)} INFO [rpc] other line`, req(now, 1000, 800, 10), req(now + 1000, 2000, 1500, 20)].join('\n') + '\n');
  assert.deepEqual(desk(), { input: 700, cacheRead: 2300, output: 30 }, '缓存从输入里拆出');
  assert.deepEqual(desk(), { input: 700, cacheRead: 2300, output: 30 }, '重复扫描不重复计');
  fs.appendFileSync(log, req(now + 2000, 100, 0, 1) + '\n' + req(now + 3000, 50, 0, 5).slice(0, 60));
  assert.deepEqual(desk(), { input: 800, cacheRead: 2300, output: 31 }, '只增量读完整的行');
  fs.writeFileSync(log, req(now + 2000, 100, 0, 1) + '\n' + req(now + 4000, 10, 0, 2) + '\n');
  assert.deepEqual(desk(), { input: 810, cacheRead: 2300, output: 33 }, '日志被清空重写：旧记录保留，重复行不再计');
  fs.rmSync(log);
  assert.deepEqual(desk(), { input: 810, cacheRead: 2300, output: 33 }, '日志删除后数字不丢');
  assert.equal(scanDesktop({ logFile: log, cacheFile: dc })[0].cwd, DESKTOP_CWD);
}
console.log('Grok 用量测试通过: 逐轮记录/快照兜底/升级迁移/延后迁移/桌面版日志');
