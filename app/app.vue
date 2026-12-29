<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { mountCinemaConsole } from '~/composables/useCinemaConsole'

const rootRef = ref<HTMLElement | null>(null)
let cleanup: (() => void) | null = null

onMounted(() => {
  if (rootRef.value) {
    cleanup = mountCinemaConsole(rootRef.value)
  }
})

onBeforeUnmount(() => {
  cleanup?.()
  cleanup = null
})
</script>

<template>
  <div id="cinema-root" ref="rootRef">
    <noscript>需要啟用 JavaScript 才能使用此工作台。</noscript>
  </div>
</template>
