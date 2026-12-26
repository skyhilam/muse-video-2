"""本機助手共用 HTTP 安全標頭與回應工具（零第三方依賴）。"""

import json
import os
import re

LOCAL_ORIGIN_RE = re.compile(r'^http://(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$')
PAGES_ORIGIN_RE = re.compile(r'^https://(?:[a-z0-9-]+\.)?muse-video-2-3pm\.pages\.dev$')
EXPOSE_HDR = (
    'Content-Disposition, X-Media-Ratio, X-Media-Duration, '
    'X-Media-Trimmed, X-Media-Original-Duration'
)
INDEX_SEC_HDRS = (
    ('Content-Type', 'text/html; charset=utf-8'),
    ('X-Frame-Options', 'DENY'),
    ('Referrer-Policy', 'no-referrer'),
    ('X-Content-Type-Options', 'nosniff'),
    ('Cache-Control', 'no-store'),
)


def is_allowed_origin(origin, pna_requested=False):
    """放行本機 loopback、Pages 網域／預覽，以及非 PNA 之 file:// (null)。"""
    if not origin:
        return False
    if origin == 'null':
        return not pna_requested
    extra = os.environ.get('MUSE_HELPER_ORIGIN', '').strip()
    if extra and origin == extra:
        return True
    return bool(LOCAL_ORIGIN_RE.match(origin) or PAGES_ORIGIN_RE.match(origin))


def send_headers(handler, items):
    """批次寫入回應標頭。"""
    for k, v in items:
        handler.send_header(k, v)


def write_cors_headers(handler, origin, pna_requested=False):
    """寫入嚴格 Origin 白名單之 CORS 與 Private Network Access 標頭。"""
    if is_allowed_origin(origin, pna_requested):
        hdrs = [
            ('Access-Control-Allow-Origin', origin),
            ('Vary', 'Origin'),
            ('Access-Control-Allow-Methods', 'GET, POST, OPTIONS'),
            ('Access-Control-Allow-Headers', 'Content-Type'),
            ('Access-Control-Expose-Headers', EXPOSE_HDR),
        ]
        if origin != 'null':
            hdrs.append(('Access-Control-Allow-Private-Network', 'true'))
        send_headers(handler, hdrs)
    send_headers(handler, [
        ('Cache-Control', 'no-store'),
        ('X-Content-Type-Options', 'nosniff'),
    ])


def send_json(handler, code, payload, origin='', pna_requested=False):
    """回傳 JSON 回應。"""
    raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    handler.send_response(code)
    send_headers(handler, [
        ('Content-Type', 'application/json; charset=utf-8'),
        ('Content-Length', str(len(raw))),
    ])
    write_cors_headers(handler, origin, pna_requested)
    handler.end_headers()
    handler.wfile.write(raw)


def send_forbidden_origin(handler, origin):
    """記錄並拒絕未獲授權的來源網域。"""
    shown = origin or '(empty)'
    print(f'[helper] 403 rejected Origin: {shown}')
    msg = (
        f'來源網域未獲授權（Origin: {shown}）；'
        '請直接打開 http://127.0.0.1:8787/ 或設定 MUSE_HELPER_ORIGIN'
    )
    send_json(handler, 403, {'error': msg})


def send_media(handler, path, mime, name, meta, origin, pna_requested=False):
    """串流回傳轉檔後之媒體檔案與中繼標頭。"""
    handler.send_response(200)
    hdrs = [
        ('Content-Type', mime),
        ('Content-Length', str(os.path.getsize(path))),
        ('Content-Disposition', f'attachment; filename="{name}"'),
        ('X-Media-Duration', str(meta.get('duration') or 0)),
        ('X-Media-Original-Duration', str(meta.get('orig_duration') or 0)),
        ('X-Media-Trimmed', '1' if meta.get('trimmed') else '0'),
    ]
    if meta.get('ratio'):
        hdrs.append(('X-Media-Ratio', str(meta['ratio'])))
    send_headers(handler, hdrs)
    write_cors_headers(handler, origin, pna_requested)
    handler.end_headers()
    with open(path, 'rb') as fp:
        while chunk := fp.read(65536):
            handler.wfile.write(chunk)
