"""順張り型ペア：同じ業種の2銘柄で、差が開き続けている方向に乗る（強い方を買い、弱い方を売る）。

  python scripts/pairs/momentum.py               # 毎日のランキング → pairs/momentum.json、詳細 → pairs/detail/m-<ID>.json
  python scripts/pairs/momentum.py --walkforward # 仕組み全体の過去検証 → pairs/walkforward_momentum.json（手元で実行。数十分）

差 s = log(y) − β·log(x)。β は日次リターンの回帰（cov ÷ var）。値段の水準で回帰するとトレンドを打ち消してしまうため。
- 勢いZ   = (s_t − s_{t−L}) ÷ (日々の差の変化の標準偏差 × √L)。L 日でふだんの何倍動いたか
- 持続しやすさ（分散比）= 10日の変化の分散 ÷ (10 × 1日の変化の分散)。1 を超えると同じ向きに続きやすい
- 方向の確認：confirm_days でも同じ向き、差が短期移動平均の外側、短期移動平均が長期移動平均の外側
- 「一緒に動く関係」（共和分）があるペアは差が戻りやすいので外す
- 手仕舞い：保有中の最良の水準から trail_sigma × 振れ幅 × √trail_days 戻る（追いかける損切り）・期限・イベント
"""
from __future__ import annotations

import json
import shutil
import sys
import time
from multiprocessing import Pool

import numpy as np
import pandas as pd

import selection
from common import OUT, load_config, log, setup_logging
from events import dividend_months, next_exdiv, tdnet_flags
from groups import candidates
from prices import load_prices
from stats import eg_pvalue
from universe import listed, liquidity, short_info

G: dict = {}


# ---- ペア単位の計算 ----
def pair_stats(ly: np.ndarray, lx: np.ndarray, mc: dict, check_coint: bool = True) -> dict | None:
    """末尾（＝判定する日）までの対数株価から、β・振れ幅・持続しやすさ・共和分を求める。"""
    n = mc["beta_days"]
    if len(ly) < n + 1 or np.isnan(ly[-n - 1:]).any() or np.isnan(lx[-n - 1:]).any():
        return None
    ry, rx = np.diff(ly[-n - 1:]), np.diff(lx[-n - 1:])
    vx = np.var(rx)
    if vx == 0:
        return None
    beta = float(np.cov(ry, rx)[0, 1] / vx)
    s = ly[-n - 1:] - beta * lx[-n - 1:]
    ds = np.diff(s)
    sig = float(np.std(ds))
    k = mc["vr_days"]
    dk = s[k:] - s[:-k]
    vr = float(np.var(dk) / (k * np.var(ds))) if np.var(ds) > 0 else 0.0
    out = {"beta": beta, "sigma": sig, "vr": vr, "coint_p": None}
    if check_coint and vr >= mc["min_variance_ratio"]:
        a, b = ly[-n:], lx[-n:]
        out["coint_p"] = float(min(eg_pvalue(a, b, 1), eg_pvalue(b, a, 1)))
    return out


def signal_now(s: np.ndarray, sig: float, mc: dict) -> dict | None:
    """差の系列 s（末尾が判定する日）から勢いZ・方向・移動平均の条件を求める。"""
    L, sk, cd = mc["lookback"], mc["skip_days"], mc["confirm_days"]
    if len(s) < max(L + sk, cd, mc["ma_long"]) + 1 or sig <= 0:
        return None
    end = len(s) - 1 - sk
    m = (s[end] - s[end - L]) / (sig * np.sqrt(L))
    d = 1 if m > 0 else -1
    ma_s, ma_l = s[-mc["ma_short"]:].mean(), s[-mc["ma_long"]:].mean()
    confirm = np.sign(s[-1] - s[-1 - cd]) == d
    trend = (s[-1] - ma_s) * d > 0 and (ma_s - ma_l) * d > 0
    return {"m": float(m), "dir": d, "confirm": bool(confirm), "trend": bool(trend),
            "ma_short": float(ma_s), "ma_long": float(ma_l)}


def trail_dist(sig: float, mc: dict) -> float:
    return mc["trail_sigma"] * sig * np.sqrt(mc["trail_days"])


