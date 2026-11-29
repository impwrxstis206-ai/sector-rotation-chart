"""仕組み全体のウォークフォワード検証。手元の PC で実行する（GitHub Actions では動かさない。数十分かかる）。

  python scripts/pairs/walkforward.py            # スクリーニングは保存済みの結果があれば使い回す
  python scripts/pairs/walkforward.py --rescreen # スクリーニングからやり直す

手順
1. rebalance_every 営業日ごとに、その日までの株価だけでスクリーニングをやり直す（①ユニバース → ②業種内の候補 → ③統計）。
   売買代金の条件もその時点の過去20日で判定する。結果は pairs/.wf_cache に保存して使い回す。
2. 毎日の終値で、直近のスクリーニングに合格したペアのうち |Z| ≥ z_entry になったものを、スコアの高い順に建てる。
   Z・β・標準偏差はスクリーニング時点の値、建てた後はその時点の値で固定（本番の判定と同じ）。
3. 手仕舞いは config の stoploss（利確・乖離拡大・時間切れ・金額・関係の崩れ）。損益は翌日以降の値動き（配当調整済み株価）で計算。
4. 1ペアの建玉（買い＋売りの合計）＝ その時点の資産 ÷ max_positions。β の比率で2銘柄に分ける（株数の100株単位は無視）。
5. コスト：売買のたびに（手数料＋スリッページ）、保有中は売り側の貸株料（制度信用）、信用買いなら買方金利。

限界（結果は楽観的になりやすい）
- 今の銘柄一覧を使うため、上場廃止になった銘柄が含まれない（生存者バイアス）。業種区分・貸借区分も今のもの。
- 逆日歩・規制・適時開示は過去分が無いため使わない（逆日歩は 0 とみなす）。
- 終値ちょうどで約定できる前提。
"""
from __future__ import annotations

import copy
import json
import pickle
import sys
import time
from multiprocessing import Pool

import numpy as np
import pandas as pd

import backtest
from common import OUT, load_config, log, setup_logging
from earnings import history as earnings_history, next_after
from groups import candidates
from prices import load_prices
from stats import analyze, eg_pvalue, passes
from universe import listed, short_info

CACHE = OUT / ".wf_cache"
G: dict = {}
G_JUMPS: dict = {}      # 銘柄 → 戻らない株価の段差の日付（prices.load_prices が検出）


# ---- ① 〜 ③ スクリーニング（並列） ----
def _init(logp: pd.DataFrame, st: dict) -> None:
    G["logp"], G["st"] = logp, st


def _work(args):
    t, a, b = args
    sub = G["logp"][[a, b]].iloc[: t + 1]
    r = analyze(sub, a, b, G["st"])
    if r is None:
        return None
    why = passes(r, G["st"])
    if why:
        return {"fail": why}
    return {k: r[k] for k in ("y", "x", "beta", "alpha", "spread_sd", "half_life", "z", "pass_rate", "pvalue", "beta_cv")}


def need_days(cfg: dict) -> int:
    st = cfg["stats"]
    return max(cfg["universe"]["min_history_days"], st["formation_days"] + (st["rolling_count"] - 1) * st["rolling_step"])


