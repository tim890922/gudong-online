import type { App } from 'vue'

/** 把沒被處理的 JavaScript 錯誤送回伺服器，顯示在後台。只送錯誤內容和頁面路徑，不送暱稱或房號。 */

const MAX_PER_PAGE = 5
const sent = new Set<string>()
// 瀏覽器自己的雜訊，或跨網域腳本（擴充功能）沒有內容的錯誤
const NOISE = /ResizeObserver loop|^Script error\.?$/

export function reportError(error: unknown) {
  const e = error instanceof Error ? error : new Error(String(error))
  const message = `${e.name}: ${e.message}`
  if (sent.size >= MAX_PER_PAGE || sent.has(message) || NOISE.test(e.message)) return
  sent.add(message)
  const place = location.pathname.replace(/^\/r\/.*/, '/r/:code')
  fetch('/api/client-errors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 伺服器限制 8 KB；中文字一個 3 bytes，所以抓保守一點
    body: JSON.stringify({ place, message: message.slice(0, 500), stack: (e.stack ?? '').slice(0, 1800) }),
    keepalive: true,
  }).catch(() => {
    /* 回報失敗就算了，不能再產生新的錯誤 */
  })
}

export function installErrorReporting(app: App) {
  app.config.errorHandler = (error) => {
    console.error(error)
    reportError(error)
  }
  window.addEventListener('error', (e) => reportError(e.error ?? e.message))
  window.addEventListener('unhandledrejection', (e) => reportError(e.reason))
}