def backtest_pair(ly: np.ndarray, lx: np.ndarray, mc: dict, cfg: dict, short_cost: dict, days: int) -> dict:
    """そのペアだけを順張りのルールで売買した場合の試算（各日の判定はその日までのデータだけ。β等は20日ごとに推定し直す）。"""
    c = cfg["costs"]
    day = c["calendar_per_trading"] / 365
    trade_rate = c["commission_rate"] + c["slippage_rate"]
    buy = c["buy_interest"] if cfg["long"]["mode"] == "margin" else 0.0
    N = len(ly)
    start = max(N - days, mc["beta_days"] + max(mc["lookback"], mc["confirm_days"]) + 2)
    pos, beta, sig = 0, None, None
    pnl = np.zeros(max(N - start, 0))
    trades, cur = [], None
    for k, t in enumerate(range(start, N)):
        if pos == 0 and (beta is None or (t - start) % 20 == 0):
            st = pair_stats(ly[: t + 1], lx[: t + 1], mc, check_coint=False)
            if st is None:
                continue
            beta, sig = st["beta"], st["sigma"]
        if pos != 0:
            r = pos * ((ly[t] - ly[t - 1]) - cur["beta"] * (lx[t] - lx[t - 1]))
            short_leg = short_cost["x"] * abs(cur["beta"]) if pos > 0 else short_cost["y"]
            long_leg = (1.0 if pos > 0 else abs(cur["beta"])) * buy
            r -= (short_leg + long_leg) * day
            pnl[k] += r
            cur["ret"] += r
            cur["held"] += 1
            sv = ly[t] - cur["beta"] * lx[t]
            cur["best"] = max(cur["best"], sv) if pos > 0 else min(cur["best"], sv)
            reason = None
            if (cur["best"] - sv) * pos >= cur["trail"]:
                reason = "追いかける損切り"
            elif cur["held"] >= mc["time_stop_days"]:
                reason = "期限"
            elif t == N - 1:
                reason = "期末（保有中）"
            if reason:
                cost = trade_rate * (1 + abs(cur["beta"]))
                pnl[k] -= cost
                cur["ret"] -= cost
                trades.append({"in": cur["in"], "out": t, "dir": "スプレッド買い" if pos > 0 else "スプレッド売り",
                               "ret_pct": round(cur["ret"] * 100, 2), "days": cur["held"], "reason": reason})
                pos, cur = 0, None
            continue
        s = ly[: t + 1] - beta * lx[: t + 1]
        sg = signal_now(s[~np.isnan(s)], sig, mc)
        if sg and abs(sg["m"]) >= mc["min_momentum_z"] and sg["confirm"] and sg["trend"] and t < N - 1:
            pos = sg["dir"]
            cost = trade_rate * (1 + abs(beta))
            pnl[k] -= cost
            cur = {"beta": beta, "trail": trail_dist(sig, mc), "best": s[-1], "in": t, "held": 0, "ret": -cost}
    eq = np.cumsum(pnl)
    peak = np.maximum.accumulate(np.concatenate([[0.0], eq]))[1:] if len(eq) else eq
    rets = [x["ret_pct"] for x in trades]
    ex: dict[str, int] = {}
    for x in trades:
        ex[x["reason"]] = ex.get(x["reason"], 0) + 1
    return {"start_idx": start, "equity_pct": np.round(eq * 100, 3).tolist(), "trades": trades,
            "stats": {"trades": len(trades), "win_rate": round(sum(r > 0 for r in rets) / len(rets), 3) if rets else None,
                      "total_pct": round(float(eq[-1] * 100), 2) if len(eq) else 0.0,
                      "max_dd_pct": round(float((eq - peak).min() * 100), 2) if len(eq) else 0.0,
                      "avg_days": round(float(np.mean([x["days"] for x in trades])), 1) if trades else None,
                      "exits": ex}}


def _ymd(ts) -> str:
    return pd.Timestamp(ts).strftime("%Y-%m-%d")


def short_annual(s: pd.Series, cfg: dict) -> float:
    c = cfg["costs"]
    return (c["lending_fee_seido"] if s["taishaku"] else c["lending_fee_ippan"]) + float(s["gyakuhibu_annual"]) * c["gyakuhibu_weight"]


