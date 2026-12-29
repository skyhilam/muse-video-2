import type { CastCharacter, CastImageRef, CastVoiceRef } from '#shared/types/media'

export const CAST_DB_NAME = 'muse_video_cast_db'
export const CAST_STORE_NAME = 'characters'
export const MAX_CAST_IMAGES = 3
export const MAX_CAST_IMAGE_BYTES = 50 * 1024 * 1024
export const MAX_CAST_VOICE_BYTES = 15 * 1024 * 1024

const CAST_IMG_MIME_OK = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]

const CAST_AUD_MIME_OK = [
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
  'audio/ogg',
  'audio/flac',
  'audio/x-flac',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
]
const CAST_AUD_EXT_RE = /\.(?:wav|mp3|ogg|flac|m4a)$/i

let dbPromise: Promise<IDBDatabase | null> | null = null

function openCastDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !window.indexedDB) {
    return Promise.resolve(null)
  }
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(CAST_DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(CAST_STORE_NAME)) {
          db.createObjectStore(CAST_STORE_NAME, { keyPath: 'id' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => {
        dbPromise = null
        resolve(null)
      }
    } catch {
      dbPromise = null
      resolve(null)
    }
  })
  return dbPromise
}

export function makeCharacterId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cast_${crypto.randomUUID()}`
  }
  return `cast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

export async function listCharacters(): Promise<CastCharacter[]> {
  const db = await openCastDb()
  if (!db) return []
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(CAST_STORE_NAME, 'readonly')
      const store = tx.objectStore(CAST_STORE_NAME)
      const req = store.getAll()
      req.onsuccess = () => {
        const rows = Array.isArray(req.result)
          ? (req.result as CastCharacter[]).map((r) => ({
              ...r,
              persona: typeof r.persona === 'string' ? r.persona : '',
              images: Array.isArray(r.images) ? r.images : [],
            }))
          : []
        rows.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))
        resolve(rows)
      }
      req.onerror = () => resolve([])
    } catch {
      resolve([])
    }
  })
}

export async function saveCharacter(ch: CastCharacter): Promise<void> {
  const name = String(ch.name || '').trim()
  if (!name) throw new Error('請輸入角色名稱。')
  const rawImages = Array.isArray(ch.images) ? ch.images : []
  if (rawImages.length > MAX_CAST_IMAGES) {
    throw new Error(`每個角色最多儲存 ${MAX_CAST_IMAGES} 張參考圖。`)
  }
  if (ch.voice && ch.voice.size > MAX_CAST_VOICE_BYTES) {
    throw new Error('角色聲線檔案超過 15 MiB 上限。')
  }

  const db = await openCastDb()
  if (!db) throw new Error('瀏覽器唔支援 IndexedDB，無法儲存角色庫。')

  const now = Date.now()
  const record: CastCharacter = {
    id: ch.id || makeCharacterId(),
    name: name.slice(0, 60),
    traits: String(ch.traits || '').trim().slice(0, 400),
    persona: String(ch.persona || '').trim().slice(0, 400),
    images: rawImages.slice(0, MAX_CAST_IMAGES).map((im) => ({
      id: im.id || makeCharacterId(),
      name: im.name || 'portrait.png',
      type: im.type || 'image/png',
      size: im.size || 0,
      dataUrl: im.dataUrl,
      thumbUrl: im.thumbUrl || null,
      w: im.w || 0,
      h: im.h || 0,
    })),
    voice: ch.voice
      ? {
          name: ch.voice.name || 'voice.wav',
          type: ch.voice.type || 'audio/wav',
          size: ch.voice.size || 0,
          dataUrl: ch.voice.dataUrl,
          duration: typeof ch.voice.duration === 'number' && Number.isFinite(ch.voice.duration) ? ch.voice.duration : null,
        }
      : null,
    createdAt: ch.createdAt || now,
    updatedAt: now,
  }

  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(CAST_STORE_NAME, 'readwrite')
      const store = tx.objectStore(CAST_STORE_NAME)
      store.put(record)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error || new Error('儲存角色失敗（空間可能已滿）。'))
      tx.onabort = () => reject(tx.error || new Error('儲存角色已中止。'))
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

export async function deleteCharacter(id: string): Promise<void> {
  const db = await openCastDb()
  if (!db) return
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(CAST_STORE_NAME, 'readwrite')
      const store = tx.objectStore(CAST_STORE_NAME)
      store.delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error || new Error('刪除角色失敗。'))
      tx.onabort = () => reject(tx.error || new Error('刪除角色已中止。'))
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result || ''))
    fr.onerror = () => reject(new Error(`讀取檔案失敗：${file.name}`))
    fr.readAsDataURL(file)
  })
}

