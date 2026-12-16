// adapters/grok.mjs — Grok Build 渠道（Grok CLI / 桌面客户端 / SuperGrok 额度；id 仍为 grok，不是 Cursor 里的 Grok Bot）
// 配额直连（双凭证识别，见 pickGrokCredentials）：
//   ① cursor::session（Grok Build 桌面客户端与 2.x 新版 CLI 共用 ~/.grok/auth.json 里的长期登录态，
//      issuer=cursor.com，约 60 天）：POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus
//      读 SuperGrok 7 天池（旧 cli-chat-proxy 接口不认这个 key，会 401，不能误判成登录过期）；
//   ② https://auth.x.ai::*（旧版 xAI 登录，约 6 小时有效）：GET https://cli-chat-proxy.grok.com/v1/billing?format=credits
//      （Bearer = entry.key JWT；只读不刷新——xAI 轮换 refresh token，多客户端刷新会互顶）。
//      creditUsagePercent 为 0 时字段省略（proto3 隐式存在）：用 /v1/settings 的
//      subscription_tier_display 区分「付费档 0%」与「免费档」——付费档且账单周期正在进行 → 缺省按 0% 显示；
//      免费档才走下面的 429 日志近似。请求带 x-xai-token-auth: xai-grok-cli（CLI 自己的头，缺它同一路径可能返回企业额度表单）。
//   兜底：直连失败读 ~/.grok/logs/unified.jsonl 最新「billing: fetched credits config」。
// Token 序列：~/.grok/sessions/*/*/updates.jsonl。
//   优先用每轮结束（turn_completed）的 params.update.usage：逐轮增量、按模型分；inputTokens 含缓存读写
//   （这里拆成 input / cacheRead / cacheWrite），outputTokens 已含推理。进行中的一轮要结束后才入账。
//   整个会话一条这种记录都没有时（第一轮还没结束，或 CLI 版本不写它），退回 _meta.totalTokens 估算：
//   它是上下文体积快照，按回落点分轮取峰值求和，明显偏低。
//   按文件各存各的行（文件被重写就整份重算），缓存 server/.cache/grok-scan.json。
//   以上是终端版。桌面版 Grok Build 的会话库里没有用量，在 ~/.grok/agent-host-daemon/daemon.log，
//   每次模型请求一行 DEBUG「Setting token details for client token ring」（inputTokens 含缓存，时间为 UTC）。
//   只取时间、模型名和 token 数；行里没有目录，按项目统一记为「Grok Build 桌面版」。逐条记录存
//   .cache/grok-desktop.json 并按内容去重，日志被清空或轮转也不丢、不重复计。属调试日志：客户端改格式后会静默停记。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { swr, staleGate } from '../ttl.mjs';
import { readNewLines, localDate } from '../scan-util.mjs';
import { readCacheJson, writeCacheJson } from '../cache-util.mjs';

const HOME = os.homedir();
const GROK_DIR = path.join(HOME, '.grok');
const CACHE_FILE = fileURLToPath(new URL('../.cache/grok-scan.json', import.meta.url));
const BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
const SAND_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetSandUsageStatus';
const SCAN_DAYS = Number(process.env.AUB_SCAN_DAYS) || 95; // 覆盖热力图 84 天 + 余量

// 从 auth.json 挑出可用凭证：Grok Build 合并后，桌面客户端与新版 CLI 共用 cursor::session（长期），
// 旧版登录是 https://auth.x.ai::*（约 6 小时）。不能再「取第一个 key 就用」——拿 cursor::session 去敲
// 旧 xAI billing 会 401；两种凭证按 cursor 优先排序，已过期的跳过。
export function pickGrokCredentials(authObj, now = Date.now()) {
  const candidates = [];
  let anyExpired = false;
  if (!authObj || typeof authObj !== 'object') return { candidates, anyExpired };
  const isCursor = (k, v) => k === 'cursor::session' || /cursor\.com|cursor\.sh/i.test(`${v.oidc_issuer || ''} ${v.api_origin || ''}`);
  const entries = Object.keys(authObj)
    .filter((k) => authObj[k] && typeof authObj[k].key === 'string' && authObj[k].key)
    .map((k) => ({ k, v: authObj[k], cursor: isCursor(k, authObj[k]) }));
  entries.sort((a, b) => (a.cursor ? 0 : 1) - (b.cursor ? 0 : 1));
  for (const e of entries) {
    const exp = Date.parse(e.v.expires_at);
    if (Number.isFinite(exp) && exp <= now) { anyExpired = true; continue; }
    candidates.push({ kind: e.cursor ? 'cursor' : 'xai', key: e.v.key, expiresAt: Number.isFinite(exp) ? exp : null });
  }
  return { candidates, anyExpired };
}

