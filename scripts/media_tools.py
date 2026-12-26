"""本機媒體偵測與 ffmpeg 轉檔工具（零第三方依賴）。"""

import json
import os
import shutil
import subprocess

RATIOS_720P = {
    '16:9': (1280, 720),
    '9:16': (720, 1280),
    '21:9': (1680, 720),
    '4:3': (960, 720),
    '3:4': (720, 960),
    '1:1': (720, 720),
}
MAX_AUDIO_BYTES = 120 * 1024 * 1024


def find_ffmpeg_ok():
    """檢查 ffmpeg 與 ffprobe 是否皆可用。"""
    return bool(shutil.which('ffmpeg') and shutil.which('ffprobe'))


def probe_media(path):
    """讀取影片顯示寬高（含旋轉對調）與總片長。"""
    cmd = [
        'ffprobe', '-v', 'error', '-print_format', 'json',
        '-show_format', '-show_streams', path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=20, shell=False)
    if res.returncode != 0:
        raise RuntimeError('ffprobe 無法解析媒體檔案。')
    data = json.loads(res.stdout or '{}')
    w = h = rot = 0
    dur = 0.0
    for st in data.get('streams', []):
        if st.get('codec_type') == 'video' and not w:
            w = int(st.get('width') or 0)
            h = int(st.get('height') or 0)
            rot = int(float((st.get('tags') or {}).get('rotate') or 0))
            for sd in st.get('side_data_list') or []:
                if 'rotation' in sd:
                    rot = int(float(sd['rotation']))
            dur = float(st.get('duration') or 0)
    if dur <= 0:
        dur = float((data.get('format') or {}).get('duration') or 0)
    if abs(rot) % 180 == 90:
        w, h = h, w
    return {'width': w, 'height': h, 'duration': dur}


def pick_720p_target(w, h, req_ratio='auto'):
    """依來源顯示比例或指定值配對官方 720p 尺寸。"""
    if req_ratio in RATIOS_720P:
        return *RATIOS_720P[req_ratio], req_ratio
    if w > 0 and h > 0:
        ar = w / h
        ratio = min(
            RATIOS_720P.keys(),
            key=lambda k: abs((RATIOS_720P[k][0] / RATIOS_720P[k][1]) - ar),
        )
        return *RATIOS_720P[ratio], ratio
    return 1280, 720, '16:9'


def normalize_video_mp4(in_path, out_path, req_ratio='auto', max_sec=30):
    """轉檔為 Meta 實測合規之 24fps · 720p · 無旋轉 · H.264/AAC MP4。"""
    if not find_ffmpeg_ok():
        raise RuntimeError('找不到 ffmpeg / ffprobe。')
    limit = max(4, min(30, int(max_sec or 30)))
    meta = probe_media(in_path)
    tw, th, ratio = pick_720p_target(meta['width'], meta['height'], req_ratio)
    trimmed = bool(meta['duration'] and meta['duration'] > limit + 0.05)
    vf = (
        f'scale={tw}:{th}:force_original_aspect_ratio=decrease,'
        f'pad={tw}:{th}:(ow-iw)/2:(oh-ih)/2,fps=24,setsar=1'
    )
    cmd = [
        'ffmpeg', '-loglevel', 'error', '-y', '-i', in_path,
        '-vf', vf, '-metadata:s:v:0', 'rotate=0',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'fast', '-crf', '20',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
    ]
    if trimmed:
        cmd += ['-t', str(limit)]
    cmd.append(out_path)
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180, shell=False)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg 轉檔失敗：{(proc.stderr or '')[:200]}")
    out_meta = probe_media(out_path)
    return {
        'ratio': ratio, 'width': tw, 'height': th,
        'duration': round(out_meta['duration'], 2),
        'orig_duration': round(meta['duration'], 2),
        'trimmed': trimmed,
    }


def normalize_audio_wav(in_path, out_wav, out_mp3):
    """轉檔為 44.1kHz 立體聲 WAV；若超過 120 MiB 則改轉 192k MP3。"""
    if not find_ffmpeg_ok():
        raise RuntimeError('找不到 ffmpeg / ffprobe。')
    cmd = [
        'ffmpeg', '-loglevel', 'error', '-y', '-i', in_path,
        '-vn', '-ar', '44100', '-ac', '2', out_wav,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120, shell=False)
    if proc.returncode != 0:
        raise RuntimeError(f"音訊轉檔失敗：{(proc.stderr or '')[:200]}")
    if os.path.getsize(out_wav) <= MAX_AUDIO_BYTES:
        return out_wav, 'audio/wav', '.wav', round(probe_media(out_wav)['duration'], 2)
    cmd2 = [
        'ffmpeg', '-loglevel', 'error', '-y', '-i', in_path,
        '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', out_mp3,
    ]
    proc2 = subprocess.run(cmd2, capture_output=True, text=True, timeout=120, shell=False)
    if proc2.returncode != 0:
        raise RuntimeError(f"MP3 轉檔失敗：{(proc2.stderr or '')[:200]}")
    return out_mp3, 'audio/mpeg', '.mp3', round(probe_media(out_mp3)['duration'], 2)
