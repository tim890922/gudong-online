export type Range = '24h' | '7d' | '30d'

export interface ErrorKind {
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
}

export interface Overview {
  now: number
  live: { online: number; rooms: number; playing: number }
  totals: {
    online_peak: number
    rooms_created: number
    players_joined: number
    games_started: number
    games_finished: number
    errors: number
  }
  online: { t: number; online: number }[]
  bars: { t: number; server: number; client: number; started: number }[]
  line_step: number
  bar_step: number
  rooms: { code: string; online: number; players: number; phase: string; first_at: number; updated_at: number }[]
  errors: ErrorKind[]
  open_errors: number
  alerts: { id: number; at: number; kind: string; title: string; detail: string; delivery: string }[]
  webhook: boolean
}

export class AdminError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api/admin/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new AdminError('連不上伺服器', 0)
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new AdminError(typeof data?.detail === 'string' ? data.detail : '伺服器沒有回應', res.status)
  return data as T
}

export const adminApi = {
  login: (username: string, password: string) => request('login', { username, password }),
  logout: () => request('logout', {}),
  overview: (range: Range) =>
    request<Overview>(`overview?range=${range}&offset=${-new Date().getTimezoneOffset()}`),
  resolve: (id: string) => request(`errors/${id}/resolve`, {}),
  testAlert: () => request<{ delivery: string | null }>('test-alert', {}),
}
