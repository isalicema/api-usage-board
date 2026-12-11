// adapters/claude.mjs — Claude Code 渠道
// 配额降级链：官方直连接口（api.anthropic.com/api/oauth/usage，跟随官方客户端行为，未公开、可能漂移）
//   → 本地加权估算（claude-quota.mjs：本地小时桶按刊例价加权，支持官方/手动读数校准预算）→ offline。
//   全程套 stale 机制（失败保留 ≤30min 旧快照）。
// 凭证优先级：env CLAUDE_CODE_OAUTH_TOKEN → ~/.claude/.credentials.json → Keychain
//   （security find-generic-password -s "Claude Code-credentials"，全 hex 先解码）。
// Token 刷新：不实现写回——Claude Code CLI 自身也刷新并写回同一凭证，refresh_token 轮换
//   存在并发冲突风险；只做 401 重读凭证重试一次。详见 README 遗留。
// 安全红线：token 只进内存，绝不进日志/响应。
// Token 序列与配额兜底共用同一套本地 JSONL 扫描，不再调用 npx ccusage。
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { swr, staleGate } from '../ttl.mjs';
import { readNewLines, localDate } from '../scan-util.mjs';
import { readCacheJson, writeCacheJson } from '../cache-util.mjs';
import { addToHours, pruneHours, estimateQuotaFromHours, recordOfficialCalibration } from '../claude-quota.mjs';

const SCAN_TTL = 60_000; // 增量扫描毫秒级，1 分钟刷新一次
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

// 测试钩子：AUB_TEST_CLAUDE_FAIL_AFTER=N 时第 N+1 次起配额查询必失败（直连+回退都断）
const TEST_FAIL_AFTER = parseInt(process.env.AUB_TEST_CLAUDE_FAIL_AFTER || '', 10);
const TEST_MODE = !isNaN(TEST_FAIL_AFTER);
let testCalls = 0;

function readClaudeToken() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8'));
    const t = j?.claudeAiOauth?.accessToken;
    if (t) return t;
  } catch {}
  try {
    let raw = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], {
      encoding: 'utf8', timeout: 5000,
    }).trim();
    if (/^[0-9a-fA-F]+$/.test(raw)) raw = Buffer.from(raw, 'hex').toString('utf8'); // hex 编码的 JSON
    const t = JSON.parse(raw)?.claudeAiOauth?.accessToken;
    if (t) return t;
  } catch {}
  return null;
}

async function directCall(token) {
  const res = await fetch(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.170',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(12_000),
  });
  return res;
}

async function fetchDirect(subscriptionHint) {
  let token = readClaudeToken();
  if (!token) throw new Error('no claude credentials');
  let res = await directCall(token);
  if (res.status === 401) { // 凭证可能刚被 CLI 轮换，重读再试一次
    const t2 = readClaudeToken();
    if (t2 && t2 !== token) res = await directCall(t2);
  }
  if (!res.ok) throw new Error(`claude usage HTTP ${res.status}`);
  const j = await res.json();
  const now = Date.now();
  const mk = (label, windowSec, w) => {
    if (!w) return null;
    const resetInSec = w.resets_at ? Math.max(0, Math.round((Date.parse(w.resets_at) - now) / 1000)) : null;
    return {
      label, windowSec,
      usedPct: typeof w.utilization === 'number' ? Math.round(w.utilization * 10) / 10 : null,
      timePct: resetInSec != null && windowSec ? Math.min(100, Math.round((1 - resetInSec / windowSec) * 100)) : null,
      resetInSec,
    };
  };
  const windows = [
    mk('5小时', 5 * 3600, j.five_hour),
    mk('7天', 7 * 86400, j.seven_day),
  ].filter(Boolean);
  if (!windows.length) throw new Error('claude usage: no windows');
  const plan = subscriptionHint ? subscriptionHint[0].toUpperCase() + subscriptionHint.slice(1) : null;
  return { windows, source: 'direct', note: plan ? `${plan} 订阅` : undefined };
}

// ---- Token 序列：本地扫描 ~/.claude/projects/*/*.jsonl 及 */*/subagents/*.jsonl（带 cwd，供按项目统计）----
// 全量首轮分块扫一次，之后增量；按 message.id 去重（流式分片重复），过滤 model=="<synthetic>"。
// 同时累计 UTC 小时桶（cache.hours），供 5 小时块 / 7 天滚动窗口的本地加权配额估算使用。
const CLAUDE_PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const SCAN_CACHE_FILE = fileURLToPath(new URL('../.cache/claude-scan.json', import.meta.url));
const SCAN_DAYS = Number(process.env.AUB_SCAN_DAYS) || 95; // 覆盖热力图 84 天 + 余量

