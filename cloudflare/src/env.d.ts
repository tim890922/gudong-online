/** 用 `wrangler secret put` 設定的值，不在 wrangler.jsonc 裡，所以型別寫在這裡。都可以不設。 */
interface Env {
  ADMIN_USERNAME?: string
  ADMIN_PASSWORD?: string
  /** Discord 或 Slack 的 incoming webhook */
  ALERT_WEBHOOK_URL?: string
}