// 本机令牌状态：有任一未过期凭证 → 'ok'；有凭证但全过期 → 'expired'；没有 → 'none'。
export function localTokenState(authObj, now = Date.now()) {
  const { candidates, anyExpired } = pickGrokCredentials(authObj, now);
  if (candidates.length) return 'ok';
  return anyExpired ? 'expired' : 'none';
}
function readAuthObj() {
  try { return JSON.parse(fs.readFileSync(path.join(GROK_DIR, 'auth.json'), 'utf8')); } catch { return null; }
}

// GetSandUsageStatus 回包 → SuperGrok 7 天池（camelCase / snake_case 兼容；与 Grok Bot 同一接口）。
// 付费池保留 1 位小数（如 70.2%）；明确套餐不含时抛错，绝不把「不含」显示成 0%。
export function parseSandUsage(j, now = Date.now()) {
  const pick = (o, camel) => o[camel] ?? o[camel.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())];
  const pooled = pick(j, 'usesPooledEnterpriseAllowance');
  const zero = pick(j, 'includedLimitZero');
  const nonZero = pick(j, 'hasNonZeroIncludedLimit');
  const pct = pick(j, 'usagePercent');
  if (pooled === true) throw new Error('grok sand: 组织共享额度，无个人份额');
  if (zero === true || (nonZero != null && nonZero !== true)) throw new Error('grok sand: 当前套餐不含 SuperGrok 额度');
  const used = Number(pct);
  if (pct == null || !Number.isFinite(used)) throw new Error('grok sand: 回包缺少 usagePercent');
  const resetMs = Date.parse(pick(j, 'nextResetTimestampUtc') || '');
  const startMs = Date.parse(pick(j, 'currentPeriodStart') || '');
  const resetInSec = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - now) / 1000)) : null;
  return {
    windows: [{
      label: '7天', windowSec: 7 * 86400,
      usedPct: Math.min(100, Math.max(0, Math.round(used * 10) / 10)),
      timePct: Number.isFinite(startMs) && Number.isFinite(resetMs) && resetMs > startMs
        ? Math.min(100, Math.round(((now - startMs) / (resetMs - startMs)) * 100)) : null,
      resetInSec,
    }],
    source: 'direct',
    note: 'SuperGrok 订阅',
  };
}

function mapConfig(config) {
  const p = config.currentPeriod || {};
  const weekly = p.type === 'USAGE_PERIOD_TYPE_WEEKLY';
  const windowSec = weekly ? 7 * 86400 : 30 * 86400;
  const end = Date.parse(p.end);
  const start = Date.parse(p.start);
  const now = Date.now();
  const resetInSec = isFinite(end) ? Math.max(0, Math.round((end - now) / 1000)) : null;
  return {
    label: weekly ? '7天' : '月账期',
    windowSec,
    usedPct: Math.round((Number(config.creditUsagePercent) || 0) * 10) / 10,
    timePct: isFinite(start) && isFinite(end) ? Math.min(100, Math.round(((now - start) / (end - start)) * 100)) : null,
    resetInSec,
  };
}

