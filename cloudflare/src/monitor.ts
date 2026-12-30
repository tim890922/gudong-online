/**
 * 監控：整個服務共用一個 Durable Object，記錄線上人數、錯誤、告警與後台登入。
 *
 * 只收「數字」：不存玩家暱稱、身分 token 或遊戲內容。房間只在人數或階段改變時回報，
 * 心跳不回報，避免吃掉免費方案的額度。這裡壞掉時不能影響遊戲，所以呼叫端一律吞掉例外。
 */

import { DurableObject } from 'cloudflare:workers'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** 統計的最小單位。只要有人在線，alarm 會保證每一格都有資料，所以缺格就是 0 人。 */
export const BUCKET = 5 * MINUTE
const KEEP = 31 * DAY

const LOGIN_WINDOW = 15 * MINUTE
const LOGIN_MAX_FAILURES = 5
export const SESSION_TTL = 12 * HOUR

/** 伺服器和前端各自的上限：前端錯誤誰都能送，不能把伺服器的錯誤擠掉。 */
const MAX_ERROR_KINDS = 200
/** 每小時最多寫入幾筆錯誤，超過就丟掉：前端錯誤的端點是公開的，不能讓它吃光寫入額度。 */
const HOURLY_ERROR_CAP = { server: 1000, client: 200 }
const SPIKE_WINDOW = 2 * BUCKET
const NEW_ERROR_COOLDOWN = 5 * MINUTE
const SPIKE_COOLDOWN = HOUR

export type RoomEvent = 'created' | 'joined' | 'started' | 'finished'

export interface Presence {
  code: string
  online: number
  players: number
  phase: string
}

export interface ErrorReport {
  source: 'server' | 'client'
  /** 發生的位置，例如 `room.message` 或 `/rules` */
  place: string
  message: string
  stack?: string
  agent?: string
}

export type Range = '24h' | '7d' | '30d'

/** line：線上人數折線的間隔；bar：長條圖的間隔 */
const RANGES: Record<Range, { span: number; line: number; bar: number }> = {
  '24h': { span: DAY, line: BUCKET, bar: HOUR },
  '7d': { span: 7 * DAY, line: HOUR, bar: 6 * HOUR },
  '30d': { span: 30 * DAY, line: 6 * HOUR, bar: DAY },
}

const EVENT_COLUMN: Record<RoomEvent, string> = {
  created: 'rooms_created',
  joined: 'players_joined',
  started: 'games_started',
  finished: 'games_finished',
}

type AlertKind = `${'new_error' | 'spike'}:${ErrorReport['source']}` | 'test'