# ---- 毎日のランキング ----
def run_daily(cfg: dict) -> int:
    mc, uni_cfg, ev = cfg["momentum"], cfg["universe"], cfg["events"]
    t0 = time.time()
    meta = listed(uni_cfg["markets"])
    adj, turnover, ratio = load_prices(meta["code"].tolist(), uni_cfg["history_days"], cfg["data_source"])
    jumps = adj.attrs.get("jumps", {})
    liq = liquidity(turnover, uni_cfg["turnover_days"])
    meta = meta.set_index("code")
    meta["turnover_mil"] = liq.reindex(meta.index)
    need = mc["beta_days"] + max(mc["lookback"], mc["confirm_days"]) + 2
    meta = meta[(meta["turnover_mil"] >= uni_cfg["min_turnover_mil"])
                & (adj.notna().sum().reindex(meta.index).fillna(0) >= need) & ~meta.index.isin(list(jumps))]
    info = short_info(meta.index.to_series(), cfg)
    logp = np.log(adj[meta.index])
    as_of = adj.index[-1]
    news = tdnet_flags(set(meta.index), as_of, ev["tdnet_lookback_days"])
    div_months = {c_: dividend_months(ratio[c_], ev["exdiv_lookback_days"]) for c_ in meta.index if c_ in ratio}
    scfg = json.loads(json.dumps(cfg))
    scfg["groups"]["clustering"]["enabled"] = False
    cands = candidates(logp, meta, scfg)

    reasons: dict[str, int] = {}
    bump = lambda k: reasons.__setitem__(k, reasons.get(k, 0) + 1)
    rows, keep = [], {}
    exdiv_ev: dict[str, dict] = {}
    for group, _, a, b, corr in cands:
        ly, lx = logp[a].values, logp[b].values
        st = pair_stats(ly, lx, mc)
        if st is None:
            bump("履歴不足"); continue
        if st["vr"] < mc["min_variance_ratio"]:
            bump("持続しにくい"); continue
        if st["coint_p"] is not None and st["coint_p"] <= mc["exclude_cointegrated_p"]:
            bump("戻りやすい（共和分あり）"); continue
        s = ly - st["beta"] * lx
        sg = signal_now(s[~np.isnan(s)], st["sigma"], mc)
        if sg is None or abs(sg["m"]) < mc["min_momentum_z"]:
            bump("勢い不足"); continue
        if not (sg["confirm"] and sg["trend"]):
            bump("方向が揃わない"); continue
        long_code, short_code = (a, b) if sg["dir"] > 0 else (b, a)
        sh, lg = info.loc[short_code], info.loc[long_code]
        if not (sh["taishaku"] or sh["general"]):
            bump("ショート不可"); continue
        if any(f in cfg["short"]["exclude_flags"] for f in sh["flags"]):
            bump("ショート側規制"); continue
        hold = mc["hold_days_for_cost"]
        cal = hold * cfg["costs"]["calendar_per_trading"] / 365
        cost = short_annual(sh, cfg) * cal + (cfg["costs"]["buy_interest"] * cal if cfg["long"]["mode"] == "margin" else 0) \
            + (cfg["costs"]["commission_rate"] + cfg["costs"]["slippage_rate"]) * 4
        td = trail_dist(st["sigma"], mc)

        def leg_flags(code: str, base: list[str]) -> list[str]:
            out = list(base) + list(news.get(code, {}))
            d = next_exdiv(div_months.get(code, []), as_of, hold * cfg["costs"]["calendar_per_trading"])
            if d is not None:
                tag = f"権利落ち{d.month}/{d.day}頃"
                out.append(tag)
                exdiv_ev.setdefault(code, {})[tag] = {"months": div_months.get(code, []), "est_date": _ymd(d),
                                                      "hold_until": _ymd(as_of + pd.Timedelta(days=hold * cfg["costs"]["calendar_per_trading"]))}
            return out

        pid = f"m-{a}-{b}"
        rows.append({
            "id": pid, "group": group, "sector17": meta.at[a, "sector17"], "s17_codes": [int(meta.at[a, "s17_code"])],
            "y": a, "x": b, "long": long_code, "short": short_code,
            "score": round(abs(sg["m"]), 2),
            "momentum_z": round(sg["m"], 2),
            "move_pct": round((s[-1] - s[-1 - mc["lookback"]]) * 100 * sg["dir"], 2),
            "move_long_pct": round((s[-1] - s[-1 - mc["confirm_days"]]) * 100 * sg["dir"], 2),
            "vr": round(st["vr"], 2), "coint_p": None if st["coint_p"] is None else round(st["coint_p"], 3),
            "beta": round(st["beta"], 3), "sigma_pct": round(st["sigma"] * 100, 3),
            "trail_pct": round(td * 100, 2), "cost_pct": round(cost * 100, 3), "corr": round(corr, 3),
            "short_margin": "制度" if sh["taishaku"] else "一般", "short_risk": float(sh["risk_score"]),
            "short_flags": leg_flags(short_code, sh["flags"]), "long_flags": leg_flags(long_code, lg["flags"]),
            "events": [], "bt": None,
            "plan": {"trail_pct": round(td * 100, 2), "time_stop_days": mc["time_stop_days"],
                     "time_stop_date": _ymd(as_of + pd.offsets.BDay(mc["time_stop_days"]))},
        })
        keep[pid] = (st, s, sg)
    rows.sort(key=lambda r: -r["score"])
    rows = rows[: mc["max_pairs"]]

    det = OUT / "detail"
    det.mkdir(parents=True, exist_ok=True)
    for f in det.glob("m-*.json"):
        f.unlink()
    idx = logp.index
    for r in rows[: mc["detail_top_n"]]:
        st, s, sg = keep[r["id"]]
        n = 250
        ss = pd.Series(s, index=idx).dropna()
        base = ss.iloc[-n]
        sv = ((ss - base) * 100).iloc[-n:]
        ma_s = ((ss.rolling(mc["ma_short"]).mean() - base) * 100).iloc[-n:]
        ma_l = ((ss.rolling(mc["ma_long"]).mean() - base) * 100).iloc[-n:]
        bt = backtest_pair(logp[r["y"]].values, logp[r["x"]].values, mc, cfg,
                           {"y": short_annual(info.loc[r["y"]], cfg), "x": short_annual(info.loc[r["x"]], cfg)}, mc["backtest_days"])
        dates = idx
        d = {"id": r["id"], "y": r["y"], "x": r["x"], "beta": st["beta"], "kind": "momentum",
             "spread": {"dates": [_ymd(x) for x in sv.index], "values": np.round(sv.values, 3).tolist(),
                        "ma_short": [None if np.isnan(x) else round(x, 3) for x in ma_s.values],
                        "ma_long": [None if np.isnan(x) else round(x, 3) for x in ma_l.values],
                        "stop_level": round(float(sv.iloc[-1]) - sg["dir"] * r["trail_pct"], 3)},
             "backtest": {"dates": [_ymd(x) for x in dates[bt["start_idx"]:]], "equity_pct": bt["equity_pct"],
                          "trades": [{**x, "in": _ymd(dates[x["in"]]), "out": _ymd(dates[x["out"]])} for x in bt["trades"]],
                          "stats": bt["stats"], "rule": {k: mc[k] for k in ("lookback", "min_momentum_z", "trail_sigma", "trail_days", "time_stop_days")}}}
        (det / f"{r['id']}.json").write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        r["bt"] = {k: bt["stats"][k] for k in ("total_pct", "trades", "win_rate")}

    used = {c_ for r in rows for c_ in (r["long"], r["short"])}
    close = adj.iloc[-1] / ratio.iloc[-1]
    stocks = {c_: {"name": meta.at[c_, "name"], "sector33": meta.at[c_, "sector33"], "turnover_mil": float(meta.at[c_, "turnover_mil"]),
                   "close": round(float(close[c_]), 2)} for c_ in sorted(used)}
    evidence = {}
    for c_ in sorted(used):
        e = {**info.at[c_, "evidence"], **news.get(c_, {}), **exdiv_ev.get(c_, {})}
        if e:
            evidence[c_] = e
    selection.apply(rows, "momentum", as_of, cfg, evidence)
    selection.record(rows, "momentum", as_of)
    out = {"generated_at": pd.Timestamp.now(tz="Asia/Tokyo").isoformat(timespec="seconds"), "price_date": _ymd(as_of),
           "kind": "momentum", "config": {k: cfg[k] for k in ("universe", "short", "long", "costs", "risk", "events", "momentum", "selection")},
           "params": {"long_mode": cfg["long"]["mode"]},
           "summary": {"universe": len(meta), "tested": len(cands), "passed": len(rows),
                       "excluded": sum(1 for r in rows if r.get("exclusions")),
                       "rejected": dict(sorted(reasons.items(), key=lambda kv: -kv[1])), "seconds": round(time.time() - t0)},
           "pairs": rows, "stocks": stocks, "evidence": evidence}
    (OUT / "momentum.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log.info("順張り：候補 %d 組 → 合格 %d 組（%d 秒） 不合格の内訳: %s", len(cands), len(rows), out["summary"]["seconds"], reasons)
    return 0


# ---- 仕組み全体の過去検証 ----
def _init(logp: pd.DataFrame, mc: dict) -> None:
    G["logp"], G["mc"] = logp, mc


def _screen(args):
    t, a, b = args
    L = G["logp"]
    st = pair_stats(L[a].values[: t + 1], L[b].values[: t + 1], G["mc"])
    if st is None or st["vr"] < G["mc"]["min_variance_ratio"]:
        return None
    if st["coint_p"] is not None and st["coint_p"] <= G["mc"]["exclude_cointegrated_p"]:
        return None
    return {"y": a, "x": b, "beta": st["beta"], "sigma": st["sigma"]}


def run_walkforward(cfg: dict) -> int:
    import copy
    import pickle

    from walkforward import G_JUMPS, merge, stats

    wf, mc, uni_cfg = cfg["walkforward"], cfg["momentum"], cfg["universe"]
    t0 = time.time()
    meta = listed(uni_cfg["markets"]).set_index("code")
    adj, turnover, _ = load_prices(meta.index.tolist(), wf["history_days"], cfg["data_source"])
    G_JUMPS.update(adj.attrs.get("jumps", {}))
    adj = adj.ffill(limit=5)
    logp = np.log(adj)
    bench, _, _ = load_prices(["1306"], wf["history_days"], cfg["data_source"])
    bench = bench["1306"].reindex(adj.index).ffill()
    info = short_info(pd.Series(meta.index), cfg)
    shortable = set(info.index[info["taishaku"] | info["general"]])

    # 収束型の検証と同じ期間で比べる
    from walkforward import need_days
    profiles = {name: merge(cfg, ov) for name, ov in wf.get("screens", {"base": {}}).items()}
    first = max(need_days(p) for p in profiles.values()) + 5
    rebal = list(range(first, len(adj.index) - 1, wf["rebalance_every"]))
    scfg = copy.deepcopy(cfg)
    scfg["groups"]["clustering"]["enabled"] = False
    cache = OUT / ".wf_cache" / "momentum"
    cache.mkdir(parents=True, exist_ok=True)
    screens = {}
    need = mc["beta_days"] + max(mc["lookback"], mc["confirm_days"]) + 2
    with Pool(initializer=_init, initargs=(logp, mc)) as pool:
        for t in rebal:
            f = cache / f"{adj.index[t]:%Y%m%d}.pkl"
            if f.exists() and "--rescreen" not in sys.argv:
                screens[t] = pickle.loads(f.read_bytes())
                continue
            liq = turnover.iloc[max(0, t - uni_cfg["turnover_days"] + 1): t + 1].mean() / 1e6
            enough = logp.iloc[: t + 1].notna().sum()
            lo, hi = logp.index[max(0, t - need)], logp.index[t]
            bad = {c_ for c_, ds in G_JUMPS.items() if any(lo <= d <= hi for d in ds)}
            ok = [c_ for c_ in meta.index if c_ in logp.columns and c_ not in bad
                  and liq.get(c_, 0) >= uni_cfg["min_turnover_mil"] and enough.get(c_, 0) >= need]
            cands = candidates(logp[ok].iloc[: t + 1], meta.loc[ok], scfg)
            res = pool.map(_screen, [(t, a, b) for _, _, a, b, _ in cands], chunksize=50)
            screens[t] = {"universe": len(ok), "tested": len(cands), "passed": [r for r in res if r]}
            f.write_bytes(pickle.dumps(screens[t]))
            log.info("[momentum] %s: ユニバース %d・候補 %d・持続しやすい %d", f"{adj.index[t]:%Y-%m-%d}", len(ok), len(cands),
                     len(screens[t]["passed"]))

    hold = wf.get("holdout_from")
    dev_end = f"{pd.Timestamp(hold) - pd.Timedelta(days=1):%Y-%m-%d}" if hold else None
    variants = []
    from earnings import history as earnings_history
    earn = earnings_history() if any(v.get("filters", {}).get("earnings") for v in mc.get("walkforward_variants", [])) else {}
    for v in mc.get("walkforward_variants", [{"name": "今の設定", "overrides": {}}]):
        vcfg = merge(cfg, {"momentum": v["overrides"]}) if v["overrides"] else cfg
        res = simulate(vcfg, logp, adj, screens, rebal, shortable, v.get("filters"), earn)
        s = stats(res, bench, wf["initial_capital"])
        seg = {"開発用": stats(res, bench, wf["initial_capital"], None, dev_end),
               "確認用": stats(res, bench, wf["initial_capital"], hold, None)} if hold else {}
        for label, x in [("全期間", s), *seg.items()]:
            log.info("%-16s %-4s 通算 %+7.2f%%  年率 %+6.2f%%  最大DD %6.2f%%  売買 %4d  勝率 %s  平均 %s%%（95%%: %s）",
                     v["name"], label, x["total_pct"], x["cagr_pct"], x["max_dd_pct"], x["trades"], x.get("win_rate"),
                     x.get("avg_trade_pct"), x.get("avg_trade_ci95"))
        eq = res["equity"].iloc[::5]
        variants.append({"name": v["name"], "overrides": v["overrides"], "filters": v.get("filters", {}), "stats": s, "segments": seg,
                         "equity": {"dates": [f"{d:%Y-%m-%d}" for d in eq.index], "values": [round(x) for x in eq.values]},
                         "trades": res["trades"]})
    bench_eq = bench.iloc[rebal[0]:] / bench.iloc[rebal[0]] * wf["initial_capital"]
    bw = bench_eq.iloc[::5]
    out = {"generated_at": pd.Timestamp.now(tz="Asia/Tokyo").isoformat(timespec="seconds"), "kind": "momentum",
           "period": [f"{adj.index[rebal[0]]:%Y-%m-%d}", f"{adj.index[-1]:%Y-%m-%d}"], "holdout_from": hold,
           "settings": {k: wf[k] for k in ("rebalance_every", "initial_capital", "max_positions", "one_pair_per_stock")},
           "benchmark": {"name": "TOPIX連動ETF(1306) を買って持ち続けた場合",
                         "total_pct": round((bench_eq.iloc[-1] / wf["initial_capital"] - 1) * 100, 2),
                         "max_dd_pct": round(((bench_eq / bench_eq.cummax()) - 1).min() * 100, 2),
                         "equity": {"dates": [f"{d:%Y-%m-%d}" for d in bw.index], "values": [round(x) for x in bw.values]}},
           "variants": variants, "seconds": round(time.time() - t0)}
    (OUT / "walkforward_momentum.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log.info("TOPIX 保有: 通算 %+.2f%%／ %d 秒", out["benchmark"]["total_pct"], out["seconds"])
    return 0


def simulate(cfg: dict, logp: pd.DataFrame, price: pd.DataFrame, screens: dict, rebal: list[int], shortable: set,
             filters: dict | None = None, earn: dict | None = None) -> dict:
    """毎日の終値で、直近の検定を通ったペアのうち勢いの条件を満たすものを勢いの強い順に建て、追いかける損切り・期限で手仕舞う。
    filters の earnings が true なら、selection.earnings_days_momentum 営業日以内に決算が来るペアは建てない。"""
    from earnings import next_after
    filters, earn = filters or {}, earn or {}
    mc, c, wf = cfg["momentum"], cfg["costs"], cfg["walkforward"]
    day = c["calendar_per_trading"] / 365
    trade_rate = c["commission_rate"] + c["slippage_rate"]
    fee = c["lending_fee_seido"]
    buy = c["buy_interest"] if cfg["long"]["mode"] == "margin" else 0.0
    K = wf["max_positions"]
    dates, P, L = logp.index, price.values, logp.values
    col = {c_: i for i, c_ in enumerate(logp.columns)}
    realized, positions, trades, equity, current = 0.0, [], [], [], []
    rebal_set, start = set(rebal), rebal[0]
    need = max(mc["lookback"] + mc["skip_days"], mc["confirm_days"], mc["ma_long"]) + 1
    for t in range(start, len(dates)):
        if t in rebal_set:
            current = screens[t]["passed"]
        for p in positions:
            iy, ix = col[p["y"]], col[p["x"]]
            pnl = p["dir"] * (p["sh_y"] * (P[t, iy] - P[t - 1, iy]) - p["sh_x"] * (P[t, ix] - P[t - 1, ix]))
            vy, vx = p["sh_y"] * P[t, iy], p["sh_x"] * P[t, ix]
            short_v, long_v = (vx, vy) if p["dir"] > 0 else (vy, vx)
            p["pnl"] += pnl - (fee * short_v + buy * long_v) * day
            p["held"] += 1
            sv = L[t, iy] - p["beta"] * L[t, ix]
            p["best"] = max(p["best"], sv) if p["dir"] > 0 else min(p["best"], sv)
        keep = []
        for p in positions:
            iy, ix = col[p["y"]], col[p["x"]]
            sv = L[t, iy] - p["beta"] * L[t, ix]
            reason = "追いかける損切り" if (p["best"] - sv) * p["dir"] >= p["trail"] else \
                "期限" if p["held"] >= mc["time_stop_days"] else "期末（保有中）" if t == len(dates) - 1 else None
            if reason:
                p["pnl"] -= trade_rate * (p["sh_y"] * P[t, iy] + p["sh_x"] * P[t, ix])
                realized += p["pnl"]
                trades.append({"pair": f"{p['y']}-{p['x']}", "in": f"{dates[p['in']]:%Y-%m-%d}", "out": f"{dates[t]:%Y-%m-%d}",
                               "days": p["held"], "pnl": round(p["pnl"]), "ret_pct": round(p["pnl"] / p["alloc"] * 100, 2),
                               "reason": reason, "group": ""})
            else:
                keep.append(p)
        positions = keep
        eq = wf["initial_capital"] + realized + sum(p["pnl"] for p in positions)
        if len(positions) < K and t < len(dates) - 1:
            held_pairs = {(p["y"], p["x"]) for p in positions}
            held_codes = {c_ for p in positions for c_ in (p["y"], p["x"])}
            opps = []
            for s in current:
                iy, ix = col[s["y"]], col[s["x"]]
                if (s["y"], s["x"]) in held_pairs or (wf["one_pair_per_stock"] and (s["y"] in held_codes or s["x"] in held_codes)):
                    continue
                seg = L[t - need + 1: t + 1, iy] - s["beta"] * L[t - need + 1: t + 1, ix]
                if np.isnan(seg).any():
                    continue
                sg = signal_now(seg, s["sigma"], mc)
                if not sg or abs(sg["m"]) < mc["min_momentum_z"] or not (sg["confirm"] and sg["trend"]):
                    continue
                short_code = s["x"] if sg["dir"] > 0 else s["y"]
                if short_code not in shortable:
                    continue
                if filters.get("earnings"):
                    until = dates[t] + pd.offsets.BDay(cfg["selection"]["earnings_days_momentum"])
                    if any((d := next_after(earn.get(code, []), dates[t])) is not None and d <= until for code in (s["y"], s["x"])):
                        continue
                opps.append((abs(sg["m"]), sg["dir"], s, seg[-1]))
            opps.sort(key=lambda o: -o[0])
            for _, d, s, sv in opps:
                if len(positions) >= K:
                    break
                if wf["one_pair_per_stock"] and (s["y"] in held_codes or s["x"] in held_codes):
                    continue
                iy, ix = col[s["y"]], col[s["x"]]
                alloc = eq / K
                b = abs(s["beta"])
                ny, nx = alloc / (1 + b), alloc * b / (1 + b)
                positions.append({"y": s["y"], "x": s["x"], "dir": d, "beta": s["beta"], "trail": trail_dist(s["sigma"], mc),
                                  "best": sv, "alloc": alloc, "sh_y": ny / P[t, iy], "sh_x": nx / P[t, ix],
                                  "pnl": -trade_rate * alloc, "held": 0, "in": t})
                held_codes |= {s["y"], s["x"]}
        equity.append(wf["initial_capital"] + realized + sum(p["pnl"] for p in positions))
        if t == len(dates) - 1:
            break
    return {"equity": pd.Series(equity, index=dates[start: start + len(equity)]), "trades": trades}


def main() -> int:
    setup_logging()
    cfg = load_config()
    return run_walkforward(cfg) if "--walkforward" in sys.argv else run_daily(cfg)


if __name__ == "__main__":
    sys.exit(main())