// free 用户：billing 接口不含 creditUsagePercent（付费 credit 用量字段，免费档恒省略）。
// 唯一真实信号是推理 429 的报错文本（unified.jsonl 的 rate_limited 事件），内含
// 「tokens (actual/limit): A/L」+ rolling 24-hour window 语义。24h 内有用尽事件 → 按 A/L 显示。
function readFreeExhaustion() {
  try {
    const logFile = path.join(GROK_DIR, 'logs', 'unified.jsonl');
    const st = fs.statSync(logFile);
    const fd = fs.openSync(logFile, 'r');
    const start = Math.max(0, st.size - 1024 * 1024);
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('free-usage-exhausted')) continue;
      let j;
      try { j = JSON.parse(lines[i]); } catch { continue; }
      const msg = j.ctx?.message || j.message || '';
      const m = msg.match(/tokens \(actual\/limit\): (\d+)\/(\d+)/);
      const ts = Date.parse(j.ts || j.timestamp || '');
      if (!m || !isFinite(ts)) continue;
      const ageMs = Date.now() - ts;
      if (ageMs > 24 * 3600_000) return null; // 滚动窗口已过，额度视为已恢复
      return {
        usedPct: Math.min(100, Math.round((Number(m[1]) / Number(m[2])) * 1000) / 10),
        limit: Number(m[2]),
        // 滚动窗口没有精确 reset 点：近似 = 事件后 24h
        resetInSec: Math.max(0, Math.round(86400 - ageMs / 1000)),
      };
    }
  } catch {}
  return null;
}

const SETTINGS_URL = 'https://cli-chat-proxy.grok.com/v1/settings';
const GROK_HDR = { 'x-xai-token-auth': 'xai-grok-cli' }; // CLI 自己带的头：缺它时同一路径可能返回企业额度表单

// 账单 + 订阅档位 → 窗口。
//   creditUsagePercent 有值 → 直接用；
//   缺省：付费档（tier 非 free）且账单周期正在进行 → 0%（零值被省略）；周期已结束 → 暂缺（旧回复不代表新周期）；
//   免费档/未知档位 → 保持原有口径（429 日志近似 / 暂缺）。
export function interpretBilling(config, tier, now = Date.now(), freeFn = readFreeExhaustion) {
  const tierNote = tier ? `${tier} 订阅` : undefined;
  if (config.creditUsagePercent != null) return { windows: [mapConfig(config)], source: 'direct', note: tierNote };
  const w = mapConfig(config);
  const start = Date.parse(config.currentPeriod?.start), end = Date.parse(config.currentPeriod?.end);
  const paid = !!tier && !/free/i.test(tier);
  if (paid) {
    if (isFinite(start) && isFinite(end) && now >= start && now <= end) return { windows: [w], source: 'direct', note: tierNote }; // usedPct 已是 0
    w.usedPct = null;
    return { windows: [w], source: 'direct', note: `${tierNote} · 账单周期已结束，等待客户端刷新` };
  }
  // free 档：billing 无配额字段 → 用 429 日志信号近似（见 readFreeExhaustion 注释）
  const free = freeFn();
  if (free) {
    w.usedPct = free.usedPct;
    w.resetInSec = free.resetInSec;
    w.timePct = w.windowSec ? Math.min(100, Math.round((1 - free.resetInSec / 86400) * 100)) : null;
    return { windows: [w], source: 'direct+429log', note: `free 滚动 24h 额度（${fmtK(free.limit)} tok，来自 429 报错，接口未暴露正式配额）` };
  }
  // free/未知档位且近期无用尽事件：接口确实没数据，如实标暂缺
  w.usedPct = null;
  return { windows: [w], source: 'direct', note: 'free 额度接口未暴露，以客户端提示为准' };
}

