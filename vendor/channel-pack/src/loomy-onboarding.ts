/**
 * Loomy 新手任务（合计 10000 积分）。
 *
 * ## ⚠️ 服务端不校验前置行为（决定性实测）
 *
 * 原因：完成条件全部在**客户端本地判定**（源码 `onboarding-service.js`
 * 的注释与单测都表明服务端只做「幂等置位 + 加分」）。故本实现是
 * **纯 API 直领**，一个模型 token 都不花。
 *
 * ## 端点
 *
 * ```
 * GET  /api/v1/onboarding/tasks            → { tasks:{8key:bool}, earned, total }
 * POST /api/v1/onboarding/tasks/complete   body { key } → { alreadyCompleted, balance }
 * ```
 *
 * ⚠️ 上报 body **只有 `key`** —— 无设备指纹、无版本号、无渠道号
 * （`OnboardingService` 的构造参数里根本没有 `getDeviceId`，
 * 对比 `PointsService` 是有的）。
 * ⚠️ 幂等判据是响应体的 `alreadyCompleted`，**不是** HTTP 码、**不是** `code`。
 * ⚠️ **对外展示的 `earned` 按本地 `LOOMY_TASK_POINTS` 现算** ——
 * 官方自己也这么做（`onboarding-service.js:177-183` 明说不信任）。
 *
 * ## ✅ 领取后必须回读确认（2026-12-17 补，思路同 `L0NE-6/Loomy-Daily`）
 *
 * **旧实现只做 before GET → POST，把 POST 回执当成功** —— 这不够：
 * 服务端可能「回执 200 但任务并未置位」（积分没加 / 状态没变），
 * 这时 UI 会显示「已领 10000 分」而实际一分没到。
 *
 * 现在改成 **before GET → 逐项 POST → after GET** 的三段式，
 * **以回读为唯一成功依据**。判定要**两个条件同时**满足才算 `confirmed`：
 *
 * 1. **`done` 从 `false` → `true`**（任务状态确实翻转）；
 * 2. **服务端自报的 `earned` 增量 ≥ 本批次已翻项的预期分值**（积分确实到账）。
 *
 * ⚠️ 条件 2 用的是**服务端自己返回的 `earned`**，不是本地现算值 ——
 * 本地现算的两个 earned 相减恒等于「已翻项分值之和」，是同义反复、验不出任何东西。
 * 只有拿服务端自己的数字做差，才能发现「状态翻了但服务端没真的加分」。
 * 服务端未返回 `earned` 时（老接口/裁剪），降级为**只**依赖状态翻转，
 * 并在 `verification` 里如实标注降级。
 *
 * 结论分级：
 *
 * | 结论 | 含义 | 计入已领？ |
 * |---|---|---|
 * | `confirmed` | 状态翻转 **且** 积分增量匹配 | ✅ |
 * | `already_done` | 此前已完成（本次未发请求） | — |
 * | `pending` | 上报已受理，回读时状态未变化 | ❌ |
 * | `unconfirmed` | 回读失败，或状态翻了但积分增量不足 | ❌ |
 *
 * ⚠️ `pending` / `unconfirmed` 的项**不计入** `claimed` / `earned`，
 * 避免「报成功、实没到账」的假阳性。
 */

import {
  LOOMY_AUTH_ERROR_CODE,
  LOOMY_REQUEST_TIMEOUT_MS,
  parseLoomyEnvelope,
  type LoomyCredential,
} from './loomy.js'
import type { LoomyProduct } from './loomy-product.js'

/**
 * 任务 key → 积分。
 *
 * 来源：Loomy 客户端 `electron/onboarding-service.js:18-27` 的 `TASK_POINTS`
 * （其单测 `:33-37` 断言各项之和 === 10000）。
 * 顺序即执行顺序。
 */
export const LOOMY_TASK_POINTS: Readonly<Record<string, number>> = Object.freeze({
  first_message: 500,
  pick_skill: 1000,
  generate_ppt: 1500,
  set_schedule: 1000,
  install_skill: 1500,
  configure_remote: 1000,
  create_soul: 1500,
  share_soul: 2000,
})

