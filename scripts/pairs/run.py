"""ペアスクリーナーの日次バッチ本体。

①ユニバース → ②候補ペア → ③統計 → ④イベント → ⑤コスト・スコア → pairs/ranking.json
上位ペアは詳細画面用に pairs/detail/<ID>.json（スプレッド・ローリング・バックテスト）も書き出す。
先に collect.py を実行して state/latest を最新にしておくこと。
"""
from __future__ import annotations

import json
import shutil
import sys
import time
from collections import Counter

import numpy as np
import pandas as pd

import backtest
import selection
from common import OUT, load_config, log, setup_logging
from events import cusum_stat, cusum_threshold, dividend_months, next_exdiv, tdnet_flags
from groups import candidates
from prices import load_prices
from stats import analyze, passes
from universe import liquidity, listed, short_info


def short_annual_cost(s: pd.Series, cfg: dict) -> float:
    """その銘柄をショートしたときの年率コスト（貸株料＋逆日歩の推定）。"""
    c = cfg["costs"]
    fee = c["lending_fee_seido"] if s["taishaku"] else c["lending_fee_ippan"]
    return fee + float(s["gyakuhibu_annual"]) * c["gyakuhibu_weight"]


def holding_cost(short: pd.Series, hold_trading: float, cfg: dict) -> float:
    """保有期間中のコスト（y 銘柄の約定代金に対する比率）。"""
    c = cfg["costs"]
    cal = hold_trading * c["calendar_per_trading"] / 365
    cost = short_annual_cost(short, cfg) * cal
    if cfg["long"]["mode"] == "margin":
        cost += c["buy_interest"] * cal
    cost += (c["commission_rate"] + c["slippage_rate"]) * 2 * 2   # 2銘柄 × 往復
    return cost


def _ymd(ts) -> str:
    return pd.Timestamp(ts).strftime("%Y-%m-%d")


def exit_plan(r: dict, edge: float, as_of: pd.Timestamp, cfg: dict) -> dict:
    """今の終値で建てた場合の、利確・損切りの目安（スプレッドの変化はすべて y 銘柄の建玉金額に対する%）。"""
    sl = cfg["stoploss"]
    sign = 1 if r["z"] >= 0 else -1
    days = backtest.max_hold_days(r["half_life"], cfg)
    return {
        "tp_z": sl["z_exit"] * sign,                                   # この Z まで戻ったら利確
        "tp_move_pct": round(edge * 100, 2),                           # 戻る値幅
        "stop_z": round(sign * (abs(r["z"]) + sl["z_stop_add"]), 2),   # この Z まで広がったら損切り
        "stop_move_pct": round(sl["z_stop_add"] * r["spread_sd"] * 100, 2),   # 今からさらに広がる値幅
        "money_stop_pct": round(-sl["money_multiplier"] * edge * 100, 2),
        "time_stop_days": days,
        "time_stop_date": _ymd(as_of + pd.offsets.BDay(days)),
    }


def detail(row: dict, r: dict, logp: pd.DataFrame, info: pd.DataFrame, cfg: dict) -> dict:
    """詳細画面用：直近のスプレッドとバンド、ローリングβ・p値、ウォークフォワードのバックテスト。"""
    days = cfg["output"]["detail_days"]
    W = cfg["stats"]["formation_days"]
    s = r["spread"][-days:]
    idx = logp.index
    out = {
        "id": row["id"], "y": r["y"], "x": r["x"], "beta": r["beta"], "alpha": r["alpha"],
        "spread": {"dates": [_ymd(d) for d in idx[-len(s):]], "values": np.round(s, 5).tolist(),
                   "mean": float(r["spread"].mean()), "sd": float(r["spread_sd"])},
        "rolling": {"dates": [_ymd(idx[i]) for i in r["rolling"]["end_idx"]],
                    "beta": np.round(r["rolling"]["beta"], 4).tolist(),
                    "pvalue": np.round(r["rolling"]["pvalue"], 4).tolist(),
                    "threshold": cfg["stats"]["adf_pvalue_max"]},
        "backtest": None,
    }
    py, px = logp[r["y"]].values, logp[r["x"]].values
    bad = np.where(np.isnan(py) | np.isnan(px))[0]
    first = bad[-1] + 1 if len(bad) else 0
    if len(py) - first >= W + 60:
        bt = backtest.run(py[first:], px[first:], r["half_life"], cfg,
                          {"y": short_annual_cost(info.loc[r["y"]], cfg), "x": short_annual_cost(info.loc[r["x"]], cfg)})
        dates = idx[first:]
        out["backtest"] = {
            "dates": [_ymd(d) for d in dates[bt["start_idx"]:]],
            "equity_pct": bt["equity_pct"],
            "trades": [{**t, "in": _ymd(dates[t["in"]]), "out": _ymd(dates[t["out"]])} for t in bt["trades"]],
            "stats": bt["stats"],
            "rule": {"z_entry": cfg["backtest"]["z_entry"], "refit_every": cfg["backtest"]["refit_every"], **cfg["stoploss"]},
        }
    return out


