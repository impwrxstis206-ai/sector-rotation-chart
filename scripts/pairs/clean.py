"""Yahoo の株価データの誤りを補正する。

例：1306（TOPIX連動ETF）は 2026-03-30・31 の2日間だけ株価が約1/10になり、翌日元に戻っていた。
- 一時的な誤り：1日で ±jump を超えて動き、revert_days 以内に元の水準（±tol）へ戻るもの → その間を前の値で埋める
- 戻らない段差：株式分割の調整漏れ・TOB などの急変 → 値はそのまま残し、日付を返す（ペアの候補から外すのに使う）
"""
from __future__ import annotations

import numpy as np
import pandas as pd

JUMP, REVERT_DAYS, TOL = 0.4, 3, 0.15


def clean_series(s: pd.Series) -> tuple[pd.Series, list[pd.Timestamp]]:
    v = s.to_numpy(dtype=float, copy=True)
    steps = []
    i = 1
    while i < len(v):
        prev = v[i - 1]
        if np.isnan(prev) or np.isnan(v[i]) or prev == 0 or abs(v[i] / prev - 1) <= JUMP:
            i += 1
            continue
        back = next((k for k in range(1, REVERT_DAYS + 1)
                     if i + k < len(v) and not np.isnan(v[i + k]) and abs(v[i + k] / prev - 1) <= TOL), None)
        if back is not None:
            v[i:i + back] = prev                      # 一時的な誤り：前の値で埋める
            i += back
        else:
            steps.append(s.index[i])                  # 戻らない段差
            i += 1
    return pd.Series(v, index=s.index, name=s.name), steps


def clean_frame(df: pd.DataFrame) -> tuple[pd.DataFrame, dict[str, list[pd.Timestamp]]]:
    out, jumps = {}, {}
    for c in df.columns:
        out[c], steps = clean_series(df[c])
        if steps:
            jumps[c] = steps
    return pd.DataFrame(out, index=df.index), jumps
