# MUSE VIDEO 2.0 · Obsidian Cinema Console

100% TypeScript **Nuxt 4** 電影導演級工作台，專為 Meta **`muse-video-2.0`** API（720p · 原生有聲影片）設計，支援本機極速開發與 **Cloudflare Workers（Free Tier）** 一鍵部署。

> **BYOK（Bring Your Own Key）**：API Key 僅保留於使用者瀏覽器記憶體（勾選「記住」才會寫入 `localStorage` key `muse_video_api_token`）。內建同源代理 `/api/meta/v1` 僅將請求之 `Authorization` 標頭直轉至 `https://api.meta.ai`（白名單路徑 + 停用 3xx 轉跳 + 絕不記錄或儲存金鑰）。

---

## 核心功能

- **✦ AI-Native 導演畫布（v2 預設極簡體驗）＋ `Pro ▾` 漸進式專業模式**：
  - **預設全寬電影畫布（零表單、零分頁切換）**：收起傳統 380px 右側表單與廣播儀表，聚焦 100% 畫布舞台、底部 **浮動 AI 導演萬能指令框（Director Omnibox）** 與 **角色頭像列（Cast Avatar Dock）**。
  - **零彈窗拖放直拍**：直接將影片拖到任意自家角色頭像上，畫布即場自動執行 4 步管線（`① 去原聲轉 24/1 CFR 720p` → `② 分離 BGM 並預備出片自動無損合回` → `③ AI 睇片寫鏡頭單` → `④ 準備開拍`，開啟 `⚡ 拖完直拍` 更可零點擊自動開拍）。
  - **意圖自動分流（`shared/utils/director-intent.ts`）**：一句自然語言或拖放任意檔案／貼上 IG・TikTok・YouTube 連結，即時推斷 6 種意圖——角色驅動、**對話改鏡（`@Video1` 零上傳編輯）**、**原生尾幀續拍（`previous_video`）**、**零 API 扣費無損合音**、圖生片、文生片；放映室預設只留 4 項核心操作（`播放＋時間軸`、`🎵 換聲 / ↩ 還原 AI 原聲`、`↓ 下載`、`Pro ▾`）。
  - **一鍵切換 `Pro ▾` 完整控制台**：隨時展開四分頁素材塢、SMPTE 構圖輔助線、`J/K/L` 逐格剪輯、分類導演詞庫、神燈三引擎與角色驅動工作室，100% 向下相容。
  - **零摩擦 API 連線**：貼入 `LLM_` Key 即自動背景驗證，內建 `/api/meta/v1` 同源代理預設開箱即用並收進進階設定。
