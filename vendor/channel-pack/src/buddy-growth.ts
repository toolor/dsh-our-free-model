/**
 * WorkBuddy/CodeBuddy 国内版「成长中心」额外积分入口：宠物探险 + 盲盒。
 *
 * 端点与流程参考社区项目（xmgzxmgz/workbuddy-checkin-qinglong、
 * FXmonkey/workbuddy_auto_checkin 等），全部在 copilot.tencent.com 上。
 * **只有国内版 buddy 有这些活动**；国际版 workbuddy 无对应端点
 * （调用方须先按 product.id 判定，勿对 workbuddy 调用）。
 *
 * 三类动作（均为账号本人的正常奖励领取，非滥用）：
 *   - 宠物探险：state=arrived → 领积分（携带 record_id）；领完同轮即可判断
 *     是否派新一趟（state 视为 idle）；state=idle 且未达上限 → 派出；
 *     traveling → 汇报位置与预计到家时间。派出名额读服务端
 *     daily_limit_reached，不硬撞 depart 接口。探险是延迟奖励：派出后
 *     数小时归来，下一轮再领，故适合每日跑一次。
 *   - 盲盒：查能量与额度，够一次就开（单次最多 MAX_BOX_OPEN 个）。能量靠日常积累。
 *
 * 健壮性口径（对齐 FXmonkey/workbuddy_auto_checkin 的行为矩阵）：
 *   - 幂等：先查状态再决定是否写操作；已领不重领、在途不重派、上限不硬撞。
 *   - 失败分类：401/403=凭据失效（提示重新登录）、网络/5xx=有限重试、
 *     名额用完=正常幂等结果（不算失败）、未知状态=原样汇报不做写操作。
 *   - 时间戳 arrive_at/server_now 为秒级（个别部署回毫秒，fmtEta 内归一）。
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
/** 网络异常 / 5xx 的有限重试次数（对齐社区脚本的 MAX_RETRY=3）。 */
const GROWTH_MAX_RETRY = 3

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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * 单次成长中心请求。网络异常（fetch 抛错/超时）与 5xx 有限重试（退避），
 * 写操作重试依赖服务端幂等；4xx 与业务码非 0 不重试，如实返回。
 */
