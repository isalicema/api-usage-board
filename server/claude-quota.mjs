// claude-quota.mjs — Claude 本地加权配额估算与官方读数校准（取代 npx ccusage 子进程）
//
// 为什么比 ccusage 准：
//   1) 数据同源：直接用看板自己的本地扫描结果（~/.claude/projects，按 message.id 去重），
//      增量扫描毫秒级，不需要每 10 分钟起一次 npx 全量重扫；
//   2) 权重对齐官方：以 config.json 的 API 刊例价作为统一配额单位（美元），自动体现
//      模型价差（Opus / Sonnet / Haiku）与 token 类型价差（output ≈ 5×input，cacheWrite ≈ 1.25×，cacheRead ≈ 0.05~0.1×）；
//   3) 预算可校准：官方直连成功（或手动输入 /usage 百分比）时，用「当时加权用量 ÷ 官方百分比」反推真实套餐预算，
//      不再把「历史峰值周」当成 100% 上限；无锚点时退回加权历史峰值先验，并在副标注明「待官方校准」。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readCacheJson, writeCacheJson } from './cache-util.mjs';

export const CALIBRATION_FILE = fileURLToPath(new URL('./data/claude-quota-calibration.json', import.meta.url));
const CONFIG_FILE = fileURLToPath(new URL('./config.json', import.meta.url));
const DEFAULT_PRICE = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 };
export const HOUR_MS = 3600_000;
export const FIVE_H_MS = 5 * HOUR_MS;
export const SEVEN_D_MS = 7 * 24 * HOUR_MS;
export const ANCHOR_MAX_AGE_MS = 30 * 86400_000; // 校准锚点超过 30 天视为过期（套餐或限额策略可能已调整）

let priceCache = { mtime: 0, prices: null };
export function loadModelPrices() {
  try {
    const st = fs.statSync(CONFIG_FILE);
    if (st.mtimeMs !== priceCache.mtime || !priceCache.prices) {
      priceCache = { mtime: st.mtimeMs, prices: JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).modelPrices || {} };
    }
  } catch {
    if (!priceCache.prices) priceCache = { mtime: 0, prices: {} };
  }
  return priceCache.prices;
}

// 与 server.mjs 相同的最长前缀匹配（忽略 _ 开头的元数据键）
function priceFor(model, prices) {
  let best = null, bestLen = 0;
  for (const k of Object.keys(prices)) {
    if (k.startsWith('_')) continue;
    if (model.startsWith(k) && k.length > bestLen) { best = prices[k]; bestLen = k.length; }
  }
  return best;
}

// 统一配额单位：官方 API 刊例价等效美元。
export function usageCost(u, model, prices = loadModelPrices()) {
  const p = priceFor(model || '', prices) || prices._default || DEFAULT_PRICE;
  return ((u.input || 0) * p.input + (u.output || 0) * p.output
    + (u.cacheRead || 0) * p.cacheRead + (u.cacheWrite || 0) * p.cacheWrite) / 1e6;
}

export const utcHourKey = (ms) => new Date(ms).toISOString().slice(0, 13);