- **電影觀景窗與構圖輔助（`Pro` 模式）**：支援 `16:9` / `9:16` / `21:9` / `4:3` / `3:4` / `1:1` 動態畫幅（`4–30s`）、三分線、標題安全框（`10cqh`）、9:16 短片遮擋區提示（含非直度警訊）、十字準星及中性 D65 環境微光。
- **神燈直覺引擎（單一 `LLM_` Key 三引擎）**：按 `✦ 神燈` 即可零額外 Key 串聯 `muse-ember-1.1` / `muse-spark-1.3`（`POST /v1/chat/completions`，嚴格 `json_schema` 結構輸出 + `user`-role 視覺讀圖）與 `muse-image-2.0`（`POST /v1/images/generations`，約 `$0.01/張` 首幀關鍵幀閘門）；支援 **2 穩陣 + 1 叛逆野卡** 提案、局部 JSON 微調、可載入 `.md` 硬事實小卡（免 Notion OAuth）、本機 12 筆品味記憶（清除金鑰時同步刪除），並全面改採 **50–90 字正向鏡頭單**（清除會反向錨定瑕疵的負向詞清單）。
- **分鏡參考圖與安全 `@ImageN` 連動**：最多 20 張參考圖（單張 ≤ 50 MB、總上限 120 MB）、Pointer Events 長按拖曳重排、劇本內行高亮 `@ImageN` / `@VideoN` / `@AudioN` 鏡像編輯器、自動補全彈窗（支援鍵盤與中文標點）、無碰撞 `@Image_已刪除_N` / `@Video_已刪除_N` / `@Audio_已刪除_N` 標記、分類導演詞庫（含「剪輯/參考」與 9 款編輯／續拍／參考範本）及多步復原。
- **⚡ 角色人設解耦（Decoupled Persona Cast）× 三模式驅動（Persona Lock / Zero-Bleed I2V）**：
  - **純人設角色卡（IndexedDB `muse_video_cast_db`）**：角色卡專注保存「性格與神態提示詞」與可選聲線（預設圖可留空，0–3 張皆可），每次開拍獨立上傳當次新造型圖（`@Image1`，支援一鍵 `換造型`），舊外觀備註絕不與新造型衝突；AI 睇片永遠優先讀取本次上傳造型圖。
  - **三模式驅動切換**：支援 **`🛡 鎖性格・借動作`**（預設：鎖定 `@Image1` 畫風與角色性格神態，只借用 `@Video1` 身體律動與運鏡）、**`✦ 純圖零污染`**（AI 睇片轉成純文字動作劇本，完全不送 `reference_videos` 零像素污染兼省原片秒數計費，出片照樣自動無損合回原片 BGM）、以及 **`🎭 全跟原片`**。
  - **零黑盒即時可見提示詞＋自訂 AI 系統指令**：導演畫布直接顯示並允許即場修改即將送出的完整提示詞（手動修改後原字送出），並提供可持久化與一鍵還原預設的 **AI 系統指令（System Prompts）** 設定視窗。
  - **四步零打字角色驅動工作流（含出片自動無損合音與智慧意圖偵測）**：於頂欄或素材塢按 `⚡ 角色驅動`（或直接拖入人像圖＋影片觸發觀景窗智慧意圖列一鍵直達並自動預載素材）→ 揀自家角色 → 貼上 IG Reel / TikTok / YouTube / MP4 連結或直接拖入原片（自動去除影片原聲並封裝為嚴格 24/1 CFR 720p 純動作靜音軌 `@Video1`，同時從未靜音原片以 `POST /api/media/extract-audio` 或瀏覽器 FFmpeg.wasm 獨立分離乾淨音軌 `@Audio1` 供即時試聽，徹底杜絕雙重音源互撞）→ 選擇聲音策略（推薦預設 **`✨ 保留原片 BGM（靜音驅動 → 出片自動無損合回）`**，亦支援 `@Audio1` 原音／只取動作重配環境音／套用角色聲線）與場景策略 → 即時組裝正向鏡頭單或按 **`✦ AI 睇片精寫提示詞`** 精寫動作細節 → 一鍵開拍；成片完成後自動於背景無損合回原片 BGM 並即時播放（可隨時「↩ 還原 AI 原聲」）；失敗鏡頭亦提供一鍵自動修復影片規格重拍、AI 合規改寫鏡頭單或直接重拍。
- **多模態 Reference-to-Video / Video Editing / 原生續拍**：四分頁素材塢完整支援 Meta `muse-video-2.0` 之 **`reference_videos`（最多 5 段，`@Video1–5`）**、**`reference_audios`（最多 5 段、總上限 128 MiB，`@Audio1–5`）** 及 **`previous_video`（原生尾幀續拍，`the previous video`）**；整合 **Meta Files API（`POST /v1/files`，`purpose=user_data`）** 自動上傳並快取 `file_id`（同源重用免重傳），內建純 TypeScript ISO-BMFF 規格預檢（`shared/utils/mp4-meta.ts`：驗證 `ftyp` 標頭與 HTML 假檔、MOV 提醒、嚴格 24fps、720p 尺寸、旋轉中繼資料、整段音軌覆蓋、單段 4–30s 與總長 ≤ 30s）；燈箱另設 **`🔇 去原聲轉純動作 MP4`** 一鍵去除任意參考影片原聲並補齊 48kHz 靜音軌；片庫與放映室支援一鍵以 `video_id` 零上傳送入「編輯 `@Video`」或「原生續拍」。
- **嚴格 `24/1` fps CFR ＋ `48kHz` 立體聲整段音軌自動轉檔**：
  - 徹底解決 Meta API 常見的 **`runs at 480/19 fps. Reference videos must be 24 fps.`**（可變幀率 VFR／非整數時基）與 **`its audio does not cover the whole clip`**（無音軌／延遲／偏短音軌）錯誤。
  - 採用兩段式管線：Step 1 強制恆定幀率（`fps=24:round=near,setsar=1,setpts=PTS-STARTPTS` + `-r 24 -fps_mode cfr -video_track_timescale 24000` + `rotate=0`），Step 2 依確切影格數計算樣本數（`nb_frames × 2000` samples @ 48kHz）並以 `-c:v copy` 精準對齊／補齊立體聲 AAC 音軌（缺音軌或損毀自動補齊 `anullsrc` 靜音軌）。
  - **雙引擎自動切換**：本機開發（`pnpm dev`）自動使用原生 TypeScript `ffmpeg`／`yt-dlp`；部署至 Cloudflare Workers 時，於燈箱按「⚡ 一鍵自動轉 MP4」或解析直連 HTTPS 媒體連結時，自動改以瀏覽器端 **FFmpeg.wasm（`@ffmpeg/ffmpeg@0.13.0`）** 執行完全相同的兩段式合規轉檔。
  - **Instagram DASH 畫面／聲音自動合併**：高畫質片常把 Video 與 Audio 分成兩個檔。本機貼 Instagram 連結會自動抓取並合併；本機或手機若已下載兩個分開檔，可一次過揀選，系統會合成一段有聲參考影片。