async function growthRequest(
  method: 'GET' | 'POST',
  path: string,
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
  body?: unknown,
): Promise<GrowthResponse> {
  let last: GrowthResponse = { ok: false, status: 0, body: {}, message: '请求未执行' }
  for (let attempt = 1; attempt <= GROWTH_MAX_RETRY; attempt++) {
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
      if (response.status >= 500 && attempt < GROWTH_MAX_RETRY) {
        last = { ok: false, status: response.status, body: parsed as Record<string, unknown>, message: `服务端错误 HTTP ${response.status}` }
        await sleep(1000 * attempt)
        continue
      }
      return { ok: response.ok, status: response.status, body: parsed as Record<string, unknown>, message: '' }
    } catch (error) {
      last = { ok: false, status: 0, body: {}, message: error instanceof Error ? error.message : String(error) }
      if (attempt < GROWTH_MAX_RETRY) {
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

function codeOf(body: Record<string, unknown>): number {
  return typeof body.code === 'number' ? body.code : -1
}

function msgOf(body: Record<string, unknown>): string {
  return typeof body.msg === 'string' ? body.msg : ''
}

/**
 * 401/403 = 凭据失效，单独归类提示重新登录；其余状态码不猜因。
 *
 * ⚠️ 403 不能一概而论：腾讯后端对「账号没有激活宠物」也回 HTTP 403 +
 * `{"code":403,"msg":"no active buddy"}`（2026-12-17 实测，AirPort / 阿玉鸭），
 * 这与登录态无关，重新登录也修不好。只有 msg 明确是 no active buddy 时才
 * 单独归类；其余 403 仍按凭据失效提示。
 */
function authMessage(status: number, body?: Record<string, unknown>): string {
  if (status === 403 && msgOf(body ?? {}).toLowerCase().includes('no active buddy')) {
    return '该账号尚未激活 Buddy 宠物，请先在 CodeBuddy 客户端里领取/激活宠物后再试'
  }
  if (status === 401 || status === 403) return `凭据已失效（HTTP ${status}），请重新登录该账号`
  return ''
}

/** 秒/毫秒时间戳归一（服务端为秒级，个别部署回毫秒）。 */
function toSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value)
}

/** 把秒级时间戳差格式化成人类可读文案；数据缺失时不编造。 */
function fmtEta(arriveAt: unknown, serverNow: unknown): string {
  const arrive = toSeconds(arriveAt)
  const now = toSeconds(serverNow)
  if (arrive === null || now === null) return ''
  const left = arrive - now
  if (left <= 0) return '，已到家待领'
  if (left < 3600) return `，约 ${Math.max(1, Math.floor(left / 60))} 分钟后到家`
  return `，约 ${(left / 3600).toFixed(1)} 小时后到家`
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

/** 宠物探险：arrived→领（携 record_id）；领完同轮判断派新一趟；idle 且未达上限→派；traveling→汇报。 */
async function runTravel(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
): Promise<BuddyTravelResult> {
  const status = await growthRequest('GET', TRAVEL_STATUS_PATH, credential, product, fetcher)
  if (!status.ok || codeOf(status.body) !== 0) {
    const auth = authMessage(status.status, status.body)
    return { credit: 0, action: 'error', message: auth || `探险状态查询失败 ${status.message || msgOf(status.body) || status.status}` }
  }
  const data = dataOf(status.body)
  const state = typeof data.state === 'string' ? data.state : ''
  const rawLimit = data.daily_limit_reached
  const limitReached = rawLimit === true || rawLimit === 'true'
  const notes: string[] = []
  let credit = 0
  let travel = state

  // 1) 已到家 → 先领这趟的旅行积分（携带 record_id；服务端按当前行程兜底）
  if (travel === 'arrived') {
    const recordId = strOf(data, 'record_id')
    const claim = await growthRequest('POST', TRAVEL_CLAIM_PATH, credential, product, fetcher, recordId ? { record_id: recordId } : {})
    if (codeOf(claim.body) === 0) {
      credit = numOf(dataOf(claim.body), 'credit', 'reward_credit') || numOf(data, 'reward_credit')
      notes.push(`领旅行礼物 +${credit} 积分`)
      travel = 'idle' // 领完即可判断是否派新一趟，同轮完成
    } else {
      const auth = authMessage(claim.status, claim.body)
      return { credit: 0, action: 'error', message: auth || `探险领取失败 code=${codeOf(claim.body)} ${msgOf(claim.body)}` }
    }
  }

  // 2) 在途中 → 汇报位置与预计到家时间，不做写操作
  if (travel === 'traveling') {
    const locObj = typeof data.location === 'object' && data.location !== null ? (data.location as Record<string, unknown>) : {}
    const locName = strOf(locObj, 'name') || strOf(data, 'location')
    notes.push(`旅行中（${locName || '?'}）${fmtEta(data.arrive_at, data.server_now)}`)
    return { credit, action: 'traveling', message: notes.join('；') }
  }

  // 3) 空闲（或刚领完）→ 名额未用完才派新一趟
  if (travel === 'idle') {
    if (limitReached) {
      notes.push('今日旅行名额已用完，不再派出')
      return { credit, action: credit > 0 ? 'claimed' : 'limit', message: notes.join('；') }
    }
    const config = await growthRequest('GET', TRAVEL_CONFIG_PATH, credential, product, fetcher)
    const locations = dataOf(config.body).locations
    const first = Array.isArray(locations) && locations.length > 0
      ? (locations[0] as Record<string, unknown>)
      : undefined
    if (first === undefined) {
      return { credit, action: 'error', message: [...notes, '未获取到探险地点配置'].join('；') }
    }
    const depart = await growthRequest('POST', TRAVEL_DEPART_PATH, credential, product, fetcher, { location_id: first.id })
    if (codeOf(depart.body) === 0) {
      const name = strOf(first, 'name')
      const dur = numOf(first, 'duration_hours')
      notes.push(`已派出宠物前往「${name || '?'}」${dur > 0 ? `（约 ${dur} 小时后回）` : ''}`)
      return { credit, action: 'departed', message: notes.join('；') }
    }
    const failMsg = msgOf(depart.body) || ''
    // 名额已用完属于正常幂等结果，不算失败
    if (depart.status === 429 || /limit/i.test(failMsg)) {
      notes.push('今日旅行名额已用完，不再派出')
      return { credit, action: 'limit', message: notes.join('；') }
    }
    const auth = authMessage(depart.status, depart.body)
    return { credit, action: 'error', message: auth || `派出失败 code=${codeOf(depart.body)} ${failMsg}` }
  }

  // 兜底：state 不是已知取值。原样汇报、不做写操作，避免误派或误领。
  return { credit, action: 'unknown', message: `宠物状态未知：${state}` }
}

/** 盲盒：能量够就开（单次最多 MAX_BOX_OPEN 个）。 */
async function runBox(
  credential: BuddyCredential,
  product: BuddyProduct,
  fetcher: typeof fetch,
): Promise<BuddyBoxResult> {
  const quota = await growthRequest('GET', QUOTA_PATH, credential, product, fetcher)
  if (!quota.ok || codeOf(quota.body) !== 0) {
    const auth = authMessage(quota.status, quota.body)
    return { credit: 0, opened: 0, action: 'error', message: auth || `盲盒额度查询失败 ${quota.message || quota.status}` }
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
  const failMsg = msgOf(open.body) || ''
  if (open.status === 429 || /limit|能量不足/i.test(failMsg)) {
    return { credit: 0, opened: 0, action: 'none', message: `开盲盒未成：${failMsg || `HTTP ${open.status}`}` }
  }
  const auth = authMessage(open.status, open.body)
  return { credit: 0, opened: 0, action: 'error', message: auth || `开盲盒失败 code=${codeOf(open.body)} ${failMsg}` }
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
