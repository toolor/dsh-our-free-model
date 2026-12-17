/**
 * WorkBuddy/CodeBuddy 国内版「成长中心任务」：accept → 完成 → claim → **回读确认**。
 *
 * ## 端点（全部在 copilot.tencent.com）
 *
 * ```
 * GET  /v2/activity/growth/tasks        → { tasks:[{task_code, accept_status, progress, reward_credit, ...}] }
 * POST /v2/activity/growth/tasks/accept body { task_codes:[...] }
 *                                      → { results:[{task_code, status, message}] }
 * POST /activity/growth/tasks/{code}/claim body {}
 *                                      → { credit, energy, ... }
 * ```
 *
 * ## 三段式流程（服务端强制的）
 *
 * 1. **accept**：登记「我要做这个任务」。回执**逐任务**给状态，
 *    顶层 `code=0` **只代表请求送达**，不代表每项都登记成功
 *    （实测存在 `{"status":"error","message":"prerequisite not met: first_buddy"}` 形态）。
 * 2. **完成真实行为**（如桌面端对话、关注公众号）——由客户端行为上报推进 `progress`。
 * 3. **claim**：领奖。`progress.current < progress.target` 时服务端回
 *    HTTP 400 `task not completed`，**服务端自己拦住了**，不会假成功。
 *
 * ## ✅ 为什么还要回读（2026-12-17）
 *
 * `claim` 的 HTTP 400 已经挡住了「未完成就领」。但仍有两个洞：
 *
 * - **回执不带到账额**：实测 claim 成功时响应体只有 `credit`/`energy`，
 *   而任务行里的 `reward_credit` 是**任务配置值**、不是到账凭据。
 *   只看回执无法区分「领到 50 分」与「配置是 50 分但实际给了 0」。
 * - **已领取的幂等**：重复 claim 返回 `already_claimed`，**不算新增**。
 *
 * 故本实现 claim 后**回读任务列表**，以「`accept_status` 变为 `claimed`」
 * 且「服务端给出的到账额 > 0」为确认依据，两者缺一即 `unconfirmed`。
 *
 * ## ⚠️ 前置依赖与「不伪造」原则
 *
 * 某些任务的 accept 会被服务端拒绝（`prerequisite not met: first_buddy`，
 * 即账号还没有 Buddy 实例）。本实现**只如实报告**该状态，
 * **不**去伪造「已对话」「已关注公众号」等真实用户行为 —— 那属于刷任务，
 * 不属于「领账号本人的正常奖励」。能自动化的只有纯 API 行为（如建 Buddy 实例），
 * 且仅在**服务端明确允许**时才做。
 *
 * ## 端点与流程参考
 *
 * `L0NE-6/WorkBuddy-Daily`（858★，MIT）——但本实现只取其协议常量与
 * 「回执不足则回读」的判定思路，**不**移植其桌面端遥测伪造部分。
 */

import type { BuddyCredential } from './buddy.js'
import type { BuddyProduct } from './product.js'
import {
  BUDDY_DEPLOYMENT_TYPE,
  HTTP_HEADER_DOMAIN,
  HTTP_HEADER_PRODUCT,
  HTTP_HEADER_PRODUCT_CODE,
  REQUEST_TIMEOUT_MS,
} from './buddy.js'

/** 成长任务列表（v2 = 桌面/小程序任务）。 */
const GROWTH_TASKS_PATH = '/v2/activity/growth/tasks'
/** 批量接受任务。 */
const GROWTH_ACCEPT_PATH = '/v2/activity/growth/tasks/accept'
/** 领取单个任务奖励。 */
const GROWTH_CLAIM_PATH = '/activity/growth/tasks'
/** Buddy 实例是否已存在（`first_buddy` 等任务的前置判据）。 */
const GROWTH_BUDDY_VISIBLE_PATH = '/v2/activity/growth/buddy/visible'
/** 网络异常 / 5xx 的有限重试次数。 */
const TASKS_MAX_RETRY = 3
/** 写操作之间的间隔（毫秒）—— 连续写操作太快会触发网关限流（实测 401 HTML 页）。 */
const WRITE_GAP_MS = 1200