- **非線性剪輯級放映室（Screening Player）、無損合音（`🎵 合音`）與成片並排對比（`🆚 對比`）**：`J / K / L` 穿梭倍速、`← / →` 逐格步進、SMPTE 時間碼、`I / O` A-B 循環區間、`requestVideoFrameCallback` 實測影格率偵測與規格／片長不符警告、連播控全螢幕、一鍵定格匯出 PNG、定格續拍、原生續拍（`previous_video`）、送入影片編輯（`@Video`）；內建 **`🎵 合音`** 無損合音工作室（`-c:v copy` 取代或混音）；並內建 **`對比` / `🆚 對比`** 成片檢視器（支援 2–3 段影片按時間間隔並排生成多幀長圖、原尺寸縮放、時長差／FPS／解像度／平均與峰值音量 dB／爆音偵測報告；本機走 `POST /api/media/compare-clips` 原生 FFmpeg，Cloudflare Workers 自動改以瀏覽器 Canvas 零下載快速生成對比長圖）。
- **片庫膠卷（Reel Library）**：預設列表檢視、30 日到期倒數（少於 1 小時顯示分鐘）、到期／收藏／失敗篩選、IndexedDB 縮圖快取、全部頁面掃描（遇錯即停與隨時中止）、批量下載（鎖定選取並完整顯示失敗原因與重試）。
- **嚴格安全與脫敏遙測**：伺服器中介軟體（`server/middleware/security-headers.ts`）自動套用 `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Permissions-Policy` 與兼容 FFmpeg.wasm 的嚴格 `Content-Security-Policy`；外鏈與 `img-src` 白名單對齊（`meta.ai`、`fbcdn.net`、`fbsbx.com`）；API 請求日誌抽屜自動遮蔽 API Key、Bearer/Basic、JSON 敏感欄位與雲端簽名參數。

---

## 本機開發（Local Dev · 原生 TS FFmpeg + yt-dlp）

需求：**Node.js ≥ 22**、**pnpm**；若要啟用本機原生轉檔與社群連結抓取，請另安裝 `ffmpeg`（含 `ffprobe`）及 `yt-dlp`（或 `uvx`）。

```bash
pnpm install
pnpm dev
# 打開 http://127.0.0.1:8787
```

