// Claude 本地加权配额与预算校准测试（2026-12-12，取代 npx ccusage 兜底）：
// 1) 刊例价权重：output=5×input、cacheRead≈0.05×input、Opus=2×Sonnet
// 2) UTC 小时桶 → 5 小时块重建（同小时多条累加、跨小时同块、块尾后开新块）
// 3) 无锚点时退回加权历史峰值先验；官方/手动校准后按真实预算线性变化；超 30 天锚点自动过期
// 4) 端到端：适配器直连失败时走本地加权兜底，绝不调用 npx；claude-calibrate.mjs CLI 可读写校准
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SRC = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/\/$/, '');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-'));
const HOME = path.join(T, 'home');
const SRV = path.join(T, 'server');
fs.cpSync(SRC, SRV, { recursive: true, filter: (p) => !/\/(\.cache|data|tools|\.env)(\/|$)/.test(p) });
fs.mkdirSync(path.join(SRV, 'data'), { recursive: true });
fs.mkdirSync(path.join(SRV, 'tools'), { recursive: true });
fs.copyFileSync(path.join(SRC, 'tools/claude-calibrate.mjs'), path.join(SRV, 'tools/claude-calibrate.mjs'));
process.env.HOME = HOME;
process.env.AUB_MINI = 'off';
// 用空 security 桩隔离真实钥匙串：读不到 token 时 fetchDirect 在发请求前抛错，真实走通本地加权兜底；
// 同时布下 npx 陷阱：一旦代码还残留 ccusage 调用就会留下标记文件。
const BIN_DIR = path.join(T, 'bin');
const NPX_MARKER = path.join(T, 'npx-called');
fs.mkdirSync(BIN_DIR, { recursive: true });
fs.writeFileSync(path.join(BIN_DIR, 'security'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(path.join(BIN_DIR, 'npx'), `#!/bin/sh\ntouch "${NPX_MARKER}"\nexit 1\n`, { mode: 0o755 });
const ORIG_PATH = process.env.PATH;
process.env.PATH = `${BIN_DIR}:${ORIG_PATH}`;

const {
  HOUR_MS, FIVE_H_MS, SEVEN_D_MS,
  usageCost, addToHours, hourlyCostSeries, buildFiveHourBlocks,
  recordOfficialCalibration, recordManualCalibration, estimateQuotaFromHours,
} = await import(path.join(SRV, 'claude-quota.mjs'));

try {
  // 1) 权重
  assert.equal(usageCost({ output: 1e6 }, 'claude-opus-5-5'), 20);
  assert.equal(usageCost({ input: 1e6 }, 'claude-opus-5-5'), 4);
  assert.equal(usageCost({ cacheRead: 1e6 }, 'claude-opus-5-5'), 0.2);
  assert.equal(usageCost({ cacheWrite: 1e6 }, 'claude-opus-5-5'), 5);
  assert.equal(usageCost({ input: 1e6 }, 'claude-sonnet-5-5'), 2, 'Opus 5.5 权重为 Sonnet 5.5 的 2 倍');

  // 2) 5 小时块重建与小时桶累加
  const T0 = Date.parse('2026-12-11T19:00:00.000Z'); // 北京时间 12-12 03:00
  const now = T0 + 2 * HOUR_MS;
  const hours = {};
  addToHours(hours, T0 + 10 * 60_000, 'claude-opus-5-5', { input: 0, output: 100_000, cacheRead: 0, cacheWrite: 0 }); // $2
  addToHours(hours, T0 + 50 * 60_000, 'claude-sonnet-5-5', { input: 0, output: 100_000, cacheRead: 0, cacheWrite: 0 }); // 同一 UTC 小时另一模型 $1
  addToHours(hours, T0 + 90 * 60_000, 'claude-opus-5-5', { input: 0, output: 50_000, cacheRead: 0, cacheWrite: 0 }); // 次小时 +$1 → 当前块共 $4

  // 8 天前的历史峰值块：$8（在当前 7 天滚动窗口之外；当前块 $4 → 未校准 5h=50%、7d=4/8=50%）
  const peakDay = T0 - 8 * 24 * HOUR_MS;
  addToHours(hours, peakDay, 'claude-opus-5-5', { input: 0, output: 400_000, cacheRead: 0, cacheWrite: 0 });

  const series = hourlyCostSeries(hours);
  const blocks = buildFiveHourBlocks(series);
  assert.equal(blocks.length, 2, '间隔超过 5 小时应拆成两个块');
  assert.equal(blocks[0].costUsd, 8);
  assert.equal(blocks[1].startMs, T0);
  assert.equal(blocks[1].costUsd, 4, '同一小时多模型 $3 + 次小时 $1 = $4');

  // 3) 未校准先验：占历史峰值
  let est = estimateQuotaFromHours(hours, { nowMs: now, calibration: null });
  assert.equal(est.calibrated, false);
  assert.equal(est.windows.find((w) => w.label === '5小时').usedPct, 50);
  assert.equal(est.windows.find((w) => w.label === '7天').usedPct, 50); // 当前 7 天 $4 / 历史峰值 $8
  assert.equal(est.windows.find((w) => w.label === '7天').resetInSec, null);

  // 4) 官方读数自动校准：官方说当前 5h=40%、7d=20% → 预算应为 $10 与 $20
  const calFile = path.join(T, 'calibration.json');
  const reset5 = Math.round((T0 + FIVE_H_MS - now) / 1000);
  const reset7 = 3 * 86400;
  const cal = recordOfficialCalibration([
    { label: '5小时', usedPct: 40, resetInSec: reset5 },
    { label: '7天', usedPct: 20, resetInSec: reset7 },
  ], hours, now, calFile);
  assert.equal(cal.fiveHour.budgetUsd, 10);
  assert.equal(cal.sevenDay.budgetUsd, 20);

  est = estimateQuotaFromHours(hours, { nowMs: now, calibration: cal });
  assert.equal(est.calibrated, true);
  assert.equal(est.windows.find((w) => w.label === '5小时').usedPct, 40);
  assert.equal(est.windows.find((w) => w.label === '7天').usedPct, 20);
  assert.equal(est.windows.find((w) => w.label === '7天').resetInSec, reset7, '同一周窗口内保留官方重置倒计时');

  // 新增 $1 输出 → 5h 从 40% 精确涨到 50%
  const later = now + 30 * 60_000;
  addToHours(hours, later, 'claude-opus-5-5', { input: 0, output: 50_000, cacheRead: 0, cacheWrite: 0 });
  est = estimateQuotaFromHours(hours, { nowMs: later, calibration: cal });
  assert.equal(est.windows.find((w) => w.label === '5小时').usedPct, 50, '校准后新增 $1（预算 $10）应精确上涨 10%');

  // 跨周后：7d 退化为滚动 7×24h，但仍沿用校准预算 $20
  const nextWeek = now + SEVEN_D_MS + HOUR_MS;
  addToHours(hours, nextWeek - 30 * 60_000, 'claude-opus-5-5', { input: 0, output: 300_000, cacheRead: 0, cacheWrite: 0 }); // 新窗口内 $6
  est = estimateQuotaFromHours(hours, { nowMs: nextWeek, calibration: cal });
  assert.equal(est.windows.find((w) => w.label === '7天').usedPct, 30, '跨周后按滚动 7 天用量 $6 / 校准预算 $20 = 30%');

  // 5) 手动校准与 30 天过期
  const manual = recordManualCalibration({ fiveHourPct: 50 }, hours, later, path.join(T, 'manual.json'));
  assert.equal(manual.fiveHour.budgetUsd, 10, '手动输入 50%（当前块 $5）→ 预算 $10');
  est = estimateQuotaFromHours(hours, { nowMs: later + 31 * 86400_000, calibration: manual });
  assert.equal(est.calibrated, false, '超过 30 天的锚点自动失效');

  // 6) 端到端：适配器直连失败 → 本地加权兜底（绝不调用 npx）
  const proj = path.join(HOME, '.claude', 'projects', '-p');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 's.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: new Date().toISOString(), cwd: '/p',
    message: { id: 'e1', model: 'claude-sonnet-5-5', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 10000, cache_creation_input_tokens: 0 } },
  }) + '\n');
  const { createClaudeAdapter } = await import(path.join(SRV, 'adapters/claude.mjs'));
  const adapter = createClaudeAdapter();
  const q = await adapter.quota();
  assert.equal(q.status, 'online');
  assert.equal(q.source, 'local-weighted');
  assert.ok(q.note.includes('本地加权估算'), `副标应注明本地加权估算，实际: ${q.note}`);
  assert.ok(q.windows.some((w) => w.label === '7天' && w.usedPct === 100), '唯一活跃块/周应为先验 100%');
  assert.ok(Array.isArray(await adapter.usageRows()), 'usageRows 仍返回按日行数组');
  assert.equal(fs.existsSync(NPX_MARKER), false, '配额兜底绝不能再调用 npx ccusage');

  // 7) 校准 CLI：基于扫描缓存写入 / 查看 / 清除
  const cli = (args) => execFileSync(process.execPath, [path.join(SRV, 'tools/claude-calibrate.mjs'), ...args], { encoding: 'utf8' });
  const setOut = cli(['--7d', '25']);
  assert.match(setOut, /已写入手动校准锚点/);
  assert.match(setOut, /7天预算:/);
  assert.match(cli(['--show']), /已校准（来源 manual/);
  assert.match(cli(['--clear']), /已清除校准锚点/);
  assert.match(cli(['--show']), /未校准（当前为加权历史峰值先验）/);

  console.log('Claude 本地加权配额测试通过: 刊例价权重/5h块重建/峰值先验/官方校准/跨周滚动/手动校准/30天过期/零npx调用/校准CLI');
} finally {
  process.env.PATH = ORIG_PATH;
  fs.rmSync(T, { recursive: true, force: true });
}
