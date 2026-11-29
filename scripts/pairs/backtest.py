"""コスト込みのウォークフォワード型バックテスト（詳細画面用。上位ペアだけで実行する）。

- 建玉が無いときは、直前 W 日だけで β・α・スプレッドの標準偏差を推定する（未来のデータを使わない）。
  推定は refit_every 日ごとにやり直す。
- 建玉中は、建てた時点の β・α・標準偏差で Z を計算し続ける（基準が動いて損切りが遅れるのを防ぐ）。
- 建玉：Z ≥ z_entry でスプレッドを売り（y 売り・x 買い）、Z ≤ −z_entry で買い。
- 手仕舞い（config の stoploss）：
    利確     … Z が z_exit まで戻る
    乖離拡大 … |Z| ≥ 建てた時の |Z| + z_stop_add
    時間切れ … 保有日数 ≥ 半減期 × time_multiplier（信用の返済期限 − 余裕 も上限）
    金額     … 損失 ≥ 建てた時の取れる幅 × money_multiplier
    関係崩れ … 保有中 refit_every 日ごとに直近 W 日で共和分を検定し直し、p 値 > break_pvalue
               （CUSUM は乖離そのものに反応するため保有中には使わない）
  イベント（適時開示）と逆日歩のルールは過去データが無いためバックテストでは使わない。
- 損益は「y 銘柄の建玉金額に対する %」。x 側はβ倍の金額を建てる前提。
- コスト：売買のたびに（手数料＋スリッページ）× 2銘柄、保有中は毎日ショート側の貸株料と逆日歩（現在値の推定）、
  信用買いならロング側の買方金利。
- 注意：上場廃止銘柄を含まない（生存者バイアス）ため、結果は楽観的になりやすい。
"""
from __future__ import annotations

import numpy as np

from stats import eg_pvalue


def max_hold_days(hl: float, cfg: dict) -> int:
    st = cfg["stats"]
    cap = st["margin_deadline_days"] - st["deadline_buffer_days"]
    return max(1, int(min(round(hl * cfg["stoploss"]["time_multiplier"]), cap)))


def run(py: np.ndarray, px: np.ndarray, hl: float, cfg: dict, short_cost: dict) -> dict:
    """short_cost = {"y": 年率コスト, "x": 年率コスト}（その銘柄をショートしたときの貸株料＋逆日歩）。"""
    bt, st, c, sl = cfg["backtest"], cfg["stats"], cfg["costs"], cfg["stoploss"]
    W, N = st["formation_days"], len(py)
    start = max(W, N - bt["test_days"])
    day = c["calendar_per_trading"] / 365
    trade_cost = (c["commission_rate"] + c["slippage_rate"]) * 2
    buy = c["buy_interest"] if cfg["long"]["mode"] == "margin" else 0.0
    max_hold = max_hold_days(hl, cfg)

    beta = alpha = sd = None
    pos, held = 0, 0
    e_beta = e_alpha = e_sd = e_absz = e_edge = 0.0
    entry_i = 0
    pnl = np.zeros(N - start)
    trades = []
    trade_ret = 0.0

    for k, t in enumerate(range(start, N)):
        if beta is None or (pos == 0 and (t - start) % bt["refit_every"] == 0):
            wy, wx = py[t - W:t], px[t - W:t]
            beta, alpha = np.polyfit(wx, wy, 1)
            sd = float(np.std(wy - beta * wx - alpha)) or 1e-9

        # 前日からの保有損益（建てた時のβで固定）
        if pos != 0:
            r = pos * ((py[t] - py[t - 1]) - e_beta * (px[t] - px[t - 1]))
            short_leg = short_cost["x"] * abs(e_beta) if pos > 0 else short_cost["y"]
            long_leg = (1.0 if pos > 0 else abs(e_beta)) * buy
            r -= (short_leg + long_leg) * day
            pnl[k] += r
            trade_ret += r
            held += 1

        if pos != 0:
            z = (py[t] - e_beta * px[t] - e_alpha) / e_sd
            reason = None
            if (pos < 0 and z <= sl["z_exit"]) or (pos > 0 and z >= -sl["z_exit"]):
                reason = "利確"
            elif abs(z) >= e_absz + sl["z_stop_add"] and np.sign(z) == -pos:
                reason = "乖離拡大"
            elif trade_ret <= -sl["money_multiplier"] * e_edge:
                reason = "金額"
            elif held >= max_hold:
                reason = "時間切れ"
            elif sl["break_pvalue"] and held % bt["refit_every"] == 0                     and eg_pvalue(py[t - W + 1:t + 1], px[t - W + 1:t + 1], st["adf_maxlag"]) > sl["break_pvalue"]:
                reason = "関係崩れ"
            if reason or t == N - 1:
                cost = trade_cost * (1 + abs(e_beta))
                pnl[k] -= cost
                trade_ret -= cost
                trades.append({"in": entry_i, "out": t, "dir": "スプレッド買い" if pos > 0 else "スプレッド売り",
                               "ret_pct": round(trade_ret * 100, 2), "days": held, "reason": reason or "期末（保有中）"})
                pos = 0
        else:
            z = (py[t] - beta * px[t] - alpha) / sd
            if abs(z) >= bt["z_entry"] and t < N - 1:
                pos = -1 if z > 0 else 1
                e_beta, e_alpha, e_sd, e_absz = beta, alpha, sd, abs(z)
                e_edge = max(abs(z) - sl["z_exit"], 0) * sd
                entry_i, held = t, 0
                cost = trade_cost * (1 + abs(beta))
                pnl[k] -= cost
                trade_ret = -cost

    eq = np.cumsum(pnl)
    peak = np.maximum.accumulate(np.concatenate([[0.0], eq]))[1:]
    rets = [tr["ret_pct"] for tr in trades]
    reasons: dict[str, int] = {}
    for tr in trades:
        reasons[tr["reason"]] = reasons.get(tr["reason"], 0) + 1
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
            "exits": reasons,
        },
    }
