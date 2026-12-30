<script setup lang="ts">
import { CircleAlert, CircleCheck } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AdminLogin from '../components/admin/AdminLogin.vue'
import TimeChart from '../components/admin/TimeChart.vue'
import AppButton from '../components/ui/AppButton.vue'
import SegmentedControl from '../components/ui/SegmentedControl.vue'
import { AdminError, adminApi, type Overview, type Range } from '../lib/admin'
import { useRoomStore } from '../stores/room'

// 在深色底上驗證過色弱也分得出來的兩個顏色
const BLUE = '#3987e5'
const RED = '#e66767'

const TABS: { value: 'online' | 'errors'; label: string }[] = [
  { value: 'online', label: '線上人數' },
  { value: 'errors', label: '錯誤告警' },
]
const RANGES: { value: Range; label: string }[] = [
  { value: '24h', label: '24 小時' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
]
const PHASES: Record<string, string> = {
  lobby: '等待開始',
  roles: '看角色',
  acting: '鑑定中',
  discussion: '討論中',
  voting: '投票中',
  vote_result: '投票結果',
  people_vote: '鑑人',
  ended: '已結算',
}

const store = useRoomStore()
const screen = ref<'loading' | 'login' | 'off' | 'ready'>('loading')
const tab = ref<'online' | 'errors'>('online')
const range = ref<Range>('24h')
const data = ref<Overview | null>(null)
const loading = ref(false)
const problem = ref('')
const testing = ref(false)
let timer: number | undefined
let latest = 0

async function load() {
  window.clearTimeout(timer)
  const id = ++latest
  loading.value = true
  try {
    const result = await adminApi.overview(range.value)
    if (id !== latest) return
    data.value = result
    screen.value = 'ready'
    problem.value = ''
  } catch (e) {
    if (id !== latest) return
    const { status, message } = e as AdminError
    problem.value = message
    if (status === 401) {
      data.value = null
      screen.value = 'login'
    } else if (!data.value) screen.value = 'off'
  } finally {
    if (id === latest) {
      loading.value = false
      schedule()
    }
  }
}

// 讀取額度和遊戲房間共用：範圍越長，一次要讀的資料越多，就更新得越慢
const REFRESH_MS: Record<Range, number> = { '24h': 60_000, '7d': 600_000, '30d': 1_800_000 }

/** 只在看得到畫面時更新。 */
function schedule() {
  window.clearTimeout(timer)
  if (screen.value !== 'ready' || document.hidden) return
  timer = window.setTimeout(load, REFRESH_MS[range.value])
}
function onVisible() {
  if (document.hidden) window.clearTimeout(timer)
  else if (screen.value === 'ready') load()
}
onMounted(() => {
  document.addEventListener('visibilitychange', onVisible)
  load()
})
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisible)
  window.clearTimeout(timer)
  latest++
})
watch(range, load)

async function run(action: () => Promise<unknown>) {
  try {
    await action()
  } catch (e) {
    store.toast((e as Error).message)
  }
  await load()
}
const logout = () => run(adminApi.logout)
const resolve = (id: string) => run(() => adminApi.resolve(id))
async function testAlert() {
  testing.value = true
  await run(async () => {
    const { delivery } = await adminApi.testAlert()
    if (delivery === 'sent') store.toast('測試告警已送出', 'info')
    else store.toast(delivery === null ? '剛剛才送過，請等 10 秒' : `沒有送出：${deliveryText(delivery)}`)
  })
  testing.value = false
}

const onlinePoints = computed(() => (data.value?.online ?? []).map((p) => ({ t: p.t, values: [p.online] })))
const gamePoints = computed(() => (data.value?.bars ?? []).map((p) => ({ t: p.t, values: [p.started] })))
const errorPoints = computed(() => (data.value?.bars ?? []).map((p) => ({ t: p.t, values: [p.server, p.client] })))