def screen_all(logp, turnover, meta, cfg, rebal: list[int], rescreen: bool, profile: str = "base") -> dict[int, list[dict]]:
    uni_cfg, st = cfg["universe"], cfg["stats"]
    scfg = copy.deepcopy(cfg)
    scfg["groups"]["clustering"]["enabled"] = cfg["walkforward"]["use_clustering"]
    cache = CACHE / profile
    cache.mkdir(parents=True, exist_ok=True)
    out = {}
    need = need_days(cfg)
    todo = []
    for t in rebal:
        f = cache / f"{logp.index[t]:%Y%m%d}.pkl"
        if f.exists() and not rescreen:
            out[t] = pickle.loads(f.read_bytes())
        else:
            todo.append(t)
    if not todo:
        return out
    with Pool(initializer=_init, initargs=(logp, st)) as pool:
        for t in todo:
            t0 = time.time()
            liq = turnover.iloc[max(0, t - uni_cfg["turnover_days"] + 1): t + 1].mean() / 1e6
            enough = logp.iloc[: t + 1].notna().sum()
            lo, hi = logp.index[max(0, t - need)], logp.index[t]
            bad = {c for c, ds in G_JUMPS.items() if any(lo <= d <= hi for d in ds)}   # 期間内に戻らない段差
            ok = [c for c in meta.index if c in logp.columns and c not in bad
                  and liq.get(c, 0) >= uni_cfg["min_turnover_mil"] and enough.get(c, 0) >= need]
            cands = candidates(logp[ok].iloc[: t + 1], meta.loc[ok], scfg)
            res = pool.map(_work, [(t, a, b) for _, _, a, b, _ in cands], chunksize=50)
            passed = []
            for (group, kind, a, b, corr), r in zip(cands, res):
                if r and "fail" not in r:
                    passed.append({**r, "group": group, "corr": corr})
            out[t] = {"universe": len(ok), "tested": len(cands), "passed": passed}
            (cache / f"{logp.index[t]:%Y%m%d}.pkl").write_bytes(pickle.dumps(out[t]))
            log.info("[%s] %s: ユニバース %d・検定 %d・合格 %d（%.0f 秒）", profile, f"{logp.index[t]:%Y-%m-%d}", len(ok), len(cands),
                     len(passed), time.time() - t0)
    return out


# ---- 売買のシミュレーション ----
def merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in over.items():
        if isinstance(v, dict):
            out[k] = merge(out.get(k, {}), v)
        else:
            out[k] = v
    return out


def _broken(wy: np.ndarray, wx: np.ndarray, maxlag: int, threshold: float) -> bool:
    """保有中の再検定。履歴が欠けていて検定できないときは「崩れていない」扱い。"""
    if np.isnan(wy).any() or np.isnan(wx).any():
        return False
    return eg_pvalue(wy, wx, maxlag) > threshold


