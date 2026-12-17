/**
 * 回归测试：Loomy 新手任务「领取后回读确认」判定分级。
 *
 * Run: `node scripts/source-rewrite/017-loomy-readback-test.mjs`
 *
 * ## 这个测试证明什么
 *
 * 2026-12-17 改造了 `vendor/channel-pack/src/loomy-onboarding.ts`：
 * 旧实现只做 before GET → POST，把 POST 回执当成功；新实现改成
 * before GET → 逐项 POST → after GET 三段式，**以回读为唯一成功依据**，
 * 且要求「状态翻转」与「服务端自报 earned 增量」**两个条件同时**满足。
 *
 * 本测试用桩件覆盖全部判定分支：
 * 1. 全部翻��且积分到位 → confirmed
 * 2. 状态翻了但服务端没加分 → unconfirmed（**不**计入 claimed）
 * 3. 状态没翻 → pending（**不**计入 claimed）
 * 4. 回读请求失败 → 整批 unconfirmed + readbackOk=false
 * 5. 服务端不返回 earned → 降级为只看状态翻转，且 serverEarnedChecked=false
 * 6. 此前已完成的任务被跳过（**不发请求**）
 * 7. earnedDelta / serverEarnedDelta 数值正确
 */

import assert from 'node:assert/strict'
// 直接 import TS 源；esbuild 预编译时会把 .js → .ts 的内部导入一并解析。
import {
  claimAllLoomyOnboardingTasks,
  LOOMY_TASK_POINTS,
} from '../../vendor/channel-pack/src/loomy-onboarding.ts'

const CREDENTIAL = { access_token: 'stub-token' }
const PRODUCT = { apiBase: 'https://stub.invalid/api/v1' }

/**
 * 造一个桩 fetcher。
 *
 * @param {object} options
 * @param {Record<string, boolean>} options.before - 领取前的任务状态
 * @param {Record<string, boolean>} options.after - 回读后的任务状态
 * @param {number} [options.serverEarnedBefore] - before 响应里的服务端 earned
 * @param {number} [options.serverEarnedAfter] - after 响应里的服务端 earned
 * @param {boolean} [options.failAfter] - after GET 直接抛错（模拟回读失败）
 * @param {boolean} [options.omitServerEarned] - 响应里不带 earned 字段
 */
function makeFetcher(options) {
  const calls = []
  let getCount = 0
  const fetcher = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: init?.body })
    if (method === 'GET') {
      getCount += 1
      if (getCount === 1) {
        return jsonResponse(options.before, options.serverEarnedBefore, options.omitServerEarned)
      }
      if (options.failAfter) throw new Error('模拟回读网络失败')
      return jsonResponse(options.after, options.serverEarnedAfter, options.omitServerEarned)
    }
    // POST complete
    return jsonResponse({ alreadyCompleted: false, balance: 100 })
  }
  fetcher.calls = calls
  return fetcher
}

/** 造一个信封格式的 JSON 响应。 */
function jsonResponse(tasks, earned, omitEarned) {
  const data = { tasks, total: 10000 }
  if (!omitEarned && earned !== undefined) data.earned = earned
  return {
    ok: true,
    status: 200,
    json: async () => ({ code: '000000', desc: 'ok', data }),
  }
}

const ALL_KEYS = Object.keys(LOOMY_TASK_POINTS)
const ALL_DONE = Object.fromEntries(ALL_KEYS.map(key => [key, true]))
const NONE_DONE = Object.fromEntries(ALL_KEYS.map(key => [key, false]))

// ── 1. 全部翻转且积分到位 → confirmed ──
{
  const fetcher = makeFetcher({
    before: NONE_DONE,
    after: ALL_DONE,
    serverEarnedBefore: 0,
    serverEarnedAfter: 10000,
  })
  const result = await claimAllLoomyOnboardingTasks(CREDENTIAL, PRODUCT, fetcher)
  assert.equal(result.verification, 'confirmed', '应判为 confirmed')
  assert.equal(result.claimed.length, 8, '8 项都应确认')
  assert.equal(result.earned, 10000, '累计已领应为 10000')
  assert.equal(result.earnedDelta, 10000, '本地增量应为 10000')
  assert.equal(result.serverEarnedDelta, 10000, '服务端增量应为 10000')
  assert.equal(result.serverEarnedChecked, true, '应做了双条件校验')
  assert.equal(result.readbackOk, true, '回读应成功')
}

// ── 2. 状态翻了但服务端没加分 → unconfirmed ──
{
  const fetcher = makeFetcher({
    before: NONE_DONE,
    after: ALL_DONE,
    serverEarnedBefore: 0,
    serverEarnedAfter: 0, // 状态翻了，分数没动
  })
  const result = await claimAllLoomyOnboardingTasks(CREDENTIAL, PRODUCT, fetcher)
  assert.equal(result.verification, 'unconfirmed', '应判为 unconfirmed')
  assert.equal(result.claimed.length, 0, '**不**应计入 claimed')
  assert.equal(result.serverEarnedDelta, 0, '服务端增量应为 0')
  assert.ok(
    result.items.every(item => item.status === 'unconfirmed'),
    '每一项都应是 unconfirmed',
  )
  assert.ok(
    result.items.every(item => (item.error ?? '').includes('小于预期')),
    '每一项都应说明增量不足',
  )
}

