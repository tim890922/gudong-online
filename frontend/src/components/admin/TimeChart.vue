<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

/** 時間序列圖：line 是單一折線，bar 是堆疊長條。滑鼠、觸控或方向鍵可以看每一點的數值。 */
const props = defineProps<{
  title: string
  kind: 'line' | 'bar'
  unit: string
  points: { t: number; values: number[] }[]
  series: { name: string; color: string }[]
  step: number
}>()

const HEIGHT = 200
const PAD = { top: 12, right: 12, bottom: 24, left: 36 }
const DAY = 86_400_000

const box = ref<HTMLElement>()
const width = ref(600)
const active = ref<number | null>(null)
let observer: ResizeObserver | undefined
onMounted(() => {
  observer = new ResizeObserver(([entry]) => (width.value = Math.max(240, entry.contentRect.width)))
  observer.observe(box.value!)
})
onBeforeUnmount(() => observer?.disconnect())

// 換時間範圍後點數會變，舊的位置可能已經不存在；要在重畫之前清掉
watch(
  () => props.points.length,
  () => (active.value = null),
)

const total = (values: number[]) => values.reduce((a, b) => a + b, 0)
const top = computed(() => {
  const max = Math.max(4, ...props.points.map((p) => total(p.values)))
  const unit = 10 ** Math.floor(Math.log10(max / 4))
  // 刻度取乾淨的整數，固定 4 格
  return [1, 2, 2.5, 5, 10].map((n) => n * unit * 4).find((n) => n >= max && Number.isInteger(n / 4))!
})
const plotW = computed(() => width.value - PAD.left - PAD.right)
const plotH = HEIGHT - PAD.top - PAD.bottom
const slot = computed(() => plotW.value / props.points.length)
const x = (i: number) => PAD.left + slot.value * (i + 0.5)
const y = (v: number) => PAD.top + plotH * (1 - v / top.value)
const baseline = PAD.top + plotH

