// Grok Build 配额双凭证与降级链测试（2026-12-17）：
// 1) pickGrokCredentials / localTokenState：cursor::session（桌面客户端/新版 CLI）优先，过期凭证自动跳过
// 2) parseSandUsage：camelCase / snake_case 兼容，保留 1 位小数；套餐不含或组织共享池抛错，不显示 0%
// 3) 端到端：auth.json 同时有有效 cursor::session 与过期 auth.x.ai 时，走 GetSandUsageStatus 返回 online/direct
// 4) 兼容旧 xAI 凭证：无 cursor::session 且 xAI 未过期时仍走 cli-chat-proxy billing；全过期走日志兜底或报准确原因
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SRC = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/\/$/, '');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'gquota-'));
const HOME = path.join(T, 'home');
const SRV = path.join(T, 'server');
fs.cpSync(SRC, SRV, { recursive: true, filter: (p) => !/\/(\.cache|data|tools|\.env)(\/|$)/.test(p) });
fs.mkdirSync(path.join(SRV, '.cache'), { recursive: true });
process.env.HOME = HOME;

const now = Date.now();
const origFetch = globalThis.fetch;

try {
  const {
    pickGrokCredentials, localTokenState, parseSandUsage,
    quotaChain, createGrokAdapter, offlineNote,
  } = await import(path.join(SRV, 'adapters/grok.mjs'));

  // 1) 凭证挑选
  const mixed = {
    'https://auth.x.ai::old': { key: 'xai-expired', expires_at: new Date(now - 1000).toISOString() },
    'cursor::session': { key: 'cur-live', oidc_issuer: 'https://cursor.com', api_origin: 'https://api2.cursor.sh', expires_at: new Date(now + 60 * 86400_000).toISOString() },
  };
  assert.deepEqual(pickGrokCredentials(mixed, now).candidates.map((c) => [c.kind, c.key]), [['cursor', 'cur-live']]);
  assert.equal(localTokenState(mixed, now), 'ok');
  assert.equal(localTokenState({ 'https://auth.x.ai::old': { key: 'x', expires_at: new Date(now + 3600_000).toISOString() } }, now), 'ok');
  assert.equal(localTokenState({ 'cursor::session': { key: 'c', expires_at: new Date(now - 1).toISOString() } }, now), 'expired');
  assert.equal(localTokenState({}, now), 'none');

  // 2) Sand 回包解析
  const sand = parseSandUsage({
    usagePercent: 70.249, hasNonZeroIncludedLimit: true,
    currentPeriodStart: new Date(now - 2 * 86400_000).toISOString(),
    nextResetTimestampUtc: new Date(now + 5 * 86400_000).toISOString(),
  }, now);
  assert.equal(sand.source, 'direct');
  assert.equal(sand.windows[0].label, '7天');
  assert.equal(sand.windows[0].usedPct, 70.2);
  assert.equal(sand.windows[0].resetInSec, 5 * 86400);
  assert.equal(parseSandUsage({ usage_percent: 0, has_non_zero_included_limit: true }, now).windows[0].usedPct, 0);
  assert.throws(() => parseSandUsage({ usagePercent: 0, hasNonZeroIncludedLimit: false }, now), /不含/);
  assert.throws(() => parseSandUsage({ usesPooledEnterpriseAllowance: true, usagePercent: 10 }, now), /组织共享/);
  assert.equal(offlineNote(new Error('grok sand: 当前套餐不含 SuperGrok 额度')), '当前套餐不含 SuperGrok 额度');

  // 3) 端到端：cursor::session 优先，绝不拿它去敲旧 billing
  const grokDir = path.join(HOME, '.grok');
  fs.mkdirSync(grokDir, { recursive: true });
  fs.writeFileSync(path.join(grokDir, 'auth.json'), JSON.stringify(mixed));
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push([url, opts.headers.Authorization]);
    return {
      ok: true, status: 200,
      json: async () => ({
        usagePercent: 42.26, hasNonZeroIncludedLimit: true,
        currentPeriodStart: new Date(Date.now() - 86400_000).toISOString(),
        nextResetTimestampUtc: new Date(Date.now() + 6 * 86400_000).toISOString(),
      }),
    };
  };
  const q = await createGrokAdapter().quota();
  assert.equal(q.status, 'online');
  assert.equal(q.source, 'direct');
  assert.equal(q.windows[0].usedPct, 42.3);
  assert.equal(calls.length, 1);
  assert.ok(String(calls[0][0]).includes('GetSandUsageStatus'));
  assert.equal(calls[0][1], 'Bearer cur-live');

  // 4) 只有旧 xAI 凭证时仍走 billing；过期且无日志时报准确原因
  fs.writeFileSync(path.join(grokDir, 'auth.json'), JSON.stringify({
    'https://auth.x.ai::cur': { key: 'xai-live', expires_at: new Date(Date.now() + 3600_000).toISOString() },
  }));
  const oldCalls = [];
  globalThis.fetch = async (url, opts) => {
    oldCalls.push([url, opts.headers.Authorization]);
    if (String(url).includes('/v1/settings')) return { ok: true, status: 200, json: async () => ({ subscription_tier_display: 'SuperGrok' }) };
    return {
      ok: true, status: 200,
      json: async () => ({ config: { creditUsagePercent: 15, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: new Date(Date.now() - 86400_000).toISOString(), end: new Date(Date.now() + 6 * 86400_000).toISOString() } } }),
    };
  };
  const legacy = await quotaChain();
  assert.equal(legacy.windows[0].usedPct, 15);
  assert.equal(legacy.note, 'SuperGrok 订阅');
  assert.equal(oldCalls.length, 2);
  assert.ok(String(oldCalls[0][0]).includes('cli-chat-proxy.grok.com/v1/billing'));
  assert.equal(oldCalls[0][1], 'Bearer xai-live');

  fs.writeFileSync(path.join(grokDir, 'auth.json'), JSON.stringify({ 'https://auth.x.ai::old': { key: 'x', expires_at: new Date(Date.now() - 1000).toISOString() } }));
  const expired = await createGrokAdapter().quota();
  assert.equal(expired.status, 'offline');
  assert.match(expired.note, /登录已过期，在 Grok Build 客户端或 CLI 重新登录后自动恢复/);

  console.log('Grok 配额测试通过: 双凭证识别(cursor优先)/Sand解析/套餐不含透传/本机直连/旧xAI兼容/过期提示');
} finally {
  globalThis.fetch = origFetch;
  fs.rmSync(T, { recursive: true, force: true });
}
