/**
 * 在本機 workerd 跑整個 Worker（含 Durable Object 與前端靜態檔），用真的 HTTP 和 WebSocket 測。
 * 需要先 build 前端（cd ../frontend && npm run build）。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { unstable_startWorker } from 'wrangler'

type Json = any
type Worker = Awaited<ReturnType<typeof unstable_startWorker>>

const persistDir = mkdtempSync(join(tmpdir(), 'gudong-test-'))
let worker: Worker
let base: URL

const ADMIN = { username: 'boss', password: 'correct horse battery staple' }
/** 假的 Slack：記下收到的告警 */
const pushed: string[] = []
const webhook = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    pushed.push(JSON.parse(body).text)
    res.end('ok')
  })
})

async function start(): Promise<void> {
  worker = await unstable_startWorker({
    config: 'wrangler.jsonc',
    bindings: {
      PUBLIC_BASE_URL: { type: 'plain_text', value: 'https://game.example.com/' },
      GOOGLE_SITE_VERIFICATION: { type: 'plain_text', value: 'google-code' },
      ADMIN_USERNAME: { type: 'plain_text', value: ADMIN.username },
      ADMIN_PASSWORD: { type: 'plain_text', value: ADMIN.password },
      ALERT_WEBHOOK_URL: {
        type: 'plain_text',
        value: `http://127.0.0.1:${(webhook.address() as AddressInfo).port}/`,
      },
    },
    dev: { server: { port: 0 }, inspector: false, persist: persistDir, logLevel: 'warn' },
  })
  base = await worker.url
}

beforeAll(async () => {
  await new Promise<void>((resolve) => webhook.listen(0, '127.0.0.1', resolve))
  await start()
}, 60_000)
afterAll(async () => {
  await worker.dispose()
  webhook.close()
  rmSync(persistDir, { recursive: true, force: true })
})

function get(path: string): Promise<Response> {
  return fetch(new URL(path, base))
}

