"""保有ペアの利確・損切り判定と通知。非公開リポジトリ（positions.json がある側）の GitHub Actions から実行する。

  python scripts/pairs/positions.py --positions <positions.json> --status <status.json>

- 先に collect.py を実行して、逆日歩・規制の最新データ（state/latest）を取っておくこと。
- Z は「ランキングで記録した Z（z_ref）＋ その日からのスプレッドの変化 ÷ 建てた時点の標準偏差」で計算する。
  スプレッド s = log(y) − β·log(x)。株価は配当調整済みを使うので、保有中に配当落ちがあってもずれない。
- 判定ルールは config/pairs.yaml の stoploss（バックテストと同じ）。
- 新しく出たサインだけを ntfy に通知する（環境変数 NTFY_TOPIC。無ければ表示のみ）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import requests

import backtest
from common import STATE, TZ, load_config, log, setup_logging
from prices import load_prices
from stats import eg_pvalue
from universe import short_info

SITE = os.environ.get("SITE_URL", "https://impwrxstis206-ai.github.io/sector-rotation-chart/")
EXIT_FLAGS = {"申込停止", "増担保", "日々公表"}


def _at(series: pd.Series, date: str) -> float:
    """date 以前で最も近い日の値。"""
    s = series.loc[: pd.Timestamp(date)].dropna()
    return float(s.iloc[-1]) if len(s) else float("nan")


def evaluate(p: dict, logp: pd.DataFrame, closes: pd.Series, info: pd.DataFrame, tdnet: pd.DataFrame, cfg: dict) -> dict:
    sl, st, c = cfg["stoploss"], cfg["stats"], cfg["costs"]
    y, x, beta, sd, hl = p["y"], p["x"], float(p["beta"]), float(p["sd"]), float(p["half_life"])
    dir_y = 1 if p["long"] == y else -1                   # y を買っていれば +1（スプレッド買い）
    s = (logp[y] - beta * logp[x]).dropna()
    z = lambda d: float(p["z_ref"]) + (_at(s, d) - _at(s, p["ref_date"])) / sd
    today = s.index[-1]
    z_now, z_entry = z(today), z(p["entry_date"])
    move = dir_y * (float(s.iloc[-1]) - _at(s, p["entry_date"]))    # スプレッドの変化による損益（y 建玉比）
    held = int((s.index > pd.Timestamp(p["entry_date"])).sum())
    cal = held * c["calendar_per_trading"] / 365

    short, long_ = p["short"], p["long"]
    sh = info.loc[short] if short in info.index else None
    short_notional = 1.0 if short == y else abs(beta)
    long_notional = 1.0 if long_ == y else abs(beta)
    fee = c["lending_fee_seido"] if p.get("short_margin", "制度") == "制度" else c["lending_fee_ippan"]
    gyaku = float(sh["gyakuhibu_annual"]) if sh is not None else 0.0
    carry = (fee + gyaku * c["gyakuhibu_weight"]) * short_notional * cal
    if cfg["long"]["mode"] == "margin":
        carry += c["buy_interest"] * long_notional * cal
    net = move - carry
    edge = max(abs(z_entry) - sl["z_exit"], 0) * sd
    max_hold = backtest.max_hold_days(hl, cfg)

    exits, warns = [], []
    if (dir_y < 0 and z_now <= sl["z_exit"]) or (dir_y > 0 and z_now >= -sl["z_exit"]):
        exits.append(("take_profit", f"利確：Z が {z_now:.2f} まで戻りました（目標 {sl['z_exit'] * -dir_y:+.1f}）"))
    if abs(z_now) >= abs(z_entry) + sl["z_stop_add"] and np.sign(z_now) == -dir_y:
        exits.append(("stop_z", f"損切り（乖離拡大）：Z {z_now:.2f}（建てた時 {z_entry:.2f}、損切り線 {np.sign(z_now) * (abs(z_entry) + sl['z_stop_add']):.2f}）"))
    if edge > 0 and net <= -sl["money_multiplier"] * edge:
        exits.append(("stop_money", f"損切り（金額）：損益 {net * 100:.2f}%（損切り線 {-sl['money_multiplier'] * edge * 100:.2f}%）"))
    if held >= max_hold:
        exits.append(("stop_time", f"損切り（時間切れ）：保有 {held} 営業日（期限 {max_hold} 日）"))
    elif held >= max_hold - 3:
        warns.append(("near_time", f"期限まであと {max_hold - held} 営業日"))
    W = st["formation_days"]
    if sl["break_pvalue"] and len(logp[[y, x]].dropna()) >= W:
        both = logp[[y, x]].dropna().tail(W)
        pv = eg_pvalue(both[y].values, both[x].values, st["adf_maxlag"])
        if pv > sl["break_pvalue"]:
            exits.append(("stop_break", f"損切り（関係の崩れ）：直近 {W} 日の共和分の p 値 {pv:.3f}（基準 {sl['break_pvalue']}）"))
    if len(tdnet):
        hits = tdnet[(tdnet["date"] > p["entry_date"]) & tdnet["code"].isin([y, x])]
        for _, h in hits.iterrows():
            item = ("event", f"開示：{h['code']} {h['date']}「{h['title']}」")
            (exits if sl["event_exit"] else warns).append(item)
    if sh is not None:
        bad = [f for f in sh["flags"] if f in EXIT_FLAGS]
        if bad:
            exits.append(("short_reg", f"売り側に {'・'.join(bad)}"))
        if "注意喚起" in sh["flags"]:
            warns.append(("caution", "売り側に日証金の注意喚起"))
        remain_cal = max(max_hold - held, 0) * c["calendar_per_trading"] / 365
        projected = gyaku * short_notional * (cal + remain_cal)
        if edge > 0 and projected > sl["gyakuhibu_edge_ratio"] * edge:
            exits.append(("gyakuhibu", f"コスト：逆日歩の見込み {projected * 100:.2f}% が取れる幅の {sl['gyakuhibu_edge_ratio']:.0%} を超過"))

    yen = None
    if p.get("long_qty") and p.get("short_qty") and p.get("long_price") and p.get("short_price"):
        yen = round(float(p["long_qty"]) * (closes[long_] - float(p["long_price"]))
                    + float(p["short_qty"]) * (float(p["short_price"]) - closes[short]))

    kinds = {k for k, _ in exits}
    action = "take_profit" if kinds == {"take_profit"} else "stop" if kinds else "hold"
    return {
        "date": today.strftime("%Y-%m-%d"),
        "z": round(z_now, 2), "z_entry": round(z_entry, 2),
        "pnl_pct": round(net * 100, 2), "move_pct": round(move * 100, 2), "carry_pct": round(carry * 100, 2),
        "pnl_yen": yen,
        "held_days": held, "max_hold_days": max_hold,
        "tp_z": round(sl["z_exit"] * -dir_y, 2),
        "stop_z": round(-dir_y * (abs(z_entry) + sl["z_stop_add"]), 2),
        "money_stop_pct": round(-sl["money_multiplier"] * edge * 100, 2),
        "close": {long_: round(float(closes[long_]), 2), short: round(float(closes[short]), 2)},
        "action": action,
        "exits": [{"type": k, "msg": m} for k, m in exits],
        "warns": [{"type": k, "msg": m} for k, m in warns],
    }


def evaluate_momentum(p: dict, logp: pd.DataFrame, closes: pd.Series, info: pd.DataFrame, tdnet: pd.DataFrame, cfg: dict) -> dict:
    """順張り型：建ててからの最良の水準から trail だけ縮んだら損切り（追いかける損切り）、期限、イベント・規制。"""
    c = cfg["costs"]
    y, x, beta = p["y"], p["x"], float(p["beta"])
    dir_y = 1 if p["long"] == y else -1
    s = (logp[y] - beta * logp[x]).dropna()
    today = s.index[-1]
    s_entry = _at(s, p["entry_date"])
    path = s[s.index >= pd.Timestamp(p["entry_date"])]
    best = (path.max() if dir_y > 0 else path.min()) if len(path) else s_entry
    move = dir_y * (float(s.iloc[-1]) - s_entry)
    from_best = dir_y * (float(best) - float(s.iloc[-1]))
    held = int((s.index > pd.Timestamp(p["entry_date"])).sum())
    cal = held * c["calendar_per_trading"] / 365
    short, long_ = p["short"], p["long"]
    sh = info.loc[short] if short in info.index else None
    short_notional = 1.0 if short == y else abs(beta)
    long_notional = 1.0 if long_ == y else abs(beta)
    fee = c["lending_fee_seido"] if p.get("short_margin", "制度") == "制度" else c["lending_fee_ippan"]
    gyaku = float(sh["gyakuhibu_annual"]) if sh is not None else 0.0
    carry = (fee + gyaku * c["gyakuhibu_weight"]) * short_notional * cal
    if cfg["long"]["mode"] == "margin":
        carry += c["buy_interest"] * long_notional * cal
    net = move - carry
    trail = float(p["trail"])
    max_hold = int(p.get("time_stop_days", cfg["momentum"]["time_stop_days"]))

    exits, warns = [], []
    if from_best >= trail:
        exits.append(("trail", f"損切り（追いかける）：差が最良の水準から {from_best * 100:.2f}% 縮みました（損切り幅 {trail * 100:.2f}%）"))
    elif from_best >= trail * 0.7:
        warns.append(("near_trail", f"損切りラインに接近：最良の水準から {from_best * 100:.2f}% 縮み（損切り幅 {trail * 100:.2f}%）"))
    if held >= max_hold:
        exits.append(("stop_time", f"期限：保有 {held} 営業日（期限 {max_hold} 日）"))
    elif held >= max_hold - 3:
        warns.append(("near_time", f"期限まであと {max_hold - held} 営業日"))
    if len(tdnet):
        hits = tdnet[(tdnet["date"] > p["entry_date"]) & tdnet["code"].isin([y, x])]
        for _, h in hits.iterrows():
            item = ("event", f"開示：{h['code']} {h['date']}「{h['title']}」")
            (exits if cfg["stoploss"]["event_exit"] else warns).append(item)
    if sh is not None:
        bad = [f for f in sh["flags"] if f in EXIT_FLAGS]
        if bad:
            exits.append(("short_reg", f"売り側に {'・'.join(bad)}"))
        if "注意喚起" in sh["flags"]:
            warns.append(("caution", "売り側に日証金の注意喚起"))
    yen = None
    if p.get("long_qty") and p.get("short_qty") and p.get("long_price") and p.get("short_price"):
        yen = round(float(p["long_qty"]) * (closes[long_] - float(p["long_price"]))
                    + float(p["short_qty"]) * (float(p["short_price"]) - closes[short]))
    return {
        "kind": "momentum", "date": today.strftime("%Y-%m-%d"),
        "move_pct": round(move * 100, 2), "from_best_pct": round(from_best * 100, 2), "trail_pct": round(trail * 100, 2),
        "pnl_pct": round(net * 100, 2), "carry_pct": round(carry * 100, 2), "pnl_yen": yen,
        "held_days": held, "max_hold_days": max_hold,
        "close": {long_: round(float(closes[long_]), 2), short: round(float(closes[short]), 2)},
        "action": "stop" if exits else "hold",
        "exits": [{"type": k, "msg": m} for k, m in exits],
        "warns": [{"type": k, "msg": m} for k, m in warns],
    }


def notify(topic: str | None, p: dict, names: dict, r: dict, new: list[dict]) -> None:
    label = {"take_profit": "利確", "stop": "損切り", "hold": "注意"}[r["action"]]
    title = f"【{label}】{names.get(p['long'], p['long'])}買 / {names.get(p['short'], p['short'])}売"
    head = "順張り・" if r.get("kind") == "momentum" else ""
    title = f"【{head}{label}】" + title.split("】", 1)[1]
    now = f"差 {r['move_pct']:+.2f}%" if r.get("kind") == "momentum" else f"Z {r['z']}"
    body = "\n".join(x["msg"] for x in new) + f"\n{now}・損益 {r['pnl_pct']:+.2f}%・保有 {r['held_days']}日（{r['date']} 終値）"
    log.info("通知: %s / %s", title, body.replace("\n", " | "))
    if not topic:
        return
    try:
        requests.post("https://ntfy.sh/", timeout=30, json={
            "topic": topic, "title": title, "message": body,
            "tags": ["white_check_mark" if r["action"] == "take_profit" else "warning"],
            "priority": 4 if r["action"] != "hold" else 3,
            "click": f"{SITE}#pairs?id={p['pair']}",
        }).raise_for_status()
    except Exception as e:
        log.error("ntfy への送信に失敗: %s", e)


def main() -> int:
    setup_logging()
    ap = argparse.ArgumentParser()
    ap.add_argument("--positions", required=True)
    ap.add_argument("--status", required=True)
    ap.add_argument("--dry-run", action="store_true", help="通知を送らない")
    ap.add_argument("--history", default=None, help="毎日の状態を追記する CSV（既定：status と同じ場所の status_history.csv）")
    args = ap.parse_args()
    cfg = load_config()

    doc = json.loads(Path(args.positions).read_text(encoding="utf-8"))
    open_pos = [p for p in doc.get("positions", []) if p.get("status", "open") == "open"]
    status_path = Path(args.status)
    old = json.loads(status_path.read_text(encoding="utf-8")) if status_path.exists() else {}
    notified = set(old.get("notified", []))
    out = {"generated_at": pd.Timestamp.now(tz=TZ).isoformat(timespec="seconds"), "positions": {}, "notified": [],
           # 手仕舞いのサインが最初に出た日（実際の手仕舞いまでの遅れを測るため、手仕舞い済みになるまで持ち越す）
           "first_signal": {k: v for k, v in old.get("first_signal", {}).items()}}
    hist_path = Path(args.history) if args.history else status_path.with_name("status_history.csv")
    hist_rows = []
    if not open_pos:
        log.info("保有中のペアはありません")
        status_path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
        return 0

    codes = sorted({c for p in open_pos for c in (p["y"], p["x"])})
    adj, _, ratio = load_prices(codes, cfg["universe"]["history_days"], cfg["data_source"])
    logp = np.log(adj)
    closes = (adj / ratio).ffill().iloc[-1]
    info = short_info(pd.Series(codes), cfg)
    tdnet_path = STATE / "tdnet_hits.csv"
    tdnet = pd.read_csv(tdnet_path, dtype=str) if tdnet_path.exists() else pd.DataFrame(columns=["date", "code", "title"])
    names = {p[k]: p.get(f"{k}_name", p[k]) for p in open_pos for k in ("long", "short")}
    topic = None if args.dry_run else os.environ.get("NTFY_TOPIC")

    for p in open_pos:
        try:
            r = (evaluate_momentum if p.get("kind") == "momentum" else evaluate)(p, logp, closes, info, tdnet, cfg)
        except Exception as e:
            log.error("%s の判定に失敗: %s", p.get("id"), e)
            continue
        out["positions"][p["id"]] = r
        if r["action"] != "hold" and p["id"] not in out["first_signal"]:
            out["first_signal"][p["id"]] = {"date": r["date"], "action": r["action"], "types": [e["type"] for e in r["exits"]]}
        hist_rows.append({"date": r["date"], "id": p["id"], "kind": p.get("kind", "reversion"), "action": r["action"],
                          "pnl_pct": r["pnl_pct"], "pnl_yen": r.get("pnl_yen"), "z": r.get("z"), "move_pct": r.get("move_pct"),
                          "held_days": r["held_days"], "exits": "|".join(e["type"] for e in r["exits"])})
        keys = [f"{p['id']}:{s['type']}:{s['msg'] if s['type'] == 'event' else ''}" for s in r["exits"] + r["warns"]]
        new = [s for s, k in zip(r["exits"] + r["warns"], keys) if k not in notified]
        out["notified"].extend(keys)
        if new:
            notify(topic, p, names, r, new)
        log.info("%s: %s 損益 %+.2f%% %s", p["id"], f"Z {r['z']:.2f}" if "z" in r else f"差 {r['move_pct']:+.2f}%", r["pnl_pct"], r["action"])
    out["price_date"] = max((r["date"] for r in out["positions"].values()), default=None)
    # 保有中でなくなったペアの first_signal は消す（手仕舞いの記録側に残る）
    open_ids = {p["id"] for p in open_pos}
    out["first_signal"] = {k: v for k, v in out["first_signal"].items() if k in open_ids}
    if hist_rows:
        from common import append_csv
        log.info("状態の履歴に %d 行追記", append_csv(hist_path, pd.DataFrame(hist_rows), ["date", "id"]))
    # 手仕舞い済み・消えた条件のキーは捨てる（同じ条件が再び出たら、もう一度通知する）
    status_path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