export class Monitor extends DurableObject<Env> {
  private readonly sql: SqlStorage
  private hour = 0
  private accepted = { server: 0, client: 0 }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY, online INTEGER NOT NULL, players INTEGER NOT NULL,
        phase TEXT NOT NULL, first_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS buckets (
        t INTEGER PRIMARY KEY,
        online_peak INTEGER NOT NULL DEFAULT 0, rooms_peak INTEGER NOT NULL DEFAULT 0,
        rooms_created INTEGER NOT NULL DEFAULT 0, players_joined INTEGER NOT NULL DEFAULT 0,
        games_started INTEGER NOT NULL DEFAULT 0, games_finished INTEGER NOT NULL DEFAULT 0,
        errors_server INTEGER NOT NULL DEFAULT 0, errors_client INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS errors (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, place TEXT NOT NULL, message TEXT NOT NULL,
        stack TEXT NOT NULL, agent TEXT NOT NULL, count INTEGER NOT NULL,
        first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, resolved_at INTEGER,
        alerted INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, detail TEXT NOT NULL, delivery TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS login_failures (
        ip TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL
      ) WITHOUT ROWID;
    `)
  }

  // ------------------------------------------------------------ 線上人數

  async reportRoom(p: Presence, event?: RoomEvent): Promise<void> {
    this.savePresence(p)
    if (event) this.bump(EVENT_COLUMN[event])
    this.samplePeak()
    await this.ensureAlarm()
  }

  async roomGone(code: string): Promise<void> {
    this.sql.exec('DELETE FROM rooms WHERE code = ?', code)
  }

  private savePresence(p: Presence): void {
    const now = Date.now()
    this.sql.exec(
      `INSERT INTO rooms (code, online, players, phase, first_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT (code) DO UPDATE SET online = ?2, players = ?3, phase = ?4, updated_at = ?5`,
      p.code, p.online, p.players, p.phase, now,
    )
  }

  private live(): { online: number; rooms: number; playing: number } {
    return this.sql
      .exec<{ online: number; rooms: number; playing: number }>(
        `SELECT COALESCE(SUM(online), 0) AS online, COUNT(*) AS rooms,
                COALESCE(SUM(phase NOT IN ('lobby', 'ended')), 0) AS playing
         FROM rooms WHERE online > 0`,
      )
      .one()
  }

  private samplePeak(): void {
    const { online, rooms } = this.live()
    if (online === 0) return
    // 沒有超過這一格的最高值就不寫入
    this.sql.exec(
      `INSERT INTO buckets (t, online_peak, rooms_peak) VALUES (?1, ?2, ?3)
       ON CONFLICT (t) DO UPDATE SET online_peak = MAX(online_peak, ?2), rooms_peak = MAX(rooms_peak, ?3)
       WHERE online_peak < ?2 OR rooms_peak < ?3`,
      floor(Date.now(), BUCKET), online, rooms,
    )
  }

  private bump(column: string): void {
    this.sql.exec(
      `INSERT INTO buckets (t, ${column}) VALUES (?, 1) ON CONFLICT (t) DO UPDATE SET ${column} = ${column} + 1`,
      floor(Date.now(), BUCKET),
    )
  }

  /** 有人在線時，每格一開始醒來一次；沒人就不排，讓物件休眠。 */
  private async ensureAlarm(): Promise<void> {
    if (this.live().online === 0 || (await this.ctx.storage.getAlarm()) !== null) return
    await this.ctx.storage.setAlarm(floor(Date.now(), BUCKET) + BUCKET + 500)
  }

  async alarm(): Promise<void> {
    await this.reconcile()
    this.samplePeak()
    this.prune()
    await this.ensureAlarm()
  }

  /** 部署或異常重啟時，房間可能來不及回報離線；太久沒消息的房間直接問它本人。 */
  private async reconcile(): Promise<void> {
    const stale = this.sql
      .exec<{ code: string }>(
        'SELECT code FROM rooms WHERE online > 0 AND updated_at < ? ORDER BY updated_at LIMIT 50',
        Date.now() - 2 * BUCKET,
      )
      .toArray()
    await Promise.all(
      stale.map(async ({ code }) => {
        try {
          const p = await this.env.ROOMS.getByName(code).presence()
          if (p) this.savePresence(p)
          else await this.roomGone(code)
        } catch (e) {
          console.error('查詢房間人數失敗', e)
        }
      }),
    )
  }

  private prune(): void {
    const now = Date.now()
    this.sql.exec('DELETE FROM rooms WHERE online = 0 AND updated_at < ?', now - 2 * DAY)
    this.sql.exec('DELETE FROM buckets WHERE t < ?', now - KEEP)
    this.sql.exec('DELETE FROM errors WHERE last_at < ?', now - KEEP)
    this.sql.exec('DELETE FROM alerts WHERE at < ?', now - KEEP)
    this.pruneAuth(now)
  }

  // ------------------------------------------------------------ 錯誤與告警

  async reportError(report: ErrorReport): Promise<void> {
    if (!this.accept(report.source)) return
    const now = Date.now()
    const place = clean(report.place, 100)
    const message = clean(report.message, 500) || '（沒有訊息）'
    const stack = clean(report.stack ?? '', 3000)
    const agent = clean(report.agent ?? '', 200)
    this.bump(report.source === 'server' ? 'errors_server' : 'errors_client')

    // 數字不同（id、行號）視為同一種錯誤
    const id = (await sha256(`${report.source}|${place}|${message.replace(/\d+/g, '#')}`)).slice(0, 16)
    const known = this.sql
      .exec<{ resolved_at: number | null; alerted: number }>('SELECT resolved_at, alerted FROM errors WHERE id = ?', id)
      .toArray()[0]
    if (known) {
      this.sql.exec(
        `UPDATE errors SET count = count + 1, last_at = ?, message = ?, stack = ?, agent = ?, resolved_at = NULL,
                           alerted = IIF(resolved_at IS NULL, alerted, 0)
         WHERE id = ?`,
        now, message, stack, agent, id,
      )
    } else {
      this.sql.exec(
        `DELETE FROM errors WHERE id IN
           (SELECT id FROM errors WHERE source = ? ORDER BY last_at DESC LIMIT -1 OFFSET ?)`,
        report.source, MAX_ERROR_KINDS - 1,
      )
      this.sql.exec(
        `INSERT INTO errors (id, source, place, message, stack, agent, count, first_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        id, report.source, place, message, stack, agent, now, now,
      )
    }

    const from = report.source === 'server' ? '伺服器' : '玩家瀏覽器'
    if (!known?.alerted || known.resolved_at !== null) {
      const title = known?.resolved_at ? `已處理的錯誤又出現了（${from}）` : `出現新的錯誤（${from}）`
      const sent = await this.alert(`new_error:${report.source}`, title, `${place}：${message}`, NEW_ERROR_COOLDOWN)
      // 冷卻中沒發出去的，下次再出現時補發
      if (sent !== null) this.sql.exec('UPDATE errors SET alerted = 1 WHERE id = ?', id)
    }
    const recent = this.sql
      .exec<{ n: number }>(
        `SELECT COALESCE(SUM(errors_${report.source}), 0) AS n FROM buckets WHERE t > ?`,
        now - SPIKE_WINDOW,
      )
      .one().n
    const threshold = Number(this.env.ALERT_ERROR_COUNT) || 20
    if (recent >= threshold) {
      const detail = `最近 10 分鐘內有 ${recent} 次錯誤（門檻 ${threshold} 次）`
      await this.alert(`spike:${report.source}`, `錯誤量暴增（${from}）`, detail, SPIKE_COOLDOWN)
    }
  }

  private accept(source: ErrorReport['source']): boolean {
    const hour = floor(Date.now(), HOUR)
    if (hour !== this.hour) {
      this.hour = hour
      this.accepted = { server: 0, client: 0 }
    }
    return ++this.accepted[source] <= HOURLY_ERROR_CAP[source]
  }

  /** 同一類告警在冷卻時間內只發一次，冷卻中回傳 null。 */
  private async alert(kind: AlertKind, title: string, detail: string, cooldown: number): Promise<string | null> {
    const now = Date.now()
    const recent = this.sql.exec('SELECT 1 FROM alerts WHERE kind = ? AND at > ? LIMIT 1', kind, now - cooldown)
    if (recent.toArray().length > 0) return null
    const { id } = this.sql
      .exec<{ id: number }>(
        'INSERT INTO alerts (at, kind, title, detail, delivery) VALUES (?, ?, ?, ?, ?) RETURNING id',
        now, kind, title, detail, 'pending',
      )
      .one()
    const delivery = await this.notify(`【古董局中局】${title}\n${detail}`)
    this.sql.exec('UPDATE alerts SET delivery = ? WHERE id = ?', delivery, id)
    return delivery
  }

  /** 推播到 Discord 或 Slack 的 incoming webhook。回傳值會顯示在後台，不能包含網址（網址本身就是密鑰）。 */
  private async notify(text: string): Promise<string> {
    if (!this.env.ALERT_WEBHOOK_URL) return 'off'
    try {
      const url = new URL(this.env.ALERT_WEBHOOK_URL)
      const discord = /(^|\.)discord(app)?\.com$/.test(url.hostname)
      // 錯誤訊息可能是外人送來的，不能讓它 @ 所有人
      const body = discord
        ? { content: text.slice(0, 1900), allowed_mentions: { parse: [] } }
        : { text: text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      return res.ok ? 'sent' : `failed: HTTP ${res.status}`
    } catch {
      return 'failed: 連不上 webhook'
    }
  }

  async testAlert(): Promise<string | null> {
    return this.alert('test', '測試告警', '收到這則訊息代表告警設定成功。', 10_000)
  }

  async resolveError(id: string): Promise<boolean> {
    return this.sql.exec('UPDATE errors SET resolved_at = ? WHERE id = ?', Date.now(), id).rowsWritten > 0
  }

  // ------------------------------------------------------------ 後台登入

  /** 檢查鎖定、累計失敗、建立 session 要一次做完，中間不能 await，否則同時送很多次就能繞過次數限制。 */
  async login(ip: string, ok: boolean, session: string): Promise<'ok' | 'wrong' | 'locked'> {
    const now = Date.now()
    this.pruneAuth(now)
    const failures = this.sql.exec<{ count: number }>('SELECT count FROM login_failures WHERE ip = ?', ip).toArray()[0]
    if (failures && failures.count >= LOGIN_MAX_FAILURES) return 'locked'
    if (!ok) {
      this.sql.exec(
        `INSERT INTO login_failures (ip, count, reset_at) VALUES (?, 1, ?)
         ON CONFLICT (ip) DO UPDATE SET count = count + 1`,
        ip, now + LOGIN_WINDOW,
      )
      return 'wrong'
    }
    this.sql.exec('DELETE FROM login_failures WHERE ip = ?', ip)
    this.sql.exec('INSERT INTO sessions (id, expires_at) VALUES (?, ?)', session, now + SESSION_TTL)
    return 'ok'
  }

  async checkSession(session: string): Promise<boolean> {
    const found = this.sql.exec('SELECT 1 FROM sessions WHERE id = ? AND expires_at > ?', session, Date.now())
    return found.toArray().length > 0
  }

  async logout(session: string): Promise<void> {
    this.sql.exec('DELETE FROM sessions WHERE id = ?', session)
  }

  private pruneAuth(now: number): void {
    this.sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now)
    this.sql.exec('DELETE FROM login_failures WHERE reset_at <= ?', now)
  }

  // ------------------------------------------------------------ 儀表板

  /** offset：瀏覽器時區與 UTC 的差（毫秒），讓「每日」的長條從當地午夜開始。 */
  async overview(range: Range, offset: number) {
    const now = Date.now()
    const { span, line, bar } = RANGES[range]
    const start = (step: number) => floor(now + offset, step) - offset
    const lineFrom = start(line) - span + line
    const barFrom = start(bar) - span + bar

    const peaks = new Map(
      this.sql
        .exec<{ slot: number; online: number }>(
          `SELECT CAST((t - ?1) / ?2 AS INTEGER) AS slot, MAX(online_peak) AS online
           FROM buckets WHERE t >= ?1 GROUP BY 1`,
          lineFrom, line,
        )
        .toArray()
        .map((r) => [r.slot, r.online]),
    )
    // 免費方案每天能讀的列數有限，而且和房間共用，所以總計直接從長條加總，不再掃一次
    const slots = this.sql
      .exec<Record<
        'slot' | 'online_peak' | 'rooms_created' | 'players_joined' | 'started' | 'finished' | 'server' | 'client',
        number
      >>(
        `SELECT CAST((t - ?1) / ?2 AS INTEGER) AS slot, MAX(online_peak) AS online_peak,
                SUM(rooms_created) AS rooms_created, SUM(players_joined) AS players_joined,
                SUM(games_started) AS started, SUM(games_finished) AS finished,
                SUM(errors_server) AS server, SUM(errors_client) AS client
         FROM buckets WHERE t >= ?1 GROUP BY 1`,
        barFrom, bar,
      )
      .toArray()
    const bars = new Map(slots.map((r) => [r.slot, r]))
    const sum = (pick: (r: (typeof slots)[number]) => number) => slots.reduce((n, r) => n + pick(r), 0)
    const totals = {
      online_peak: Math.max(0, ...slots.map((r) => r.online_peak)),
      rooms_created: sum((r) => r.rooms_created),
      players_joined: sum((r) => r.players_joined),
      games_started: sum((r) => r.started),
      games_finished: sum((r) => r.finished),
      errors: sum((r) => r.server + r.client),
    }

    return {
      now,
      live: this.live(),
      totals,
      online: Array.from({ length: span / line }, (_, i) => ({ t: lineFrom + i * line, online: peaks.get(i) ?? 0 })),
      bars: Array.from({ length: span / bar }, (_, i) => {
        const b = bars.get(i)
        return { t: barFrom + i * bar, server: b?.server ?? 0, client: b?.client ?? 0, started: b?.started ?? 0 }
      }),
      line_step: line,
      bar_step: bar,
      rooms: this.sql
        .exec<{ code: string; online: number; players: number; phase: string; first_at: number; updated_at: number }>(
          'SELECT * FROM rooms WHERE online > 0 ORDER BY updated_at DESC LIMIT 50',
        )
        .toArray(),
      errors: this.sql
        .exec<{
          id: string
          source: 'server' | 'client'
          place: string
          message: string
          stack: string
          agent: string
          count: number
          first_at: number
          last_at: number
          resolved_at: number | null
        }>('SELECT * FROM errors ORDER BY resolved_at IS NOT NULL, last_at DESC LIMIT 50')
        .toArray(),
      open_errors: this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM errors WHERE resolved_at IS NULL').one().n,
      alerts: this.sql
        .exec<{ id: number; at: number; kind: AlertKind; title: string; detail: string; delivery: string }>(
          'SELECT * FROM alerts ORDER BY id DESC LIMIT 20',
        )
        .toArray(),
      webhook: Boolean(this.env.ALERT_WEBHOOK_URL),
    }
  }
}

// ---------------------------------------------------------------- 給其他模組用

export function monitorOf(env: Env) {
  return env.MONITOR.getByName('main')
}

/** 回報錯誤。絕不丟例外：監控壞掉不能拖垮遊戲。 */
export async function captureError(env: Env, place: string, e: unknown): Promise<void> {
  console.error(place, e)
  const error = e instanceof Error ? e : new Error(String(e))
  try {
    await monitorOf(env).reportError({
      source: 'server',
      place,
      message: `${error.name}: ${error.message}`,
      stack: error.stack,
    })
  } catch (failure) {
    console.error('錯誤回報失敗', failure)
  }
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 截斷長度，並遮掉網址裡的玩家身分 token 與房號。 */
function clean(text: string, max: number): string {
  return text
    .slice(0, max)
    .replace(/token=[^&\s"')]+/gi, 'token=***')
    .replace(/\/(r|ws)\/[A-Za-z0-9]{4}\b/g, '/$1/:code')
}

function floor(t: number, step: number): number {
  return Math.floor(t / step) * step
}
