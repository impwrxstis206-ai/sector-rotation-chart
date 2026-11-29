"""③ 統計スクリーニング。価格はすべて対数で扱う。

スプレッド s = log(y) − β·log(x) − α（β, α は形成期間の OLS）
- Engle-Granger 共和分検定（statsmodels.coint）。y/x の向きで p 値が変わるため両方向を試し、小さい方を採る
- 半減期：Δs_t = λ·s_{t−1} + c を回帰し、HL = −ln2 / λ
- Hurst 指数：ラグ τ の差分の標準偏差 ∝ τ^H の傾き
- ローリング合格率：形成期間の窓を rolling_step ずつ過去にずらした rolling_count 窓のうち、p ≤ adf_pvalue_max の割合
- ヘッジ比率の安定性：各窓の β の変動係数（標準偏差 ÷ |平均|）
"""
from __future__ import annotations

import warnings
from itertools import combinations

import numpy as np
import pandas as pd
from statsmodels.tsa.stattools import coint

warnings.filterwarnings("ignore")


def ols(y: np.ndarray, x: np.ndarray) -> tuple[float, float]:
    b, a = np.polyfit(x, y, 1)
    return float(b), float(a)


def eg_pvalue(y: np.ndarray, x: np.ndarray, maxlag: int) -> float:
    return float(coint(y, x, trend="c", maxlag=maxlag, autolag=None)[1])


def half_life(s: np.ndarray) -> float:
    lam, _ = np.polyfit(s[:-1], np.diff(s), 1)
    return float(-np.log(2) / lam) if lam < 0 else np.inf


def hurst(s: np.ndarray, max_lag: int = 20) -> float:
    lags = np.arange(2, max_lag)
    tau = [np.std(s[lag:] - s[:-lag]) for lag in lags]
    return float(np.polyfit(np.log(lags), np.log(tau), 1)[0])


def candidate_pairs(logp: pd.DataFrame, groups: dict[str, list[str]], window: int, min_corr: float):
    """グループ内の組み合わせのうち、日次リターン相関が min_corr 以上のもの。"""
    ret = logp.tail(window + 1).diff().iloc[1:]
    for g, codes in groups.items():
        codes = [c for c in codes if c in logp.columns]
        if len(codes) < 2:
            continue
        corr = ret[codes].corr()
        for a, b in combinations(codes, 2):
            if corr.at[a, b] >= min_corr:
                yield g, a, b, float(corr.at[a, b])


def analyze(logp: pd.DataFrame, a: str, b: str, st: dict) -> dict | None:
    """1ペアの統計量。足切りに落ちたら None。"""
    W, step, n = st["formation_days"], st["rolling_step"], st["rolling_count"]
    pa, pb = logp[a].values, logp[b].values
    cur_a, cur_b = pa[-W:], pb[-W:]
    if np.isnan(cur_a).any() or np.isnan(cur_b).any():
        return None

    # 両方向で検定し、p 値の小さい方を y / x にする
    p_ab = eg_pvalue(cur_a, cur_b, st["adf_maxlag"])
    p_ba = eg_pvalue(cur_b, cur_a, st["adf_maxlag"])
    if min(p_ab, p_ba) > st["prefilter_pvalue_max"]:
        return None
    y, x = (a, b) if p_ab <= p_ba else (b, a)
    py, px = logp[y].values, logp[x].values
    p_now = min(p_ab, p_ba)

    beta, alpha = ols(py[-W:], px[-W:])
    s = py[-W:] - beta * px[-W:] - alpha
    hl = half_life(s)
    h = hurst(s)

    # ローリング（現在の窓を含めて過去へ n 窓）
    passed, betas, pvals = 0, [], []
    for k in range(n):
        end = len(py) - k * step
        if end - W < 0:
            break
        wy, wx = py[end - W:end], px[end - W:end]
        if np.isnan(wy).any() or np.isnan(wx).any():
            break
        pv = p_now if k == 0 else eg_pvalue(wy, wx, st["adf_maxlag"])
        pvals.append(pv)
        betas.append(ols(wy, wx)[0])
        passed += pv <= st["adf_pvalue_max"]
    windows = len(pvals)
    if windows < max(3, n // 2):
        return None

    sd = float(np.std(s))
    return {
        "y": y, "x": x,
        "pvalue": p_now,
        "beta": beta,
        "beta_cv": float(np.std(betas) / abs(np.mean(betas))) if np.mean(betas) else np.inf,
        "half_life": hl,
        "hurst": h,
        "pass_rate": passed / windows,
        "windows": windows,
        "spread_sd": sd,
        "z": float((s[-1] - s.mean()) / sd) if sd > 0 else 0.0,
    }


def passes(r: dict, st: dict) -> list[str]:
    """不合格の理由（空なら合格）。"""
    why = []
    if r["pvalue"] > st["adf_pvalue_max"]:
        why.append("p値")
    if not (st["half_life_min"] <= r["half_life"] <= st["half_life_max"]):
        why.append("半減期")
    if r["hurst"] >= st["hurst_max"]:
        why.append("Hurst")
    if r["pass_rate"] < st["rolling_pass_rate_min"]:
        why.append("合格率")
    if r["half_life"] * st["holding_multiplier"] > st["margin_deadline_days"] - st["deadline_buffer_days"]:
        why.append("返済期限")
    return why