/** 任务在列表里的状态。 */
export type BuddyGrowthTaskStatus =
  /** 从未接受。 */
  | 'not_accepted'
  /** 已接受、前置行为未完成。 */
  | 'accepted'
  /** 已完成并领取（`progress.current >= progress.target`）。 */
  | 'claimed'
  /** 服务端返回了其它状态。 */
  | 'unknown'

/** 单个成长任务。 */
export interface BuddyGrowthTask {
  taskCode: string
  title: string
  /** 任务说明（人类可读，用于报告「需要用户做什么」）。 */
  description: string
  status: BuddyGrowthTaskStatus
  /** 服务端原始状态串（未登记进枚举时原样保留）。 */
  rawStatus: string
  /** 当前进度。 */
  current: number
  /** 目标进度（`current >= target` 即已完成）。 */
  target: number
  /** 任务配置奖励分值（**注意：是配置值，不等于到账额**）。 */
  rewardCredit: number
  /** 是否锁住（服务端不让接受）。 */
  locked: boolean
  /** 任务有效期截止（ISO 串；空 = 不限）。 */
  validEnd: string
  /** 前置未满足时服务端给的说明（如 `prerequisite not met: first_buddy`）。 */
  blockedReason: string
}

/** 单个任务的领取结论。 */
export type BuddyGrowthClaimStatus =
  /** 回读确认：已领且到账额 > 0。 */
  | 'confirmed'
  /** 此前已领过（幂等重放），本次未新增。 */
  | 'already_claimed'
  /** 已接受但前置行为未完成（服务端 400 `task not completed`）。 */
  | 'not_completed'
  /** accept 被服务端拒绝（前置未满足等）。 */
  | 'accept_failed'
  /** claim 回执未给出到账额，且回读也未能证实 —— **不计入已领**。 */
  | 'unconfirmed'
  /** 其它失败。 */
  | 'failed'

/** 单个任务的处理结论。 */
export interface BuddyGrowthTaskOutcome {
  taskCode: string
  title: string
  status: BuddyGrowthClaimStatus
  /** 本次实际到账的积分（`confirmed` 时 > 0；未确认时为 0）。 */
  credit: number
  /** 到账能量。 */
  energy: number
  /** 说明（失败原因 / 前置未满足 / 未确认原因）。 */
  message: string
}

/** 一轮成长任务处理的结果。 */
export interface BuddyGrowthTasksResult {
  /** 本次确认到账的积分合计（**只含 `confirmed` 项**）。 */
  totalCredit: number
  /** 本次确认到账的能量合计。 */
  totalEnergy: number
  /** 逐任务结论。 */
  outcomes: BuddyGrowthTaskOutcome[]
  /** 处理前的任务清单快照。 */
  tasks: BuddyGrowthTask[]
  /** 整体结论。 */
  verification: 'confirmed' | 'partial' | 'unconfirmed' | 'nothing_to_claim' | 'blocked'
  /** 账号是否已有 Buddy 实例（`first_buddy` 等任务的前置）。 */
  hasBuddy: boolean
  /** 人类可读摘要。 */
  messages: string[]
}

