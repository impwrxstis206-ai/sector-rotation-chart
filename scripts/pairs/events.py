"""④ 現在のエントリー状況に関わるイベント判定。

- 構造変化（CUSUM）：形成期間の平均・標準偏差で標準化したスプレッド z_t について、
  直近 n 日の累積和 S_k = Σz ÷ (√n · √((1+φ)/(1−φ))) の最大絶対値を統計量とする（φ = 2^(−1/半減期)）。
  平均回帰していても、この統計量の分布は半減期で大きく変わるため、閾値は固定しない。
  同じ半減期・同じ長さの AR(1) を模擬して「正常でも出る水準」（上側 alpha 点）を求め、それを超えたら「構造変化の疑い」。
- 適時開示：state/tdnet_hits.csv（collect.py が毎日蓄積）で、直近の該当キーワードを拾う。
- 権利落ち：調整後終値 ÷ 終値 の段差（配当落ち日）から配当の月を求め、次の権利落ち日を推定する。
  権利落ち日 ≒ 月末最終営業日の1営業日前（土日だけ考慮。祝日は考慮しない）。
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from common import STATE


def _cusum(spread: np.ndarray, days: int, phi: float) -> np.ndarray:
    """spread は (長さ,) または (本数, 長さ)。最後の軸で計算する。"""
    s = np.atleast_2d(spread)
    z = (s[:, -days:] - s.mean(axis=1, keepdims=True)) / s.std(axis=1, keepdims=True)
    return np.abs(np.cumsum(z, axis=1)).max(axis=1) / (np.sqrt(days) * np.sqrt((1 + phi) / (1 - phi)))


def cusum_stat(spread: np.ndarray, days: int, half_life: float) -> float:
    if spread.std() == 0 or not np.isfinite(half_life):
        return 0.0
    return float(_cusum(spread, days, 2 ** (-1 / half_life))[0])


_threshold_cache: dict[tuple, float] = {}


def cusum_threshold(half_life: float, days: int, length: int, alpha: float, paths: int = 1000) -> float:
    """平均回帰が続いている（構造変化なし）ときの統計量の上側 alpha 点。半減期を 0.5 日刻みで丸めてキャッシュする。"""
    hl = max(0.5, round(half_life * 2) / 2)
    key = (hl, days, length, alpha)
    if key not in _threshold_cache:
        rng = np.random.default_rng(12345)
        phi = 2 ** (-1 / hl)
        burn = 50
        e = rng.normal(size=(paths, length + burn))
        s = np.zeros_like(e)
        for t in range(1, e.shape[1]):
            s[:, t] = phi * s[:, t - 1] + e[:, t]
        _threshold_cache[key] = float(np.quantile(_cusum(s[:, burn:], days, phi), 1 - alpha))
    return _threshold_cache[key]


def tdnet_flags(codes: set[str], as_of: pd.Timestamp, lookback_days: int) -> dict[str, dict[str, list[dict]]]:
    """銘柄 → {"開示:キーワード": [該当した開示（日付・時刻・タイトル・PDF の URL）]}。"""
    path = STATE / "tdnet_hits.csv"
    if not path.exists():
        return {}
    h = pd.read_csv(path, dtype=str).fillna("")
    h = h[(pd.to_datetime(h["date"]) >= as_of - pd.Timedelta(days=lookback_days)) & h["code"].isin(codes)]
    out: dict[str, dict[str, list[dict]]] = {}
    for _, r in h.sort_values(["date", "time"], ascending=False).iterrows():
        item = {"date": r["date"], "time": r["time"], "title": r["title"], "url": r.get("url", "")}
        for k in str(r["keywords"]).split("|"):
            out.setdefault(r["code"], {}).setdefault(f"開示:{k}", []).append(item)
    return out


def dividend_months(ratio: pd.Series, lookback: int) -> list[int]:
    r = ratio.dropna().tail(lookback)
    step = r.pct_change().abs() > 1e-5
    return sorted({d.month for d in r.index[step.values]})


def _ex_date(year: int, month: int) -> pd.Timestamp:
    last = pd.Timestamp(year=year, month=month, day=1) + pd.offsets.MonthEnd(0)
    while last.weekday() >= 5:
        last -= pd.Timedelta(days=1)
    return last - pd.offsets.BDay(1)


def next_exdiv(months: list[int], as_of: pd.Timestamp, within_days: float) -> pd.Timestamp | None:
    for y in (as_of.year, as_of.year + 1):
        for m in months:
            d = _ex_date(y, m)
            if as_of < d <= as_of + pd.Timedelta(days=within_days):
                return d
    return None
