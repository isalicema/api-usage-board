// adapters/antigravity.mjs — Antigravity（agy）渠道：配额 + 本地 Token 序列
// 配额：① 正在运行的 Antigravity hub（桌面版必有）在 ~/.gemini/<产品>/daemon/hub_*.json 写了端口与 CSRF
//       令牌，带 x-codeium-csrf-token POST RetrieveUserQuotaSummary，毫秒级、不起进程；
//       请求体必须带 {"forceRefresh":true}：hub 默认返回内存里缓存的上次结果（可能滞后数分钟），
//       桌面客户端 Usage 弹窗会带 forceRefresh:true 实时向 Google 拉取，不带就会与客户端读数不一致。
//       ② 没有 hub、只有命令行 agy 在跑时，退回 agy -p /usage --output-format json（只读、不发模型 prompt），
//       每次约 9 秒并留下一个新 cli-*.log，所以至少隔 PRINT_MIN_INTERVAL 才真正跑一次。
//       hub 与 agy 都不在 → dormant（灰 pill「未运行」，不进告警横幅）；在跑但读取失败 → 有 24 小时内的旧快照
//       显示 stale（数据滞后），没有则 offline，都不误报 dormant。
//       （hub 文件的做法参考 Antigravity 插件 Usage & Speed Monitor；它是 GPL，只借鉴思路，未拷贝代码。）
// Token 序列：扫描 CLI（~/.gemini/antigravity-cli）与桌面客户端（~/.gemini/antigravity）两处
//             conversations/*.db 的 gen_metadata 表（protobuf 编码），结合各自的
//             brain/<cid>/.system_generated/logs/transcript.jsonl，
//             提取各 turn 的 input / output / cacheRead token 及模型名称。
//             增量缓存至 server/.cache/antigravity-scan.json。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { swr, staleGate } from '../ttl.mjs';
import { localDate } from '../scan-util.mjs';
import { readCacheJson, writeCacheJson } from '../cache-util.mjs';

const execFileP = promisify(execFile);
const HOME = os.homedir();
const AGY_CLI = process.env.ANTIGRAVITY_CLI_PATH || path.join(HOME, '.local', 'bin', 'agy');
const DAEMON_DIRS = ['antigravity', 'antigravity-cli', 'antigravity-ide']
  .map((d) => path.join(HOME, '.gemini', d, 'daemon'));
const PRINT_MIN_INTERVAL = 10 * 60_000;
const SESSION_ROOTS = ['antigravity-cli', 'antigravity'].map((d) => path.join(HOME, '.gemini', d));
const CACHE_FILE = fileURLToPath(new URL('../.cache/antigravity-scan.json', import.meta.url));
const SNAPSHOT_MAX_AGE = 24 * 3600_000;
const SCAN_DAYS = Number(process.env.AUB_SCAN_DAYS) || 110;

function quotaWindows(groups) {
  const now = Date.now();
  const windows = [];
  for (const g of groups) {
    // 接口按模型分组（Gemini Models / Claude and GPT models），各有独立的 weekly+5h 池。
    // 平铺时必须带组名，否则 UI 出现两行一样的「7天/5小时」，且 resetDeadlines 键冲突。
    const tag = /gemini/i.test(g.displayName || '') ? 'Gemini'
      : /claude|gpt/i.test(g.displayName || '') ? 'Claude/GPT'
      : (g.displayName || '').split(/\s+/)[0] || 'agy';
    for (const b of g.buckets || []) {
      const weekly = b.window === 'weekly';
      const windowSec = weekly ? 7 * 86400 : 5 * 3600;
      const resetInSec = b.resetTime ? Math.max(0, Math.round((Date.parse(b.resetTime) - now) / 1000)) : null;
      const remaining = Number(b.remainingFraction);
      windows.push({
        label: `${tag} ${weekly ? '7天' : '5小时'}`,
        windowSec,
        usedPct: isFinite(remaining) ? Math.round((1 - remaining) * 1000) / 10 : null, // remaining → 已用
        timePct: resetInSec != null ? Math.min(100, Math.round((1 - resetInSec / windowSec) * 100)) : null,
        resetInSec,
        bucket: b.displayName || b.bucketId || null,
      });
    }
  }
  return windows;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // 没写 pid：交给请求本身去验证
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 进程已退出的 hub 文件会残留，跳过；同时有几个时先问最新写的。
export function hubCandidates(dirs = DAEMON_DIRS) {
  const found = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^hub_.*\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        const token = String(j.csrfToken || j.csrf_token || '').trim();
        const port = Number(j.httpPort || j.port);
        if (!token || !(Number.isInteger(port) && port > 0 && port <= 65535)) continue;
        if (!pidAlive(Number(j.pid))) continue;
        found.push({ port, token, mtime: fs.statSync(file).mtimeMs });
      } catch {} // 正在被替换或已损坏的文件
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

export async function fetchQuotaFromHub(dirs = DAEMON_DIRS) {
  const hubs = hubCandidates(dirs);
  if (!hubs.length) throw new Error('no Antigravity hub running');
  for (const { port, token } of hubs) {
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': token },
          body: '{"forceRefresh":true}', // 与客户端弹窗一致实时拉取；gate 60s 才调一次，频率很低
          signal: AbortSignal.timeout(4000), // 实时回源 Google 实测约 0.5~0.7s，给网络抖动留余量
        },
      );
      if (!res.ok) continue;
      const j = await res.json();
      const windows = quotaWindows(j.response?.groups || []);
      if (!windows.length) continue;
      return { windows, source: 'hub' };
    } catch { continue; } // 这个 hub 不通就试下一个
  }
  throw new Error('Antigravity hub unreachable');
}