interface TasksResponse {
  ok: boolean
  status: number
  body: Record<string, unknown>
  message: string
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 成长任务专用的请求头（与 `buddy-growth.ts` 同族）。 */
function tasksHeaders(credential: BuddyCredential, product: BuddyProduct): Headers {
  const headers = new Headers()
  headers.set('Authorization', `Bearer ${credential.access_token}`)
  headers.set('Accept', 'application/json')
  headers.set('Content-Type', 'application/json')
  headers.set(HTTP_HEADER_DOMAIN, product.apiDomain || credential.domain || '')
  headers.set(HTTP_HEADER_PRODUCT, BUDDY_DEPLOYMENT_TYPE)
  headers.set(HTTP_HEADER_PRODUCT_CODE, product.productCode)
  if (credential.user_id !== undefined && credential.user_id.length > 0) {
    headers.set('X-User-Id', credential.user_id)
  }
  if (credential.enterprise_id !== undefined && credential.enterprise_id.length > 0) {
    headers.set('X-Enterprise-Id', credential.enterprise_id)
    headers.set('X-Tenant-Id', credential.enterprise_id)
  }
  headers.set('User-Agent', product.userAgent)
  return headers
}

/**
 * 单次成长任务请求。网络异常与 5xx 有限重试（退避）；
 * 4xx 与业务码非 0 不重试，如实返回。
 */
async function tasksRequest(
  method: 'GET' | 'POST',
  path: string,
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
  body?: unknown,
): Promise<TasksResponse> {
  let last: TasksResponse = { ok: false, status: 0, body: {}, message: '请求未执行' }
  for (let attempt = 1; attempt <= TASKS_MAX_RETRY; attempt++) {
    try {
      const response = await fetcher(`${product.endpoint}${path}`, {
        method,
        headers: tasksHeaders(credential, product),
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const text = await response.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        // 非 JSON 多半是网关 HTML 错误页（限流或鉴权失败），带状态码如实上报。
        return {
          ok: false,
          status: response.status,
          body: {},
          message: `非 JSON 响应 HTTP ${response.status}`,
        }
      }
      if (typeof parsed !== 'object' || parsed === null) {
        return { ok: false, status: response.status, body: {}, message: '响应非对象' }
      }
      if (response.status >= 500 && attempt < TASKS_MAX_RETRY) {
        last = {
          ok: false,
          status: response.status,
          body: parsed as Record<string, unknown>,
          message: `服务端错误 HTTP ${response.status}`,
        }
        await sleep(1000 * attempt)
        continue
      }
      return {
        ok: response.ok,
        status: response.status,
        body: parsed as Record<string, unknown>,
        message: '',
      }
    } catch (error) {
      last = {
        ok: false,
        status: 0,
        body: {},
        message: error instanceof Error ? error.message : String(error),
      }
      if (attempt < TASKS_MAX_RETRY) {
        await sleep(1000 * attempt)
        continue
      }
    }
  }
  return last
}

function dataOf(body: Record<string, unknown>): Record<string, unknown> {
  const data = body.data
  return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}
}

function numOf(source: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const parsed = Number.parseFloat(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return 0
}

function strOf(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return ''
}

function boolOf(source: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    if (source[key] === true) return true
    if (source[key] === 'true') return true
  }
  return false
}

/** 业务码（服务端用 0 表示成功）。 */
function codeOf(body: Record<string, unknown>): number {
  return typeof body.code === 'number' ? body.code : -1
}

function msgOf(body: Record<string, unknown>): string {
  return typeof body.msg === 'string' ? body.msg : ''
}

/** 把服务端的状态串归一成枚举；未登记的原样标 `unknown` 并保留原值。 */
function normalizeStatus(raw: string): BuddyGrowthTaskStatus {
  const value = raw.trim().toLowerCase()
  if (value === 'not_accepted') return 'not_accepted'
  if (value === 'accepted') return 'accepted'
  if (value === 'claimed') return 'claimed'
  return 'unknown'
}

/** 从任务行解析出一个任务对象。 */
function parseTask(row: Record<string, unknown>): BuddyGrowthTask | null {
  const code = strOf(row, 'task_code', 'code')
  if (code.length === 0) return null
  const progress =
    typeof row.progress === 'object' && row.progress !== null
      ? (row.progress as Record<string, unknown>)
      : {}
  const rawStatus = strOf(row, 'accept_status', 'status')
  return {
    taskCode: code,
    title: strOf(row, 'title', 'task_name', 'name'),
    description: strOf(row, 'task_desc', 'description'),
    status: normalizeStatus(rawStatus),
    rawStatus,
    current: numOf(progress, 'current'),
    target: numOf(progress, 'target'),
    rewardCredit: numOf(row, 'reward_credit'),
    locked: boolOf(row, 'locked'),
    validEnd: strOf(row, 'valid_end'),
    blockedReason: '',
  }
}

/**
 * 查询成长任务清单（只读）。
 *
 * ⚠️ 用 `GET /v2/activity/growth/tasks`（桌面/小程序任务），不是
 * `/activity/growth/tasks`（等级任务）—— 后者的任务没有奖励分值。
 */
export async function fetchBuddyGrowthTasks(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<BuddyGrowthTask[]> {
  const result = await tasksRequest('GET', GROWTH_TASKS_PATH, credential, product, fetcher)
  if (!result.ok) {
    throw new Error(`buddy: 成长任务列表读取失败（HTTP ${result.status}）：${result.message}`)
  }
  if (codeOf(result.body) !== 0) {
    throw new Error(`buddy: 成长任务列表返回业务错误：${msgOf(result.body) || codeOf(result.body)}`)
  }
  const rows = dataOf(result.body).tasks
  if (!Array.isArray(rows)) return []
  const tasks: BuddyGrowthTask[] = []
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const task = parseTask(row as Record<string, unknown>)
    if (task !== null) tasks.push(task)
  }
  return tasks
}

/**
 * 查询成长任务清单的**原始行**（保留 `actual_credit` 等到账字段）。
 *
 * ⚠️ 与 {@link fetchBuddyGrowthTasks} 的区别：那个把行归一成精简结构，
 * 会丢掉「到账额」字段；而回读确认必须区分
 * `reward_credit`（配置值）与 `actual_credit`（到账额），故回读走这个。
 */
export async function fetchBuddyGrowthTaskRows(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, unknown>[]> {
  const result = await tasksRequest('GET', GROWTH_TASKS_PATH, credential, product, fetcher)
  if (!result.ok || codeOf(result.body) !== 0) return []
  const rows = dataOf(result.body).tasks
  if (!Array.isArray(rows)) return []
  return rows.filter(
    (row): row is Record<string, unknown> =>
      typeof row === 'object' && row !== null,
  )
}

/** 查询账号是否已有 Buddy 实例（`first_buddy` 等任务的前置判据）。 */
export async function fetchBuddyHasBuddy(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const result = await tasksRequest(
    'GET',
    GROWTH_BUDDY_VISIBLE_PATH,
    credential,
    product,
    fetcher,
  )
  if (!result.ok || codeOf(result.body) !== 0) return false
  return boolOf(dataOf(result.body), 'has_buddy', 'buddy_visible')
}

/** 批量接受任务。返回 `task_code → {status, message}`。 */
export async function acceptBuddyGrowthTasks(
  credential: BuddyCredential,
  product: BuddyProduct,
  taskCodes: string[],
  fetcher: typeof fetch = fetch,
): Promise<Map<string, { status: string; message: string }>> {
  const settled = new Map<string, { status: string; message: string }>()
  if (taskCodes.length === 0) return settled
  const result = await tasksRequest(
    'POST',
    GROWTH_ACCEPT_PATH,
    credential,
    product,
    fetcher,
    { task_codes: taskCodes },
  )
  const results = dataOf(result.body).results
  if (!Array.isArray(results)) return settled
  for (const item of results) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    const code = strOf(row, 'task_code', 'code')
    if (code.length === 0) continue
    settled.set(code, { status: strOf(row, 'status'), message: strOf(row, 'message') })
  }
  return settled
}

/** 领取单个任务奖励。 */
export async function claimBuddyGrowthTask(
  credential: BuddyCredential,
  product: BuddyProduct,
  taskCode: string,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; code: number; message: string; credit: number; energy: number }> {
  const result = await tasksRequest(
    'POST',
    `${GROWTH_CLAIM_PATH}/${encodeURIComponent(taskCode)}/claim`,
    credential,
    product,
    fetcher,
    {},
  )
  const data = dataOf(result.body)
  return {
    ok: result.ok,
    status: result.status,
    code: codeOf(result.body),
    message: msgOf(result.body) || result.message,
    credit: numOf(data, 'credit', 'actual_credit', 'reward_credit'),
    energy: numOf(data, 'energy', 'actual_energy', 'reward_energy'),
  }
}

/**
 * 从服务端任务行里读「到账额」。
 *
 * ⚠️ **只认到账字段**（`actual_credit` / `credited_credit` / `granted_credit`），
 * **绝不**用 `reward_credit` —— 那是**任务配置值**（任务列表里就写着
 * “奖励 50 分”），不是本次实际到账额，两者混用会凭空造出积分。
 */
function actualCreditOf(row: Record<string, unknown>): number {
  return numOf(row, 'actual_credit', 'credited_credit', 'granted_credit')
}

/** 任务是否在 48 小时内到期（ISO 串；解析失败一律当作「不是即将到期」）。 */
function isExpiringSoon(validEnd: string): boolean {
  const parsed = Date.parse(validEnd)
  if (!Number.isFinite(parsed)) return false
  const delta = parsed - Date.now()
  return delta > 0 && delta < 48 * 60 * 60 * 1000
}

/**
 * 跑一轮成长任务：accept → claim → **回读确认**。
 *
 * 只处理「值得尝试」的任务：
 * - `not_accepted` → 先 accept，成功才继续；
 * - `accepted` 且 `current < target` → 行为未完成，claim 会被服务端拒绝，
 *   **如实报告**「需要用户先完成：<描述>」，不伪造行为。
 *
 * @param options.onlyTaskCodes - 只处理指定任务码（空 = 全部候选）。
 */
export async function runBuddyGrowthTasks(
  credential: BuddyCredential,
  product: BuddyProduct,
  options: { onlyTaskCodes?: string[] } = {},
  fetcher: typeof fetch = fetch,
): Promise<BuddyGrowthTasksResult> {
  const messages: string[] = []
  const outcomes: BuddyGrowthTaskOutcome[] = []
  const only = new Set(options.onlyTaskCodes ?? [])

  const before = await fetchBuddyGrowthTasks(credential, product, fetcher)
  const hasBuddy = await fetchBuddyHasBuddy(credential, product, fetcher)

  // ── 1) 选出候选并 accept ──
  const candidates = before.filter((task) => {
    if (only.size > 0 && !only.has(task.taskCode)) return false
    if (task.locked) return false
    return task.status === 'not_accepted' || task.status === 'accepted'
  })

  let accepted = new Map<string, { status: string; message: string }>()
  const toAccept = candidates
    .filter((task) => task.status === 'not_accepted')
    .map((task) => task.taskCode)
  if (toAccept.length > 0) {
    accepted = await acceptBuddyGrowthTasks(credential, product, toAccept, fetcher)
    await sleep(WRITE_GAP_MS)
  }

  // ── 2) 逐个 claim ──
  let totalCredit = 0
  let totalEnergy = 0
  let confirmedCount = 0
  let unconfirmedCount = 0
  let blockedCount = 0

  for (const task of candidates) {
    const acceptResult = accepted.get(task.taskCode)
    if (acceptResult !== undefined && acceptResult.status.toLowerCase() !== 'accepted') {
      // accept 被拒（前置未满足等）—— 如实报告，不伪造行为。
      const reason = acceptResult.message.length > 0 ? acceptResult.message : '服务端拒绝接受该任务'
      outcomes.push({
        taskCode: task.taskCode,
        title: task.title,
        status: 'accept_failed',
        credit: 0,
        energy: 0,
        message: reason,
      })
      blockedCount += 1
      continue
    }

    // 行为未完成 → 服务端会 400；提前判定并如实说明该用户要做什么。
    if (task.status === 'accepted' && task.target > 0 && task.current < task.target) {
      const hint = task.description.length > 0 ? task.description : task.title
      outcomes.push({
        taskCode: task.taskCode,
        title: task.title,
        status: 'not_completed',
        credit: 0,
        energy: 0,
        message: `需要先完成：${hint}（进度 ${task.current}/${task.target}）`,
      })
      blockedCount += 1
      continue
    }

    const claimed = await claimBuddyGrowthTask(credential, product, task.taskCode, fetcher)
    await sleep(WRITE_GAP_MS)

    if (!claimed.ok) {
      const lower = claimed.message.toLowerCase()
      if (lower.includes('not completed')) {
        // 服务端拦住了「行为未完成就领」。把任务描述带上，
        // 让用户知道**要做什么**，而不是只看到一句干巴巴的「未完成」。
        const hint = task.description.length > 0 ? task.description : task.title
        outcomes.push({
          taskCode: task.taskCode,
          title: task.title,
          status: 'not_completed',
          credit: 0,
          energy: 0,
          message: `服务端判定任务未完成，需要先完成：${hint}`,
        })
      } else if (lower.includes('already')) {
        outcomes.push({
          taskCode: task.taskCode,
          title: task.title,
          status: 'already_claimed',
          credit: 0,
          energy: 0,
          message: claimed.message,
        })
      } else {
        outcomes.push({
          taskCode: task.taskCode,
          title: task.title,
          status: 'failed',
          credit: 0,
          energy: 0,
          message: `领取失败：${claimed.message}`,
        })
      }
      blockedCount += 1
      continue
    }

    // ── 3) 回读确认：任务行是否转为 claimed 且有到账额 ──
    const afterRows = await fetchBuddyGrowthTaskRows(credential, product, fetcher)
    const row = afterRows.find(
      (item) => strOf(item, 'task_code', 'code') === task.taskCode,
    )
    const readbackOk = row !== undefined && normalizeStatus(strOf(row, 'accept_status', 'status')) === 'claimed'
    // 到账额：优先 claim 回执；回读行只认 actual_credit 等**到账字段**，
    // 绝不拿 reward_credit（配置值）当到账额。
    const readbackCredit = row !== undefined ? actualCreditOf(row) : 0
    const serverCredit = claimed.credit > 0 ? claimed.credit : readbackCredit

    if (readbackOk && serverCredit > 0) {
      totalCredit += serverCredit
      totalEnergy += claimed.energy
      confirmedCount += 1
      outcomes.push({
        taskCode: task.taskCode,
        title: task.title,
        status: 'confirmed',
        credit: serverCredit,
        energy: claimed.energy,
        message: `回读确认已领取 +${serverCredit} 积分`,
      })
    } else if (readbackOk) {
      // 状态是 claimed 但拿不到到账额 —— 不猜、不计入。
      unconfirmedCount += 1
      outcomes.push({
        taskCode: task.taskCode,
        title: task.title,
        status: 'unconfirmed',
        credit: 0,
        energy: 0,
        message: '回读显示已领取，但服务端未给出到账额，本次不计入已领',
      })
    } else {
      unconfirmedCount += 1
      outcomes.push({
        taskCode: task.taskCode,
        title: task.title,
        status: 'unconfirmed',
        credit: 0,
        energy: 0,
        message: '领取回执未获回读证实，不计入已领',
      })
    }
  }

  const verification: BuddyGrowthTasksResult['verification'] =
    confirmedCount > 0 && (unconfirmedCount > 0 || blockedCount > 0)
      ? 'partial'
      : confirmedCount > 0
        ? 'confirmed'
        : unconfirmedCount > 0
          ? 'unconfirmed'
          : blockedCount > 0
            ? 'blocked'
            : 'nothing_to_claim'

  if (confirmedCount > 0) {
    messages.push(`成长任务确认到账 ${confirmedCount} 项，合计 +${totalCredit} 积分`)
  }
  if (blockedCount > 0) {
    messages.push(`${blockedCount} 项前置未满足或行为未完成，需用户在客户端手动完成`)
  }
  if (unconfirmedCount > 0) {
    messages.push(`${unconfirmedCount} 项回读未确认，不计入已领`)
  }
  if (messages.length === 0) {
    messages.push('本轮无成长任务可领取')
  }
  if (!hasBuddy) {
    messages.push('该账号尚无 Buddy 实例，部分任务需先在客户端领养 Buddy')
  }
  // 即将到期的任务单独提醒（用户得知道有截止时间）。
  const expiring = before.filter((task) => task.validEnd.length > 0 && isExpiringSoon(task.validEnd))
  if (expiring.length > 0) {
    messages.push(
      `${expiring.length} 项任务即将到期：${expiring.map((task) => `${task.title}（${task.validEnd.slice(0, 10)}）`).join('、')}`,
    )
  }

  return {
    totalCredit,
    totalEnergy,
    outcomes,
    tasks: before,
    verification,
    hasBuddy,
    messages,
  }
}