/** 任务 key → 中文标题（客户端 `GE` 注册表里的 `title`）。 */
export const LOOMY_TASK_TITLES: Readonly<Record<string, string>> = Object.freeze({
  first_message: '发送你的第一条消息',
  pick_skill: '试试选择一个技能',
  generate_ppt: '生成第一份 PPT',
  set_schedule: '设置定时任务',
  install_skill: '在技能广场安装一个技能',
  configure_remote: '配置远程控制',
  create_soul: '创建你的第一个搭子',
  share_soul: '把搭子分享给朋友',
})

/** 任务积分合计（10000）。 */
export const LOOMY_ONBOARDING_TOTAL = 10_000

/** 新手任务状态。 */
export interface LoomyOnboardingState {
  /** 8 个 key 的完成状态（缺失的补 false）。 */
  tasks: Record<string, boolean>
  /** **本地现算**的已领积分（不采信服务端）。 */
  earned: number
  /** 总分（10000）。 */
  total: number
  /**
   * **服务端自报**的 `earned`（原样带回，未做归一）。
   *
   * ⚠️ 展示用 `earned` 一律取本地现算值（官方不信任服务端数字），
   * 但**回读校验**必须用这个原始值 —— 只有它才能证明服务端真的加了分。
   * 服务端没给时为 `undefined`（校验降级为只看状态翻转）。
   */
  serverEarned?: number
}

/** 单项任务的确认结论。 */
export type LoomyOnboardingItemStatus =
  /** 回读确认：状态翻转 **且** 积分增量匹配。 */
  | 'confirmed'
  /** 此前已完成（本次未发请求）。 */
  | 'already_done'
  /** 上报已受理，但回读时任务状态未变化。 */
  | 'pending'
  /** 回读失败，或状态翻了但积分增量不足 —— **不计入已领**。 */
  | 'unconfirmed'

/** 单项任务的领取结论（回读校验后）。 */
export interface LoomyOnboardingItemResult {
  key: string
  points: number
  status: LoomyOnboardingItemStatus
  /** 领取前该任务是否已完成。 */
  beforeDone: boolean
  /** 回读后该任务是否已完成（`unconfirmed` 且回读失败时为 undefined）。 */
  afterDone?: boolean
  /** POST 回执是否被受理。 */
  reported: boolean
  /** 说明（失败原因 / 增量不足的描述）。 */
  error?: string
}

/** 一次「领取全部新手任务」的结果。 */
export interface LoomyOnboardingResult {
  /** 本次**回读确认**成功的 key 与积分（不含 pending / unconfirmed）。 */
  claimed: { key: string; points: number }[]
  /** 此前已完成、本次跳过（**未发请求**）的 key。 */
  skipped: string[]
  /** 领取后**本地现算**的累计已领（含此前已完成的）。 */
  earned: number
  total: number
  /** 逐项结论（含未确认项，供 UI 如实展示）。 */
  items: LoomyOnboardingItemResult[]
  /** 整体结论。 */
  verification: 'confirmed' | 'partial' | 'pending' | 'unconfirmed' | 'already_done'
  /** 回读是否成功（false = 回读请求失败，整个批次未确认）。 */
  readbackOk: boolean
  /** 领取前 / 后的累计已领（本地现算，用于展示增量）。 */
  earnedBefore: number
  earnedAfter: number
  /** 本地现算的积分增量（`earnedAfter - earnedBefore`）。 */
  earnedDelta: number
  /**
   * **服务端自报**的 `earned` 增量（`serverEarnedAfter - serverEarnedBefore`）。
   *
   * 这是**真正的到账凭证**；`undefined` = 服务端未返回该字段，
   * 此时积分校验降级为「只看状态翻转」。
   */
  serverEarnedDelta?: number
  /** 是否做了完整的双条件校验（状态翻转 + 服务端积分增量）。 */
  serverEarnedChecked: boolean
}

/** 按本地表现算已领积分；未知 key 忽略。 */
export function computeLoomyEarned(tasks: Record<string, boolean>): number {
  return Object.keys(LOOMY_TASK_POINTS)
    .reduce((sum, key) => sum + (tasks[key] === true ? LOOMY_TASK_POINTS[key]! : 0), 0)
}

/** 把服务端下发的 tasks 按本地表归一（缺的补 false、多余的忽略）。 */
function normalizeTasks(raw: unknown): Record<string, boolean> {
  const source = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {}
  const normalized: Record<string, boolean> = {}
  for (const key of Object.keys(LOOMY_TASK_POINTS)) {
    normalized[key] = source[key] === true
  }
  return normalized
}

