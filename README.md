# MUSE VIDEO 2.0 · Obsidian Cinema Console

單檔、零依賴、免 build step 的電影導演級工作台，專為 Meta **`muse-video-2.0`** API（720p · 原生有聲影片）設計，可直接以 `file://`、本機伺服器、GitHub Pages 或 Cloudflare Pages / Netlify 託管。

- **線上版（Cloudflare Pages · HTTPS）**：<https://muse-video-2-3pm.pages.dev>

> BYOK（Bring Your Own Key）：API Key 僅保留於使用者瀏覽器記憶體（勾選「記住」才會寫入 `localStorage` key `muse_video_api_token`），無任何第三方後端、追蹤器或外部 CDN。

---

## 核心功能

- **電影觀景窗與構圖輔助**：支援 `16:9` / `9:16` / `21:9` / `4:3` / `3:4` / `1:1` 動態畫幅（`4–30s`）、三分線、標題安全框（`10cqh`）、9:16 短片遮擋區提示（含非直度警訊）、十字準星及中性 D65 環境微光。
- **神燈直覺引擎（單一 `LLM_` Key 三引擎）**：按 `✦ 神燈` 即可零額外 Key 串聯 `muse-ember-1.1` / `muse-spark-1.3`（`POST /v1/chat/completions`，嚴格 `json_schema` 結構輸出 + `user`-role 視覺讀圖）與 `muse-image-2.0`（`POST /v1/images/generations`，約 `$0.01/張` 首幀關鍵幀閘門）；支援 **2 穩陣 + 1 叛逆野卡** 提案、局部 JSON 微調、可載入 `.md` 硬事實小卡（免 Notion OAuth）、本機 12 筆品味記憶（清除金鑰時同步刪除），並全面改採 **50–90 字正向鏡頭單**（清除會反向錨定瑕疵的負向詞清單）。
- **分鏡參考圖與安全 `@ImageN` 連動**：最多 20 張參考圖（單張 ≤ 50 MB、總上限 120 MB）、Pointer Events 長按拖曳重排、劇本內行高亮 `@ImageN` / `@VideoN` / `@AudioN` 鏡像編輯器、自動補全彈窗（支援鍵盤與中文標點）、無碰撞 `@Image_已刪除_N` / `@Video_已刪除_N` / `@Audio_已刪除_N` 標記、分類導演詞庫（新增「剪輯/參考」與 5 款編輯／續拍範本）及多步復原。
- **多模態 Reference-to-Video / Video Editing / 原生續拍**：四分頁素材塢完整支援 Meta `muse-video-2.0` 之 **`reference_videos`（最多 5 段，`@Video1–5`）**、**`reference_audios`（最多 5 段、總上限 128 MiB，`@Audio1–5`）** 及 **`previous_video`（原生尾幀續拍，`the previous video`）**；整合 **Meta Files API（`POST /v1/files`，`purpose=user_data`）** 自動上傳本機 MP4/WAV/MP3/OGG/FLAC/M4A 並快取 `file_id`（同源重用免重傳），內建純 JS ISO-BMFF 規格預檢（驗證 MP4 `ftyp` 標頭與偵測 HTML 假檔、MOV 提醒、24 fps、720p 尺寸、旋轉中繼資料、單段 4–30s 與總長 ≤ 30s；官方實測參考影片僅支援標準 MP4，並自動攔截回傳 `text/html` 的網頁／雲端分享頁連結）及一鍵 `ffmpeg` 轉檔指令；片庫與放映室支援一鍵以 `video_id` 零上傳送入「編輯 `@Video`」或「原生續拍」。
- **非線性剪輯級放映室（Screening Player）**：`J / K / L` 穿梭倍速、`← / →` 逐格步進、SMPTE 時間碼、`I / O` A-B 循環區間、`requestVideoFrameCallback` 實測影格率偵測與規格／片長不符警告、連播控全螢幕，以及一鍵定格匯出 PNG、定格續拍、原生續拍（`previous_video`）或送入影片編輯（`@Video`）。
- **片庫膠卷（Reel Library）**：預設列表檢視、30 日到期倒數（少於 1 小時顯示分鐘）、到期／收藏／失敗篩選、IndexedDB 縮圖快取、全部頁面掃描（遇錯即停與隨時中止）、批量下載（鎖定選取並完整顯示失敗原因與重試）。
- **嚴格安全與脫敏遙測**：靜態 HTML 零內聯 `style=` / `on*=` 屬性、雙 **SHA-256 CSP**（無 `'unsafe-inline'` / `'unsafe-eval'`）、外鏈與 `img-src` 白名單嚴格對齊（`meta.ai`、`fbcdn.net`、`fbsbx.com`），日誌抽屜自動遮蔽 API Key、Bearer/Basic、JSON 敏感欄位與簽名參數。

