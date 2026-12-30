import { createPinia } from 'pinia'
import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import App from './App.vue'
import { installErrorReporting, reportError } from './lib/report'
import './style.css'
import HomeView from './views/HomeView.vue'

// 首頁和規則頁的標題會被 Google 收錄，要和 cloudflare/src/pages.ts 的一致
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: HomeView, meta: { title: '古董局中局 線上輔助｜桌遊多人手機版，免註冊開房' } },
    {
      path: '/r/:code([A-Za-z0-9]{4})',
      component: () => import('./views/RoomView.vue'),
      meta: { title: '古董局中局' },
    },
    {
      path: '/rules',
      component: () => import('./views/RulesView.vue'),
      meta: { title: '古董局中局 規則速查：角色技能、流程與計分' },
    },
    { path: '/admin', component: () => import('./views/AdminView.vue'), meta: { title: '後台監控｜古董局中局' } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})
router.afterEach((to) => {
  document.title = String(to.meta.title)
})
router.onError(reportError)

const app = createApp(App)
installErrorReporting(app)
app.use(createPinia()).use(router).mount('#app')