本機開發模式下，Nitro 運行於 Node.js Runtime，提供完整原生後端能力：
- **`/api/meta/v1/*`**：內建同源 BYOK 代理，免瀏覽器 CORS 問題，直接轉發至 `https://api.meta.ai/v1/*`。
- **`POST /api/media/transcode`**：呼叫本機原生 `ffmpeg` 執行兩段式嚴格 `24/1` CFR + `48kHz` 整段立體聲 AAC 轉檔（支援 `muteAudio=1` 與 `muteOnly=1` 無損 `-c:v copy` 快速去除原片聲音；若本機未安裝 `ffmpeg` 則自動無縫降級至瀏覽器 FFmpeg.wasm）。
- **`POST /api/media/resolve`**：支援公開社群網頁／分享頁（Instagram / YouTube / TikTok / X / Bilibili / 雲端分享頁）透過本機 `yt-dlp` 下載。Instagram 高畫質 DASH 片會自動合併分開的畫面軌與聲音軌，再標準化為 24fps 720p MP4（音訊則轉 44.1kHz 立體聲 WAV，超過 120 MiB 自動改轉 192k MP3），附嚴格 SSRF 防護（驗證公開 HTTPS 與 DNS 解析結果）。可選 `audioUrl` 合併兩條直連。
- **`POST /api/media/extract-audio`**：從有聲影片分離原片音軌為 44.1kHz 立體聲 WAV（超過 120 MiB 自動改轉 192k MP3）供角色驅動作為 `@Audio1` 使用（無音軌時回傳 `422 no_audio_track`；Cloudflare Workers 上回傳 `501`，前端自動改以瀏覽器 FFmpeg.wasm 分離）。
- **`POST /api/media/mux-audio`**：以無損 `-c:v copy` 將任何音訊（或直接由 `.mp4`/`.mov` 抽聲）合入成片或參考影片，支援 `replace` 取代原聲與 `mix` 雙軌混音、起點偏移與音量比例（無音軌回傳 `422 no_audio_track`；Cloudflare Workers 上回傳 `501`，前端自動改以瀏覽器 FFmpeg.wasm 合音）。
- **`POST /api/media/compare-clips`**：接收 2–3 段上傳影片（`reference`、`generated`、選填 `generatedB`）與抽幀間隔（`intervalSec`，0.2–60s），以原生 FFmpeg 生成多幀並排對比長圖（Base64 JPEG）及時長、FPS、解像度、平均／峰值音量 dB 與爆音樣本統計（純上傳 Blob、絕不洩漏伺服器暫存路徑；Cloudflare Workers 上回傳 `501 use_browser_compare`，前端自動改以瀏覽器 Canvas 快速對比）。
- **`GET /api/health`**：回報目前運行環境與可用引擎（`{ runtime, ffmpeg, ytdlp, browserTranscode, metaProxy, cookiesBrowser }`）。

#### 選用：本機開發啟用瀏覽器 Cookies 抓取需登入的社群連結
於本機 Node 開發模式（`pnpm dev`），若 Instagram / TikTok 等連結要求登入驗證，可透過環境變數**選擇性**讓本機 `yt-dlp` 讀取指定瀏覽器的已登入工作階段：

```bash
MUSE_YTDLP_COOKIES_FROM_BROWSER=chrome pnpm dev
# 支援：chrome / safari / firefox / edge / brave / chromium / opera / vivaldi（可加 :Profile 1）
```

> **安全邊界**：`MUSE_YTDLP_COOKIES_FROM_BROWSER` **僅限本機 Node 開發環境**透過環境變數主動啟用，嚴格檢驗瀏覽器名稱白名單，絕不接受任何 HTTP 請求參數／標頭覆寫，且於 Cloudflare Workers 上永遠停用（`cookiesBrowser: null`）；亦不處理或繞過 CAPTCHA／反機器人驗證（遇驗證時請於瀏覽器手動下載 `.mp4` 並直接拖入工作台）。

### 常用指令

```bash
pnpm typecheck    # Nuxt + Vue TypeScript 型別檢查
pnpm test         # Vitest 單元與整合測試（ISO-BMFF、SSRF、Meta 代理、FFmpeg、MCP 協定與伺服器）
pnpm build        # 建置 Cloudflare Workers（cloudflare_module preset -> .output/）
pnpm build:node   # 建置獨立 Node.js 伺服器（NITRO_PRESET=node-server）
pnpm build:mcp    # 建置本機單檔 MCP stdio CLI（dist/mcp-stdio.mjs）
pnpm mcp          # 啟動本機 MCP stdio 伺服器（node dist/mcp-stdio.mjs）
pnpm preview      # 本地以 Wrangler 預覽 Cloudflare Workers Runtime
pnpm deploy       # 建置並部署至 Cloudflare Workers（nuxt build && wrangler deploy）
```

---

## Cloudflare Workers 部署（Free Tier）

本專案預設使用 Nitro `cloudflare_module` preset（含 `deployConfig: true` 與 `nodejs_compat`），開箱即支援 Cloudflare Workers Free Tier：

```bash
pnpm install
pnpm deploy
# 或分步執行：
pnpm build
npx wrangler deploy
```