---

## 部署方式

### 1. GitHub Pages（零設定）
1. 建立公開儲存庫並推送本目錄檔案（`index.html`、`README.md`、`LICENSE`、`_headers`、`.gitignore`）。
2. 前往 **Settings → Pages → Build and deployment**，選擇 **Deploy from a branch** → Branch `main` / `/ (root)`。
3. 儲存後即可透過 HTTPS 網址開啟使用。

> 注意：GitHub Pages 不支援自訂 HTTP response header，因此 `_headers` 內之 `frame-ancestors 'none'` / `X-Frame-Options: DENY` 不會自動生效。

### 2. Cloudflare Pages / Netlify（推薦，自動套用安全標頭）
直接連結同一個 GitHub repo 部署（無需 build command，輸出目錄設為 `.`），平台會自動讀取本專案隨附的 [`_headers`](./_headers) 套用防點擊劫持與隱私標頭。

### 3. 本機執行（推薦：內建自動下載＋轉檔助手）
```bash
python3 scripts/helper.py
# 打開 http://127.0.0.1:8787/
```
一條指令同時託管 `index.html` 並啟用本機助手端點（零第三方 Python 依賴，僅綁定 `127.0.0.1:8787`，絕不接收 Meta API Key）：
- **`POST /local/resolve`**：貼入公開 Instagram Reel / YouTube / TikTok / X / Bilibili / 雲端分享頁連結時，自動呼叫本機 `yt-dlp`（支援 `brew install yt-dlp` 或自動走 `uvx yt-dlp`）下載並以 `ffmpeg` 轉成 **24fps · 720p（依直／橫度自動配對比例）· 無旋轉 · ≤ 30s MP4**（音訊則轉 WAV），直接加入素材塢。
- **`POST /local/transcode`**：於燈箱按「⚡ 一鍵自動轉 MP4」即可原地轉換不合規本機影片（30fps／MOV／旋轉／非 720p／> 30s）。
- 亦支援由線上版 `https://muse-video-2-3pm.pages.dev` 透過 `Access-Control-Allow-Private-Network: true` 呼叫（嚴格 Origin 白名單）。
- 若只想開純靜態檔案，仍可直接雙擊 `index.html` 或執行 `python3 -m http.server 8000`。

> 註：本機助手只執行標準公開 `yt-dlp` 下載；如平台要求登入、屬私密貼文或觸發驗證攔截，請先於瀏覽器手動下載 `.mp4` 後按「選本機 MP4」。

---

## CORS 與代理設定指南

瀏覽器直接呼叫 `https://api.meta.ai/v1` 是否可行，取決於 Meta API 是否回傳允許你頁面來源的 CORS 標頭。

1. **先測直連**：開啟網頁後點選「設定 API Key」，貼入 `dev.meta.ai` 建立的 `LLM_` Key，按「驗證連線」測試。
2. **如遇 CORS 阻擋**：可於本機或自己的邊緣節點架設極簡轉發代理，並在「進階設定：自訂 API 網址」填入代理位址（須勾選風險確認）。