def simulate(cfg: dict, logp: pd.DataFrame, price: pd.DataFrame, screens: dict, rebal: list[int], shortable: set,
             filters: dict | None = None, earn: dict | None = None) -> dict:
    """filters：自動除外ルールのうち過去データで確かめられるもの。earnings（想定保有期間中に決算）・beta_cv_max（βのブレ）。"""
    filters, earn = filters or {}, earn or {}
    sl, st, c, wf = cfg["stoploss"], cfg["stats"], cfg["costs"], cfg["walkforward"]
    W = st["formation_days"]
    day = c["calendar_per_trading"] / 365
    trade_rate = c["commission_rate"] + c["slippage_rate"]
    fee = c["lending_fee_seido"]
    buy = c["buy_interest"] if cfg["long"]["mode"] == "margin" else 0.0
    K = wf["max_positions"]
    dates = logp.index
    P, L = price.values, logp.values
    col = {c_: i for i, c_ in enumerate(logp.columns)}

    realized = 0.0
    positions: list[dict] = []
    trades = []
    equity = []
    current: list[dict] = []
    start = rebal[0]
    rebal_set = set(rebal)

    for t in range(start, len(dates)):
        if t in rebal_set:
            current = screens[t]["passed"]
        # 1) 保有中の損益（前日終値 → 当日終値）とコスト
        for p in positions:
            iy, ix = col[p["y"]], col[p["x"]]
            dpy, dpx = P[t, iy] - P[t - 1, iy], P[t, ix] - P[t - 1, ix]
            pnl = p["dir"] * (p["sh_y"] * dpy - p["sh_x"] * dpx)
            vy, vx = p["sh_y"] * P[t, iy], p["sh_x"] * P[t, ix]
            short_v, long_v = (vx, vy) if p["dir"] > 0 else (vy, vx)
            pnl -= (fee * short_v + buy * long_v) * day
            p["pnl"] += pnl
            p["held"] += 1
        # 2) 手仕舞い（当日終値で判断）
        keep = []
        for p in positions:
            iy, ix = col[p["y"]], col[p["x"]]
            z = (L[t, iy] - p["beta"] * L[t, ix] - p["alpha"]) / p["sd"]
            reason = None
            if (p["dir"] < 0 and z <= sl["z_exit"]) or (p["dir"] > 0 and z >= -sl["z_exit"]):
                reason = "利確"
            elif abs(z) >= p["absz"] + sl["z_stop_add"] and np.sign(z) == -p["dir"]:
                reason = "乖離拡大"
            elif p["pnl"] <= -sl["money_multiplier"] * p["edge"] * p["ny"]:
                reason = "金額"
            elif p["held"] >= p["max_hold"]:
                reason = "時間切れ"
            elif sl["break_pvalue"] and p["held"] % cfg["backtest"]["refit_every"] == 0 \
                    and _broken(L[t - W + 1: t + 1, iy], L[t - W + 1: t + 1, ix], st["adf_maxlag"], sl["break_pvalue"]):
                reason = "関係崩れ"
            elif t == len(dates) - 1:
                reason = "期末（保有中）"
            if reason:
                gross = p["sh_y"] * P[t, iy] + p["sh_x"] * P[t, ix]
                p["pnl"] -= trade_rate * gross
                realized += p["pnl"]
                trades.append({"pair": f"{p['y']}-{p['x']}", "in": f"{dates[p['in']]:%Y-%m-%d}", "out": f"{dates[t]:%Y-%m-%d}",
                               "days": p["held"], "pnl": round(p["pnl"]), "ret_pct": round(p["pnl"] / p["alloc"] * 100, 2),
                               "reason": reason, "group": p["group"]})
            else:
                keep.append(p)
        positions = keep

        # 3) 新規（当日終値で |Z| ≥ z_entry のもの。スコア順）
        unreal = sum(p["pnl"] for p in positions)
        eq = wf["initial_capital"] + realized + unreal
        if len(positions) < K and t < len(dates) - 1:
            held_pairs = {(p["y"], p["x"]) for p in positions}
            held_codes = {c_ for p in positions for c_ in (p["y"], p["x"])}
            opps = []
            for s in current:
                iy, ix = col[s["y"]], col[s["x"]]
                if (s["y"], s["x"]) in held_pairs or np.isnan(L[t, iy]) or np.isnan(L[t, ix]):
                    continue
                if wf["one_pair_per_stock"] and (s["y"] in held_codes or s["x"] in held_codes):
                    continue
                z = (L[t, iy] - s["beta"] * L[t, ix] - s["alpha"]) / s["spread_sd"]
                if abs(z) < cfg["backtest"]["z_entry"]:
                    continue
                if "beta_cv_max" in filters and s.get("beta_cv", 0) > filters["beta_cv_max"]:
                    continue
                if filters.get("earnings"):
                    until = dates[t] + pd.Timedelta(days=s["half_life"] * st["holding_multiplier"] * c["calendar_per_trading"])
                    if any((d := next_after(earn.get(code, []), dates[t])) is not None and d <= until for code in (s["y"], s["x"])):
                        continue
                dir_ = -1 if z > 0 else 1                      # z > 0: y が割高 → y 売り
                short_code = s["y"] if dir_ < 0 else s["x"]
                if short_code not in shortable:
                    continue
                edge = max(abs(z) - sl["z_exit"], 0) * s["spread_sd"]
                hold = s["half_life"] * st["holding_multiplier"]
                cost = fee * hold * day + (buy * hold * day) + trade_rate * 4
                ev = edge * s["pass_rate"] - cost
                score = ev if cfg["score"]["mode"] == "expected" else ev / s["spread_sd"]
                opps.append((score, z, dir_, edge, s))
            opps.sort(key=lambda o: -o[0])
            for score, z, dir_, edge, s in opps:
                if len(positions) >= K:
                    break
                if wf["one_pair_per_stock"] and (s["y"] in held_codes or s["x"] in held_codes):
                    continue
                iy, ix = col[s["y"]], col[s["x"]]
                alloc = eq / K
                b = abs(s["beta"])
                ny, nx = alloc / (1 + b), alloc * b / (1 + b)
                p = {"y": s["y"], "x": s["x"], "dir": dir_, "beta": s["beta"], "alpha": s["alpha"], "sd": s["spread_sd"],
                     "absz": abs(z), "edge": edge, "ny": ny, "alloc": alloc, "group": s["group"],
                     "sh_y": ny / P[t, iy], "sh_x": nx / P[t, ix], "pnl": -trade_rate * alloc, "held": 0, "in": t,
                     "max_hold": backtest.max_hold_days(s["half_life"], cfg)}
                positions.append(p)
                held_codes |= {s["y"], s["x"]}
        equity.append(wf["initial_capital"] + realized + sum(p["pnl"] for p in positions))
        if t == len(dates) - 1:
            break

    return {"equity": pd.Series(equity, index=dates[start: start + len(equity)]), "trades": trades}


