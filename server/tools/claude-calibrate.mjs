#!/usr/bin/env node
// 查看 / 手动校准 Claude 本地加权配额预算：
//   node server/tools/claude-calibrate.mjs --show          查看当前锚点与校准后读数
//   node server/tools/claude-calibrate.mjs --5h 12 --7d 34 按 Claude Code `/usage` 的当前百分比反推真实预算
//   node server/tools/claude-calibrate.mjs --clear         清除校准锚点，退回「加权历史峰值」先验
// 看板运行中无需重启：配额兜底每轮扫描都会重读校准文件（≤1 分钟生效）。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readCacheJson } from '../cache-util.mjs';
import {
  CALIBRATION_FILE, loadCalibration, estimateQuotaFromHours, recordManualCalibration,
} from '../claude-quota.mjs';

const SCAN_CACHE_FILE = fileURLToPath(new URL('../.cache/claude-scan.json', import.meta.url));
const args = process.argv.slice(2);

function loadHours() {
  try {
    return readCacheJson(SCAN_CACHE_FILE).hours || {};
  } catch { return {}; }
}

function printStatus(hours) {
  const cal = loadCalibration();
  const est = estimateQuotaFromHours(hours, { calibration: cal });
  console.log('校准状态:', est.calibrated ? `已校准（来源 ${cal.source || 'unknown'}，更新于 ${new Date(cal.updatedAt).toISOString()}）` : '未校准（当前为加权历史峰值先验）');
  for (const w of est.windows) {
    console.log(`  ${w.label}: 已用 ${w.usedPct}%${w.resetInSec != null ? `，${Math.round(w.resetInSec / 60)} 分钟后重置` : ''}`);
  }
  if (cal?.fiveHour) console.log(`  5小时预算: $${cal.fiveHour.budgetUsd.toFixed(2)} 等效刊例价（锚点 ${cal.fiveHour.usedPct}%）`);
  if (cal?.sevenDay) console.log(`  7天预算:  $${cal.sevenDay.budgetUsd.toFixed(2)} 等效刊例价（锚点 ${cal.sevenDay.usedPct}%）`);
}

const hours = loadHours();
if (Object.keys(hours).length === 0) {
  console.error('扫描缓存中尚无小时桶：请先重启看板服务，待首轮扫描完成后再校准。');
  process.exit(1);
}

if (args.includes('--clear')) {
  try { fs.unlinkSync(CALIBRATION_FILE); } catch {}
  console.log('已清除校准锚点。');
  printStatus(hours);
} else if (args.includes('--5h') || args.includes('--7d')) {
  const num = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? Number(args[i + 1]) : undefined;
  };
  const fiveHourPct = num('--5h');
  const sevenDayPct = num('--7d');
  if ((fiveHourPct !== undefined && !(fiveHourPct >= 1 && fiveHourPct <= 100))
    || (sevenDayPct !== undefined && !(sevenDayPct >= 1 && sevenDayPct <= 100))) {
    console.error('百分比需为 1～100 的数字（0% 无法反推预算）。');
    process.exit(1);
  }
  recordManualCalibration({ fiveHourPct, sevenDayPct }, hours);
  console.log('已写入手动校准锚点（看板 ≤1 分钟自动生效）：');
  printStatus(hours);
} else {
  printStatus(hours);
}
