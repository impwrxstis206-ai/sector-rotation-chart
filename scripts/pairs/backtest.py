"""コスト込みのウォークフォワード型バックテスト（詳細画面用。上位ペアだけで実行する）。

- 各時点 t では、直前 W 日だけでβ・α・スプレッドの標準偏差を推定する（未来のデータを使わない）。
  推定は refit_every 日ごとにやり直す。
- 建玉：Z ≥ z_entry でスプレッドを売り（y 売り・x 買い）、Z ≤ −z_entry で買い。
  Z が z_exit を越えて戻る・|Z| ≥ z_stop・保有が上限日数に達する、のいずれかで手仕舞い。
- 損益は「y 銘柄の建玉金額に対する %」。x 側はβ倍の金額を建てる前提。
- コスト：売買のたびに（手数料＋スリッページ）× 2銘柄、保有中は毎日ショート側の貸株料と逆日歩（現在値の推定）、
  信用買いならロング側の買方金利。
- 注意：上場廃止銘柄を含まない（生存者バイアス）ため、結果は楽観的になりやすい。
"""
from __future__ import annotations

import numpy as np


def run(py: np.ndarray, px: np.ndarray, hl: float, cfg: dict, short_cost: dict) -> dict:
    """short_cost = {"y": 年率コスト, "x": 年率コスト}（その銘柄をショートしたときの貸株料＋逆日歩）。"""
    bt, st, c = cfg["backtest"], cfg["stats"], cfg["costs"]
    W, N = st["formation_days"], len(py)
    start = max(W, N - bt["test_days"])
    day = c["calendar_per_trading"] / 365
    trade_cost = (c["commission_rate"] + c["slippage_rate"]) * 2
    buy = c["buy_interest"] if cfg["long"]["mode"] == "margin" else 0.0
    max_hold = max(1, int(round(hl * bt["max_hold_multiplier"])))

    beta = alpha = sd = None
    pos, held, entry_beta, entry_i = 0, 0, 0.0, 0
    pnl = np.zeros(N - start)
    trades = []
    trade_ret = 0.0

    for k, t in enumerate(range(start, N)):
        if (t - start) % bt["refit_every"] == 0:
            wy, wx = py[t - W:t], px[t - W:t]
            beta, alpha = np.polyfit(wx, wy, 1)
            sd = float(np.std(wy - beta * wx - alpha)) or 1e-9

        # 前日からの保有損益（建玉中はエントリー時のβで固定）
        if pos != 0:
            r = pos * ((py[t] - py[t - 1]) - entry_beta * (px[t] - px[t - 1]))
            short_leg = short_cost["x"] * abs(entry_beta) if pos > 0 else short_cost["y"]
            long_leg = (1.0 if pos > 0 else abs(entry_beta)) * buy
            r -= (short_leg + long_leg) * day
            pnl[k] += r
            trade_ret += r
            held += 1

        z = (py[t] - beta * px[t] - alpha) / sd
        if pos != 0:
            done = (pos < 0 and z <= bt["z_exit"]) or (pos > 0 and z >= -bt["z_exit"]) \
                or abs(z) >= bt["z_stop"] or held >= max_hold
            if done or t == N - 1:
                cost = trade_cost * (1 + abs(entry_beta))
                pnl[k] -= cost
                trade_ret -= cost
                trades.append({"in": entry_i, "out": t, "dir": "スプレッド買い" if pos > 0 else "スプレッド売り",
                               "ret_pct": round(trade_ret * 100, 2), "days": held,
                               "reason": "期末" if t == N - 1 and not done else
                               ("損切り" if abs(z) >= bt["z_stop"] else "期限" if held >= max_hold else "回帰")})
                pos = 0
        elif abs(z) >= bt["z_entry"] and t < N - 1:
            pos = -1 if z > 0 else 1
            entry_beta, entry_i, held = beta, t, 0
            cost = trade_cost * (1 + abs(beta))
            pnl[k] -= cost
            trade_ret = -cost

    eq = np.cumsum(pnl)
    peak = np.maximum.accumulate(np.concatenate([[0.0], eq]))[1:]
    rets = [tr["ret_pct"] for tr in trades]
    return {
        "start_idx": start,
        "equity_pct": np.round(eq * 100, 3).tolist(),
        "trades": trades,
        "stats": {
            "trades": len(trades),
            "win_rate": round(sum(r > 0 for r in rets) / len(rets), 3) if rets else None,
            "total_pct": round(float(eq[-1] * 100), 2) if len(eq) else 0.0,
            "max_dd_pct": round(float((eq - peak).min() * 100), 2) if len(eq) else 0.0,
            "avg_days": round(float(np.mean([tr["days"] for tr in trades])), 1) if trades else None,
        },
    }
