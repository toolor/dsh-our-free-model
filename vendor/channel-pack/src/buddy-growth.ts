/**
 * WorkBuddy/CodeBuddy 国内版「成长中心」额外积分入口：宠物探险 + 盲盒。
 *
 * 端点与流程参考社区项目（如 xmgzxmgz/workbuddy-checkin-qinglong），全部在
 * copilot.tencent.com 上。**只有国内版 buddy 有这些活动**；国际版 workbuddy
 * 无对应端点（调用方须先按 product.id 判定，勿对 workbuddy 调用）。
 *
 * 三类动作（均为账号本人的正常奖励领取，非滥用）：
 *   - 宠物探险：state=arrived → 领积分；state=idle 且未达上限 → 派出；traveling → 跳过。
 *     探险是延迟奖励：派出后数小时归来，下一轮再领，故适合每日跑一次。
 *   - 盲盒：查能量与额度，够一次就开（单次最多 MAX_BOX_OPEN 个）。能量靠日常积累。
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

const TRAVEL_STATUS_PATH = '/activity/growth/buddy/travel/status'
const TRAVEL_CONFIG_PATH = '/activity/growth/buddy/travel/config'
const TRAVEL_DEPART_PATH = '/activity/growth/buddy/travel/depart'
const TRAVEL_CLAIM_PATH = '/activity/growth/buddy/travel/claim'
const QUOTA_PATH = '/activity/growth/buddy/quota'
const OPEN_PATH = '/activity/growth/buddy/open'

/** 单次最多开几个盲盒，避免一次把能量抽空看不出明细（与社区脚本一致）。 */
const MAX_BOX_OPEN = 5

