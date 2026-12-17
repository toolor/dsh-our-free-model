/**
 * 回归测试：WorkBuddy 成长中心任务（accept → claim → 回读确认）。
 *
 * Run: `node scripts/source-rewrite/018-buddy-growth-tasks-test.mjs`
 *
 * ## 这个测试证明什么
 *
 * 2026-12-17 新增 `vendor/channel-pack/src/buddy-growth-tasks.ts`：
 * 成长任务是「行为型」任务链 —— accept 登记 → 真实行为推进 progress → claim 领奖。
 *
 * 本测试用桩件覆盖全部判定分支：
 * 1. accept 成功 + claim 成功 + 回读 claimed 且有到账额 → confirmed
 * 2. accept 被拒（prerequisite not met） → accept_failed（如实报告，不伪造行为）
 * 3. accept 成功但 progress 未达标 → not_completed（如实报告需要用户做什么）
 * 4. claim 回执无到账额且回读也不是 claimed → unconfirmed（**不**计入已领）
 * 5. 回读显示 claimed 但到账额为 0 → unconfirmed（**不**计入已领）
 * 6. claim 返回 already → already_claimed
 * 7. **配置值不是到账额**：reward_credit=50 但无 actual_credit → 不计入
 * 8. 只有一个候选任务时只发一个 accept
 * 9. 幂等：claimed 状态的任务不进候选（不重复 accept/claim）
 */

import assert from 'node:assert/strict'
import { runBuddyGrowthTasks } from '../../vendor/channel-pack/src/buddy-growth-tasks.ts'

const CREDENTIAL = { access_token: 'stub-token', user_id: 'stub-user' }
const PRODUCT = {
  endpoint: 'https://stub.invalid',
  apiDomain: 'copilot.tencent.com',
  productCode: 'codebuddy',
  userAgent: 'stub-agent',
}

/** 造一个任务行。 */
function taskRow(code, status, options = {}) {
  return {
    task_code: code,
    title: options.title ?? code,
    task_desc: options.desc ?? `完成 ${code}`,
    accept_status: status,
    progress: options.progress ?? null,
    reward_credit: options.rewardCredit ?? 50,
    locked: options.locked ?? false,
    ...(options.validEnd !== undefined ? { valid_end: options.validEnd } : {}),
    ...(options.actualCredit !== undefined ? { actual_credit: options.actualCredit } : {}),
  }
}

/**
 * 造一个桩 fetcher。
 *
 * @param {object} options
 * @param {Record<string, unknown>[]} options.before - 领取前的任务行
 * @param {Record<string, unknown>[]} options.after - 回读后的任务行
 * @param {boolean} [options.acceptOk] - accept 是否成功
 * @param {string} [options.acceptMessage] - accept 失败时的 message
 * @param {number} [options.claimCredit] - claim 回执的到账积分
 * @param {number} [options.claimStatus] - claim 的 HTTP 状态
 * @param {string} [options.claimMessage] - claim 的 msg
 * @param {boolean} [options.hasBuddy] - 是否有 Buddy 实例
 */
function makeFetcher(options) {
  const calls = []
  let getCount = 0
  const fetcher = async (url, init) => {
    const method = init?.method ?? 'GET'
    const body = init?.body
    calls.push({ url, method, body })
    const path = String(url)

    if (method === 'GET' && path.includes('/buddy/visible')) {
      return json({ code: 0, msg: 'OK', data: { has_buddy: options.hasBuddy ?? true, buddy_visible: options.hasBuddy ?? true } })
    }

    if (method === 'GET') {
      getCount += 1
      const rows = getCount === 1 ? options.before : options.after
      return json({ code: 0, msg: 'OK', data: { tasks: rows } })
    }

    if (path.includes('/tasks/accept')) {
      const parsed = JSON.parse(body)
      if (options.acceptOk === false) {
        return json({
          code: 0,
          msg: 'OK',
          data: {
            results: parsed.task_codes.map((code) => ({
              task_code: code,
              status: 'error',
              message: options.acceptMessage ?? 'prerequisite not met: first_buddy',
            })),
          },
        })
      }
      return json({
        code: 0,
        msg: 'OK',
        data: { results: parsed.task_codes.map((code) => ({ task_code: code, status: 'accepted' })) },
      })
    }

    // claim
    const status = options.claimStatus ?? 200
    if (status !== 200) {
      return json({ code: status === 400 ? 400 : -1, msg: options.claimMessage ?? 'task not completed' }, status)
    }
    const data = {}
    if (options.claimCredit !== undefined) data.credit = options.claimCredit
    data.energy = 5
    return json({ code: 0, msg: 'OK', data })
  }
  fetcher.calls = calls
  return fetcher
}