### 範例 A：本機零依賴 Python CORS 代理（`http://127.0.0.1:8787/v1`）
現有 `index.html` 的 CSP `connect-src` **已預設允許** `http://127.0.0.1:*` 與 `http://localhost:*`（不支援 IPv6 `[::1]`），無須修改檔案即可連線：

```python
# save as proxy.py and run: python3 proxy.py
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import re, urllib.request, urllib.error, urllib.parse

TARGET = "https://api.meta.ai"
ALLOWED_ORIGIN = "http://127.0.0.1:8000"  # 請改為你實際開啟頁面的來源，切勿使用 "*"
ALLOWED_PATH_RE = re.compile(r"^/v1/(?:models|chat/completions|images/generations|files(?:/[A-Za-z0-9_-]+)?|videos(?:/[A-Za-z0-9_-]+(?:/content)?)?)$")
MAX_BODY_BYTES = 160 * 1024 * 1024

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # 禁止自動跟隨 3xx，避免 Authorization 標頭外洩

OPENER = urllib.request.build_opener(NoRedirect())

class Proxy(BaseHTTPRequestHandler):
    def _origin_ok(self):
        return self.headers.get("Origin") == ALLOWED_ORIGIN
    def _sec_headers(self):
        self.send_header("Access-Control-Allow-Origin", ALLOWED_ORIGIN)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
    def _reject(self, code, msg):
        data = msg.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)
    def do_OPTIONS(self):
        if not self._origin_ok():
            self._reject(403, "Origin not allowed"); return
        self.send_response(204); self._sec_headers(); self.end_headers()
    def _forward(self, method):
        if method not in ("GET", "POST"):
            self._reject(405, "Method not allowed"); return
        if not self._origin_ok():
            self._reject(403, "Origin not allowed"); return
        parsed = urllib.parse.urlparse(self.path)
        if not ALLOWED_PATH_RE.match(parsed.path):
            self._reject(403, "Path not allowed"); return
        length = int(self.headers.get("Content-Length", "0"))
        if length < 0 or length > MAX_BODY_BYTES:
            self._reject(413, "Payload too large"); return
        body = self.rfile.read(length) if length and method == "POST" else None
        headers = {}
        for k in ("Authorization", "Content-Type"):
            if self.headers.get(k): headers[k] = self.headers[k]
        req = urllib.request.Request(TARGET + self.path, data=body, headers=headers, method=method)
        try:
            with OPENER.open(req, timeout=120) as r:
                data = r.read()
                self.send_response(r.status)
                self.send_header("Content-Type", r.headers.get("Content-Type", "application/octet-stream"))
                self._sec_headers(); self.end_headers(); self.wfile.write(data)
        except urllib.error.HTTPError as e:
            data = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", e.headers.get("Content-Type", "application/json"))
            self._sec_headers(); self.end_headers(); self.wfile.write(data)
    def do_GET(self): self._forward("GET")
    def do_POST(self): self._forward("POST")

ThreadingHTTPServer(("127.0.0.1", 8787), Proxy).serve_forever()
```

### 範例 B：Cloudflare Worker 轉發代理
```js
const ALLOWED_ORIGIN = "https://muse-video-2-3pm.pages.dev"; // 改為你的實際 HTTPS 網域，切勿使用 "*"
const ALLOWED_PATH_RE = /^\/v1\/(?:models|chat\/completions|images\/generations|files(?:\/[A-Za-z0-9_-]+)?|videos(?:\/[A-Za-z0-9_-]+(?:\/content)?)?)$/;

export default {
  async fetch(request) {
    const origin = request.headers.get("origin");
    const method = request.method;
    if (method !== "GET" && method !== "POST" && method !== "OPTIONS") {
      return new Response("Method not allowed", { status: 405, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }
    if (origin !== ALLOWED_ORIGIN) {
      return new Response("Origin not allowed", { status: 403, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
      "Vary": "Origin",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (!ALLOWED_PATH_RE.test(url.pathname)) {
      return new Response("Path not allowed", { status: 403, headers: cors });
    }
    const upstream = new URL(url.pathname + url.search, "https://api.meta.ai");
    const headers = new Headers();
    for (const k of ["authorization", "content-type"]) {
      const v = request.headers.get(k);
      if (v) headers.set(k, v);
    }
    // redirect: "manual" 防止 3xx 轉跳把 Authorization 帶往非預期主機
    const resp = await fetch(upstream, {
      method,
      headers,
      redirect: "manual",
      body: method === "GET" ? undefined : request.body,
    });
    const out = new Response(resp.body, resp);
    Object.entries(cors).forEach(([k, v]) => out.headers.set(k, v));
    return out;
  },
};
```