// 历史回补：server/data/claude-feb-backfill.json（来源 ~/.claude/stats-cache.json，
// 2 月 jsonl 已被 Claude Code 历史清理删掉，统计缓存是唯一幸存来源，详见文件内 _comment）。
// 回补行标 bf:1，永不随 SCAN_DAYS 窗口裁剪。
const BACKFILL_FILE = fileURLToPath(new URL('../data/claude-feb-backfill.json', import.meta.url));
function loadBackfillRows() {
  try {
    const j = JSON.parse(fs.readFileSync(BACKFILL_FILE, 'utf8'));
    return Array.isArray(j.rows) ? j.rows : [];
  } catch { return []; }
}

function loadLocalScan() {
  try {
    const c = readCacheJson(SCAN_CACHE_FILE);
    if (c.v !== 2) throw new Error('v1→v2: 增加 UTC 小时桶用于本地加权配额估算，全量重扫');
    return c;
  } catch { return { v: 2, files: {}, rows: {}, hours: {} } };
}
function saveLocalScan(c) {
  try {
    fs.mkdirSync(path.dirname(SCAN_CACHE_FILE), { recursive: true });
    writeCacheJson(SCAN_CACHE_FILE, c);
  } catch {}
}

function scanLocal() {
  const cache = loadLocalScan();
  const files = [];
  const cutoff = Date.now() - SCAN_DAYS * 86400000;
  let projects = [];
  try { projects = fs.readdirSync(CLAUDE_PROJECTS); } catch { projects = []; }
  for (const proj of projects) {
    let fs2 = [];
    try { fs2 = fs.readdirSync(path.join(CLAUDE_PROJECTS, proj), { withFileTypes: true }); } catch { continue; }
    const add = (p) => {
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs >= cutoff) files.push({ path: p, size: st.size });
      } catch {}
    };
    for (const e of fs2) {
      if (e.isFile() && e.name.endsWith('.jsonl')) add(path.join(CLAUDE_PROJECTS, proj, e.name));
      // 子智能体（Explore / 搜网页等后台小模型）的日志在 <项目>/<会话id>/subagents/agent-*.jsonl，
      // 是独立消耗，不会出现在主会话文件里（实测 message.id 不重叠），之前整体漏算
      else if (e.isDirectory()) {
        let subs = [];
        try { subs = fs.readdirSync(path.join(CLAUDE_PROJECTS, proj, e.name, 'subagents')); } catch { continue; }
        for (const f of subs) if (f.endsWith('.jsonl')) add(path.join(CLAUDE_PROJECTS, proj, e.name, 'subagents', f));
      }
    }
  }

  const keepAfter = localDate(Date.now() - SCAN_DAYS * 86400000);
  for (const f of files) {
    const rec = cache.files[f.path];
    const fresh = !(rec && rec.size <= f.size);
    const offset = fresh ? 0 : rec.offset;
    if (offset >= f.size) { if (rec) rec.size = f.size; continue; }
    const r = rec || (cache.files[f.path] = {});
    const seen = new Set(fresh ? [] : (r.seenIds || [])); // message.id 去重（流式分片）
    r.offset = readNewLines(f.path, offset, (line) => {
      if (!line.includes('"type":"assistant"') || !line.includes('"usage"')) return;
      let j;
      try { j = JSON.parse(line); } catch { return; }
      const msg = j.message;
      if (!msg?.usage || !j.timestamp) return;
      if (msg.model === '<synthetic>') return;
      if (msg.id) {
        if (seen.has(msg.id)) return;
        seen.add(msg.id);
      }
      const tsMs = Date.parse(j.timestamp);
      const date = localDate(tsMs);
      if (date < keepAfter) return;
      const u = {
        input: msg.usage.input_tokens || 0, output: msg.usage.output_tokens || 0,
        cacheRead: msg.usage.cache_read_input_tokens || 0, cacheWrite: msg.usage.cache_creation_input_tokens || 0,
      };
      addToHours(cache.hours, tsMs, msg.model, u);
      const key = `${date}|${msg.model || 'unknown'}|${j.cwd || ''}`;
      const row = cache.rows[key] || (cache.rows[key] = { date, model: msg.model || 'unknown', cwd: j.cwd || null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      row.input += u.input;
      row.output += u.output;
      row.cacheRead += u.cacheRead;
      row.cacheWrite += u.cacheWrite;
    });
    r.seenIds = [...seen];
    r.size = f.size;
  }
  // 合入历史回补行（幂等：同键覆盖），并保护其不被窗口裁剪
  for (const r of loadBackfillRows()) {
    cache.rows[`${r.date}|${r.model}|`] = { date: r.date, model: r.model, cwd: null, input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, bf: 1 };
  }
  for (const k of Object.keys(cache.rows)) if (cache.rows[k].date < keepAfter && !cache.rows[k].bf) delete cache.rows[k];
  pruneHours(cache.hours, cutoff);
  for (const p of Object.keys(cache.files)) if (!files.some((f) => f.path === p)) delete cache.files[p];
  saveLocalScan(cache);
  return { rows: Object.values(cache.rows), hours: cache.hours };
}

export function createClaudeAdapter() {
  let lastScanMs = 0, lastOk = 0;
  let lastDirectError = null, lastFallbackError = null;

  // 按日 Token 行与 UTC 小时桶共用一次增量扫描（1 分钟 TTL）
  const rowsCache = swr(SCAN_TTL, async () => {
    const t0 = Date.now();
    const local = scanLocal();
    lastScanMs = Date.now() - t0;
    return local;
  });

  // 本地加权兜底：直接复用扫描结果，按刊例价加权 + 官方读数校准预算
  async function fetchLocalQuota() {
    const { hours } = await rowsCache.get();
    const est = estimateQuotaFromHours(hours);
    const plan = readSubscriptionHint();
    const planNote = plan ? `${plan[0].toUpperCase() + plan.slice(1)} 订阅` : null;
    return {
      windows: est.windows,
      source: est.source,
      calibrated: est.calibrated,
      note: [planNote, est.note].filter(Boolean).join(' · '),
    };
  }

  // 组合：官方直连 → 本地加权估算。直连成功时自动把官方读数写为校准锚点（失败不影响主流程）。
  async function fetchCombined() {
    if (TEST_MODE && ++testCalls > TEST_FAIL_AFTER) throw new Error('simulated failure (AUB_TEST_CLAUDE_FAIL_AFTER)');
    try {
      const d = await fetchDirect(readSubscriptionHint());
      rowsCache.get()
        .then(({ hours }) => recordOfficialCalibration(d.windows, hours))
        .catch(() => {});
      return d;
    } catch (e) {
      const directLine = `[claude] 官方直连失败：${e.message}；使用本地加权估算`;
      if (directLine !== lastDirectError) { console.warn(directLine); lastDirectError = directLine; }
      try {
        return await fetchLocalQuota();
      } catch (fallbackError) {
        const fallbackLine = `[claude] 本地加权估算失败：${fallbackError.message}`;
        if (fallbackLine !== lastFallbackError) { console.warn(fallbackLine); lastFallbackError = fallbackLine; }
        throw fallbackError;
      }
    }
  }

  const gate = staleGate(60_000, 30 * 60_000, fetchCombined);

  // subscriptionType 从凭证里顺手取（仅用于显示，token 不出进程）
  function readSubscriptionHint() {
    try {
      if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return null;
      const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', '.credentials.json'), 'utf8'));
      return j?.claudeAiOauth?.subscriptionType || null;
    } catch {}
    try {
      let raw = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', timeout: 5000 }).trim();
      if (/^[0-9a-fA-F]+$/.test(raw)) raw = Buffer.from(raw, 'hex').toString('utf8');
      return JSON.parse(raw)?.claudeAiOauth?.subscriptionType || null;
    } catch {}
    return null;
  }

  return {
    id: 'claude', name: 'Claude Code', color: '#5aa9ff',
    warm() { rowsCache.warm(); gate({}).catch(() => {}); },
    async quota() {
      const r = await gate({ bypassTtl: TEST_MODE });
      lastOk = Date.now();
      const base = { kind: 'windows', windows: r.data.windows, source: r.data.source, note: r.data.note };
      if (r.stale) {
        const mins = Math.max(1, Math.round(r.ageMs / 60000));
        return { ...base, status: 'stale', note: `数据为 ${mins} 分钟前 · 查询失败重试中` };
      }
      return { ...base, status: 'online' };
    },

    async usageRows() {
      const { rows } = await rowsCache.get(); // 本地扫描（带 cwd），同时产出配额兜底用的小时桶
      return rows;
    },

    health() {
      return { state: lastOk ? 'operational' : 'degraded', latencyMs: Math.round(lastScanMs) };
    },
  };
}
