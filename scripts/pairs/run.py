"""ペアスクリーナーの日次バッチ本体。①ユニバース → ②グループ → ③統計 → コスト・スコア → pairs/ranking.json。

先に collect.py を実行して state/latest を最新にしておくこと。
"""
from __future__ import annotations

import json
import sys
import time
from collections import Counter

import numpy as np
import pandas as pd

from common import OUT, load_config, log, setup_logging, today
from prices import load_prices
from stats import analyze, candidate_pairs, passes
from universe import liquidity, listed, short_info


def holding_cost(short: pd.Series, hold_trading: float, cfg: dict) -> float:
    """保有期間中のコスト（片側の約定代金に対する比率）。"""
    c = cfg["costs"]
    cal = hold_trading * c["calendar_per_trading"] / 365
    fee = c["lending_fee_seido"] if short["taishaku"] else c["lending_fee_ippan"]
    cost = fee * cal + short["gyakuhibu_annual"] * c["gyakuhibu_weight"] * cal
    if cfg["long"]["mode"] == "margin":
        cost += c["buy_interest"] * cal
    cost += (c["commission_rate"] + c["slippage_rate"]) * 2 * 2   # 2銘柄 × 往復
    return cost


def main() -> int:
    setup_logging()
    cfg = load_config()
    uni_cfg, st = cfg["universe"], cfg["stats"]
    t0 = time.time()

    # ① ユニバース
    meta = listed(uni_cfg["markets"])
    if uni_cfg.get("only_sector33"):
        meta = meta[meta["sector33"] == uni_cfg["only_sector33"]]
    log.info("上場銘柄（対象市場）: %d", len(meta))
    adj, turnover = load_prices(meta["code"].tolist(), uni_cfg["history_days"], cfg["data_source"])
    liq = liquidity(turnover, uni_cfg["turnover_days"])
    enough = adj.notna().sum()
    meta = meta.set_index("code")
    meta["turnover_mil"] = liq.reindex(meta.index)
    meta = meta[(meta["turnover_mil"] >= uni_cfg["min_turnover_mil"])
                & (enough.reindex(meta.index).fillna(0) >= max(uni_cfg["min_history_days"], st["formation_days"]))]
    log.info("流動性・履歴フィルタ後: %d 銘柄", len(meta))
    info = short_info(meta.index.to_series(), cfg)
    logp = np.log(adj[meta.index])

    # ② グループ（設定した業種区分の中で組む）
    key = "sector33" if cfg["groups"]["by"] == "sector33" else "sector17"
    groups = meta.groupby(key).groups
    groups = {g: list(v) for g, v in groups.items()}

    # ③ 統計
    reasons: Counter = Counter()
    tested = 0
    rows = []
    for g, a, b, corr in candidate_pairs(logp, groups, st["formation_days"], cfg["groups"]["min_return_corr"]):
        tested += 1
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
        sh = info.loc[short_code]
        if not (sh["taishaku"] or sh["general"]):
            reasons["ショート不可"] += 1
            continue
        blocked = [f for f in sh["flags"] if f in cfg["short"]["exclude_flags"]]
        if blocked:
            reasons["ショート側規制"] += 1
            continue
        if abs(r["z"]) < cfg["entry"]["z_min"]:
            reasons["Z不足"] += 1
            continue

        hold = r["half_life"] * st["holding_multiplier"]
        cost = holding_cost(sh, hold, cfg)
        edge = max(abs(r["z"]) - cfg["entry"]["z_exit"], 0) * r["spread_sd"]
        ev = edge * r["pass_rate"] - cost
        score = ev if cfg["score"]["mode"] == "expected" else ev / r["spread_sd"]
        lg = info.loc[long_code]
        rows.append({
            "id": f"{r['y']}-{r['x']}",
            "group": g,
            "sector17": meta.at[r["y"], "sector17"],
            "s17_code": int(meta.at[r["y"], "s17_code"]),
            "long": long_code, "short": short_code,
            "score": round(score * 100, 3),
            "ev_pct": round(ev * 100, 3),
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
            "short_margin": "制度" if sh["taishaku"] else "一般",
            "short_risk": float(sh["risk_score"]),
            "short_gyakuhibu_pct": round(float(sh["gyakuhibu_annual"]) * 100, 2),
            "short_flags": [f for f in sh["flags"] if f in cfg["short"]["warn_flags"] or f not in cfg["short"]["exclude_flags"]],
            "long_flags": list(lg["flags"]),
        })

    rows.sort(key=lambda d: d["score"], reverse=True)
    rows = rows[: cfg["output"]["max_pairs"]]
    used = {c for r in rows for c in (r["long"], r["short"])}
    stocks = {c: {"name": meta.at[c, "name"], "sector33": meta.at[c, "sector33"],
                  "turnover_mil": float(meta.at[c, "turnover_mil"]),
                  "ratio": None if pd.isna(info.at[c, "loan_lend_ratio"]) else round(float(info.at[c, "loan_lend_ratio"]), 2)}
              for c in sorted(used)}
    out = {
        "generated_at": pd.Timestamp.now(tz="Asia/Tokyo").isoformat(timespec="seconds"),
        "price_date": adj.index[-1].strftime("%Y-%m-%d"),
        "params": {"group_by": key, "formation_days": st["formation_days"], "adf_pvalue_max": st["adf_pvalue_max"],
                   "rolling": f"{st['rolling_count']}窓 × {st['rolling_step']}日", "long_mode": cfg["long"]["mode"],
                   "score_mode": cfg["score"]["mode"], "min_turnover_mil": uni_cfg["min_turnover_mil"]},
        "summary": {"universe": len(meta), "groups": len(groups), "tested": tested, "passed": len(rows),
                    "rejected": dict(reasons.most_common()), "seconds": round(time.time() - t0)},
        "pairs": rows,
        "stocks": stocks,
    }
    OUT.mkdir(exist_ok=True)
    (OUT / "ranking.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log.info("候補 %d 組を検定 → 合格 %d 組（%d 秒） 不合格の内訳: %s", tested, len(rows), out["summary"]["seconds"],
             dict(reasons.most_common()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