async function fetchWithCredential(cred) {
  if (cred.kind === 'cursor') {
    const res = await fetch(SAND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.key}`, 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
      body: '{}',
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`grok sand HTTP ${res.status}`);
    return parseSandUsage(await res.json());
  }
  const H = { Authorization: `Bearer ${cred.key}`, ...GROK_HDR };
  const res = await fetch(BILLING_URL, { headers: H, signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`grok billing HTTP ${res.status}`);
  const j = await res.json();
  if (!j.config) throw new Error('grok billing: no config');
  let tier = null;
  try {
    const sres = await fetch(SETTINGS_URL, { headers: H, signal: AbortSignal.timeout(8_000) });
    if (sres.ok) { const sj = await sres.json(); tier = sj.subscription_tier_display || sj.subscriptionTierDisplay || null; }
  } catch { /* 档位取不到不致命：按未知档位处理 */ }
  return interpretBilling(j.config, tier);
}

async function fetchDirect() {
  const { candidates } = pickGrokCredentials(readAuthObj());
  if (!candidates.length) throw new Error('no grok credentials');
  let lastErr = null;
  for (const cred of candidates) {
    try { return await fetchWithCredential(cred); }
    catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function fmtK(n) { return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n); }

function fetchFromLog() {
  const logFile = path.join(GROK_DIR, 'logs', 'unified.jsonl');
  const st = fs.statSync(logFile);
  const fd = fs.openSync(logFile, 'r');
  const start = Math.max(0, st.size - 512 * 1024);
  const buf = Buffer.alloc(st.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('billing: fetched credits config')) continue;
    try {
      const j = JSON.parse(lines[i]);
      const config = j.ctx?.config;
      if (config?.currentPeriod) {
        const end = Date.parse(config.currentPeriod.end);
        if (isFinite(end) && end < Date.now()) throw new Error('log config period ended'); // 已结束的周期不代表现在，不能当实时数据
        return { windows: [mapConfig(config)], source: 'log', note: '来自本地日志缓存' };
      }
    } catch { continue; }
  }
  throw new Error('no billing config in grok log');
}

const NUMS = ['input', 'output', 'cacheRead', 'cacheWrite'];
function addRow(rows, date, model, cwd, add) {
  const k = `${date}|${model}|${cwd || ''}`;
  const row = rows[k] || (rows[k] = { date, model, cwd: cwd || null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  for (const n of NUMS) row[n] += add[n] || 0;
}

// 一行记录累加进某个文件的状态：rows=逐轮用量，est/cur=快照估算（没有逐轮用量时才用），days=出现过数据的日期
function ingest(f, line, cwd) {
  if (!line.includes('totalTokens') && !line.includes('inputTokens')) return;
  let j;
  try { j = JSON.parse(line); } catch { return; }
  if (!j.timestamp) return;
  const ms = j.timestamp > 1e12 ? j.timestamp : j.timestamp * 1000;
  const date = localDate(ms);
  const tok = j.params?._meta?.totalTokens ?? j.params?.update?._meta?.totalTokens;
  if (tok != null) {
    f.days[date] = 1;
    if (f.cur && tok < f.cur.k) addRow(f.est, localDate(f.cur.t), 'grok', cwd, { input: f.cur.k }); // 轮边界：回落
    f.cur = { k: tok, t: ms };
  }
  const u = j.params?.update?.usage;
  if (u?.inputTokens == null) return;
  f.days[date] = 1;
  const by = u.modelUsage && Object.keys(u.modelUsage).length ? u.modelUsage : { grok: u };
  for (const [model, v] of Object.entries(by)) {
    const cacheRead = v.cachedReadTokens || 0, cacheWrite = v.cacheCreationTokens || 0;
    addRow(f.rows, date, model, cwd, { input: Math.max(0, (v.inputTokens || 0) - cacheRead - cacheWrite), output: v.outputTokens || 0, cacheRead, cacheWrite });
  }
}

// 升级迁移（一次性）：旧版归档里的 'grok' 行是快照估算。现存会话能重新算出的「日期 + 目录」删掉旧行，
// 由本次扫描结果重新入账；会话已删除、或超出扫描窗口的日期保留旧估值。
function migrateArchive(archive, files, keepAfter) {
  if (!archive) return;
  const old = archive.rows('grok').filter((r) => r.model === 'grok');
  if (old.length && !files.length) return; // 一个会话都没读到（目录暂时不可读等）：下次再迁，别先记成已完成
  const covered = new Set();
  for (const f of files) for (const d of Object.keys(f.days)) if (d >= keepAfter) covered.add(`${d}|${f.cwd || ''}`);
  archive.rekey('grok', [{ id: 'turn-usage', remove: old.filter((r) => covered.has(`${r.date}|${r.cwd || ''}`)), add: [] }]);
}

// Token 序列扫描（见文件头注释）
export function scan({ sessionsDir = path.join(GROK_DIR, 'sessions'), cacheFile = CACHE_FILE, archive } = {}) {
  const cache = (() => {
    try {
      const c = readCacheJson(cacheFile);
      if (c.v !== 3) throw new Error('v2→v3: 改用逐轮用量记录，全量重扫');
      return c;
    } catch { return { v: 3, files: {}, rows: {} }; }
  })();
  const files = [];
  const cutoff = Date.now() - SCAN_DAYS * 86400000;
  let projects = [];
  try { projects = fs.readdirSync(sessionsDir); } catch { projects = []; }
  for (const proj of projects) {
    if (proj.endsWith('.sqlite')) continue; // session_search.sqlite 不是目录
    const cwd = decodeURIComponent(proj); // 目录名即 URL 编码的项目路径
    let subs = [];
    try { subs = fs.readdirSync(path.join(sessionsDir, proj)); } catch { continue; }
    for (const s of subs) {
      const p = path.join(sessionsDir, proj, s, 'updates.jsonl');
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs >= cutoff) files.push({ path: p, size: st.size, cwd });
      } catch {}
    }
  }

  const keepAfter = localDate(Date.now() - SCAN_DAYS * 86400000);
  for (const f of files) {
    let r = cache.files[f.path];
    if (!(r && r.size <= f.size)) r = cache.files[f.path] = { offset: 0, cwd: f.cwd, rows: {}, est: {}, cur: null, days: {} }; // 文件变小视为重写
    if (r.offset < f.size) r.offset = readNewLines(f.path, r.offset, (line) => ingest(r, line, f.cwd));
    r.size = f.size;
  }
  for (const p of Object.keys(cache.files)) if (!files.some((f) => f.path === p)) delete cache.files[p];

  const out = {};
  for (const f of Object.values(cache.files)) {
    let rows = Object.values(f.rows);
    if (!rows.length) {
      const est = structuredClone(f.est);
      if (f.cur) addRow(est, localDate(f.cur.t), 'grok', f.cwd, { input: f.cur.k }); // 当前轮
      rows = Object.values(est);
    }
    for (const r of rows) if (r.date >= keepAfter) addRow(out, r.date, r.model, r.cwd, r);
  }
  cache.rows = out; // 顶层 rows 供归档首次播种读取
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeCacheJson(cacheFile, cache);
  } catch {}
  migrateArchive(archive, Object.values(cache.files), keepAfter);
  return Object.values(out);
}

// ---- 桌面版 Grok Build（见文件头注释）----
const DESKTOP_LOG = path.join(GROK_DIR, 'agent-host-daemon', 'daemon.log');
const DESKTOP_CACHE_FILE = fileURLToPath(new URL('../.cache/grok-desktop.json', import.meta.url));
export const DESKTOP_CWD = 'Grok Build 桌面版';

export function parseDesktopLine(line) {
  if (line.indexOf('Setting token details for client token ring') < 0) return null;
  const t = Date.parse(line.slice(0, line.indexOf(' ')));
  const num = (k) => Number((line.match(new RegExp(`\\b${k}: (\\d+)`)) || [])[1] || 0);
  const input = num('inputTokens'), output = num('outputTokens'), cacheRead = num('cacheReadTokens'), cacheWrite = num('cacheWriteTokens');
  if (!t || !(input + output)) return null;
  const model = (line.match(/\bmodelName: "([^"]+)"/) || [])[1] || 'grok';
  return { t, model, input: Math.max(0, input - cacheRead - cacheWrite), cacheRead, cacheWrite, output };
}

export function scanDesktop({ logFile = DESKTOP_LOG, cacheFile = DESKTOP_CACHE_FILE } = {}) {
  const cache = (() => {
    try {
      const c = readCacheJson(cacheFile);
      if (c.v !== 1) throw new Error('version');
      return c;
    } catch { return { v: 1, offset: 0, ino: 0, recs: {} }; }
  })();
  const keepAfter = localDate(Date.now() - SCAN_DAYS * 86400000);
  try {
    const st = fs.statSync(logFile);
    if (st.ino !== cache.ino || st.size < cache.offset) cache.offset = 0; // 换了文件或被清空：从头读，靠去重防重复
    cache.ino = st.ino;
    cache.offset = readNewLines(logFile, cache.offset, (line) => {
      const r = parseDesktopLine(line);
      if (r) cache.recs[`${r.t}|${r.model}|${r.input}|${r.cacheRead}|${r.output}`] = r;
    });
  } catch { /* 没装桌面版，或日志暂时读不到 */ }
  const rows = {};
  for (const [key, r] of Object.entries(cache.recs)) {
    const date = localDate(r.t);
    if (date < keepAfter) { delete cache.recs[key]; continue; }
    const row = rows[`${date}|${r.model}`] || (rows[`${date}|${r.model}`] = { date, model: r.model, cwd: DESKTOP_CWD, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    for (const n of ['input', 'output', 'cacheRead', 'cacheWrite']) row[n] += r[n];
  }
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeCacheJson(cacheFile, cache);
  } catch {}
  return Object.values(rows);
}

// 配额降级链：直连（本机令牌有效才试）→ 日志兜底（仅当账单周期未结束）→ 抛错。
// 令牌已过期/没有 → 不发必败的请求，直接走日志兜底；都没有时抛出能说明原因的错误。
const defaultChainDeps = { authObj: readAuthObj, fetchDirect, fetchFromLog };
export async function quotaChain(d = defaultChainDeps) {
  let directErr = null;
  const ls = localTokenState(d.authObj());
  if (ls === 'ok') { try { return await d.fetchDirect(); } catch (e) { directErr = e; } }
  else directErr = new Error(ls === 'expired' ? 'local grok token expired' : 'no grok credentials');
  // 日志兜底失败时抛出直连的原始错误（401/无凭证/令牌过期），避免真实原因被掩盖
  try { return d.fetchFromLog(); } catch { throw directErr; }
}

export function createGrokAdapter({ archive } = {}) {
  const gate = staleGate(60_000, 30 * 60_000, () => quotaChain());
  const rowsCache = swr(5 * 60_000, async () => [...scan({ archive }), ...scanDesktop()]); // 终端版 + 桌面版
  let lastOk = 0, lastLatency = 0;

  return {
    id: 'grok', name: 'Grok Build', color: '#f472b6',
    warm() { gate({}).catch(() => {}); rowsCache.warm(); },
    async quota() {
      // 从未跑过 Grok：目录都不存在 → 不是故障，不进告警横幅
      if (!fs.existsSync(GROK_DIR)) return { status: 'unconfigured', kind: 'windows', windows: [], note: '未检测到 Grok 使用记录' };
      try {
        const t0 = Date.now();
        const r = await gate({});
        lastLatency = Date.now() - t0; lastOk = Date.now();
        const base = { kind: 'windows', windows: r.data.windows, source: r.data.source, note: r.data.note };
        if (r.stale) {
          const mins = Math.max(1, Math.round(r.ageMs / 60000));
          return { ...base, status: 'stale', note: `数据为 ${mins} 分钟前 · 查询失败重试中` };
        }
        return { ...base, status: 'online' };
      } catch (e) {
        // offline 必须带原因，否则「暂无配额数据」有歧义（未安装？未登录？凭证过期？）
        return { status: 'offline', kind: 'windows', windows: [], note: offlineNote(e) };
      }
    },
    async usageRows() { return rowsCache.get(); },
    health() {
      if (!fs.existsSync(GROK_DIR)) return { state: 'unconfigured', latencyMs: 0 };
      return { state: lastOk ? 'operational' : 'degraded', latencyMs: Math.round(lastLatency) };
    },
  };
}

// 把底层错误翻译成可行动的提示（凭证相关优先，网络问题兜底）
// 注：目录不存在的情况在 quota() 里已提前拦截为 unconfigured，这里只处理「装了但读失败」
export function offlineNote(e) {
  const msg = e?.message || '';
  if (msg.startsWith('grok sand: ')) return msg.slice('grok sand: '.length);
  if (msg === 'no grok credentials') return '未登录 Grok Build（无有效凭证），在客户端或 CLI 登录后自动采集';
  if (msg === 'local grok token expired') return '登录已过期，在 Grok Build 客户端或 CLI 重新登录后自动恢复';
  const m = msg.match(/HTTP (\d+)/);
  if (m && (m[1] === '401' || m[1] === '403')) return '凭证已过期，在 Grok Build 客户端或 CLI 重新登录后自动恢复';
  if (m) return `配额接口返回 HTTP ${m[1]}，重试中`;
  return '配额接口不可达（网络/超时），重试中';
}