function agyRunning() {
  try {
    const out = execFileSync('/bin/ps', ['-ax', '-o', 'comm='], { encoding: 'utf8', timeout: 3000 });
    return out.split('\n').some((s) => s.trim() === 'agy' || s.trim().endsWith('/agy'));
  } catch { return false; }
}

// 两次真正启动 agy 之间至少隔 PRINT_MIN_INTERVAL，中间复用上次的原始分组重算窗口：resetTime 是绝对
// 时间，倒计时照走。失败也记一次，否则 agy 读不出来时会变回每分钟启动一次。
let lastPrint = null; // { ts, groups } 或 { ts, error }

export async function fetchQuotaFromPrint(run = runAgyUsage) {
  if (lastPrint && Date.now() - lastPrint.ts < PRINT_MIN_INTERVAL) {
    if (lastPrint.error) throw lastPrint.error;
    return { windows: quotaWindows(lastPrint.groups), source: 'cli-print' };
  }
  try {
    const groups = await run();
    lastPrint = { ts: Date.now(), groups };
    return { windows: quotaWindows(groups), source: 'cli-print' };
  } catch (error) {
    lastPrint = { ts: Date.now(), error };
    throw error;
  }
}

export function resetPrintThrottle() { lastPrint = null; } // 测试用

async function runAgyUsage() {
  // 未登录时 agy 可能想开浏览器走登录：用一个只装了 false 的目录顶在 PATH 最前面，让它开不了。
  const noBrowser = fs.mkdtempSync(path.join(os.tmpdir(), 'aub-agy-'));
  try {
    fs.symlinkSync('/usr/bin/false', path.join(noBrowser, 'open'));
    fs.symlinkSync('/usr/bin/false', path.join(noBrowser, 'xdg-open'));
    const { stdout } = await execFileP(AGY_CLI, ['-p', '/usage', '--output-format', 'json'], {
      timeout: 90_000,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${noBrowser}:${process.env.PATH || '/usr/bin:/bin'}`,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        BROWSER: '/usr/bin/false',
      },
    });
    const j = JSON.parse(stdout);
    if (j.status !== 'SUCCESS' || j.command?.name !== 'usage') throw new Error('agy usage report failed');
    const groups = j.command?.data?.groups || [];
    if (!quotaWindows(groups).length) throw new Error('agy usage report: no windows');
    return groups;
  } finally {
    fs.rmSync(noBrowser, { recursive: true, force: true });
  }
}

async function fetchQuota() {
  try {
    return await fetchQuotaFromHub();
  } catch (e) {
    if (!agyRunning()) throw e;
    return fetchQuotaFromPrint();
  }
}

const antigravityRunning = () => hubCandidates().length > 0 || agyRunning();

// ---- Token 序列扫描：解析 gen_metadata Protobuf 与 transcript 日志 ----

function parseVarint(buf, pos) {
  let val = 0, shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * Math.pow(2, shift);
    shift += 7;
    if (!(b & 0x80)) break;
  }
  return [val, pos];
}

// 单步 Token 物理合理性上限：Gemini 上下文窗口最多 2M，单 turn 设 5M 足够留出安全裕度，
// 同时可绝对防御误读子消息中的纳秒/秒级时间戳、整数 ID 等大数值（如 1786700152）。
const MAX_TOKENS_PER_STEP = 5_000_000;

function extractUsage(chunk) {
  let pos = 0, input = 0, output = 0, cacheRead = 0, found = false;
  while (pos < chunk.length) {
    const [key, np] = parseVarint(chunk, pos); pos = np;
    const fnum = key >> 3, wire = key & 7;
    if (wire === 0) {
      const [val, n] = parseVarint(chunk, pos); pos = n;
      if (val > MAX_TOKENS_PER_STEP) return null; // 防御异常大数
      if (fnum === 1) { input = val; found = true; }
      else if (fnum === 3) { output = val; found = true; }
      else if (fnum === 5) { cacheRead = val; found = true; }
    } else if (wire === 2) {
      const [len, n] = parseVarint(chunk, pos); pos = n;
      pos += len;
    } else break;
  }
  if (!found || (input + output + cacheRead === 0)) return null;
  if (input > MAX_TOKENS_PER_STEP || output > MAX_TOKENS_PER_STEP || cacheRead > MAX_TOKENS_PER_STEP) {
    return null;
  }
  return { input, output, cacheRead };
}

// 严格对齐 Google Gemini 原生 Protobuf 规范：
// 顶层 field 1: GenerateContentResponse
// GenerateContentResponse.usage_metadata 严格为 field 4
// UsageMetadata:
//   field 1: prompt_token_count (input)
//   field 3: candidates_token_count (output)
//   field 5: cached_content_token_count (cacheRead)
// 严禁对其他子消息盲猜字段号；非模型生成事件（如工具调用、元事件）没有 field 4，直接返 null。
function parseTokensFromProto(buf) {
  let pos = 0, f1 = null;
  while (pos < buf.length) {
    const [key, np] = parseVarint(buf, pos); pos = np;
    const fnum = key >> 3, wire = key & 7;
    if (wire === 0) { const [, n] = parseVarint(buf, pos); pos = n; }
    else if (wire === 2) {
      const [len, n] = parseVarint(buf, pos); pos = n;
      const val = buf.subarray(pos, pos + len); pos += len;
      if (fnum === 1) f1 = val;
    } else break;
  }
  if (!f1) return null;

  pos = 0;
  while (pos < f1.length) {
    const [key, np] = parseVarint(f1, pos); pos = np;
    const fnum = key >> 3, wire = key & 7;
    if (wire === 0) { const [, n] = parseVarint(f1, pos); pos = n; }
    else if (wire === 2) {
      const [len, n] = parseVarint(f1, pos); pos = n;
      const val = f1.subarray(pos, pos + len); pos += len;
      if (fnum === 4) {
        return extractUsage(val);
      }
    } else break;
  }

  return null;
}

// gen_metadata.idx 是「第几次生成」，transcript 的 step_index 是「第几步」，两套编号不对应。
// 每条记录的顶层 field 2 是本次生成产出的步骤号列表（packed varint），取第一个去查时间。
function firstStepIndex(buf) {
  let pos = 0;
  while (pos < buf.length) {
    const [key, np] = parseVarint(buf, pos); pos = np;
    const fnum = key >> 3, wire = key & 7;
    if (wire === 0) { const [, n] = parseVarint(buf, pos); pos = n; }
    else if (wire === 2) {
      const [len, n] = parseVarint(buf, pos); pos = n;
      if (fnum === 2 && len > 0) return parseVarint(buf, pos)[0];
      pos += len;
    } else break;
  }
  return null;
}

// 该步骤没有时间时往前找最近的一步。别轻易退回到文件修改时间：会话续聊后它会变，
// 同一条记录换了日期，只增不减的历史归档就会两边各记一份。
function stepDate(stepDates, step) {
  for (let i = step; i != null && i >= 0; i--) {
    const d = stepDates.get(i);
    if (d) return d;
  }
  return null;
}

async function readDbEntries(dbPath) {
  const entries = [];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();
    for (const r of rows) {
      entries.push({ idx: r.idx, data: Buffer.from(r.data) });
    }
    db.close();
    return entries;
  } catch {}

  try {
    const out = execFileSync('/usr/bin/sqlite3', [dbPath, 'SELECT idx, quote(data) FROM gen_metadata ORDER BY idx;'], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024,
    });
    for (const line of out.trim().split('\n')) {
      if (!line) continue;
      const sep = line.indexOf('|');
      if (sep === -1) continue;
      const idx = Number(line.slice(0, sep));
      const hexStr = line.slice(sep + 1).trim();
      if (!hexStr.startsWith("X'") || !hexStr.endsWith("'")) continue;
      entries.push({ idx, data: Buffer.from(hexStr.slice(2, -1), 'hex') });
    }
  } catch {}
  return entries;
}

function readTranscriptInfo(brainDir, cid) {
  const tfile = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
  const stepDates = new Map();
  let cwd = null;
  if (!fs.existsSync(tfile)) return { stepDates, cwd };
  try {
    const content = fs.readFileSync(tfile, 'utf8');
    const lines = content.split('\n');
    for (const l of lines) {
      if (!l.includes('"created_at"')) continue;
      try {
        const j = JSON.parse(l);
        if (j.step_index != null && j.created_at) {
          stepDates.set(j.step_index, localDate(Date.parse(j.created_at)));
        }
        if (!cwd && j.content && j.content.includes('active workspaces')) {
          const m = j.content.match(/The mapping is shown as follows[^\n]*\n([^\s\-]+)/);
          if (m) cwd = m[1].trim();
        }
      } catch {}
    }
  } catch {}
  return { stepDates, cwd };
}

function loadCache() {
  try {
    const c = readCacheJson(CACHE_FILE);
    if (c.v === 2 && c.files && c.rows) return c;
    if (c.v === 1 && c.files) {
      // 从旧版升级：v1 的日期归属有错，缓存作废重扫。每个会话的旧行先留在 legacy 里，
      // 重扫成功后用它从历史归档里扣掉旧值（见 scan 里的 rekey）
      const legacy = {};
      for (const [p, f] of Object.entries(c.files)) if (f.rows?.length) legacy[p] = f.rows;
      return { v: 2, files: {}, rows: {}, legacy, upgrading: true };
    }
  } catch {}
  return { v: 2, files: {}, rows: {} };
}

function saveCache(c) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    writeCacheJson(CACHE_FILE, c);
  } catch {}
}

const sumTokens = (rows) => rows.reduce((s, r) => s + r.input + r.output + r.cacheRead, 0);

async function scan(archive) {
  const t0 = Date.now();
  const files = [];
  for (const root of SESSION_ROOTS) {
    try {
      for (const f of fs.readdirSync(path.join(root, 'conversations'))) {
        if (f.endsWith('.db')) files.push({ root, f });
      }
    } catch {} // 只装了其中一端时另一个目录不存在
  }
  if (!files.length) return { rows: [], scanMs: 0 };

  const cutoffMs = Date.now() - SCAN_DAYS * 86400000;
  const keepAfter = localDate(cutoffMs);
  const cache = loadCache();
  const activePaths = new Set();
  const rowsMap = {};
  const addRows = (list) => {
    for (const r of list) {
      if (r.date < keepAfter) continue;
      const key = `${r.date}|${r.model}|${r.cwd || ''}`;
      const row = rowsMap[key] || (rowsMap[key] = {
        date: r.date, model: r.model, cwd: r.cwd || null,
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      });
      row.input += r.input;
      row.output += r.output;
      row.cacheRead += r.cacheRead;
      row.cacheWrite += (r.cacheWrite || 0);
    }
  };
  const moves = []; // 升级时要在历史归档里换键的会话

  for (const { root, f } of files) {
    const dbPath = path.join(root, 'conversations', f);
    activePaths.add(dbPath);
    let st;
    try { st = fs.statSync(dbPath); } catch { continue; }
    // 进行中的会话先写 -wal，主库的 mtime/size 要到 checkpoint 才变
    let wal = null;
    try { wal = fs.statSync(`${dbPath}-wal`); } catch {}
    const mtimeMs = wal && wal.size ? Math.max(st.mtimeMs, wal.mtimeMs) : st.mtimeMs;
    const walSize = wal ? wal.size : 0;
    if (mtimeMs < cutoffMs) continue;

    const cachedFile = cache.files[dbPath];
    if (cachedFile && cachedFile.mtimeMs === mtimeMs && cachedFile.size === st.size && cachedFile.walSize === walSize && cachedFile.rows) {
      addRows(cachedFile.rows);
      continue;
    }

    const cid = f.replace(/\.db$/, '');
    const fallbackDate = localDate(mtimeMs);
    const { stepDates, cwd } = readTranscriptInfo(path.join(root, 'brain'), cid);
    const entries = await readDbEntries(dbPath);
    const fileRows = []; // 这里不按扫描窗口过滤：换键时要整个会话的新行
    let lastStep = null;

    for (const e of entries) {
      const tok = parseTokensFromProto(e.data);
      // 过滤非生成事件及无 token 消耗的空记录（避免统计空转与假默认值污染）
      if (!tok || (tok.input + tok.output + tok.cacheRead === 0)) continue;
      const step = firstStepIndex(e.data);
      if (step != null) lastStep = step; // 个别记录不带步骤号，沿用上一条的
      const date = stepDate(stepDates, lastStep) || fallbackDate; // 日志里查不到时才用文件时间

      const m = e.data.toString('latin1').match(/(gemini-[\w\.\-]+|claude-[\w\.\-]+|gpt-[\w\.\-]+|chatgpt-[\w\.\-]+|o1-[\w\.\-]+|o3-[\w\.\-]+)/i);
      const model = m ? m[1].toLowerCase() : 'gemini';
      const freshInput = Math.max(0, tok.input - tok.cacheRead); // prompt_token_count 官方文档写明已含 cached_content_token_count，需要减掉避免重复计费
      fileRows.push({
        date, model, cwd: cwd || null, input: freshInput, output: tok.output, cacheRead: tok.cacheRead,
      });
    }

    const old = cache.legacy?.[dbPath];
    if (archive && old) {
      // 会话只增不减。读出来比旧值还少，多半是这次没读全：不计数、不缓存，归档保持原样，下轮再试
      if (sumTokens(fileRows) < sumTokens(old)) continue;
      moves.push({ dbPath, id: `step-dates:${path.basename(root)}/${cid}`, remove: old, add: fileRows });
    } else if (archive && cache.upgrading) {
      moves.push({ dbPath, id: `step-dates:${path.basename(root)}/${cid}`, remove: [], add: fileRows });
    }

    addRows(fileRows);
    cache.files[dbPath] = { mtimeMs, size: st.size, walSize, rows: fileRows };
  }

  if (moves.length) {
    const saved = archive.rekey('antigravity', moves);
    for (const m of moves) {
      if (saved) delete cache.legacy?.[m.dbPath];
      else delete cache.files[m.dbPath]; // 归档没写进磁盘：下轮重读这个会话，再确认一次
    }
  }
  delete cache.upgrading;

  // 清理不存在的旧缓存
  for (const p of Object.keys(cache.files)) {
    if (!activePaths.has(p)) delete cache.files[p];
  }
  cache.rows = rowsMap;
  saveCache(cache);

  return { rows: Object.values(rowsMap), scanMs: Date.now() - t0 };
}

export function createAntigravityAdapter({ archive } = {}) {
  const rowsCache = swr(5 * 60_000, async () => scan(archive));
  let lastScanMs = 0, lastScanOk = 0;
  const gate = staleGate(60_000, SNAPSHOT_MAX_AGE, fetchQuota);
  let lastOk = 0, lastLatency = 0;

  return {
    id: 'antigravity',
    name: 'Antigravity',
    color: '#fb7185',
    warm() {
      gate({}).catch(() => {});
      rowsCache.warm();
    },
    async quota() {
      try {
        const t0 = Date.now();
        const r = await gate({});
        lastLatency = Date.now() - t0;
        const base = { kind: 'windows', windows: r.data.windows, source: r.data.source };
        if (r.stale) {
          const h = Math.round(r.ageMs / 3600000);
          const age = `数据为 ${h < 1 ? '1 小时内' : h + ' 小时前'}采集`;
          return antigravityRunning()
            ? { ...base, status: 'stale', note: `Antigravity 已运行，但配额读取失败 · ${age}` }
            : { ...base, status: 'dormant', note: `Antigravity 未运行 · ${age}` };
        }
        lastOk = Date.now();
        return { ...base, status: 'online' };
      } catch {
        if (antigravityRunning()) {
          return { status: 'offline', kind: 'windows', windows: [], note: 'Antigravity 已运行，但配额读取失败' };
        }
        // Antigravity 没在跑是常态，不算异常
        return { status: 'dormant', kind: 'windows', windows: [], note: 'Antigravity 运行时自动采集' };
      }
    },
    async usageRows() {
      const t0 = Date.now();
      const r = await rowsCache.get();
      lastScanMs = Date.now() - t0;
      lastScanOk = Date.now();
      return r.rows;
    },
    // 跟随最近一次 quota / scan 实况
    health() {
      const op = lastOk || lastScanOk;
      return { state: op ? 'operational' : 'dormant', latencyMs: Math.round(lastLatency || lastScanMs) };
    },
  };
}
