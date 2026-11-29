"""日足の取得。取得元は config の data_source で切り替える（J-Quants に差し替えられるようにここに閉じ込める）。

戻り値は (adj, turnover, ratio)：
- adj      : 調整後終値（分割・配当調整済み）。日付 × 銘柄コード
- turnover : 売買代金の近似（未調整終値 × 出来高）。日付 × 銘柄コード
- ratio    : 調整後終値 ÷ 終値。配当落ちの日に段差ができるので、権利落ちの月の推定に使う
"""
from __future__ import annotations

import time

import pandas as pd

from clean import clean_frame
from common import TZ, log

CHUNK = 200
RETRIES = 3


def load_prices(codes: list[str], days: int, source: str) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    if source == "yfinance":
        return _yfinance(codes, days)
    raise NotImplementedError(f"data_source={source} は未実装です（現在は yfinance のみ）")


def _yfinance(codes: list[str], days: int) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    import yfinance as yf

    period = f"{int(days / 245 * 365) + 10}d"
    adj, turn, ratio = [], [], []
    for i in range(0, len(codes), CHUNK):
        chunk = codes[i:i + CHUNK]
        df = None
        for attempt in range(1, RETRIES + 1):
            try:
                df = yf.download([c + ".T" for c in chunk], period=period, interval="1d", auto_adjust=False,
                                 group_by="ticker", progress=False, threads=True)
                if df is not None and not df.empty:
                    break
            except Exception as e:
                log.warning("株価取得失敗 (%d/%d): %s", attempt, RETRIES, e)
            time.sleep(10 * attempt)
        if df is None or df.empty:
            log.error("株価取得に失敗した塊: %s〜", chunk[0])
            continue
        top = set(df.columns.get_level_values(0))
        for c in chunk:
            if c + ".T" not in top:
                continue
            sub = df[c + ".T"]
            adj.append(sub["Adj Close"].rename(c))
            turn.append((sub["Close"] * sub["Volume"]).rename(c))
            ratio.append((sub["Adj Close"] / sub["Close"]).rename(c))
        log.info("株価 %d/%d 銘柄", min(i + CHUNK, len(codes)), len(codes))
    if not adj:
        raise RuntimeError("株価を1銘柄も取得できませんでした")
    a = pd.concat(adj, axis=1)
    t = pd.concat(turn, axis=1)
    r = pd.concat(ratio, axis=1)
    a.index = pd.to_datetime(a.index).tz_localize(None)
    t.index = r.index = a.index
    a = a.dropna(how="all").tail(days)
    # Yahoo の一時的な誤り（数日で戻る急変）を補正。戻らない段差は attrs["jumps"] に入れて候補から外すのに使う
    a, jumps = clean_frame(a)
    if jumps:
        log.info("株価の段差（分割の調整漏れ・TOB など）がある銘柄: %d", len(jumps))
    a.attrs["jumps"] = jumps
    return a, t.loc[a.index], r.loc[a.index]