function post(path: string, body: unknown): Promise<Response> {
  return fetch(new URL(path, base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function create(name = '房主'): Promise<Json> {
  const r = await post('/api/rooms', { name })
  expect(r.status).toBe(200)
  return r.json()
}

function join_(code: string, name: string): Promise<Response> {
  return post(`/api/rooms/${code}/join`, { name })
}

/** 測試用的手機：收訊息、等待特定訊息、送操作。 */
interface Phone {
  ws: WebSocket
  closed: Promise<number>
  next(pred?: (m: Json) => boolean): Promise<Json>
  state(pred?: (view: Json) => boolean): Promise<Json>
  act(action: Json): void
}

async function phone(code: string, token: string): Promise<Phone> {
  const url = new URL(`/ws/${code}?token=${encodeURIComponent(token)}`, base)
  url.protocol = 'ws:'
  const ws = new WebSocket(url)
  const inbox: Json[] = []
  ws.addEventListener('message', (e) => inbox.push(JSON.parse(String(e.data))))
  const closed = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)))
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })

  async function next(pred: (m: Json) => boolean = () => true): Promise<Json> {
    const deadline = Date.now() + 5000
    for (;;) {
      const i = inbox.findIndex(pred)
      if (i >= 0) return inbox.splice(0, i + 1)[i]
      if (Date.now() > deadline) throw new Error(`等不到訊息，目前收到：${JSON.stringify(inbox)}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  return {
    ws,
    closed,
    next,
    state: async (pred = () => true) => (await next((m) => m.type === 'state' && pred(m.view))).view,
    act: (action) => ws.send(JSON.stringify({ type: 'action', action })),
  }
}

describe('REST', () => {
  test('health、config', async () => {
    expect(await (await get('/api/health')).json()).toEqual({ ok: true })
    expect((await (await get('/api/config')).json()).public_base_url).toBe('https://game.example.com')
  })

  test('meta', async () => {
    const meta = await (await get('/api/meta')).json()
    expect(meta.zodiac[0]).toBe('鼠')
    expect(meta.roles.xu_yuan.name).toBe('許願')
    expect(meta.roles.big_eye.replaces).toBe('ji_yunfu')
    expect(Object.keys(meta.roles)).toHaveLength(12)
  })

  test('建房與加入', async () => {
    const host = await create()
    const code = host.code
    expect(code).toMatch(/^[A-Z2-9]{4}$/)
    const summary = await (await get(`/api/rooms/${code.toLowerCase()}`)).json()
    expect(summary).toMatchObject({ exists: true, joinable: true, players: 1 })
    expect((await join_(code, '  阿明 ')).status).toBe(200)
    expect((await (await get('/api/rooms/ZZZZ')).json()).exists).toBe(false)
    expect((await (await get('/api/rooms/nope!')).json()).exists).toBe(false)
    expect((await join_('ZZZZ', 'x')).status).toBe(404)
    expect((await join_(code, '   ')).status).toBe(422)
    expect((await join_(code, '一二三四五六七八九十一二三')).status).toBe(422)
    expect((await post('/api/rooms', { nick: 'x' })).status).toBe(422)
  })

  test('房間滿了', async () => {
    const { code } = await create()
    for (let i = 0; i < 7; i++) expect((await join_(code, `p${i}`)).status).toBe(200)
    const r = await join_(code, '第九人')
    expect(r.status).toBe(409)
    expect((await r.json()).detail).toContain('已滿')
  })

  test('未知的 API 與方法', async () => {
    expect((await get('/api/nothing')).status).toBe(404)
    expect((await get('/api/rooms')).status).toBe(405)
  })
})

describe('WebSocket', () => {
  test('流程與私密 view', async () => {
    const host = await create()
    const code = host.code
    const others = await Promise.all([0, 1, 2, 3, 4].map(async (i) => (await join_(code, `玩家${i}`)).json()))
    const hws = await phone(code, host.token)
    const view = await hws.state()
    expect(view.phase).toBe('lobby')
    expect(view.me).toBe(host.player_id)
    const phones = await Promise.all(others.map((c: Json) => phone(code, c.token)))
    await hws.state((v) => v.players.filter((p: Json) => p.connected).length === 6)

    hws.ws.send('{"type":"ping"}') // runtime 自動回覆
    expect((await hws.next((m) => m.type === 'pong')).type).toBe('pong')
    hws.ws.send('{"type": "ping"}') // 格式不同時由物件自己回覆
    expect((await hws.next((m) => m.type === 'pong')).type).toBe('pong')

    // 非房主不能開始
    phones[0].act({ type: 'start_game' })
    const err = await phones[0].next((m) => m.type === 'error')
    expect(err.message).toContain('房主')
    phones[0].act({ type: 'identify_head', pos: 'x' })
    expect((await phones[0].next((m) => m.type === 'error')).message).toBe('操作格式不正確')

    hws.act({ type: 'start_game' })
    const started = await hws.state((v) => v.phase === 'roles')
    expect(started.game.me.role).not.toBeNull()
    const raw = JSON.stringify(started)
    expect(raw).not.toContain('genuine')
    expect(raw).not.toContain('token')
    // 每個人只看得到自己的角色
    const roles = await Promise.all(phones.map(async (p) => (await p.state((v) => v.phase === 'roles')).game.me.role))
    expect(new Set([started.game.me.role, ...roles]).size).toBe(6)
    for (const p of [hws, ...phones]) p.ws.close()
  })

  test('錯誤的 token 會被拒絕', async () => {
    const { code } = await create()
    const p = await phone(code, 'nope')
    expect((await p.next()).type).toBe('removed')
    expect(await p.closed).toBe(4004)
    const q = await phone('nope!', 'x')
    expect((await q.next()).type).toBe('removed')
  })

  // 由伺服器關閉 hibernation 的 WebSocket 時，本機 workerd 要約 10 秒才完成關閉握手；
  // 前端看的是 removed 訊息，不受影響
  test('被踢的人收到通知，其他人看到名單更新', { timeout: 20_000 }, async () => {
    const host = await create()
    const guest = await (await join_(host.code, '路人')).json()
    const hws = await phone(host.code, host.token)
    const gws = await phone(host.code, guest.token)
    await hws.state((v) => v.players.length === 2 && v.players.every((p: Json) => p.connected))
    hws.act({ type: 'kick', player_id: guest.player_id })
    expect((await gws.next((m) => m.type === 'removed')).message).toBe('你已離開房間')
    await hws.state((v) => v.players.length === 1)
    expect(await gws.closed).toBe(4001)
    hws.ws.close()
  })

  test('斷線會廣播給其他人', async () => {
    const host = await create()
    const guest = await (await join_(host.code, '路人')).json()
    const hws = await phone(host.code, host.token)
    const gws = await phone(host.code, guest.token)
    await hws.state((v) => v.players.every((p: Json) => p.connected))
    gws.ws.close()
    const view = await hws.state((v) => v.players.some((p: Json) => !p.connected))
    expect(view.players.find((p: Json) => p.id === guest.player_id).connected).toBe(false)
    hws.ws.close()
  })

  test('最後一個人離開，房間就消失', async () => {
    const host = await create()
    const hws = await phone(host.code, host.token)
    await hws.state()
    hws.act({ type: 'leave' })
    expect((await hws.next((m) => m.type === 'removed')).type).toBe('removed')
    expect((await (await get(`/api/rooms/${host.code}`)).json()).exists).toBe(false)
  })
})

test('重新啟動後房間還在', async () => {
  const host = await create()
  await join_(host.code, '第二人')
  await worker.dispose()
  await start()
  const summary = await (await get(`/api/rooms/${host.code}`)).json()
  expect(summary).toMatchObject({ exists: true, players: 2 })
  const p = await phone(host.code, host.token)
  expect((await p.state()).me).toBe(host.player_id)
  p.ws.close()
}, 60_000)

test('前端 SPA', async () => {
  const index = await (await get('/')).text()
  expect(index).toContain('<div id="app">')
  const js = index.match(/src="(\/assets\/[^"]+\.js)"/)![1]
  expect((await get(js)).headers.get('content-type')).toContain('javascript')
  for (const path of ['/r/ABCD', '/rules', '/admin']) {
    const res = await get(path)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(js)
  }
})

describe('SEO', () => {
  test('首頁和規則頁可以收錄，各有自己的標題與 canonical', async () => {
    const home = await get('/')
    expect(home.headers.get('x-robots-tag')).toBeNull()
    expect(home.headers.get('etag')).toBeNull()
    const html = await home.text()
    expect(html).toContain('<link rel="canonical" href="https://game.example.com/" />')
    expect(html).toContain('<meta name="google-site-verification" content="google-code" />')
    expect(html).toContain('content="https://game.example.com/og.png"')
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)![1])
    expect(ld.url).toBe('https://game.example.com/')

    for (const path of ['/rules', '/rules/']) {
      const rules = await (await get(path)).text()
      expect(rules).toContain('<link rel="canonical" href="https://game.example.com/rules" />')
      expect(rules.match(/<title>(.*)<\/title>/)![1]).toContain('規則速查')
      expect(rules.match(/name="description"/g)).toHaveLength(1)
    }
  })

  test('房間和後台不收錄', async () => {
    for (const path of ['/r/ABCD', '/admin']) {
      const res = await get(path)
      expect(res.headers.get('x-robots-tag')).toBe('noindex')
      expect(await res.text()).not.toContain('canonical')
    }
  })

  test('robots.txt 與 sitemap.xml', async () => {
    expect(await (await get('/robots.txt')).text()).toContain('Sitemap: https://game.example.com/sitemap.xml')
    const sitemap = await get('/sitemap.xml')
    expect(sitemap.headers.get('content-type')).toContain('xml')
    expect((await sitemap.text()).match(/<loc>.*?<\/loc>/g)).toEqual([
      '<loc>https://game.example.com/</loc>',
      '<loc>https://game.example.com/rules</loc>',
    ])
  })
})

describe('後台', () => {
  /** 每個測試用不同的來源 IP，登入失敗次數才不會互相影響。 */
  function call(path: string, options: { body?: unknown; cookie?: string; ip?: string; type?: string } = {}) {
    return fetch(new URL(`/api/admin/${path}`, base), {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': options.type ?? 'application/json',
        'CF-Connecting-IP': options.ip ?? '192.0.2.1',
        ...(options.cookie && { Cookie: options.cookie }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
  }
  async function login(): Promise<string> {
    const res = await call('login', { body: ADMIN })
    expect(res.status).toBe(200)
    return res.headers.get('set-cookie')!.split(';')[0]
  }
  async function overview(cookie: string, pred: (o: Json) => boolean = () => true): Promise<Json> {
    const deadline = Date.now() + 5000
    for (;;) {
      const res = await call('overview?range=24h&offset=480', { cookie })
      expect(res.status).toBe(200)
      const data = await res.json()
      if (pred(data)) return data
      if (Date.now() > deadline) throw new Error(`等不到資料：${JSON.stringify({ ...data, online: 0, bars: 0 })}`)
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  function clientError(body: unknown, ip = '192.0.2.50'): Promise<Response> {
    return fetch(new URL('/api/client-errors', base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify(body),
    })
  }

  test('沒登入什麼都看不到', async () => {
    expect((await call('overview')).status).toBe(401)
    expect((await call('overview', { cookie: `gudong_admin=${'0'.repeat(64)}` })).status).toBe(401)
    expect((await call('test-alert', { body: {} })).status).toBe(401)
    expect((await call('errors/0123456789abcdef/resolve', { body: {} })).status).toBe(401)
    // 跨站表單送不出 JSON
    expect((await call('login', { body: ADMIN, type: 'text/plain' })).status).toBe(415)
  })

  test('登入、登出', async () => {
    const res = await call('login', { body: ADMIN })
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict/)
    const cookie = await login()
    expect((await call('overview', { cookie })).status).toBe(200)
    expect((await call('overview?range=1y', { cookie })).status).toBe(422)
    expect((await call('logout', { cookie, body: {} })).status).toBe(200)
    expect((await call('overview', { cookie })).status).toBe(401)
  })

  test('同一來源連續失敗會被鎖住，密碼正確也不行；其他來源不受影響', async () => {
    const wrong = { username: ADMIN.username, password: 'guess' }
    const ip = '2001:db8:1:2::1'
    const results = await Promise.all(Array.from({ length: 8 }, () => call('login', { body: wrong, ip })))
    expect(results.map((r) => r.status).sort()).toEqual([401, 401, 401, 401, 401, 429, 429, 429])
    expect((await call('login', { body: ADMIN, ip: '2001:db8:1:2:ffff::9' })).status).toBe(429)
    expect((await call('login', { body: ADMIN, ip: '2001:db8:1:3::1' })).status).toBe(200)
  })

  test('線上人數跟著連線變動', async () => {
    const cookie = await login()
    const host = await create()
    const guest = await (await join_(host.code, '路人')).json()
    const room = (o: Json) => o.rooms.find((r: Json) => r.code === host.code)
    const hws = await phone(host.code, host.token)
    const again = await phone(host.code, host.token) // 同一人開兩個分頁只算一人
    const gws = await phone(host.code, guest.token)

    const full = await overview(cookie, (o) => room(o)?.online === 2)
    expect(room(full)).toMatchObject({ players: 2, phase: 'lobby' })
    expect(full.live.online).toBeGreaterThanOrEqual(2)
    expect(full.online).toHaveLength(288)
    expect(full.online.at(-1).online).toBeGreaterThanOrEqual(2)
    expect(full.bars).toHaveLength(24)
    expect(full.totals.rooms_created).toBeGreaterThan(0)
    expect(JSON.stringify(full)).not.toContain('路人')

    gws.ws.close()
    await overview(cookie, (o) => room(o)?.online === 1)
    hws.act({ type: 'leave' })
    await overview(cookie, (o) => !room(o)) // 房間還在，但沒有人在線
    again.ws.close()
    const last = await phone(host.code, guest.token)
    await overview(cookie, (o) => room(o)?.players === 1)
    last.act({ type: 'leave' })
    await overview(cookie, (o) => !room(o))
  }, 20_000)

  test('開局會計入統計', async () => {
    const cookie = await login()
    const before = (await overview(cookie)).totals.games_started
    const host = await create()
    for (let i = 0; i < 5; i++) await join_(host.code, `p${i}`)
    const hws = await phone(host.code, host.token)
    hws.act({ type: 'start_game' })
    const after = await overview(cookie, (o) => o.totals.games_started === before + 1)
    expect(after.rooms.find((r: Json) => r.code === host.code).phase).toBe('roles')
    hws.ws.close()
  })

  test('前端錯誤會歸類、推播，並遮掉 token 和房號', async () => {
    const cookie = await login()
    const report = (n: number) => ({
      place: '/r/:code',
      message: `TypeError: <boom> ${n}`,
      stack: 'at wss://x/ws/ABCD?token=SECRET',
    })
    for (const n of [1, 2]) expect((await clientError(report(n))).status).toBe(200)
    const find = (o: Json) => o.errors.find((e: Json) => e.message.includes('<boom>'))
    const seen = await overview(cookie, (o) => find(o)?.count === 2 && o.alerts[0]?.delivery === 'sent')
    expect(find(seen)).toMatchObject({ source: 'client', resolved_at: null, stack: 'at wss://x/ws/:code?token=***' })
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toContain('&lt;boom&gt;')

    expect((await call(`errors/${find(seen).id}/resolve`, { cookie, body: {} })).status).toBe(200)
    expect(find(await overview(cookie)).resolved_at).not.toBeNull()
    await clientError(report(3)) // 又出現就重新打開
    await overview(cookie, (o) => find(o).resolved_at === null)
  })

  test('冷卻中沒通知到的新錯誤，後台看得到但不會重複推播', async () => {
    const cookie = await login()
    const before = pushed.length
    await clientError({ message: 'Error: 第二種' }, '192.0.2.70')
    await overview(cookie, (o) => o.errors.some((e: Json) => e.message.includes('第二種') && e.alerted === 0))
    expect(pushed).toHaveLength(before)
  })

  test('錯誤回報擋掉過大、格式錯誤和太頻繁的請求', async () => {
    expect((await clientError({ message: 'x'.repeat(9000) }, '192.0.2.60')).status).toBe(413)
    expect((await clientError({ nope: 1 }, '192.0.2.60')).status).toBe(422)
    const many = await Promise.all(Array.from({ length: 15 }, () => clientError({ message: 'flood' }, '192.0.2.61')))
    expect(many.filter((r) => r.status === 429).length).toBeGreaterThan(0)
  })

  test('測試告警', async () => {
    const cookie = await login()
    const res = await call('test-alert', { cookie, body: {} })
    expect(await res.json()).toEqual({ delivery: 'sent' })
    expect(pushed.at(-1)).toContain('測試告警')
  })
})