function buildImageThumb(dataUrl: string): Promise<{ w: number; h: number; thumbUrl: string | null }> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const w = img.naturalWidth || 0
      const h = img.naturalHeight || 0
      let thumbUrl: string | null = null
      if (w > 0 && h > 0) {
        try {
          const sc = Math.min(1, 280 / Math.max(w, h))
          const canvas = document.createElement('canvas')
          canvas.width = Math.max(1, Math.round(w * sc))
          canvas.height = Math.max(1, Math.round(h * sc))
          canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height)
          thumbUrl = canvas.toDataURL('image/jpeg', 0.78)
        } catch {}
      }
      resolve({ w, h, thumbUrl })
    }
    img.onerror = () => resolve({ w: 0, h: 0, thumbUrl: null })
    img.src = dataUrl
  })
}

function probeAudioDuration(file: File): Promise<number | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return Promise.resolve(null)
  const blobUrl = URL.createObjectURL(file)
  return new Promise((resolve) => {
    const audio = document.createElement('audio')
    audio.preload = 'metadata'
    audio.src = blobUrl
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (d: number | null) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      try {
        audio.pause()
        audio.removeAttribute('src')
        audio.load()
      } catch {}
      try {
        URL.revokeObjectURL(blobUrl)
      } catch {}
      resolve(d)
    }
    audio.addEventListener(
      'loadedmetadata',
      () => finish(Number.isFinite(audio.duration) && audio.duration > 0 ? Number(audio.duration.toFixed(2)) : null),
      { once: true },
    )
    audio.addEventListener('error', () => finish(null), { once: true })
    timer = setTimeout(() => finish(null), 3000)
  })
}

export async function fileToCastImage(file: File): Promise<CastImageRef> {
  const type = file.type || (/\.ico$/i.test(file.name) ? 'image/x-icon' : '')
  if (!CAST_IMG_MIME_OK.includes(type)) {
    throw new Error(`唔支援圖片格式：${file.name || '檔案'}（請用 JPG / PNG / WebP / GIF）`)
  }
  if (file.size > MAX_CAST_IMAGE_BYTES) {
    throw new Error(`圖片太大：${file.name}（單張上限 50 MB）`)
  }
  let dataUrl = await readFileAsDataUrl(file)
  if (!dataUrl.startsWith(`data:${type}`)) {
    const semi = dataUrl.indexOf(';')
    if (semi >= 0) dataUrl = `data:${type}${dataUrl.slice(semi)}`
  }
  const meta = await buildImageThumb(dataUrl)
  return {
    id: makeCharacterId(),
    name: file.name || 'portrait.png',
    type,
    size: file.size || Math.round(dataUrl.length * 0.75),
    dataUrl,
    thumbUrl: meta.thumbUrl,
    w: meta.w,
    h: meta.h,
  }
}

export async function fileToCastVoice(file: File): Promise<CastVoiceRef> {
  const okType = CAST_AUD_MIME_OK.includes(file.type) || CAST_AUD_EXT_RE.test(file.name || '')
  if (!okType) {
    throw new Error(`唔支援聲線格式：${file.name || '檔案'}（請用 WAV / MP3 / M4A / OGG / FLAC）`)
  }
  if (file.size > MAX_CAST_VOICE_BYTES) {
    throw new Error(`聲線檔案太大：${file.name}（上限 15 MiB）`)
  }
  const [dataUrl, duration] = await Promise.all([readFileAsDataUrl(file), probeAudioDuration(file)])
  return {
    name: file.name || 'voice.wav',
    type: file.type || 'audio/wav',
    size: file.size || Math.round(dataUrl.length * 0.75),
    dataUrl,
    duration,
  }
}

export function dataUrlToFile(dataUrl: string, filename: string, fallbackMime = 'audio/wav'): File {
  const m = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/)
  const mime = m?.[1] || fallbackMime
  const isB64 = !!m?.[2]
  const raw = m?.[3] ?? ''
  let bytes: Uint8Array<ArrayBuffer>
  if (isB64) {
    const bin = atob(raw)
    bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
  } else {
    const decoded = decodeURIComponent(raw)
    const enc = new TextEncoder().encode(decoded)
    bytes = new Uint8Array(enc.byteLength)
    bytes.set(enc)
  }
  return new File([bytes], filename, { type: mime })
}
