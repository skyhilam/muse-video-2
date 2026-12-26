#!/usr/bin/env python3
"""MUSE VIDEO 2.0 本機自動下載＋轉檔助手（零第三方依賴）。"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import tempfile
import urllib.parse

import http_utils
import media_fetch
import media_tools

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX_HTML = os.path.join(ROOT_DIR, 'index.html')
MAX_JSON_BYTES = 16 * 1024
MAX_RAW_BYTES = 200 * 1024 * 1024


class HelperHandler(BaseHTTPRequestHandler):
    """處理工作台託管、健康檢查、連結自動下載與本機轉檔。"""

    def log_message(self, fmt, *args):
        print(f'[helper] {self.address_string()} {fmt % args}')

    def _read_len(self):
        try:
            return int(self.headers.get('Content-Length') or 0)
        except ValueError:
            return -1

    def _pna_req(self):
        return self.headers.get('Access-Control-Request-Private-Network', '').lower() == 'true'

    def do_OPTIONS(self):
        origin, pna = self.headers.get('Origin', ''), self._pna_req()
        if not http_utils.is_allowed_origin(origin, pna):
            return http_utils.send_forbidden_origin(self, origin)
        self.send_response(204)
        http_utils.write_cors_headers(self, origin, pna)
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        origin, pna = self.headers.get('Origin', ''), self._pna_req()
        if parsed.path in ('/', '/index.html'):
            with open(INDEX_HTML, 'rb') as fp:
                data = fp.read()
            self.send_response(200)
            http_utils.send_headers(self, [
                *http_utils.INDEX_SEC_HDRS, ('Content-Length', str(len(data))),
            ])
            self.end_headers()
            return self.wfile.write(data)
        if parsed.path == '/local/health':
            if origin and not http_utils.is_allowed_origin(origin, pna):
                return http_utils.send_forbidden_origin(self, origin)
            return http_utils.send_json(self, 200, {
                'ok': True,
                'ytdlp': bool(media_fetch.find_ytdlp_cmd()),
                'ffmpeg': media_tools.find_ffmpeg_ok(),
                'version': 1,
            }, origin, pna)
        http_utils.send_json(self, 404, {'error': '找不到端點。'}, origin, pna)

    def _handle_resolve(self, origin):
        length = self._read_len()
        if length <= 0 or length > MAX_JSON_BYTES:
            return http_utils.send_json(self, 400, {'error': '無效嘅請求內容。'}, origin)
        body = json.loads(self.rfile.read(length).decode('utf-8'))
        url = str(body.get('url') or '').strip()
        kind = 'audio' if body.get('kind') == 'audio' else 'video'
        ratio = str(body.get('ratio') or 'auto')
        max_sec = int(body.get('maxSec') or 30)
        with tempfile.TemporaryDirectory(prefix='muse_hlp_') as td:
            src = media_fetch.download_url_media(url, td, kind=kind)
            if kind == 'audio':
                p, mime, ext, dur = media_tools.normalize_audio_wav(
                    src, os.path.join(td, 'out.wav'), os.path.join(td, 'out.mp3'),
                )
                return http_utils.send_media(
                    self, p, mime, f'resolved{ext}', {'duration': dur}, origin,
                )
            out_v = os.path.join(td, 'out.mp4')
            meta = media_tools.normalize_video_mp4(src, out_v, ratio, max_sec)
            http_utils.send_media(
                self, out_v, 'video/mp4', 'resolved_24fps_720p.mp4', meta, origin,
            )

    def _handle_transcode(self, parsed, origin):
        length = self._read_len()
        if length <= 0 or length > MAX_RAW_BYTES:
            return http_utils.send_json(
                self, 413, {'error': '檔案大小無效或超過 200 MiB 上限。'}, origin,
            )
        qs = urllib.parse.parse_qs(parsed.query)
        raw_name = os.path.basename((qs.get('filename') or ['input.mp4'])[0])
        base = re.sub(r'[^A-Za-z0-9._-]+', '_', os.path.splitext(raw_name)[0])[:64] or 'clip'
        ext = os.path.splitext(raw_name)[1].lower()
        in_ext = ext if ext in ('.mp4', '.mov', '.m4v', '.webm', '.mkv') else '.mp4'
        ratio = (qs.get('ratio') or ['auto'])[0]
        max_sec = int((qs.get('maxSec') or ['30'])[0] or 30)
        with tempfile.TemporaryDirectory(prefix='muse_tc_') as td:
            in_p = os.path.join(td, f'in{in_ext}')
            out_p = os.path.join(td, 'out.mp4')
            rem = length
            with open(in_p, 'wb') as fp:
                while rem > 0 and (chunk := self.rfile.read(min(65536, rem))):
                    fp.write(chunk)
                    rem -= len(chunk)
            meta = media_tools.normalize_video_mp4(in_p, out_p, ratio, max_sec)
            http_utils.send_media(
                self, out_p, 'video/mp4', f'{base}_24fps_720p.mp4', meta, origin,
            )

    def do_POST(self):
        origin, pna = self.headers.get('Origin', ''), self._pna_req()
        if origin and not http_utils.is_allowed_origin(origin, pna):
            return http_utils.send_forbidden_origin(self, origin)
        parsed = urllib.parse.urlparse(self.path)
        try:
            if parsed.path == '/local/resolve':
                return self._handle_resolve(origin)
            if parsed.path == '/local/transcode':
                return self._handle_transcode(parsed, origin)
            http_utils.send_json(self, 404, {'error': '找不到端點。'}, origin, pna)
        except (ValueError, json.JSONDecodeError) as exc:
            http_utils.send_json(self, 400, {'error': str(exc)}, origin, pna)
        except Exception as exc:
            http_utils.send_json(self, 422, {'error': str(exc)}, origin, pna)


def main():
    port = int(os.environ.get('MUSE_HELPER_PORT', '8787'))
    srv = ThreadingHTTPServer(('127.0.0.1', port), HelperHandler)
    has_yt = bool(media_fetch.find_ytdlp_cmd())
    has_ff = media_tools.find_ffmpeg_ok()
    print(f'MUSE VIDEO 2.0 本機助手：http://127.0.0.1:{port}/ | yt-dlp={has_yt} ffmpeg={has_ff}')
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print('\n已停止本機助手。')


if __name__ == '__main__':
    main()
