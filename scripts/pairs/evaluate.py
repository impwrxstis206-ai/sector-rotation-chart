"""毎日記録した候補（state/candidates_log.csv）の、その後の成績を追う → pairs/candidate_eval.json。

- 記録した日の終値で建てたとして、その方式の手仕舞いルールで追いかける
    収束型：利確（Z が stoploss.z_exit まで戻る）・乖離拡大・金額・時間切れ（関係崩れの再検定は省略）
    順張り型：追いかける損切り・期限
- 損益はスプレッドの変化（銘柄A の建玉比%）から、往復の手数料・スリッページと貸株料（制度信用）を引いたもの。逆日歩は含めない
- 同じペアが続けて候補に出るときは、前回の記録から selection.new_candidate_gap 営業日以上空いたものだけを「新しい候補」と数える
- 画面では、この結果と保有の記録（非公開リポジトリ）を突き合わせて「選んだペア」の成績を出す
"""
from __future__ import annotations

import json
import sys

import numpy as np
import pandas as pd

import backtest
from common import OUT, load_config, log, setup_logging
from selection import LOG


def _num(v, default=np.nan) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def follow_reversion(s: pd.Series, c: dict, cfg: dict) -> dict:
    sl, cs = cfg["stoploss"], cfg["costs"]
    z0, sd, hl = _num(c["z"]), _num(c["sd"]), _num(c["half_life"])
    dir_y = -1 if z0 > 0 else 1
    s0 = s.iloc[0]
    edge = max(abs(z0) - sl["z_exit"], 0) * sd
    max_hold = backtest.max_hold_days(hl, cfg)
    trade = (cs["commission_rate"] + cs["slippage_rate"]) * 4
    for k in range(1, len(s)):
        z = z0 + (s.iloc[k] - s0) / sd
        move = dir_y * (s.iloc[k] - s0)
        net = move - trade - cs["lending_fee_seido"] * k * cs["calendar_per_trading"] / 365
        if (dir_y < 0 and z <= sl["z_exit"]) or (dir_y > 0 and z >= -sl["z_exit"]):
            return {"status": "closed", "reason": "利確", "ret_pct": net * 100, "days": k}
        if abs(z) >= abs(z0) + sl["z_stop_add"] and np.sign(z) == -dir_y:
            return {"status": "closed", "reason": "乖離拡大", "ret_pct": net * 100, "days": k}
        if edge > 0 and net <= -sl["money_multiplier"] * edge:
            return {"status": "closed", "reason": "金額", "ret_pct": net * 100, "days": k}
        if k >= max_hold:
            return {"status": "closed", "reason": "時間切れ", "ret_pct": net * 100, "days": k}
    k = len(s) - 1
    return {"status": "open", "reason": "保有中", "ret_pct": (dir_y * (s.iloc[k] - s0) - trade) * 100 if k else 0.0, "days": k}


def follow_momentum(s: pd.Series, c: dict, cfg: dict) -> dict:
    mc, cs = cfg["momentum"], cfg["costs"]
    dir_y = 1 if c["long"] == c["y"] else -1
    trail = _num(c["trail_pct"]) / 100
    s0 = best = s.iloc[0]
    trade = (cs["commission_rate"] + cs["slippage_rate"]) * 4
    for k in range(1, len(s)):
        v = s.iloc[k]
        best = max(best, v) if dir_y > 0 else min(best, v)
        net = dir_y * (v - s0) - trade - cs["lending_fee_seido"] * k * cs["calendar_per_trading"] / 365
        if (best - v) * dir_y >= trail:
            return {"status": "closed", "reason": "追いかける損切り", "ret_pct": net * 100, "days": k}
        if k >= mc["time_stop_days"]:
            return {"status": "closed", "reason": "期限", "ret_pct": net * 100, "days": k}
    k = len(s) - 1
    return {"status": "open", "reason": "保有中", "ret_pct": (dir_y * (s.iloc[k] - s0) - trade) * 100 if k else 0.0, "days": k}


def summarize(df: pd.DataFrame) -> dict:
    closed = df[df["status"] == "closed"]
    x = closed["ret_pct"]
    out = {"n": int(len(df)), "closed": int(len(closed)), "open": int((df["status"] == "open").sum())}
    if len(closed):
        se = x.std() / np.sqrt(len(x)) if len(x) > 1 else np.nan
        out.update({"avg_pct": round(float(x.mean()), 2), "win_rate": round(float((x > 0).mean()), 3),
                    "ci95": None if np.isnan(se) else [round(float(x.mean() - 1.96 * se), 2), round(float(x.mean() + 1.96 * se), 2)]})
    return out


def main() -> int:
    setup_logging()
    cfg = load_config()
    if not LOG.exists():
        log.info("候補の記録がまだありません")
        return 0
    from prices import load_prices

    log_df = pd.read_csv(LOG, dtype=str)
    log_df["date"] = pd.to_datetime(log_df["date"])
    codes = sorted(set(log_df["y"]) | set(log_df["x"]))
    days = int((pd.Timestamp.now() - log_df["date"].min()).days / 365 * 245) + 30
    adj, _, _ = load_prices(codes, max(days, 60), cfg["data_source"])
    logp = np.log(adj.ffill(limit=5))
    idx = logp.index

    # 新しい候補だけにする（同じ種類・同じペアが前回から gap 営業日以内に出ていたら数えない）
    gap = cfg["selection"]["new_candidate_gap"]
    log_df = log_df.sort_values("date")
    keep, last_seen = [], {}
    for i, r in log_df.iterrows():
        key = (r["kind"], r["id"])
        pos = idx.searchsorted(r["date"])
        if key not in last_seen or pos - last_seen[key] >= gap:
            keep.append(i)
        last_seen[key] = pos
    cands = log_df.loc[keep]

    items = []
    for _, c in cands.iterrows():
        if c["y"] not in logp or c["x"] not in logp:
            continue
        s = (logp[c["y"]] - _num(c["beta"]) * logp[c["x"]]).loc[c["date"]:].dropna()
        if len(s) == 0:
            continue
        res = (follow_momentum if c["kind"] == "momentum" else follow_reversion)(s, c, cfg)
        items.append({"date": f"{c['date']:%Y-%m-%d}", "kind": c["kind"], "id": c["id"], "long": c["long"], "short": c["short"],
                      "excluded": c["excluded"] == "True", "rules": c["rules"] if isinstance(c["rules"], str) else "",
                      **{k: (round(v, 2) if isinstance(v, float) else v) for k, v in res.items()}})
    df = pd.DataFrame(items)
    out = {"generated_at": pd.Timestamp.now(tz="Asia/Tokyo").isoformat(timespec="seconds"),
           "price_date": f"{idx[-1]:%Y-%m-%d}", "since": f"{log_df['date'].min():%Y-%m-%d}", "groups": {}, "items": items}
    for kind in ("reversion", "momentum"):
        d = df[df["kind"] == kind] if len(df) else df
        if not len(d):
            continue
        g = {"全候補": summarize(d), "除外ルールを通過": summarize(d[~d["excluded"]]), "除外された": summarize(d[d["excluded"]])}
        for rule in sorted({r for rs in d["rules"] for r in rs.split("|") if r}):
            g[f"除外：{rule}"] = summarize(d[d["rules"].str.contains(rule)])
        out["groups"][kind] = g
    (OUT / "candidate_eval.json").write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log.info("候補の成績: %d 件（%s〜）", len(items), out["since"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
