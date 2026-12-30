/**
 * 後台 API（/api/admin/*）：帳密登入、監控資料。
 *
 * 帳密放在 Worker 的 secret（ADMIN_USERNAME、ADMIN_PASSWORD），沒設定就整個關閉。
 * cookie 是 HttpOnly + SameSite=Strict，另外要求 POST 一定是 JSON，擋掉跨站表單。
 */

import { isObject } from './engine/actions'
import { monitorOf, SESSION_TTL, sha256, type Range } from './monitor'

const COOKIE = 'gudong_admin'

export async function admin(request: Request, env: Env, path: string): Promise<Response> {
  const { ADMIN_USERNAME: username, ADMIN_PASSWORD: password } = env
  if (!username || !password) {
    return reply({ detail: '後台尚未啟用，請先設定 ADMIN_USERNAME 和 ADMIN_PASSWORD' }, 503)
  }
  const post = request.method === 'POST'
  if (!post && request.method !== 'GET') return reply({ detail: 'Method Not Allowed' }, 405)
  if (post && !request.headers.get('Content-Type')?.startsWith('application/json')) {
    return reply({ detail: '只接受 JSON' }, 415)
  }

  // session 的 id 混入帳密：改了密碼，舊的登入就全部失效
  const sessionId = (token: string) => sha256(JSON.stringify([token, username, password]))
  const monitor = monitorOf(env)

  if (post && path === 'login') {
    const body: unknown = await request.json().catch(() => null)
    const given = isObject(body) ? [body.username, body.password] : []
    const ok = await sameText(JSON.stringify(given), JSON.stringify([username, password]))
    const token = newToken()
    const result = await monitor.login(clientIp(request), ok, await sessionId(token))
    if (result === 'locked') return reply({ detail: '失敗次數太多，請 15 分鐘後再試' }, 429)
    if (result === 'wrong') return reply({ detail: '帳號或密碼錯誤' }, 401)
    return reply({ ok: true }, 200, cookie(request, token, SESSION_TTL / 1000))
  }

  const token = readCookie(request)
  const session = token ? await sessionId(token) : null
  if (!session || !(await monitor.checkSession(session))) return reply({ detail: '請先登入' }, 401)

  if (post && path === 'logout') {
    await monitor.logout(session)
    return reply({ ok: true }, 200, cookie(request, '', 0))
  }
  if (!post && path === 'overview') {
    const params = new URL(request.url).searchParams
    const range = params.get('range') ?? '24h'
    if (!isRange(range)) return reply({ detail: '不支援的時間範圍' }, 422)
    const minutes = Math.trunc(Number(params.get('offset')) || 0)
    return reply(await monitor.overview(range, Math.max(-840, Math.min(840, minutes)) * 60_000))
  }
  if (post && path === 'test-alert') return reply({ delivery: await monitor.testAlert() })
  const resolve = /^errors\/([0-9a-f]{16})\/resolve$/.exec(path)
  if (post && resolve) {
    return (await monitor.resolveError(resolve[1])) ? reply({ ok: true }) : reply({ detail: '找不到這個錯誤' }, 404)
  }
  return reply({ detail: 'Not Found' }, 404)
}

function isRange(value: string): value is Range {
  return value === '24h' || value === '7d' || value === '30d'
}

/** 先雜湊成固定長度再比對，不會從回應時間洩漏內容或長度。 */
async function sameText(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', encoder.encode(s))))
  return crypto.subtle.timingSafeEqual(x, y)
}

function newToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** IPv6 一個用戶通常拿到整段 /64，所以用前 64 bits 當作同一個來源。 */
export function clientIp(request: Request): string {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (!ip.includes(':')) return ip
  const [head, tail = ''] = ip.split('::')
  const left = head.split(':').filter(Boolean)
  const right = tail.split(':').filter(Boolean)
  const zeros = ip.includes('::') ? Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0') : []
  return [...left, ...zeros, ...right].slice(0, 4).join(':')
}

function readCookie(request: Request): string | null {
  const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec(request.headers.get('Cookie') ?? '')
  return match ? match[1] : null
}

function cookie(request: Request, value: string, maxAge: number): string {
  // 本機開發是 http，加了 Secure 有些瀏覽器不會存
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return `${COOKIE}=${value}; Path=/api/admin; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`
}

function reply(data: unknown, status = 200, setCookie?: string): Response {
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  if (setCookie) headers.set('Set-Cookie', setCookie)
  return Response.json(data, { status, headers })
}