function json(body, status = 200) {
  const text = JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  }
}

// ── 1. 全链路成功 → confirmed ──
{
  const before = [taskRow('t1', 'not_accepted', { rewardCredit: 50 })]
  const after = [taskRow('t1', 'claimed', { rewardCredit: 50, actualCredit: 50 })]
  const fetcher = makeFetcher({ before, after, claimCredit: 50 })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.verification, 'confirmed', '应判为 confirmed')
  assert.equal(result.totalCredit, 50, '应计入 50 积分')
  assert.equal(result.outcomes.length, 1)
  assert.equal(result.outcomes[0].status, 'confirmed')
  assert.equal(result.outcomes[0].credit, 50)
}

// ── 2. accept 被拒（前置未满足）→ accept_failed ──
{
  const before = [taskRow('t1', 'not_accepted')]
  const after = before
  const fetcher = makeFetcher({
    before,
    after,
    acceptOk: false,
    acceptMessage: 'prerequisite not met: first_buddy',
  })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.verification, 'blocked', '应判为 blocked')
  assert.equal(result.totalCredit, 0, '**不**应计入积分')
  assert.equal(result.outcomes[0].status, 'accept_failed')
  assert.ok(result.outcomes[0].message.includes('prerequisite'), '应保留服务端原因')
}

// ── 3. accept 成功但 progress 未达标 → not_completed ──
{
  const before = [taskRow('t1', 'accepted', { progress: { current: 0, target: 1 }, desc: '桌面端对话1次' })]
  const after = before
  const fetcher = makeFetcher({ before, after })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.verification, 'blocked', '应判为 blocked')
  assert.equal(result.totalCredit, 0, '**不**应计入积分')
  assert.equal(result.outcomes[0].status, 'not_completed')
  assert.ok(result.outcomes[0].message.includes('桌面端对话1次'), '应说明用户要做什么')
  assert.ok(result.outcomes[0].message.includes('0/1'), '应带上进度')
}

// ── 4. claim 成功但回读不是 claimed → unconfirmed ──
{
  const before = [taskRow('t1', 'accepted', { progress: { current: 1, target: 1 } })]
  const after = [taskRow('t1', 'accepted', { progress: { current: 1, target: 1 } })]
  const fetcher = makeFetcher({ before, after, claimCredit: 50 })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.verification, 'unconfirmed', '未确认不应算成功')
  assert.equal(result.totalCredit, 0, '**不**应计入积分')
  assert.equal(result.outcomes[0].status, 'unconfirmed')
}

// ── 5. 回读 claimed 但到账额为 0 → unconfirmed ──
{
  const before = [taskRow('t1', 'accepted', { progress: { current: 1, target: 1 }, rewardCredit: 50 })]
  const after = [taskRow('t1', 'claimed', { rewardCredit: 50 })] // 无 actual_credit
  const fetcher = makeFetcher({ before, after }) // claim 回执也不带 credit
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.totalCredit, 0, '**不**应计入积分（配置值不是到账额）')
  assert.equal(result.outcomes[0].status, 'unconfirmed')
}

// ── 6. claim 返回 already → already_claimed ──
{
  const before = [taskRow('t1', 'accepted', { progress: { current: 1, target: 1 } })]
  const after = [taskRow('t1', 'claimed', { rewardCredit: 50, actualCredit: 50 })]
  const fetcher = makeFetcher({
    before,
    after,
    claimStatus: 400,
    claimMessage: 'already claimed',
  })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.totalCredit, 0, '已领过不该算新增')
  assert.equal(result.outcomes[0].status, 'already_claimed')
}

