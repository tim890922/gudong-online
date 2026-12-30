<script setup lang="ts">
import { ref } from 'vue'
import { adminApi } from '../../lib/admin'
import AppButton from '../ui/AppButton.vue'

const emit = defineEmits<{ done: [] }>()
const username = ref('')
const password = ref('')
const error = ref('')
const busy = ref(false)

async function submit() {
  busy.value = true
  error.value = ''
  try {
    await adminApi.login(username.value, password.value)
    emit('done')
  } catch (e) {
    error.value = (e as Error).message
    password.value = ''
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="mx-auto max-w-sm px-4 pt-20">
    <h1 class="font-display text-4xl">後台監控</h1>
    <form class="mt-6 space-y-4" @submit.prevent="submit">
      <label class="block">
        <span class="mb-2 block text-sm text-mist">帳號</span>
        <input
          v-model="username"
          required
          autocomplete="username"
          autocapitalize="none"
          class="min-h-13 w-full rounded-xl border border-ink-line bg-ink-raised px-4 text-lg"
        />
      </label>
      <label class="block">
        <span class="mb-2 block text-sm text-mist">密碼</span>
        <input
          v-model="password"
          type="password"
          required
          autocomplete="current-password"
          class="min-h-13 w-full rounded-xl border border-ink-line bg-ink-raised px-4 text-lg"
        />
      </label>
      <p v-if="error" role="alert" class="rounded-xl border border-cinnabar-bright/70 px-4 py-3">{{ error }}</p>
      <AppButton type="submit" block :disabled="busy">登入</AppButton>
    </form>
  </main>
</template>