// ── 3. 状态没翻 → pending ──
{
  const fetcher = makeFetcher({
    before: NONE_DONE,
    after: NONE_DONE, // 服务端没置位
    serverEarnedBefore: 0,
    serverEarnedAfter: 0,
  })
  const result = await claimAllLoomyOnboardingTasks(CREDENTIAL, PRODUCT, fetcher)
  assert.equal(result.verification, 'pending', '应判为 pending')
  assert.equal(result.claimed.length, 0, '**不**应计入 claimed')
  assert.ok(
    result.items.every(item => item.status === 'pending'),
    '每一项都应是 pending',
  )
}

// ── 4. 回读失败 → 整批 unconfirmed ──
{
  const fetcher = makeFetcher({
    before: NONE_DONE,
    after: ALL_DONE,
    serverEarnedBefore: 0,
    serverEarnedAfter: 10000,
    failAfter: true,
  })
  const result = await claimAllLoomyOnboardingTasks(CREDENTIAL, PRODUCT, fetcher)
  assert.equal(result.verification, 'unconfirmed', '应判为 unconfirmed')
  assert.equal(result.readbackOk, false, 'readbackOk 应为 false')
  assert.equal(result.claimed.length, 0, '**不**应计入 claimed')
  assert.equal(result.earned, 0, '累计已领应保持 before 快照（0）')
  assert.equal(result.earnedAfter, 0, 'earnedAfter 应等于 before')
  assert.ok(
    result.items.every(item => item.status === 'unconfirmed'),
    '每一项都应是 unconfirmed',
  )
  assert.ok(
    result.items.every(item => (item.error ?? '').includes('回读失败')),
    '每一项都应说明回读失败',
  )
}

// ── 5. 服务端不返回 earned → 降级为只看状态翻转 ──
{
  const fetcher = makeFetcher({
    before: NONE_DONE,
    after: ALL_DONE,
    omitServerEarned: true,
  })
  const result = await claimAllLoomyOnboardingTasks(CREDENTIAL, PRODUCT, fetcher)
  assert.equal(result.verification, 'confirmed', '降级后应按状态翻转判为 confirmed')
  assert.equal(result.serverEarnedChecked, false, '应标注未做双条件校验')
  assert.equal(result.serverEarnedDelta, undefined, '服务端增量应为 undefined')
  assert.equal(result.claimed.length, 8, '8 项都应确认')
}

// ── 6. 此前已完成的任务被跳过，且不发请求 ──
{
  // before：已有 2 项完成（累计 1500）；after：其余 6 项全部完成（累计 10000）。
  const before = { ...NONE_DONE, first_message: true, pick_skill: true }
  const after = ALL_DONE
  const fetcher = makeFetcher({
    before,
    after,
    serverEarnedBefore: 1500,
    serverEarnedAfter: 10000,
  })
  const result = await claimAllLoomyOnboardingTasks(CREDENTIAL, PRODUCT, fetcher)
  const posts = fetcher.calls.filter(call => call.method === 'POST')
  assert.equal(posts.length, 6, '只应对 6 个未完成任务发 POST')
  assert.ok(
    !posts.some(call => call.body.includes('first_message')),
    'first_message 已完成，不应再发请求',
  )
  assert.ok(
    !posts.some(call => call.body.includes('pick_skill')),
    'pick_skill 已完成，不应再发请求',
  )
  assert.deepEqual(
    result.skipped.sort(),
    ['first_message', 'pick_skill'],
    'skipped 应含两个已完成任务',
  )
  assert.equal(result.earned, 10000, '累计已领应为 10000')
  assert.equal(result.earnedBefore, 1500, 'earnedBefore 应为 1500')
  assert.equal(result.earnedDelta, 8500, '本地增量应为 8500')
  assert.equal(result.serverEarnedDelta, 8500, '服务端增量应为 8500')
}

// ── 7. 部分翻转：部分 confirmed + 部分 pending → partial ──
{
  const after = { ...NONE_DONE, first_message: true, pick_skill: true }
  const fetcher = makeFetcher({
    before: NONE_DONE,
    after,
    serverEarnedBefore: 0,
    serverEarnedAfter: 1500,
  })
  const result = await claimAllLoomyOnboardingTasks(CREDENTIAL, PRODUCT, fetcher)
  assert.equal(result.verification, 'partial', '应判为 partial')
  assert.equal(result.claimed.length, 2, '只有 2 项应确认')
  assert.equal(result.claimed.reduce((sum, item) => sum + item.points, 0), 1500, '确认分值应为 1500')
  assert.equal(
    result.items.filter(item => item.status === 'pending').length,
    6,
    '其余 6 项应为 pending',
  )
}

console.log('loomy readback: 全部断言通过 ✅')