const line = computed(() => props.points.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p.values[0])}`).join(''))
const area = computed(() => `${line.value}L${x(props.points.length - 1)},${baseline}L${x(0)},${baseline}Z`)
const last = computed(() => props.points.length - 1)

const barW = computed(() => Math.min(24, Math.max(2, slot.value - 2)))
const bars = computed(() =>
  props.points.flatMap((p, i) => {
    let base = 0
    const lastSeries = p.values.reduce((found, v, s) => (v > 0 ? s : found), -1)
    return p.values.flatMap((v, s) => {
      if (!v) return []
      const bottom = y(base) - (base ? 2 : 0) // 堆疊之間留 2px
      base += v
      const h = Math.max(1, bottom - y(base))
      const r = s === lastSeries ? Math.min(4, h, barW.value / 2) : 0
      const [l, w, t] = [x(i) - barW.value / 2, barW.value, bottom - h]
      const d = `M${l},${bottom}V${t + r}Q${l},${t} ${l + r},${t}H${l + w - r}Q${l + w},${t} ${l + w},${t + r}V${bottom}Z`
      return [{ key: `${i}-${s}`, i, d, color: props.series[s].color }]
    })
  }),
)

const labels = computed(() => {
  const count = Math.max(2, Math.min(6, Math.floor(plotW.value / 90)))
  const every = Math.ceil(props.points.length / count)
  return props.points
    .map((p, i) => ({ i, text: axisText(p.t) }))
    .filter(({ i }) => i % every === Math.floor(every / 2))
})

function axisText(t: number) {
  const short = props.points.length * props.step <= DAY
  return new Date(t).toLocaleString('zh-TW', short ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric' })
}
function fullText(t: number) {
  const opts: Intl.DateTimeFormatOptions = { month: 'numeric', day: 'numeric' }
  if (props.step < DAY) Object.assign(opts, { hour: '2-digit', minute: '2-digit', hour12: false })
  return new Date(t).toLocaleString('zh-TW', opts)
}

function point(e: PointerEvent) {
  const left = (e.currentTarget as SVGElement).getBoundingClientRect().left
  const i = Math.floor((e.clientX - left - PAD.left) / slot.value)
  active.value = Math.max(0, Math.min(last.value, i))
}
function move(by: number) {
  active.value = Math.max(0, Math.min(last.value, (active.value ?? last.value) + by))
}
const tip = computed(() => {
  const p = active.value === null ? undefined : props.points[active.value]
  if (!p || active.value === null) return null
  const left = x(active.value)
  return { ...p, left, flip: left > width.value / 2 }
})
const rows = computed(() => props.points.filter((p) => total(p.values) > 0).reverse())
</script>

<template>
  <section class="rounded-2xl bg-ink-raised p-4">
    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <h2 class="font-medium">{{ title }}</h2>
      <ul v-if="series.length > 1" class="flex gap-4 text-sm text-mist">
        <li v-for="s in series" :key="s.name" class="flex items-center gap-1.5">
          <span class="size-2.5 rounded-sm" :style="{ background: s.color }" />{{ s.name }}
        </li>
      </ul>
    </div>
    <div ref="box" class="relative mt-3">
      <svg
        :width="width"
        :height="HEIGHT"
        class="block touch-pan-y"
        role="img"
        tabindex="0"
        :aria-label="`${title}，用左右方向鍵查看數值，完整數據在下方表格`"
        @pointermove="point"
        @pointerdown="point"
        @pointerleave="active = null"
        @focus="move(0)"
        @blur="active = null"
        @keydown.left.prevent="move(-1)"
        @keydown.right.prevent="move(1)"
      >
        <g v-for="n in 5" :key="n">
          <line
            :x1="PAD.left"
            :x2="width - PAD.right"
            :y1="y((top / 4) * (n - 1))"
            :y2="y((top / 4) * (n - 1))"
            stroke="var(--color-ink-line)"
          />
          <text
            :x="PAD.left - 8"
            :y="y((top / 4) * (n - 1)) + 4"
            text-anchor="end"
            class="fill-mist text-xs tabular-nums"
          >
            {{ (top / 4) * (n - 1) }}
          </text>
        </g>
        <text
          v-for="l in labels"
          :key="l.i"
          :x="x(l.i)"
          :y="HEIGHT - 6"
          text-anchor="middle"
          class="fill-mist text-xs tabular-nums"
        >
          {{ l.text }}
        </text>
        <line
          v-if="tip && kind === 'line'"
          :x1="tip.left"
          :x2="tip.left"
          :y1="PAD.top"
          :y2="baseline"
          stroke="var(--color-mist)"
        />
        <template v-if="kind === 'line'">
          <path :d="area" :fill="series[0].color" opacity="0.1" />
          <path
            :d="line"
            fill="none"
            :stroke="series[0].color"
            stroke-width="2"
            stroke-linejoin="round"
            stroke-linecap="round"
          />
          <circle
            :cx="x(active ?? last)"
            :cy="y(points[active ?? last].values[0])"
            r="4"
            :fill="series[0].color"
            stroke="var(--color-ink-raised)"
            stroke-width="2"
          />
        </template>
        <path
          v-for="b in bars"
          v-else
          :key="b.key"
          :d="b.d"
          :fill="b.color"
          :opacity="active === null || active === b.i ? 1 : 0.5"
        />
      </svg>
      <div
        v-if="tip"
        class="pointer-events-none absolute top-0 rounded-lg border border-ink-line bg-ink px-3 py-2 text-sm whitespace-nowrap"
        :style="tip.flip ? { right: `${width - tip.left + 10}px` } : { left: `${tip.left + 10}px` }"
      >
        <p class="text-mist">{{ fullText(tip.t) }}</p>
        <p v-for="(s, i) in series" :key="s.name" class="flex items-center gap-2">
          <span class="h-0.5 w-3" :style="{ background: s.color }" />
          <strong>{{ tip.values[i] }} {{ unit }}</strong>
          <span class="text-mist">{{ s.name }}</span>
        </p>
      </div>
    </div>
    <details class="mt-2 text-sm">
      <summary class="cursor-pointer text-mist hover:text-paper">看數據表</summary>
      <p v-if="!rows.length" class="mt-2 text-mist">這段時間全部是 0。</p>
      <div v-else class="mt-2 max-h-60 overflow-auto">
        <table class="w-full text-left tabular-nums">
          <thead class="text-mist">
            <tr>
              <th class="py-1 pr-4 font-normal">時間</th>
              <th v-for="s in series" :key="s.name" class="py-1 pr-4 font-normal">{{ s.name }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in rows" :key="p.t" class="border-t border-ink-line">
              <td class="py-1 pr-4">{{ fullText(p.t) }}</td>
              <td v-for="(v, i) in p.values" :key="i" class="py-1 pr-4">{{ v }}</td>
            </tr>
          </tbody>
        </table>
        <p class="mt-1 text-mist">沒列出的時間都是 0。</p>
      </div>
    </details>
  </section>
</template>