// ── 7. claim 回执有到账额但回读未 claimed → unconfirmed（回读是唯一依据）──
{
  const before = [taskRow('t1', 'accepted', { progress: { current: 1, target: 1 } })]
  const after = [taskRow('t1', 'accepted', { progress: { current: 1, target: 1 } })]
  const fetcher = makeFetcher({ before, after, claimCredit: 300 })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.totalCredit, 0, '回读未证实就**不**计入')
  assert.equal(result.outcomes[0].status, 'unconfirmed')
}

// ── 8. 只处理指定任务码 ──
{
  const before = [
    taskRow('t1', 'not_accepted'),
    taskRow('t2', 'not_accepted'),
    taskRow('t3', 'not_accepted'),
  ]
  const after = before.map((row) => ({ ...row, accept_status: 'claimed', actual_credit: 50 }))
  const fetcher = makeFetcher({ before, after, claimCredit: 50 })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, { onlyTaskCodes: ['t2'] }, fetcher)
  const accepts = fetcher.calls.filter((call) => call.method === 'POST' && String(call.url).includes('/tasks/accept'))
  assert.equal(accepts.length, 1, '只应 accept 指定的任务')
  assert.ok(accepts[0].body.includes('t2'), 'accept 的应是 t2')
  assert.equal(result.outcomes.length, 1, '只应处理一个任务')
  assert.equal(result.outcomes[0].taskCode, 't2')
}

// ── 9. 已 claimed 的任务不进候选（不重复 accept/claim）──
{
  const before = [
    taskRow('done1', 'claimed', { actualCredit: 50 }),
    taskRow('new1', 'not_accepted'),
  ]
  const after = [
    taskRow('done1', 'claimed', { actualCredit: 50 }),
    taskRow('new1', 'claimed', { actualCredit: 50 }),
  ]
  const fetcher = makeFetcher({ before, after, claimCredit: 50 })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  const accepts = fetcher.calls.filter((call) => call.method === 'POST' && String(call.url).includes('/tasks/accept'))
  assert.equal(accepts.length, 1, '只 accept 未接受的任务')
  assert.ok(accepts[0].body.includes('new1'), 'accept 的应是 new1')
  assert.ok(!accepts[0].body.includes('done1'), '已领取的任务不应重复 accept')
  assert.equal(result.totalCredit, 50, '只计入本次新增')
}

// ── 10. locked 的任务不进候选 ──
{
  const before = [taskRow('l1', 'not_accepted', { locked: true })]
  const after = before
  const fetcher = makeFetcher({ before, after })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.outcomes.length, 0, 'locked 任务不应处理')
  const accepts = fetcher.calls.filter((call) => call.method === 'POST' && String(call.url).includes('/tasks/accept'))
  assert.equal(accepts.length, 0, 'locked 任务不应 accept')
}

// ── 11. 即将到期的任务会被提醒 ──
{
  const soon = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  const before = [taskRow('e1', 'not_accepted', { validEnd: soon })]
  const after = before
  const fetcher = makeFetcher({ before, after })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.ok(
    result.messages.some((message) => message.includes('即将到期')),
    '应提醒任务即将到期',
  )
}

// ── 12. 未完成任务要带上任务描述（用户要知道做什么）──
{
  const before = [taskRow('n1', 'accepted', { progress: { current: 0, target: 1 }, desc: '新建 1 个任务并发起对话' })]
  const after = before
  const fetcher = makeFetcher({ before, after })
  const result = await runBuddyGrowthTasks(CREDENTIAL, PRODUCT, {}, fetcher)
  assert.equal(result.outcomes[0].status, 'not_completed')
  assert.ok(result.outcomes[0].message.includes('新建 1 个任务并发起对话'), '应带上任务描述')
  assert.ok(result.outcomes[0].message.includes('0/1'), '应带上进度')
}

console.log('buddy growth tasks: 全部断言通过 ✅')
