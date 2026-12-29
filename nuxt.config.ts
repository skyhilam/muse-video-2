export default defineNuxtConfig({
  compatibilityDate: '2026-01-01',
  ssr: true,
  devtools: { enabled: false },
  app: {
    head: {
      htmlAttrs: { lang: 'zh-Hant' },
      title: 'MUSE VIDEO 2.0 · 電影導演工作台',
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width,initial-scale=1,viewport-fit=cover' },
        { name: 'referrer', content: 'no-referrer' },
      ],
      link: [
        {
          rel: 'icon',
          type: 'image/svg+xml',
          href: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%2308080a'/%3E%3Cpath d='M7 12V7h5M20 7h5v5M25 20v5h-5M12 25H7v-5' stroke='%23f5a623' stroke-width='2.4' fill='none' stroke-linecap='square'/%3E%3Crect x='13' y='13' width='6' height='6' rx='1' fill='%23f4f3ee'/%3E%3C/svg%3E",
        },
      ],
    },
  },
  css: ['~/assets/css/cinema.css'],
  nitro: {
    preset: process.env.NITRO_PRESET || 'cloudflare_module',
    cloudflare: {
      deployConfig: true,
      nodeCompat: true,
    },
  },
  vite: {
    optimizeDeps: {
      exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
    },
  },
})
