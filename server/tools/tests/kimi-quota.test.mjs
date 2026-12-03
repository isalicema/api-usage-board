// Kimi 配额解析：用量为 0 时接口省略 used 字段，不能显示成「暂缺数据」。数值均为合成数据。
import assert from 'node:assert/strict';
const { quotaWindows } = await import(new URL('../../adapters/kimi.mjs', import.meta.url));

const now = Date.parse('2026-01-01T00:00:00Z');
const five = (detail) => ({ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', resetTime: '2026-01-01T02:30:00Z', ...detail } });
const week = (u) => ({ limit: '100', resetTime: '2026-01-04T00:00:00Z', ...u });
const pct = (j) => quotaWindows(j, now).map((w) => [w.label, w.usedPct]);

assert.deepEqual(pct({ limits: [five({ remaining: '100' })], usage: week({ used: '40', remaining: '60' }) }), [['5小时', 0], ['7天', 40]], '没有 used：5 小时按 0%');
assert.deepEqual(pct({ limits: [five({ remaining: '75' })], usage: week({ remaining: '100' }) }), [['5小时', 25], ['7天', 0]], '只有 remaining：用 limit - remaining');
assert.deepEqual(pct({ limits: [five({ used: '100' })], usage: week({ used: '100' }) }), [['5小时', 100], ['7天', 100]], '用尽时没有 remaining：用 used');
assert.deepEqual(pct({ limits: [five({})] }), [['5小时', null]], '两个字段都没有：仍是未知，不猜成 0');
assert.equal(quotaWindows({ limits: [five({ remaining: '100' })] }, now)[0].timePct, 50);
console.log('Kimi 配额解析测试通过: 省略 used/只有 remaining/用尽/两者都缺');