def stats(res: dict, bench: pd.Series, cap: float, lo: str | None = None, hi: str | None = None) -> dict:
    """lo〜hi（建てた日で区切る。資産の推移も同じ期間）の成績。"""
    eq = res["equity"]
    if lo:
        eq = eq.loc[lo:]
    if hi:
        eq = eq.loc[:hi]
    cap = float(eq.iloc[0])
    r = eq.pct_change().dropna()
    years = len(eq) / 245
    dd = (eq / eq.cummax() - 1).min()
    tr = pd.DataFrame(res["trades"])
    if len(tr):
        tr = tr[(tr["in"] >= (lo or "")) & (tr["in"] <= (hi or "9999"))]
    out = {
        "period": [f"{eq.index[0]:%Y-%m-%d}", f"{eq.index[-1]:%Y-%m-%d}"],
        "total_pct": round((eq.iloc[-1] / cap - 1) * 100, 2),
        "cagr_pct": round(((eq.iloc[-1] / cap) ** (1 / years) - 1) * 100, 2),
        "max_dd_pct": round(dd * 100, 2),
        "sharpe": round(r.mean() / r.std() * np.sqrt(245), 2) if r.std() > 0 else None,
        "trades": len(tr),
    }
    if len(tr):
        x = tr["ret_pct"]
        se = x.std() / np.sqrt(len(x))
        out.update({
            "win_rate": round((x > 0).mean(), 3),
            "avg_trade_pct": round(x.mean(), 2),
            "avg_trade_ci95": [round(x.mean() - 1.96 * se, 2), round(x.mean() + 1.96 * se, 2)],
            "median_trade_pct": round(x.median(), 2),
            "best_pct": round(x.max(), 2), "worst_pct": round(x.min(), 2),
            "avg_days": round(tr["days"].mean(), 1),
            "exits": tr["reason"].value_counts().to_dict(),
        })
    br = bench.reindex(eq.index).pct_change().dropna()
    j = r.index.intersection(br.index)
    out["corr_topix"] = round(float(np.corrcoef(r.loc[j], br.loc[j])[0, 1]), 2) if len(j) > 10 else None
    return out