### Cloudflare Workers 運行特性
1. **內建免 CORS 同源 BYOK 代理（`/api/meta/v1`）**：
   - 前端連線設定預設勾選「使用內建同源代理（`/api/meta/v1`，免 CORS）」，亦可一鍵切換為官方直連 `https://api.meta.ai/v1` 或自訂代理。
   - 嚴格限制 HTTP 方法（`GET` / `POST` / `OPTIONS`）與 Meta API 白名單路徑（`/v1/models`、`chat/completions`、`images/generations`、`images/edits`、`files`、`videos`），強制檢查 `Authorization: Bearer` 並以 `redirect: 'manual'` 防止 3xx 轉跳洩漏金鑰；完整串流支援 multipart `/v1/files` 上傳與 `/v1/videos/:id/content` 二進位影片下載。
2. **瀏覽器端 FFmpeg.wasm 自動轉檔（嚴格 24/1 CFR + 48kHz 整段音軌）**：
   - 單執行緒 `@ffmpeg/core@0.13.0`（約 31 MiB `.wasm`）絕不打包進 Static Assets（完全符合 Cloudflare Workers 單檔 25 MiB 限制），而是在首次需要轉檔時由瀏覽器透過 `toBlobURL` 按需自 jsDelivr／unpkg 載入。
   - 燈箱內按「⚡ 一鍵自動轉 MP4」即可於瀏覽器內執行兩段式轉檔（Step 1 `24/1` CFR 720p 視訊 + 純 TS `parseMp4Buffer` 讀取確切影格數 -> Step 2 `-c:v copy` 補齊 `nb_frames × 2000` 樣本 48kHz 立體聲 AAC 音軌）。
   - 貼入公開直連 HTTPS 影片／音訊連結時，`POST /api/media/resolve` 經 SSRF 檢查後串流回傳並標記 `X-Media-Needs-Transcode: 1`，前端會透明接力由 FFmpeg.wasm 轉為合規 MP4／WAV。
   - 社群網頁連結（需 `yt-dlp`）於 Cloudflare Workers 上會回傳友善提示。若手機下載器把 Instagram 片拆成畫面檔＋音訊檔，可在「片」分頁一次過揀兩個檔，瀏覽器 FFmpeg.wasm 會自動合併並轉成有聲 24fps 720p MP4，毋須再分開上傳 `@Video` 同 `@Audio`。

---

## 🔌 MCP Server（Claude Code / Cursor / Antigravity 接入）

本專案內建零外部依賴、100% 純 TypeScript 的 **MCP 2025-03-26 Server**，同時提供 **本機 `stdio` CLI** 與 **遠端 Streamable HTTP（`/api/mcp`）** 雙傳輸模式（亦可於 Web 介面的「API 設定 → `🔌 連接 MCP Agent`」或快捷鍵 `?` 視窗一鍵複製設定 JSON）。

### 1. 本機 `stdio` CLI（完整 19 個工具，含本機 FFmpeg 與 yt-dlp）

先打包為零執行期依賴的單檔 ESM（啟動約 20ms）：

```bash
pnpm install
pnpm build:mcp    # 輸出 dist/mcp-stdio.mjs
pnpm mcp          # 直接以 stdio 啟動（供 MCP 客戶端透過 stdin/stdout 呼叫）
```

支援環境變數：
- `MUSE_API_KEY`：Meta Muse Video API Key（`LLM_...`，供 `/v1/videos`、`/v1/files` 與下載）
- `MUSE_GENIE_API_KEY`（選填）：獨立 Pay-as-you-go Key（供 `muse_analyze_motion` AI 睇片分流省額度）
- `MUSE_GENIE_BASE_URL`（選填）：自訂推理端點（支援本機 Ollama `http://127.0.0.1:11434/v1` 或公開 HTTPS）
- `MUSE_GENIE_MODEL`（選填）：指定 AI 睇片視覺模型（預設 `muse-ember-1.1`）
- `MUSE_YTDLP_COOKIES_FROM_BROWSER`（選填，僅本機 Node）：如 `chrome` / `safari`，供 `muse_resolve_video_url` 讀取已登入社群 Cookies

MCP 客戶端設定範例（Cursor / Antigravity / Claude Code / Claude Desktop）：

```json
{
  "mcpServers": {
    "muse-video-2": {
      "command": "node",
      "args": ["/path/to/muse-video-2/dist/mcp-stdio.mjs"],
      "env": {
        "MUSE_API_KEY": "<YOUR_MUSE_CODE_API_KEY>",
        "MUSE_GENIE_API_KEY": "<OPTIONAL_PAYG_GENIE_KEY>"
      }
    }
  }
}
```