> 切勿在公開 Worker 原始碼或環境變數中寫死任何真實 API Key（除非前方另有嚴格的使用者身份驗證）。

> **CSP `connect-src` 說明**：若使用自訂的第三方 HTTPS 代理網域（如 `https://your-worker.workers.dev/v1`），請編輯 `index.html` 第 8 行 `<meta http-equiv="Content-Security-Policy">` 中的 `connect-src`，加入該網域（例如 `https://your-worker.workers.dev`）。僅修改 `<meta>` 屬性**不會**影響 `<script>` / `<style>` 的 SHA-256 hash；但若有修改 `<script>` 或 `<style>` 內容，則必須重新計算並更新對應的 SHA-256 hash，否則瀏覽器會攔截執行。

---

## 隱私與安全聲明

- **BYOK**：所有 API 請求直接自瀏覽器發送至官方 `https://api.meta.ai/v1`（或你明確確認的自訂代理）。
- **預設不持久化憑證**：未勾選「喺呢部瀏覽器記住」時，API Key 僅存於目前分頁記憶體；按「清除並忘記 Key」會同步清除 `localStorage` 與 IndexedDB 快取。
- **日誌脫敏**：內建 API 請求日誌抽屜會在記錄與截斷前自動遮蔽已知 token、常見密鑰前綴、JSON 敏感欄位及雲端簽名參數。
- **費用提醒**：生成影片會即時消耗你的 Meta Model API 帳戶額度，收費與試用政策請以 `dev.meta.ai` 帳戶 Billing 頁面為準。
- **Muse Code 訂閱 Key 限制**：Meta 規定 **Muse Code 月費訂閱 Key 僅供官方 Muse Code 用戶端使用**，於第三方網頁會回傳 `HTTP 403 client_attestation_denied`。請使用 `dev.meta.ai` 的 **Pay-as-you-go API Key**，或於「✦ 神燈 → 推理大腦設定」改填獨立 PAYG Key 或本機 Ollama（`http://127.0.0.1:11434/v1`，免金鑰；支援 `json_schema` 自動降級 `json_object`）。

### 公開發佈安全自檢清單
- 切勿將真實 `LLM_` API Key、`.env` 或個人測試日誌提交至 Git 儲存庫。
- 自架 CORS 代理務必鎖定實際 `ALLOWED_ORIGIN`、限制 `/v1/models`、`chat/completions`、`images/generations`、`/v1/files` 與 `/v1/videos` 白名單路徑並停用自動轉跳，切勿部署開放式萬用字元（`*`）代理。
- 若有修改 `index.html` 的 `<script>` 或 `<style>`，提交前務必重新計算並同步第 8 行 CSP 對應的 SHA-256 hash。

---

## 授權條款（License）

本專案採用 **MIT + NO CLAUDE License（MITNC-1.0）**（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），詳見 [`LICENSE`](./LICENSE)。

這是一份基於 MIT 的 **source-available** 授權條款，並包含 **Section 2（NO CLAUDE EXCLUSION）**：明確排除 Anthropic, PBC 及其關聯機構、代理與自動化系統（含 Claude、Claude Code、ClaudeBot 等）對本專案的任何存取、複製、訓練、評估與使用權利，並要求所有再散佈與衍生作品保留該限制。