def main() -> int:
    setup_logging()
    cfg = load_config()
    uni_cfg, st, ev = cfg["universe"], cfg["stats"], cfg["events"]
    t0 = time.time()

    # ① ユニバース
    meta = listed(uni_cfg["markets"])
    if uni_cfg.get("only_sector33"):
        meta = meta[meta["sector33"] == uni_cfg["only_sector33"]]
    log.info("上場銘柄（対象市場）: %d", len(meta))
    adj, turnover, ratio = load_prices(meta["code"].tolist(), uni_cfg["history_days"], cfg["data_source"])
    jumps = adj.attrs.get("jumps", {})
    liq = liquidity(turnover, uni_cfg["turnover_days"])
    enough = adj.notna().sum()
    meta = meta.set_index("code")
    meta["turnover_mil"] = liq.reindex(meta.index)
    meta = meta[(meta["turnover_mil"] >= uni_cfg["min_turnover_mil"])
                & (enough.reindex(meta.index).fillna(0) >= max(uni_cfg["min_history_days"], st["formation_days"]))
                & ~meta.index.isin(list(jumps))]   # 戻らない株価の段差がある銘柄はスプレッドが壊れるので外す
    log.info("流動性・履歴フィルタ後: %d 銘柄", len(meta))
    info = short_info(meta.index.to_series(), cfg)
    logp = np.log(adj[meta.index])
    as_of = adj.index[-1]

    # ② 候補ペア
    cands = candidates(logp, meta, cfg)

    # ④ で使う銘柄ごとの情報（先にまとめて作る）
    news = tdnet_flags(set(meta.index), as_of, ev["tdnet_lookback_days"])
    div_months = {c: dividend_months(ratio[c], ev["exdiv_lookback_days"]) for c in meta.index if c in ratio}

    # ③ 統計 → ④ イベント → ⑤ コスト・スコア
    reasons: Counter = Counter()
    kinds: Counter = Counter()
    exdiv_ev: dict[str, dict] = {}
    rows, results = [], {}
    for group, kind, a, b, corr in cands:
        r = analyze(logp, a, b, st)
        if r is None:
            reasons["共和分なし"] += 1
            continue
        why = passes(r, st)
        if why:
            reasons.update(why)
            continue

        # 方向：Z > 0 ならスプレッドが割高 → y をショート、x をロング
        short_code, long_code = (r["y"], r["x"]) if r["z"] > 0 else (r["x"], r["y"])
        sh, lg = info.loc[short_code], info.loc[long_code]
        if not (sh["taishaku"] or sh["general"]):
            reasons["ショート不可"] += 1
            continue
        if any(f in cfg["short"]["exclude_flags"] for f in sh["flags"]):
            reasons["ショート側規制"] += 1
            continue
        if abs(r["z"]) < cfg["entry"]["z_min"]:
            reasons["Z不足"] += 1
            continue

        hold = r["half_life"] * st["holding_multiplier"]
        hold_cal = hold * cfg["costs"]["calendar_per_trading"]
        cusum = cusum_stat(r["spread"], ev["cusum_days"], r["half_life"])
        cusum_th = cusum_threshold(r["half_life"], ev["cusum_days"], len(r["spread"]), ev["cusum_alpha"])
        pair_events = []
        if cusum > cusum_th:
            if ev["exclude_on_break"]:
                reasons["構造変化"] += 1
                continue
            pair_events.append("構造変化の疑い")

        def leg_flags(code: str, base: list[str]) -> list[str]:
            out = list(base) + list(news.get(code, {}))
            d = next_exdiv(div_months.get(code, []), as_of, hold_cal)
            if d is not None:
                tag = f"権利落ち{d.month}/{d.day}頃"
                out.append(tag)
                exdiv_ev.setdefault(code, {})[tag] = {
                    "months": div_months.get(code, []), "est_date": _ymd(d),
                    "hold_until": _ymd(as_of + pd.Timedelta(days=hold_cal)),
                }
            return out

        cost = holding_cost(sh, hold, cfg)
        edge = max(abs(r["z"]) - cfg["stoploss"]["z_exit"], 0) * r["spread_sd"]
        ev_ = edge * r["pass_rate"] - cost
        score = ev_ if cfg["score"]["mode"] == "expected" else ev_ / r["spread_sd"]
        s17 = sorted({int(meta.at[r["y"], "s17_code"]), int(meta.at[r["x"], "s17_code"])})
        sec17 = " / ".join(dict.fromkeys([meta.at[r["y"], "sector17"], meta.at[r["x"], "sector17"]]))
        row = {
            "id": f"{r['y']}-{r['x']}",
            "group": group,
            "kind": kind,
            "sector17": sec17,
            "s17_codes": s17,
            "long": long_code, "short": short_code,
            "score": round(score * 100, 3),
            "ev_pct": round(ev_ * 100, 3),
            "edge_pct": round(edge * 100, 3),
            "cost_pct": round(cost * 100, 3),
            "pass_rate": round(r["pass_rate"], 3),
            "windows": r["windows"],
            "pvalue": round(r["pvalue"], 4),
            "half_life": round(r["half_life"], 1),
            "hold_days": round(hold, 1),
            "hurst": round(r["hurst"], 3),
            "z": round(r["z"], 2),
            "beta": round(r["beta"], 3),
            "beta_cv": round(r["beta_cv"], 3),
            "spread_sd_pct": round(r["spread_sd"] * 100, 2),
            "corr": round(corr, 3),
            "cusum": round(cusum, 2),
            "cusum_th": round(cusum_th, 2),
            "events": pair_events,
            "short_margin": "制度" if sh["taishaku"] else "一般",
            "short_risk": float(sh["risk_score"]),
            "short_gyakuhibu_pct": round(float(sh["gyakuhibu_annual"]) * 100, 2),
            "short_flags": leg_flags(short_code, sh["flags"]),
            "long_flags": leg_flags(long_code, lg["flags"]),
            "bt": None,
            # 保有ペアの記録・アラート用（スプレッド = log(y) − β·log(x) − α。符号は y が割高のときプラス）
            "y": r["y"], "x": r["x"],
            "spread_sd": r["spread_sd"],
            "plan": exit_plan(r, edge, as_of, cfg),
        }
        rows.append(row)
        results[row["id"]] = r
        kinds[kind] += 1

    rows.sort(key=lambda d: d["score"], reverse=True)
    rows = rows[: cfg["output"]["max_pairs"]]

    # 詳細画面用データ（上位のみ。毎回作り直す）
    det_dir = OUT / "detail"
    shutil.rmtree(det_dir, ignore_errors=True)
    det_dir.mkdir(parents=True)
    for row in rows[: cfg["output"]["detail_top_n"]]:
        d = detail(row, results[row["id"]], logp, info, cfg)
        (det_dir / f"{row['id']}.json").write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        if d["backtest"]:
            row["bt"] = {k: d["backtest"]["stats"][k] for k in ("total_pct", "trades", "win_rate")}

    used = {c for r in rows for c in (r["long"], r["short"])}
    stocks = {c: {"name": meta.at[c, "name"], "sector33": meta.at[c, "sector33"],
                  "turnover_mil": float(meta.at[c, "turnover_mil"]),
                  "ratio": None if pd.isna(info.at[c, "loan_lend_ratio"]) else round(float(info.at[c, "loan_lend_ratio"]), 2),
                  "div_months": div_months.get(c, []),
                  "close": round(float(adj[c].iloc[-1] / ratio[c].iloc[-1]), 2)}   # 未調整の終値（記録の初期値用）
              for c in sorted(used)}
    # タグをクリックしたときに出す根拠（銘柄 → タグ → 中身）
    evidence = {}
    for c in sorted(used):
        e = {**info.at[c, "evidence"], **news.get(c, {}), **exdiv_ev.get(c, {})}
        if e:
            evidence[c] = e
    # 自動除外ルールの判定（決算予定日もここで取る）と、その日の全候補の記録
    selection.apply(rows, "reversion", as_of, cfg, evidence)
    selection.record(rows, "reversion", as_of)
    out = {
        "generated_at": pd.Timestamp.now(tz="Asia/Tokyo").isoformat(timespec="seconds"),
        "price_date": _ymd(as_of),
        "params": {"group_by": cfg["groups"]["by"], "formation_days": st["formation_days"],
                   "adf_pvalue_max": st["adf_pvalue_max"],
                   "rolling": f"{st['rolling_count']}窓 × {st['rolling_step']}日", "long_mode": cfg["long"]["mode"],
                   "score_mode": cfg["score"]["mode"], "min_turnover_mil": uni_cfg["min_turnover_mil"],
                   "clustering": cfg["groups"]["clustering"]["enabled"]},
        # 画面の「見方」で、実際に使った閾値・料率を表示するため設定をそのまま渡す
        "config": {k: cfg[k] for k in ("universe", "short", "long", "groups", "stats", "entry", "costs", "risk",
                                       "score", "events", "backtest", "stoploss", "selection")},
        "summary": {"universe": len(meta), "tested": len(cands), "passed": len(rows),
                    "by_kind": dict(kinds), "rejected": dict(reasons.most_common()),
                    "excluded": sum(1 for r in rows if r.get("exclusions")),
                    "seconds": round(time.time() - t0)},
        "pairs": rows,
        "stocks": stocks,
        "evidence": evidence,
    }
    OUT.mkdir(exist_ok=True)
    (OUT / "ranking.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log.info("候補 %d 組を検定 → 合格 %d 組 %s（%d 秒） 不合格の内訳: %s", len(cands), len(rows), dict(kinds),
             out["summary"]["seconds"], dict(reasons.most_common()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