### 2. 遠端 Streamable HTTP（`/api/mcp`，支援本機 Node 與 Cloudflare Workers）

部署至 Cloudflare Workers 或啟動本機 `pnpm dev` 後，即可透過標準 Streamable HTTP 端點接入（BYOK 標頭零留存，嚴格拒絕本機路徑 LFI 與內網 SSRF；查詢伺服器資訊可呼叫 `GET /api/mcp?info=1`）：

```json
{
  "mcpServers": {
    "muse-video-2": {
      "type": "http",
      "url": "https://<your-worker-domain>/api/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MUSE_CODE_API_KEY>",
        "X-Muse-Genie-Key": "<OPTIONAL_PAYG_GENIE_KEY>"
      }
    }
  }
}
```

> 亦支援選填標頭 `X-Muse-Genie-Base-Url`（限公開 HTTPS，防 SSRF）與 `X-Muse-Genie-Model`。

### 3. MCP 工具、資源與提示詞總覽

#### ☁ 8 個雲端通用工具（HTTP `/api/mcp` ＋ 本機 `stdio`）

| 工具名稱 | 說明 |
| --- | --- |
| `muse_health` | 回報執行環境、傳輸模式、`ffmpeg`/`yt-dlp` 可用狀態、布林授權狀態（絕不回傳明文金鑰）與可用工具清單 |
| `muse_build_motion_prompt` | 依 3 種驅動模式（`body_camera_only` / `script_only_i2v` / `full_performance`）、角色人設與 `using_custom_outfit` 生成正向鏡頭單 |
| `muse_plan_director_intent` | 依輸入文字、角色人設與素材狀態推斷 6 種導演意圖與有效畫幅／片長 |
| `muse_create_video` | 呼叫 Meta `POST /v1/videos` 建立 720p 影片；`script_only_i2v` 自動省略 `reference_videos` 與剝離 `@Video` 省原片秒數 |
| `muse_get_video` | 查詢指定 `video_id` 之生成狀態與結果 |
| `muse_list_videos` | 列出帳戶片庫記錄（支援 `limit` 1–50 與 `after` 分頁） |
| `muse_upload_file` | 上傳媒體至 Meta `POST /v1/files`（HTTP 僅限 `data_base64` ≤ 24 MiB；stdio 另支援本機 `file_path`） |
| `muse_analyze_motion` | 雙 Key AI 睇片關鍵幀分析（優先以本次上傳造型圖鎖定畫風與角色人設；`script_only_i2v` 自動去除 `@Video`） |

#### 💻 11 個本機原生媒體工具（僅本機 `stdio`）

| 工具名稱 | 說明 |
| --- | --- |
| `muse_inspect_media` | 以 `ffprobe` + ISO-BMFF 解析器檢測本機檔案 FPS、720p、旋轉與整段音軌覆蓋 |
| `muse_resolve_video_url` | SSRF 防護下載公開社群連結（IG/TikTok/YT）並自動轉 24fps 720p 靜音片與獨立分離 BGM |
| `muse_transcode_video` | 兩段式嚴格 24/1 CFR 720p + 48kHz 立體聲合規轉檔（支援 `mute_audio` 純動作靜音軌） |
| `muse_extract_audio` | 從影片獨立分離乾淨音軌（44.1kHz WAV，超 120 MiB 自動轉 192k MP3） |
| `muse_mux_audio` | 無損 `-c:v copy` 取代原聲或雙軌混音（附 `alimiter` 防削波與 VP8 相容降級） |
| `muse_download_video` | 下載 `GET /v1/videos/:id/content` 至本機檔案（可同時指定 `mux_audio_path` 一步完成無損合回 BGM） |
| `muse_motion_transfer_pipeline` | 一條龍角色驅動編排：自動轉檔／拆音 → 可選 AI 睇片 → 建立影片（含純圖零污染）→ 可選輪詢下載並自動無損合回 BGM |
| `muse_compare_clips` | 原片（`REF`）vs 1–2 段成片（`GEN A` / `GEN B`）按時間間隔多幀並排對比長圖＋時長／FPS／解像度／平均與峰值音量 dB／爆音樣本報告（Web 介面亦可由頂欄 `對比` 或放映室 `🆚 對比` 直接使用） |
| `muse_cut_and_check` | 保留原解像度／幀率／原聲之硬切與自檢報告（零淡出零配樂、證據幀與 contact sheet、可選本機日文 faster-whisper ASR、永不覆蓋源檔） |
| `muse_burn_subtitles` | 以 ImageMagick 渲染繁體中文（上）＋英文（下）高對比雙語字幕 PNG 並透過 ffmpeg `overlay` 燒錄（免 libass/drawtext）；優先使用明確 `cues` 時間軸，缺省時僅在本機 `faster-whisper` 可用時採用 ASR 時間（否則報錯不估時）；保留原解像度／片長與無損 copy 原音訊，預設避開 Reels 底部 UI 安全區（`lower` / `upper`）且絕不覆蓋源檔 |
| `muse_generate_styling` | 透過 Meta `muse-image-2.0` **`POST /v1/images/edits`**（註：`POST /v1/images/generations` 僅支援純文字生圖，不接受參考圖）生成單張造型定裝圖；固定參考圖順序為 `@Image1` = `styling_reference_image`（服裝／造型參考，必填）、`@Image2` = `face_baseline_image`（臉部基準，選填）、`@Image3` = `bust_baseline_image`（半身／身形基準，選填；若未提供臉部基準則作為 `@Image2`）；支援 `9:16`（預設 `720x1280`）、`16:9`、`1:1`、`3:4`、`4:3`、`21:9`，遇 `403 client_attestation_denied` 自動以 `MUSE_GENIE_API_KEY`（限官方 `api.meta.ai`）重試一次，自動偵測真實 `png`/`jpeg`/`webp` 格式與寬高，建立父目錄並預設拒絕覆蓋既有檔案（`overwrite: false`）與輸入參考圖 |