// 把一条 assistant 用量累加进 UTC 小时桶：hours["2026-12-11T19"][model] = {input,output,cacheRead,cacheWrite}
export function addToHours(hours, ms, model, u) {
  if (!hours || !Number.isFinite(ms)) return;
  const hk = utcHourKey(ms);
  const bucket = hours[hk] || (hours[hk] = {});
  const r = bucket[model] || (bucket[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  r.input += u.input || 0;
  r.output += u.output || 0;
  r.cacheRead += u.cacheRead || 0;
  r.cacheWrite += u.cacheWrite || 0;
}

export function pruneHours(hours, cutoffMs) {
  for (const hk of Object.keys(hours || {})) {
    const ms = Date.parse(`${hk}:00:00.000Z`);
    if (!Number.isFinite(ms) || ms < cutoffMs) delete hours[hk];
  }
}

// 预计算有序小时成本序列 [[hourStartMs, costUsd], ...]，后续块重建与区间求和都是 O(N)。
export function hourlyCostSeries(hours, prices = loadModelPrices()) {
  const out = [];
  for (const hk of Object.keys(hours || {}).sort()) {
    const ms = Date.parse(`${hk}:00:00.000Z`);
    if (!Number.isFinite(ms)) continue;
    let cost = 0;
    for (const [model, u] of Object.entries(hours[hk])) cost += usageCost(u, model, prices);
    out.push([ms, cost]);
  }
  return out;
}

// 按 Claude Code 的 5 小时块规则重建：首个消息所在 UTC 整点为块起点，持续 5 小时；块尾之后的消息开启新块。
export function buildFiveHourBlocks(series) {
  const blocks = [];
  let cur = null;
  for (const [ms, cost] of series) {
    if (!cur || ms >= cur.endMs) {
      if (cur) blocks.push(cur);
      cur = { startMs: ms, endMs: ms + FIVE_H_MS, costUsd: 0 };
    }
    cur.costUsd += cost;
  }
  if (cur) blocks.push(cur);
  return blocks;
}

export function costInSeries(series, fromMs, toMs) {
  let sum = 0;
  for (const [ms, cost] of series) {
    if (ms >= toMs) break;
    if (ms >= fromMs) sum += cost;
  }
  return sum;
}

// 双指针求历史最大滚动 7×24h 加权成本。
export function maxRolling7d(series) {
  let best = 0, sum = 0, i = 0;
  for (let j = 0; j < series.length; j++) {
    sum += series[j][1];
    while (series[j][0] - series[i][0] >= SEVEN_D_MS) sum -= series[i++][1];
    if (sum > best) best = sum;
  }
  return best;
}

export function loadCalibration(file = CALIBRATION_FILE) {
  try {
    const c = readCacheJson(file);
    return c && c.v === 1 ? c : null;
  } catch { return null; }
}

export function saveCalibration(c, file = CALIBRATION_FILE) {
  return writeCacheJson(file, c);
}

function buildAnchor(ts, startMs, endMs, usedPct, costUsd) {
  return { ts, startMs, endMs, usedPct, costUsd, budgetUsd: costUsd / (usedPct / 100) };
}

// 官方直连成功时自动记录校准锚点（官方 usedPct + resets_at → 当前套餐真实加权预算）。
export function recordOfficialCalibration(windows, hours, nowMs = Date.now(), file = CALIBRATION_FILE) {
  const series = hourlyCostSeries(hours);
  const blocks = buildFiveHourBlocks(series);
  const prev = loadCalibration(file) || { v: 1 };
  const next = { ...prev, v: 1, updatedAt: nowMs, source: 'direct' };
  for (const w of windows || []) {
    if (!(w.usedPct >= 1)) continue; // 0% 无法反推，<1% 量化误差过大
    const resetMs = w.resetInSec != null ? nowMs + w.resetInSec * 1000 : null;
    if (w.label === '5小时') {
      const active = blocks.find((b) => nowMs >= b.startMs && nowMs < b.endMs);
      const endMs = resetMs || active?.endMs;
      if (!endMs) continue;
      const startMs = endMs - FIVE_H_MS;
      const costUsd = costInSeries(series, startMs, nowMs + HOUR_MS);
      if (costUsd > 0) next.fiveHour = buildAnchor(nowMs, startMs, endMs, w.usedPct, costUsd);
    } else if (w.label === '7天') {
      const endMs = resetMs || nowMs;
      const startMs = endMs - SEVEN_D_MS;
      const costUsd = costInSeries(series, startMs, nowMs + HOUR_MS);
      if (costUsd > 0) next.sevenDay = buildAnchor(nowMs, startMs, endMs, w.usedPct, costUsd);
    }
  }
  saveCalibration(next, file);
  return next;
}

// 手动校准：把 Claude Code `/usage` 当前显示的 5h / 7d 百分比写进来，立即反推预算（无需改服务内存，下轮扫描生效）。
export function recordManualCalibration({ fiveHourPct, sevenDayPct }, hours, nowMs = Date.now(), file = CALIBRATION_FILE) {
  const series = hourlyCostSeries(hours);
  const blocks = buildFiveHourBlocks(series);
  const prev = loadCalibration(file) || { v: 1 };
  const next = { ...prev, v: 1, updatedAt: nowMs, source: 'manual' };
  if (fiveHourPct >= 1) {
    const active = blocks.find((b) => nowMs >= b.startMs && nowMs < b.endMs) || blocks.at(-1);
    if (active) {
      const costUsd = costInSeries(series, active.startMs, nowMs + HOUR_MS);
      if (costUsd > 0) next.fiveHour = buildAnchor(nowMs, active.startMs, active.endMs, fiveHourPct, costUsd);
    }
  }
  if (sevenDayPct >= 1) {
    const startMs = nowMs - SEVEN_D_MS;
    const costUsd = costInSeries(series, startMs, nowMs + HOUR_MS);
    if (costUsd > 0) next.sevenDay = buildAnchor(nowMs, startMs, nowMs + SEVEN_D_MS, sevenDayPct, costUsd);
  }
  saveCalibration(next, file);
  return next;
}

// 由小时桶估算当前 5h / 7d 配额窗口。
export function estimateQuotaFromHours(hours, { nowMs = Date.now(), calibration = loadCalibration(), prices = loadModelPrices() } = {}) {
  const series = hourlyCostSeries(hours, prices);
  const blocks = buildFiveHourBlocks(series);
  const fresh = (a) => a && a.budgetUsd > 0 && nowMs - a.ts >= 0 && nowMs - a.ts < ANCHOR_MAX_AGE_MS;
  const cal5 = fresh(calibration?.fiveHour) ? calibration.fiveHour : null;
  const cal7 = fresh(calibration?.sevenDay) ? calibration.sevenDay : null;

  const windows = [];
  const active = blocks.find((b) => nowMs >= b.startMs && nowMs < b.endMs);
  if (active) {
    const costUsd = costInSeries(series, active.startMs, nowMs + HOUR_MS);
    const peak5 = blocks.reduce((m, b) => Math.max(m, b.costUsd), 0);
    const budget = cal5 ? cal5.budgetUsd : Math.max(peak5, costUsd, 1e-9);
    const resetInSec = Math.max(0, Math.round((active.endMs - nowMs) / 1000));
    windows.push({
      label: '5小时', windowSec: FIVE_H_MS / 1000,
      usedPct: Math.min(100, Math.round((costUsd / budget) * 1000) / 10),
      timePct: Math.min(100, Math.round((1 - resetInSec / (FIVE_H_MS / 1000)) * 100)),
      resetInSec,
    });
  }

  // 7 天：若官方锚点仍在同一周窗口内，沿用官方窗口起点与重置倒计时；否则按最近 7×24h 滚动。
  const sameWeek = cal7 && nowMs >= cal7.ts && nowMs < cal7.endMs;
  const weekStartMs = sameWeek ? cal7.startMs : nowMs - SEVEN_D_MS;
  const weekCost = costInSeries(series, weekStartMs, nowMs + HOUR_MS);
  const weekBudget = cal7 ? cal7.budgetUsd : Math.max(maxRolling7d(series), weekCost, 1e-9);
  windows.push({
    label: '7天', windowSec: SEVEN_D_MS / 1000,
    usedPct: Math.min(100, Math.round((weekCost / weekBudget) * 1000) / 10),
    timePct: sameWeek ? Math.min(100, Math.round((1 - Math.max(0, cal7.endMs - nowMs) / SEVEN_D_MS) * 100)) : null,
    resetInSec: sameWeek ? Math.max(0, Math.round((cal7.endMs - nowMs) / 1000)) : null,
  });

  const calibrated = !!(cal5 || cal7);
  return {
    windows,
    calibrated,
    source: calibrated ? 'local-weighted-calibrated' : 'local-weighted',
    note: calibrated ? '本地加权估算 · 已按官方读数校准' : '本地加权估算 · 占历史峰值（待官方校准）',
  };
}