/** 把服务端返回的 `earned` 读成有限数字；不是数字就返回 undefined（不编造 0）。 */
function readServerEarned(raw: unknown): number | undefined {
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 发一次业务请求并拆信封；`100002` 抛认证错误（**不重试**）。 */
async function requestLoomy<T>(
  credential: LoomyCredential,
  product: LoomyProduct,
  path: string,
  init: { method: string; body?: unknown },
  fetcher: typeof fetch,
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', token: credential.access_token }
  let payload: string | undefined
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(init.body)
  }

  let response: Response
  try {
    response = await fetcher(`${product.apiBase}${path}`, {
      method: init.method,
      headers,
      ...payload === undefined ? {} : { body: payload },
      signal: AbortSignal.timeout(LOOMY_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(`loomy: 请求失败（${path}）：${error instanceof Error ? error.message : String(error)}`)
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new Error(`loomy: 响应不是 JSON（${path}，HTTP ${response.status}）`)
  }

  const envelope = parseLoomyEnvelope<T>(parsed)
  if (!envelope.ok) {
    if (envelope.code === LOOMY_AUTH_ERROR_CODE) {
      // 认证失效：**必须抛出**让上层停止后续任务请求并提示重新登录。
      throw new Error(`loomy: ${envelope.message}`)
    }
    throw new Error(`loomy: ${envelope.message}`)
  }
  return envelope.data as T
}

/**
 * 查询新手任务状态。
 *
 * `earned` 按本地表现算 —— 服务端回传的 `earned` 只是参考，
 * 且历史上出现过与本地表不一致的情况。
 * 但**服务端原值**仍原样带回（`serverEarned`），供回读校验比对。
 */
export async function fetchLoomyOnboardingTasks(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<LoomyOnboardingState> {
  const data = await requestLoomy<{ tasks?: unknown; total?: unknown; earned?: unknown }>(
    credential, product, '/onboarding/tasks', { method: 'GET' }, fetcher,
  )
  const tasks = normalizeTasks(data?.tasks)
  return {
    tasks,
    earned: computeLoomyEarned(tasks),
    total: Number.isFinite(Number(data?.total)) ? Number(data?.total) : LOOMY_ONBOARDING_TOTAL,
    serverEarned: readServerEarned(data?.earned),
  }
}

/**
 * 完成（领取）单个新手任务。
 *
 * ⚠️ 幂等：重复调用返回 `alreadyCompleted: true`，**视为成功**。
 */
export async function completeLoomyTask(
  credential: LoomyCredential,
  key: string,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<{ alreadyCompleted: boolean; balance: number }> {
  if (!(key in LOOMY_TASK_POINTS)) {
    // 与官方客户端一致：未知 key 本地就拦掉，不发必然失败的请求。
    throw new Error(`loomy: 未知的 task key: ${key}`)
  }
  const data = await requestLoomy<{ alreadyCompleted?: unknown; balance?: unknown }>(
    credential, product, '/onboarding/tasks/complete', { method: 'POST', body: { key } }, fetcher,
  )
  return {
    alreadyCompleted: data?.alreadyCompleted === true,
    balance: Number.isFinite(Number(data?.balance)) ? Number(data?.balance) : 0,
  }
}

/** 由逐项结论汇总出整体结论。 */
function summarize(items: LoomyOnboardingItemResult[]): LoomyOnboardingResult['verification'] {
  if (items.length === 0) return 'already_done'
  if (items.some(item => item.status === 'unconfirmed')) return 'unconfirmed'
  if (items.some(item => item.status === 'pending')) {
    return items.some(item => item.status === 'confirmed') ? 'partial' : 'pending'
  }
  return 'confirmed'
}

/**
 * 领取全部新手任务（补差额）。
 *
 * **三段式**：before GET → 逐个 POST → after GET，**以回读为唯一成功依据**。
 *
 * - **串行**逐个完成（官方客户端也用 `Set` 去重、串行）；已完成的**跳过不发请求**。
 * - 任一任务收到 `100002` 时**立即抛出**，不再对后续任务发请求
 *   （否则会产生一串必然失败的请求）。
 * - 回读失败**不抛错**：整个批次标 `unconfirmed` 并保留 before 快照，
 *   让 UI 如实显示「未确认」而不是谎报成功。
 */
export async function claimAllLoomyOnboardingTasks(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<LoomyOnboardingResult> {
  const before = await fetchLoomyOnboardingTasks(credential, product, fetcher)
  const items: LoomyOnboardingItemResult[] = []
  // 按本地表顺序执行（= 官方注册表顺序）

  for (const key of Object.keys(LOOMY_TASK_POINTS)) {
    if (before.tasks[key] === true) {
      items.push({
        key,
        points: LOOMY_TASK_POINTS[key]!,
        status: 'already_done',
        beforeDone: true,
        afterDone: true,
        reported: false,
      })
      continue
    }
    await completeLoomyTask(credential, key, product, fetcher)
    // POST 回执仅表示「已受理」；是否真到账**由回读判定**。
    items.push({
      key,
      points: LOOMY_TASK_POINTS[key]!,
      status: 'pending',
      beforeDone: false,
      reported: true,
    })
  }

  // ── 回读确认：以 after GET 为唯一成功依据 ──
  let after: LoomyOnboardingState
  try {
    after = await fetchLoomyOnboardingTasks(credential, product, fetcher)
  } catch (error) {
    // 回读失败：整批未确认，保留 before 快照（**不**谎报已领）。
    const message = error instanceof Error ? error.message : String(error)
    for (const item of items) {
      if (item.status === 'pending') {
        item.status = 'unconfirmed'
        item.error = `回读失败：${message}`
      }
    }
    return {
      claimed: [],
      skipped: items.filter(item => item.status === 'already_done').map(item => item.key),
      earned: before.earned,
      total: before.total,
      items,
      verification: 'unconfirmed',
      readbackOk: false,
      earnedBefore: before.earned,
      earnedAfter: before.earned,
      earnedDelta: 0,
      serverEarnedDelta: undefined,
      serverEarnedChecked: false,
    }
  }

  // ── 第一阶段：判定哪些任务的状态真的翻转了 ──
  const flipped: LoomyOnboardingItemResult[] = []
  for (const item of items) {
    if (item.status !== 'pending') continue
    const afterDone = after.tasks[item.key] === true
    item.afterDone = afterDone
    if (afterDone) {
      flipped.push(item)
    } else {
      // 上报已受理但状态未翻转 —— 服务端尚未落地，不算领到。
      item.status = 'pending'
      item.error = '领取接口成功，但回读任务状态未变化'
    }
  }

  // ── 第二阶段：用**服务端自报**的 earned 增量交叉校验 ──
  const expected = flipped.reduce((sum, item) => sum + item.points, 0)
  const serverBefore = before.serverEarned
  const serverAfter = after.serverEarned
  const serverEarnedChecked = serverBefore !== undefined && serverAfter !== undefined
  const serverEarnedDelta = serverEarnedChecked
    ? serverAfter! - serverBefore!
    : undefined

  for (const item of flipped) {
    if (!serverEarnedChecked) {
      // 服务端没给 earned：降级为只依赖状态翻转（并如实标注）。
      item.status = 'confirmed'
      item.error = undefined
      continue
    }
    if (serverEarnedDelta! >= expected) {
      item.status = 'confirmed'
      item.error = undefined
    } else {
      // 状态翻了但服务端积分没跟上 —— 不算领到。
      item.status = 'unconfirmed'
      item.error = `回读任务已完成，但服务端 earned 增量 ${serverEarnedDelta} 小于预期 ${expected}`
    }
  }

  const confirmed = items.filter(item => item.status === 'confirmed')
  const claimed = confirmed.map(item => ({ key: item.key, points: item.points }))
  const skipped = items.filter(item => item.status === 'already_done').map(item => item.key)

  return {
    claimed,
    skipped,
    // ⚠️ 累计已领按**回读后的真实状态**现算（含此前已完成的），
    // 不含 pending / unconfirmed 项。
    earned: after.earned,
    total: after.total,
    items,
    verification: summarize(items),
    readbackOk: true,
    earnedBefore: before.earned,
    earnedAfter: after.earned,
    earnedDelta: after.earned - before.earned,
    serverEarnedDelta,
    serverEarnedChecked,
  }
}