const rangeText = computed(() => RANGES.find((r) => r.value === range.value)!.label)
const tiles = computed(() => {
  const d = data.value
  if (!d) return []
  return tab.value === 'online'
    ? [
        { label: '目前在線玩家', value: d.live.online },
        { label: '有人在線的房間', value: d.live.rooms },
        { label: '正在進行的遊戲', value: d.live.playing },
        { label: `${rangeText.value}內最高在線`, value: d.totals.online_peak },
        { label: `${rangeText.value}內開的房間`, value: d.totals.rooms_created },
        { label: `${rangeText.value}內玩完的局數`, value: d.totals.games_finished },
      ]
    : [
        { label: '未處理的錯誤種類', value: d.open_errors },
        { label: `${rangeText.value}內錯誤次數`, value: d.totals.errors },
      ]
})

function time(t: number) {
  return new Date(t).toLocaleString('zh-TW', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}
function deliveryText(delivery: string) {
  if (delivery === 'sent') return '已推播'
  if (delivery === 'off') return '沒有設定推播'
  if (delivery === 'pending') return '推播中斷'
  return delivery.replace('failed: ', '推播失敗：')
}
</script>

<template>
  <AdminLogin v-if="screen === 'login'" @done="load" />

  <main v-else-if="screen !== 'ready' || !data" class="mx-auto max-w-sm px-4 pt-20">
    <h1 class="font-display text-4xl">後台監控</h1>
    <p class="mt-4 text-mist">{{ screen === 'loading' ? '載入中…' : problem }}</p>
    <AppButton v-if="screen === 'off'" class="mt-4" variant="secondary" @click="load">重試</AppButton>
  </main>

  <main v-else class="mx-auto max-w-6xl px-4 pt-6 pb-12">
    <header class="flex items-center justify-between gap-4">
      <h1 class="font-display text-3xl">後台監控</h1>
      <AppButton variant="ghost" @click="logout">登出</AppButton>
    </header>

    <div class="mt-4 flex flex-wrap items-center gap-3">
      <SegmentedControl v-model="tab" :options="TABS" label="儀表板" class="border border-ink-line" />
      <SegmentedControl v-model="range" :options="RANGES" label="時間範圍" class="border border-ink-line" />
      <p class="text-sm text-mist">更新於 {{ time(data.now) }}</p>
    </div>
    <p v-if="problem" role="alert" class="mt-3 rounded-xl border border-cinnabar-bright/70 px-4 py-3">
      更新失敗，畫面是舊資料：{{ problem }}
    </p>

    <div class="mt-5 space-y-4 transition-opacity" :class="loading && 'opacity-70'">
      <dl class="grid grid-cols-2 gap-3" :class="tab === 'online' && 'md:grid-cols-3 lg:grid-cols-6'">
        <div v-for="t in tiles" :key="t.label" class="flex flex-col justify-between rounded-2xl bg-ink-raised p-4">
          <dt class="text-sm text-mist">{{ t.label }}</dt>
          <dd class="mt-1 text-3xl font-medium">{{ t.value.toLocaleString() }}</dd>
        </div>
      </dl>

      <template v-if="tab === 'online'">
        <TimeChart
          title="同時在線玩家（每段時間的最高值）"
          kind="line"
          unit="人"
          :points="onlinePoints"
          :series="[{ name: '在線', color: BLUE }]"
          :step="data.line_step"
        />
        <TimeChart
          title="開始的遊戲局數"
          kind="bar"
          unit="局"
          :points="gamePoints"
          :series="[{ name: '開局', color: BLUE }]"
          :step="data.bar_step"
        />
        <section class="rounded-2xl bg-ink-raised p-4">
          <h2 class="font-medium">目前有人的房間</h2>
          <p v-if="!data.rooms.length" class="mt-2 text-mist">現在沒有人在線。</p>
          <div v-else class="mt-2 overflow-x-auto">
            <table class="w-full text-left whitespace-nowrap tabular-nums">
              <thead class="text-sm text-mist">
                <tr>
                  <th class="py-2 pr-4 font-normal">房號</th>
                  <th class="py-2 pr-4 font-normal">在線／總人數</th>
                  <th class="py-2 pr-4 font-normal">階段</th>
                  <th class="py-2 pr-4 font-normal">開房時間</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in data.rooms" :key="r.code" class="border-t border-ink-line">
                  <td class="py-2 pr-4">{{ r.code }}</td>
                  <td class="py-2 pr-4">{{ r.online }}／{{ r.players }}</td>
                  <td class="py-2 pr-4">{{ PHASES[r.phase] ?? r.phase }}</td>
                  <td class="py-2 pr-4">{{ time(r.first_at) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </template>

      <template v-else>
        <TimeChart
          title="錯誤次數"
          kind="bar"
          unit="次"
          :points="errorPoints"
          :series="[
            { name: '伺服器', color: RED },
            { name: '玩家瀏覽器', color: BLUE },
          ]"
          :step="data.bar_step"
        />
        <div class="grid gap-4 lg:grid-cols-3">
          <section class="rounded-2xl bg-ink-raised p-4 lg:col-span-2">
            <h2 class="font-medium">最近的錯誤</h2>
            <p v-if="!data.errors.length" class="mt-2 text-mist">最近 30 天沒有錯誤。</p>
            <ul class="mt-2">
              <li v-for="e in data.errors" :key="e.id" class="border-t border-ink-line py-3 first:border-t-0">
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <p class="flex items-center gap-1.5 text-sm text-mist">
                      <CircleCheck v-if="e.resolved_at" class="size-4 shrink-0 text-patina-light" />
                      <CircleAlert v-else class="size-4 shrink-0 text-cinnabar-bright" />
                      {{ e.resolved_at ? '已處理' : '未處理' }}・{{ e.source === 'server' ? '伺服器' : '玩家瀏覽器' }}
                    </p>
                    <p class="mt-1 break-words">{{ e.message }}</p>
                    <p class="mt-1 text-sm break-words text-mist">
                      {{ e.place }}・{{ e.count }} 次・最後 {{ time(e.last_at) }}
                    </p>
                  </div>
                  <button
                    v-if="!e.resolved_at"
                    type="button"
                    class="min-h-11 shrink-0 rounded-lg border border-gilt/60 px-3 text-sm text-gilt hover:bg-gilt/10"
                    @click="resolve(e.id)"
                  >
                    標為已處理
                  </button>
                </div>
                <details class="mt-1 text-sm">
                  <summary class="cursor-pointer text-mist hover:text-paper">詳細內容</summary>
                  <p class="mt-2 break-words text-mist">第一次出現 {{ time(e.first_at) }}</p>
                  <p v-if="e.agent" class="break-words text-mist">{{ e.agent }}</p>
                  <pre v-if="e.stack" class="mt-2 max-h-60 overflow-auto rounded-lg bg-ink p-3 text-xs">{{ e.stack }}</pre>
                </details>
              </li>
            </ul>
          </section>
          <section class="self-start rounded-2xl bg-ink-raised p-4">
            <h2 class="font-medium">告警紀錄</h2>
            <p class="mt-1 text-sm text-mist">
              {{ data.webhook ? '有新告警時會推播到你設定的 webhook。' : '還沒設定推播，告警只會顯示在這裡。' }}
            </p>
            <AppButton v-if="data.webhook" class="mt-3" variant="secondary" :disabled="testing" @click="testAlert">
              送出測試告警
            </AppButton>
            <p v-if="!data.alerts.length" class="mt-3 text-mist">還沒有告警。</p>
            <ul class="mt-2">
              <li v-for="a in data.alerts" :key="a.id" class="border-t border-ink-line py-3 first:border-t-0">
                <p>{{ a.title }}</p>
                <p class="mt-1 text-sm break-words text-mist">{{ a.detail }}</p>
                <p class="mt-1 text-sm text-mist">{{ time(a.at) }}・{{ deliveryText(a.delivery) }}</p>
              </li>
            </ul>
          </section>
        </div>
      </template>
    </div>
  </main>
</template>