def main() -> int:
    setup_logging()
    cfg = load_config()
    wf, st = cfg["walkforward"], cfg["stats"]
    t0 = time.time()

    meta = listed(cfg["universe"]["markets"]).set_index("code")
    adj, turnover, _ = load_prices(meta.index.tolist(), wf["history_days"], cfg["data_source"])
    G_JUMPS.update(adj.attrs.get("jumps", {}))
    adj = adj.ffill(limit=5)
    logp = np.log(adj)
    bench, _, _ = load_prices(["1306"], wf["history_days"], cfg["data_source"])
    bench = bench["1306"].reindex(adj.index).ffill()
    info = short_info(pd.Series(meta.index), cfg)
    shortable = set(info.index[info["taishaku"] | info["general"]])

    profiles = {name: merge(cfg, ov) for name, ov in wf.get("screens", {"base": {}}).items()}
    used = {v.get("screen", "base") for v in wf["variants"]}
    first = max(need_days(profiles[p]) for p in used) + 5
    rebal = list(range(first, len(adj.index) - 1, wf["rebalance_every"]))
    log.info("検証期間 %s 〜 %s（%d 営業日、スクリーニング %d 回 × %d 条件）", f"{adj.index[first]:%Y-%m-%d}",
             f"{adj.index[-1]:%Y-%m-%d}", len(adj.index) - first, len(rebal), len(used))
    screens = {p: screen_all(logp, turnover, meta, profiles[p], rebal, "--rescreen" in sys.argv, p) for p in sorted(used)}

    hold = wf.get("holdout_from")
    dev_end = f"{pd.Timestamp(hold) - pd.Timedelta(days=1):%Y-%m-%d}" if hold else None
    bench_eq = bench.iloc[rebal[0]:] / bench.iloc[rebal[0]] * wf["initial_capital"]
    earn = earnings_history() if any(v.get("filters", {}).get("earnings") for v in wf["variants"]) else {}
    if earn:
        log.info("決算日の履歴: %d 銘柄", len(earn))
    variants = []
    for v in wf["variants"]:
        prof = v.get("screen", "base")
        vcfg = merge(profiles[prof], v["overrides"])
        res = simulate(vcfg, logp, adj, screens[prof], rebal, shortable, v.get("filters"), earn)
        s = stats(res, bench, wf["initial_capital"])
        seg = {"開発用": stats(res, bench, wf["initial_capital"], None, dev_end),
               "確認用": stats(res, bench, wf["initial_capital"], hold, None)} if hold else {}
        for label, x in [("全期間", s), *seg.items()]:
            log.info("%-16s %-4s 通算 %+7.2f%%  年率 %+6.2f%%  最大DD %6.2f%%  売買 %4d  勝率 %s  平均 %s%%（95%%: %s）",
                     v["name"], label, x["total_pct"], x["cagr_pct"], x["max_dd_pct"], x["trades"], x.get("win_rate"),
                     x.get("avg_trade_pct"), x.get("avg_trade_ci95"))
        eq = res["equity"]
        weekly = eq.iloc[::5]
        variants.append({"name": v["name"], "screen": prof, "overrides": v["overrides"], "filters": v.get("filters", {}), "stats": s, "segments": seg,
                         "avg_passed": round(np.mean([len(screens[prof][t]["passed"]) for t in rebal]), 1),
                         "equity": {"dates": [f"{d:%Y-%m-%d}" for d in weekly.index], "values": [round(x) for x in weekly.values]},
                         "trades": res["trades"]})

    bw = bench_eq.iloc[::5]
    b_total = round((bench_eq.iloc[-1] / wf["initial_capital"] - 1) * 100, 2)
    b_dd = round(((bench_eq / bench_eq.cummax()) - 1).min() * 100, 2)
    out = {
        "generated_at": pd.Timestamp.now(tz="Asia/Tokyo").isoformat(timespec="seconds"),
        "period": [f"{adj.index[rebal[0]]:%Y-%m-%d}", f"{adj.index[-1]:%Y-%m-%d}"],
        "settings": {k: wf[k] for k in ("rebalance_every", "initial_capital", "max_positions", "one_pair_per_stock", "use_clustering")},
        "holdout_from": hold,
        "screening": {p: {"count": len(rebal),
                          "avg_universe": round(np.mean([screens[p][t]["universe"] for t in rebal])),
                          "avg_tested": round(np.mean([screens[p][t]["tested"] for t in rebal])),
                          "avg_passed": round(np.mean([len(screens[p][t]["passed"]) for t in rebal]), 1)} for p in screens},
        "benchmark": {"name": "TOPIX連動ETF(1306) を買って持ち続けた場合", "total_pct": b_total, "max_dd_pct": b_dd,
                      "equity": {"dates": [f"{d:%Y-%m-%d}" for d in bw.index], "values": [round(x) for x in bw.values]}},
        "variants": variants,
        "seconds": round(time.time() - t0),
    }
    (OUT / "walkforward.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log.info("TOPIX 保有: 通算 %+.2f%% 最大DD %.2f%%／ %d 秒", b_total, b_dd, out["seconds"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
