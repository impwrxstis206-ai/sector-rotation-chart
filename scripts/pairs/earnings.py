"""決算発表日（yfinance）。銘柄によっては回が抜けていたり1日ずれていたりするので「おおよその目安」として使う。

  python scripts/pairs/earnings.py --history   # 全銘柄の過去〜次回の決算日を取り直す → state/earnings_history.csv（手元で1回。30分ほど）

- next_dates(codes)  : 次回の決算予定日（毎日の計算で、候補になった銘柄だけ取得。state/latest/earnings.csv に1日保存）
- history()          : state/earnings_history.csv（過去検証で「その時点で次の決算はいつだったか」を引くのに使う）
"""
from __future__ import annotations

import sys
import time
import warnings

import pandas as pd

from common import LATEST, STATE, TZ, log, setup_logging, today

warnings.filterwarnings("ignore")
HIST = STATE / "earnings_history.csv"


def _fetch(code: str, limit: int) -> list[str]:
    import yfinance as yf
    for attempt in range(3):
        try:
            ed = yf.Ticker(code + ".T").get_earnings_dates(limit=limit)
            return [] if ed is None else sorted({f"{d:%Y-%m-%d}" for d in ed.index})
        except Exception as e:
            if attempt == 2:
                log.warning("決算日の取得に失敗 %s: %s", code, type(e).__name__)
            time.sleep(2 * (attempt + 1))
    return []


def next_dates(codes: list[str]) -> dict[str, str]:
    """銘柄 → 今日以降で最も近い決算予定日（無ければ含めない）。同じ日のうちは保存した結果を使い回す。"""
    path = LATEST / "earnings.csv"
    cache = {}
    if path.exists():
        df = pd.read_csv(path, dtype=str)
        if len(df) and df["fetched"].iloc[0] == today():
            cache = dict(zip(df["code"], df["next"].fillna("")))
    now = today()
    for c in codes:
        if c in cache:
            continue
        dates = _fetch(c, 8)
        cache[c] = next((d for d in dates if d >= now), "")
    LATEST.mkdir(parents=True, exist_ok=True)
    pd.DataFrame({"code": list(cache), "next": list(cache.values()), "fetched": now}).to_csv(path, index=False, encoding="utf-8")
    return {c: d for c, d in cache.items() if d}


def history() -> dict[str, list[pd.Timestamp]]:
    if not HIST.exists():
        return {}
    df = pd.read_csv(HIST, dtype=str)
    return {c: sorted(pd.to_datetime(g["date"])) for c, g in df.groupby("code")}


def next_after(dates: list[pd.Timestamp], t: pd.Timestamp) -> pd.Timestamp | None:
    return next((d for d in dates if d > t), None)


def retry_sparse(min_dates: int = 10) -> int:
    """履歴が少ない（min_dates 件未満）・無い銘柄だけ、間隔を空けて取り直して足す（Yahoo が途中から一部しか返さないことがあるため）。"""
    from universe import listed
    codes = listed(["プライム"])["code"].tolist()
    old = pd.read_csv(HIST, dtype=str) if HIST.exists() else pd.DataFrame(columns=["code", "date"])
    cnt = old.groupby("code").size()
    todo = [c for c in codes if cnt.get(c, 0) < min_dates]
    log.info("取り直す銘柄: %d", len(todo))
    rows = []
    for i, c in enumerate(todo, 1):
        rows += [{"code": c, "date": d} for d in _fetch(c, 40)]
        time.sleep(1.0)
        if i % 100 == 0:
            log.info("取り直し %d/%d", i, len(todo))
    new = pd.concat([old, pd.DataFrame(rows)]).drop_duplicates().sort_values(["code", "date"])
    new.to_csv(HIST, index=False, encoding="utf-8")
    log.info("決算日の履歴: %d 銘柄・%d 件", new["code"].nunique(), len(new))
    return 0


def main() -> int:
    setup_logging()
    if "--retry" in sys.argv:
        return retry_sparse()
    if "--history" not in sys.argv:
        print(__doc__)
        return 0
    from universe import listed
    codes = listed(["プライム"])["code"].tolist()
    rows = []
    t0 = time.time()
    for i, c in enumerate(codes, 1):
        rows += [{"code": c, "date": d} for d in _fetch(c, 40)]
        if i % 100 == 0:
            log.info("決算日 %d/%d 銘柄（%.0f 秒）", i, len(codes), time.time() - t0)
    pd.DataFrame(rows).to_csv(HIST, index=False, encoding="utf-8")
    log.info("決算日の履歴: %d 銘柄・%d 件 → %s", len({r['code'] for r in rows}), len(rows), HIST.name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
