/**
 * 給搜尋引擎和聊天軟體預覽看的東西：頁面標題與說明、canonical、社群分享圖、robots.txt、sitemap.xml。
 * 這些都需要完整網址，所以由 Worker 在送出 index.html 時補上，不寫死在前端。
 */

interface Page {
  title: string
  description: string
}

/** 要給 Google 收錄的頁面。標題要和 frontend/src/main.ts 的一致。 */
const PAGES: Record<string, Page> = {
  '/': {
    title: '古董局中局 線上輔助｜桌遊多人手機版，免註冊開房',
    description:
      '面對面玩《古董局中局》桌遊的免費線上輔助工具：6–8 人用自己的手機加入同一個房間，自動發角色、鑑定獸首、使用技能、投票與計分。免註冊、免下載。',
  },
  '/rules': {
    title: '古董局中局 規則速查：角色技能、流程與計分',
    description:
      '《古董局中局》桌遊規則整理：三回合鑑寶流程、投票與鑑人、計分方式，以及許願、方震、老朝奉、藥不然、鄭國渠等角色的技能說明。',
  },
}

export async function page(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.replace(/(.)\/+$/, '$1')
  const origin = siteOrigin(request, env)
  const listed = Object.hasOwn(PAGES, path)
  const { title, description } = listed ? PAGES[path] : PAGES['/']

  const response = await env.ASSETS.fetch(request)
  if (!response.headers.get('Content-Type')?.startsWith('text/html')) return response

  const tags = [
    meta('property', 'og:type', 'website'),
    meta('property', 'og:site_name', '古董局中局 線上輔助'),
    meta('property', 'og:locale', 'zh_TW'),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    meta('property', 'og:image', `${origin}/og.png`),
    meta('property', 'og:image:width', '1200'),
    meta('property', 'og:image:height', '630'),
    meta('name', 'twitter:card', 'summary_large_image'),
  ]
  if (listed) {
    tags.push(`<link rel="canonical" href="${escape(origin + path)}" />`, meta('property', 'og:url', origin + path))
  }
  if (path === '/') {
    if (env.GOOGLE_SITE_VERIFICATION) {
      tags.push(meta('name', 'google-site-verification', env.GOOGLE_SITE_VERIFICATION))
    }
    tags.push(`<script type="application/ld+json">${jsonLd(origin, description)}</script>`)
  }

  const html = new HTMLRewriter()
    .on('title', { element: (e) => void e.setInnerContent(title) })
    .on('meta[name="description"]', { element: (e) => void e.setAttribute('content', description) })
    .on('head', { element: (e) => void e.append(tags.join('\n'), { html: true }) })
    .transform(response)
  const headers = new Headers(html.headers)
  // 內容已經改過，不能沿用靜態檔的 ETag，否則改了設定瀏覽器還是用舊的
  headers.delete('ETag')
  if (listed) return new Response(html.body, { status: html.status, headers })
  // 房間和後台不該被搜尋到。這裡用 noindex 而不是 robots.txt：擋爬取的話 Google 反而看不到 noindex
  headers.set('X-Robots-Tag', 'noindex')
  if (path === '/admin') {
    headers.set('X-Frame-Options', 'DENY')
    headers.set('Referrer-Policy', 'no-referrer')
  }
  return new Response(html.body, { status: html.status, headers })
}

export function robots(request: Request, env: Env): Response {
  return new Response(`User-agent: *\nAllow: /\n\nSitemap: ${siteOrigin(request, env)}/sitemap.xml\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })
}

export function sitemap(request: Request, env: Env): Response {
  const origin = siteOrigin(request, env)
  const urls = Object.keys(PAGES).map((path) => `  <url><loc>${escape(origin + path)}</loc></url>`)
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`,
    { headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
  )
}

function siteOrigin(request: Request, env: Env): string {
  return env.PUBLIC_BASE_URL.replace(/\/+$/, '') || new URL(request.url).origin
}

function jsonLd(origin: string, description: string): string {
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: '古董局中局 線上輔助',
    url: `${origin}/`,
    description,
    inLanguage: 'zh-Hant-TW',
    applicationCategory: 'GameApplication',
    operatingSystem: 'Any',
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'TWD' },
  }).replace(/</g, '\\u003c')
}

function meta(key: 'name' | 'property', name: string, content: string): string {
  return `<meta ${key}="${name}" content="${escape(content)}" />`
}

function escape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}
