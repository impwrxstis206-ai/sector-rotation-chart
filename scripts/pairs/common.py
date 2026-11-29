"""ペアスクリーナー共通：パス、設定、HTTP取得、CSV追記。"""
from __future__ import annotations

import csv
import io
import logging
import time
from pathlib import Path

import pandas as pd
import requests
import yaml

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config" / "pairs.yaml"
STATE = ROOT / "state"            # 後から取れないデータの蓄積（commit する）
LATEST = STATE / "latest"         # 当日の取得結果（commit しない）
OUT = ROOT / "pairs"              # 画面に渡す結果
TZ = "Asia/Tokyo"
UA = {"User-Agent": "Mozilla/5.0 (sector-rotation-chart pair screener)"}

log = logging.getLogger("pairs")


def setup_logging() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")


def load_config() -> dict:
    return yaml.safe_load(CONFIG.read_text(encoding="utf-8"))


def today() -> str:
    return pd.Timestamp.now(tz=TZ).strftime("%Y-%m-%d")


def get(url: str, retries: int = 3) -> bytes:
    for attempt in range(1, retries + 1):
        try:
            r = requests.get(url, headers=UA, timeout=60)
            r.raise_for_status()
            return r.content
        except Exception as e:
            log.warning("取得失敗 (%d/%d) %s: %s", attempt, retries, url, e)
            time.sleep(3 * attempt)
    raise RuntimeError(f"取得できませんでした: {url}")


def read_cp932_csv(raw: bytes, header_startswith: str) -> pd.DataFrame:
    """日証金のCSV（Shift_JIS、先頭に説明行あり）から、指定の文字で始まる行を見出しとして読む。"""
    rows = list(csv.reader(io.StringIO(raw.decode("cp932", errors="replace"))))
    for i, r in enumerate(rows):
        if r and r[0].strip().startswith(header_startswith) or (len(r) > 1 and r[1].strip().startswith(header_startswith)):
            head = [h.strip() for h in r]
            body = [x for x in rows[i + 1:] if len(x) >= len(head) // 2 and any(c.strip() for c in x)]
            body = [(x + [""] * len(head))[: len(head)] for x in body]
            return pd.DataFrame(body, columns=head)
    raise ValueError(f"見出し行が見つかりません: {header_startswith}")


def append_csv(path: Path, df: pd.DataFrame, key: list[str]) -> int:
    """key が既存行と重複しない行だけを追記し、追記した件数を返す。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    if df.empty:
        return 0
    if path.exists():
        old = pd.read_csv(path, dtype=str)
        seen = set(map(tuple, old[key].astype(str).values))
        df = df[[tuple(v) not in seen for v in df[key].astype(str).values]]
        if df.empty:
            return 0
        if list(old.columns) != list(df.columns):
            # 列が増えた（例：url の追加）ときは、古い行を空欄で埋めて書き直す
            pd.concat([old, df.astype(str)], ignore_index=True).to_csv(path, index=False, encoding="utf-8")
        else:
            df.to_csv(path, mode="a", header=False, index=False, encoding="utf-8")
    else:
        df.to_csv(path, index=False, encoding="utf-8")
    return len(df)
