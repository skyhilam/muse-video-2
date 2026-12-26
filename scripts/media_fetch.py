"""本機公開影片／音訊下載工具（零第三方依賴，含 SSRF 防護）。"""

import ipaddress
import os
import shutil
import socket
import subprocess
import urllib.parse

MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024


def validate_public_https_url(raw):
    """僅容許公開可達之 https:// 網址，阻擋 SSRF / 內網 / 本機位址。"""
    s = str(raw or '').strip()
    if not s:
        return False, '請提供公開 https:// 影片或音訊連結。'
    u = urllib.parse.urlparse(s)
    if u.scheme != 'https' or not u.hostname:
        return False, '僅接受公開 https:// 網址。'
    if u.username or u.password:
        return False, '網址唔准夾帶帳號或密碼。'
    try:
        infos = socket.getaddrinfo(u.hostname, u.port or 443, type=socket.SOCK_STREAM)
    except OSError:
        return False, f'無法解析主機：{u.hostname}'
    if not infos:
        return False, f'無法解析主機：{u.hostname}'
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        blocked = (
            not ip.is_global or ip.is_private or ip.is_loopback
            or ip.is_link_local or ip.is_multicast or ip.is_reserved
            or ip.is_unspecified
        )
        if blocked:
            return False, '安全攔截：拒絕存取本機或內網位址。'
    return True, s


def find_ytdlp_cmd():
    """偵測本機 yt-dlp 或 uvx yt-dlp 指令。"""
    if shutil.which('yt-dlp'):
        return ['yt-dlp']
    if shutil.which('uvx'):
        return ['uvx', 'yt-dlp']
    return None


def translate_ytdlp_err(stderr):
    """將 yt-dlp 錯誤轉為簡潔香港繁體中文說明（不繞過登入或驗證）。"""
    low = (stderr or '').lower()
    if any(k in low for k in ('login', 'cookies', 'sign in', 'rate-limit', 'empty media')):
        return '平台要求登入或受存取限制，請先於瀏覽器下載 .mp4 再撳「選本機 MP4」。'
    if any(k in low for k in ('captcha', 'challenge', 'not a bot')):
        return '平台啟用了驗證／反自動化攔截，請手動下載成 .mp4 後上傳。'
    if any(k in low for k in ('private', 'unavailable', 'not found', 'removed')):
        return '呢條影片係私密、已刪除或目前不可用。'
    lines = [ln.strip() for ln in (stderr or '').splitlines() if ln.strip()]
    return f"下載失敗：{lines[-1][:200]}" if lines else '下載失敗（未知錯誤）。'


def download_url_media(url, tmp_dir, kind='video'):
    """呼叫標準公開 yt-dlp 下載單一影片或音訊至暫存資料夾。"""
    ok, res = validate_public_https_url(url)
    if not ok:
        raise ValueError(res)
    base_cmd = find_ytdlp_cmd()
    if not base_cmd:
        raise RuntimeError('找不到 yt-dlp（可執行 brew install yt-dlp 或安裝 uv）。')
    fmt = 'ba/b' if kind == 'audio' else 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b'
    cmd = [*base_cmd, '--no-playlist', '--no-warnings', '--max-filesize', '200M', '-f', fmt]
    if kind != 'audio':
        cmd += ['--merge-output-format', 'mp4']
    cmd += ['-o', os.path.join(tmp_dir, 'src.%(ext)s'), '--', res]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120, shell=False)
    if proc.returncode != 0:
        raise RuntimeError(translate_ytdlp_err(proc.stderr))
    files = [
        f for f in os.listdir(tmp_dir)
        if f.startswith('src.') and not f.endswith(('.part', '.ytdl'))
    ]
    if not files:
        raise RuntimeError('yt-dlp 未產生輸出檔案。')
    path = os.path.join(tmp_dir, files[0])
    if os.path.getsize(path) > MAX_DOWNLOAD_BYTES:
        raise RuntimeError('下載檔案超過 200 MiB 安全上限。')
    return path
