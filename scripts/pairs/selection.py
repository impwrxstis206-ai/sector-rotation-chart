"""候補から実際に売買するペアを選ぶための自動除外ルールと、毎日の候補の記録。

除外ルール（config の selection.rules。画面で判定する liquidity・rounding は web 側）
- disclosure  : 直近の重要な開示（どちらかの銘柄）
- earnings    : 決算発表が近い（収束型：想定保有期間中、順張り型：earnings_days_momentum 営業日以内）
- exdiv       : 想定保有期間中に権利落ち
- short_cost  : 売り側に逆日歩・注意喚起・貸借倍率1倍割れ
- beta_unstable: 収束型の β のブレが大きい
候補の記録：state/candidates_log.csv に、その日の全候補を除外の判定と一緒に1行ずつ追記する（後で「選んだペア」と比べるため）。
"""
from __future__ import annotations

import pandas as pd

from common import STATE, append_csv, log
from earnings import next_dates

LOG = STATE / "candidates_log.csv"
SHORT_COST_FLAGS = ("逆日歩発生中", "注意喚起", "貸借倍率1倍割れ")


def apply(rows: list[dict], kind: str, as_of: pd.Timestamp, cfg: dict, evidence: dict) -> None:
    """rows の各ペアに exclusions（[{rule, label}]）を付け、決算予定のタグと根拠も足す。"""
    sel = cfg["selection"]
    rules = sel["rules"]
    codes = sorted({c for r in rows for c in (r["long"], r["short"])})
    earn = {}
    if rules.get("earnings") and codes:
        try:
            earn = next_dates(codes)
        except Exception as e:
            log.warning("決算予定日の取得に失敗（決算のルールは使わない）: %s", e)
    cal = cfg["costs"]["calendar_per_trading"]
    for r in rows:
        ex = []
        if kind == "reversion":
            window_end = as_of + pd.Timedelta(days=r["hold_days"] * cal)
        else:
            window_end = as_of + pd.offsets.BDay(sel["earnings_days_momentum"])
        for side in ("long", "short"):
            code = r[side]
            flags = r[f"{side}_flags"]
            d = earn.get(code)
            if d and as_of < pd.Timestamp(d) <= window_end:
                tag = f"決算{pd.Timestamp(d).month}/{pd.Timestamp(d).day}予定"
                if tag not in flags:
                    flags.append(tag)
                evidence.setdefault(code, {})[tag] = {"date": d, "until": f"{window_end:%Y-%m-%d}", "kind": kind,
                                                      "source": "Yahoo Finance（yfinance）の決算予定日", "url": f"https://finance.yahoo.co.jp/quote/{code}.T"}
                if rules.get("earnings"):
                    ex.append({"rule": "earnings", "label": f"決算が近い（{'買' if side == 'long' else '売'}側 {d}）"})
            # 重要な開示：どのキーワードかも持たせる（画面で「構造的な開示だけ」を選んだとき、業績修正などを外せるように）
            kws = sel.get("disclosure_keywords") or []
            hit = [f[3:] for f in flags if f.startswith("開示:") and (not kws or f[3:] in kws)]
            if rules.get("disclosure") and hit:
                struct = [k for k in hit if k in sel.get("structural_keywords", [])]
                ex.append({"rule": "disclosure", "label": f"重要な開示（{'買' if side == 'long' else '売'}側：{'・'.join(hit)}）",
                           "keywords": hit, "structural": bool(struct)})
            if rules.get("exdiv") and any(f.startswith("権利落ち") for f in flags):
                ex.append({"rule": "exdiv", "label": f"権利落ち（{'買' if side == 'long' else '売'}側）"})
        if rules.get("short_cost"):
            bad = [f for f in r["short_flags"] if f in SHORT_COST_FLAGS]
            if bad:
                ex.append({"rule": "short_cost", "label": f"売り側の{'・'.join(bad)}"})
        if kind == "reversion" and rules.get("beta_unstable") and r.get("beta_cv", 0) > sel["beta_cv_max"]:
            ex.append({"rule": "beta_unstable", "label": f"βのブレ {r['beta_cv']:.2f}（上限 {sel['beta_cv_max']}）"})
        # 同じルールが両側で出たときは1つにまとめる
        seen, uniq = set(), []
        for e in ex:
            if (e["rule"], e["label"]) not in seen:
                seen.add((e["rule"], e["label"]))
                uniq.append(e)
        r["exclusions"] = uniq


def record(rows: list[dict], kind: str, as_of: pd.Timestamp) -> None:
    """その日の全候補を記録する（同じ日・同じペアは1回だけ）。"""
    recs = []
    for r in rows:
        recs.append({
            "date": f"{as_of:%Y-%m-%d}", "kind": kind, "id": r["id"], "y": r["y"], "x": r["x"],
            "long": r["long"], "short": r["short"], "beta": r["beta"],
            "z": r.get("z", ""), "sd": r.get("spread_sd", ""), "half_life": r.get("half_life", ""), "edge_pct": r.get("edge_pct", ""),
            "momentum_z": r.get("momentum_z", ""), "trail_pct": r.get("trail_pct", ""),
            "score": r["score"], "excluded": bool(r.get("exclusions")),
            # disclosure_struct：構造的な開示（TOB・増資・合併など）に当たったもの。画面で範囲を変えたときの集計に使う
            "rules": "|".join(sorted({e["rule"] for e in r.get("exclusions", [])}
                                     | {"disclosure_struct" for e in r.get("exclusions", []) if e.get("structural")})),
        })
    n = append_csv(LOG, pd.DataFrame(recs), ["date", "kind", "id"])
    log.info("候補の記録（%s）に %d 行追記", kind, n)