function growthHeaders(credential: BuddyCredential, product: BuddyProduct): Headers {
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

interface GrowthResponse {
  ok: boolean
  status: number
  body: Record<string, unknown>
  message: string
}

async function growthRequest(
  method: 'GET' | 'POST',
  path: string,
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
  body?: unknown,
): Promise<GrowthResponse> {
  try {
    const response = await fetcher(`${product.endpoint}${path}`, {
      method,
      headers: growthHeaders(credential, product),
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, status: response.status, body: {}, message: `非 JSON 响应 HTTP ${response.status}` }
    }
    if (typeof parsed !== 'object' || parsed === null) {
      return { ok: false, status: response.status, body: {}, message: '响应非对象' }
    }
    return { ok: response.ok, status: response.status, body: parsed as Record<string, unknown>, message: '' }
  } catch (error) {
    return { ok: false, status: 0, body: {}, message: error instanceof Error ? error.message : String(error) }
  }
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

function codeOf(body: Record<string, unknown>): number {
  return typeof body.code === 'number' ? body.code : -1
}

function msgOf(body: Record<string, unknown>): string {
  return typeof body.msg === 'string' ? body.msg : ''
}

export interface BuddyTravelResult {
  credit: number
  action: 'claimed' | 'departed' | 'traveling' | 'limit' | 'unknown' | 'error'
  message: string
}

export interface BuddyBoxResult {
  credit: number
  opened: number
  action: 'opened' | 'none' | 'error'
  message: string
}

export interface BuddyGrowthOutcome {
  travel: BuddyTravelResult
  box: BuddyBoxResult
  /** 本次成长任务合计领取的积分（探险 + 盲盒）。 */
  totalCredit: number
  messages: string[]
}

/** 宠物探险：arrived→领；idle 且未达上限→派；traveling→跳过。 */
async function runTravel(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
): Promise<BuddyTravelResult> {
  const status = await growthRequest('GET', TRAVEL_STATUS_PATH, credential, product, fetcher)
  if (!status.ok || codeOf(status.body) !== 0) {
    return { credit: 0, action: 'error', message: `探险状态查询失败 ${status.message || msgOf(status.body) || status.status}` }
  }
  const data = dataOf(status.body)
  const state = typeof data.state === 'string' ? data.state : ''
  const limitReached = data.daily_limit_reached === true

  if (state === 'arrived') {
    const claim = await growthRequest('POST', TRAVEL_CLAIM_PATH, credential, product, fetcher, {})
    if (codeOf(claim.body) === 0) {
      const credit = numOf(dataOf(claim.body), 'credit', 'reward_credit') || numOf(data, 'reward_credit')
      return { credit, action: 'claimed', message: `宠物归来，领取探险积分 +${credit}` }
    }
    return { credit: 0, action: 'error', message: `探险领取失败 code=${codeOf(claim.body)} ${msgOf(claim.body)}` }
  }
  if (state === 'traveling') {
    return { credit: 0, action: 'traveling', message: '宠物探险中，下轮再领' }
  }
  if (state === 'idle') {
    if (limitReached) return { credit: 0, action: 'limit', message: '宠物空闲，今日派出已达上限' }
    const config = await growthRequest('GET', TRAVEL_CONFIG_PATH, credential, product, fetcher)
    const locations = dataOf(config.body).locations
    const first = Array.isArray(locations) && locations.length > 0
      ? (locations[0] as Record<string, unknown>)
      : undefined
    if (first === undefined) return { credit: 0, action: 'error', message: '未获取到探险地点配置' }
    const depart = await growthRequest('POST', TRAVEL_DEPART_PATH, credential, product, fetcher, { location_id: first.id })
    if (codeOf(depart.body) === 0) {
      const name = typeof first.name === 'string' ? first.name : ''
      return { credit: 0, action: 'departed', message: `已派出宠物前往「${name}」，归来后自动领积分` }
    }
    return { credit: 0, action: 'error', message: `派出失败 code=${codeOf(depart.body)} ${msgOf(depart.body)}` }
  }
  return { credit: 0, action: 'unknown', message: `宠物状态未知：${state}` }
}

/** 盲盒：能量够就开（单次最多 MAX_BOX_OPEN 个）。 */
async function runBox(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
): Promise<BuddyBoxResult> {
  const quota = await growthRequest('GET', QUOTA_PATH, credential, product, fetcher)
  if (!quota.ok || codeOf(quota.body) !== 0) {
    return { credit: 0, opened: 0, action: 'error', message: `盲盒额度查询失败 ${quota.message || quota.status}` }
  }
  const q = dataOf(quota.body)
  const affordable = Math.floor(numOf(q, 'affordable'))
  const balance = numOf(q, 'balance')
  if (affordable < 1) {
    return { credit: 0, opened: 0, action: 'none', message: `能量不足（${balance}），暂不能开盲盒` }
  }
  const maxOpen = Math.floor(numOf(q, 'max_open_count')) || affordable
  const count = Math.max(1, Math.min(affordable, maxOpen, MAX_BOX_OPEN))
  const open = await growthRequest('POST', OPEN_PATH, credential, product, fetcher, { count })
  if (codeOf(open.body) === 0) {
    const d = dataOf(open.body)
    const credit = numOf(d, 'credit', 'total_credit', 'reward', 'totalCredit')
    return { credit, opened: count, action: 'opened', message: `开 ${count} 个盲盒 +${credit} 积分` }
  }
  return { credit: 0, opened: 0, action: 'error', message: `开盲盒失败 code=${codeOf(open.body)} ${msgOf(open.body)}` }
}

/**
 * 跑一个账号的全部成长中心额外积分入口（探险 + 盲盒）。
 *
 * 幂等安全：traveling/limit/能量不足都优雅跳过，重复运行无副作用。
 * 单账号失败不抛错，降级进 message，调用方逐账号 try/catch 兜底。
 */
export async function runBuddyGrowth(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch = fetch,
): Promise<BuddyGrowthOutcome> {
  const travel = await runTravel(credential, product, fetcher)
  const box = await runBox(credential, product, fetcher)
  return {
    travel,
    box,
    totalCredit: travel.credit + box.credit,
    messages: [travel.message, box.message].filter((m) => m.length > 0),
  }
}