#### 📚 內建 MCP Resources（3）與 Prompts（2）

- **Resources**：`muse://specs/video-constraints`（Meta `muse-video-2.0` 嚴格影音規格 JSON）、`muse://specs/transfer-modes`（三模式與角色人設／造型／動作三層解耦指南 JSON）、`muse://health`（即時環境與工具狀態 JSON，零金鑰外洩）。
- **Prompts**：`motion_transfer_director`（依角色人設與驅動模式產出即用鏡頭單）、`decoupled_shoot_workflow`（人設解耦＋換造型＋無損合音 Agent 標準作業流程）。

---

## 隱私與安全聲明

- **BYOK**：所有 API Key 僅存於瀏覽器記憶體（勾選「喺呢部瀏覽器記住」才寫入 `localStorage`）；按「清除並忘記 Key」會同步清除 `localStorage` 與 IndexedDB 快取。
- **同源代理零留存**：內建 `/api/meta/v1` 代理嚴格驗證路徑白名單、限制請求上限（160 MiB）、停用 3xx 自動轉跳，且絕不於日誌或儲存空間記錄 `Authorization` 標頭。
- **日誌脫敏**：內建 API 請求日誌抽屜會在記錄與截斷前自動遮蔽已知 token、常見密鑰前綴、JSON 敏感欄位及雲端簽名參數。
- **費用提醒**：生成影片會即時消耗你的 Meta Model API 帳戶額度，收費與試用政策請以 `dev.meta.ai` 帳戶 Billing 頁面為準。
- **雙 Key 分流（省額度建議）**：支援同時設定兩把 API Key——**影片生成 API Key** 可填入 **Muse Code 月費訂閱 Key**（供 `/v1/videos`、`/v1/files` 與下載使用，毋須消耗 PAYG 額度），**「✦ 神燈」推理大腦／AI 睇片 API Key（選填）** 則填入 **Pay-as-you-go API Key**（供 `/v1/chat/completions`、`/v1/models` 與 `muse-image-2.0` 遇 `403 client_attestation_denied` 自動降級使用）；亦支援於「✦ 神燈 → 推理大腦設定」改接本機 Ollama（`http://127.0.0.1:11434/v1`，免金鑰；支援 `json_schema` 自動降級 `json_object`）。

---

## 授權條款（License）

本專案採用 **MIT + NO CLAUDE License（MITNC-1.0）**（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），詳見 [`LICENSE`](./LICENSE)。

這是一份基於 MIT 的 **source-available** 授權條款，並包含 **Section 2（NO CLAUDE EXCLUSION）**：明確排除 Anthropic, PBC 及其關聯機構、代理與自動化系統（含 Claude、Claude Code、ClaudeBot 等）對本專案的任何存取、複製、訓練、評估與使用權利，並要求所有再散佈與衍生作品保留該限制。
