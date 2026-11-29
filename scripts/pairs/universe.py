"""① ユニバース：上場銘柄一覧（業種）＋ 貸借区分 ＋ 流動性 ＋ 規制・逆日歩のフラグ。"""
from __future__ import annotations

from io import BytesIO
from pathlib import Path

import numpy as np
import pandas as pd

from common import LATEST, ROOT, STATE, get, log

JPX_LIST = "https://www.jpx.co.jp/markets/statistics-equities/misc/tvdivq0000001vg2-att/data_j.xlsx"
# 画面のタグをクリックしたときに出す「元の資料」
SOURCE = {
    "seigen": ("日本証券金融（貸借取引の銘柄別制限措置）", "https://www.taisyaku.jp/restrictive.php"),
    "jpx_zoutanpo": ("日本取引所グループ（信用取引に関する規制）", "https://www.jpx.co.jp/markets/equities/margin-reg/index.html"),
    "jpx_hibi": ("日本取引所グループ（日々公表銘柄）", "https://www.jpx.co.jp/markets/equities/margin-daily/index.html"),
    "shina": ("日本証券金融（品貸料率一覧）", "https://www.taisyaku.jp/download/"),
    "zandaka": ("日本証券金融（銘柄別残高一覧）", "https://www.taisyaku.jp/download/"),
}


def listed(markets: list[str]) -> pd.DataFrame:
    """JPX の上場銘柄一覧（月次更新）。列は位置で読む：コード, 銘柄名, 市場区分, 33業種, 17業種。"""
    x = pd.read_excel(BytesIO(get(JPX_LIST)), dtype=str)
    df = pd.DataFrame({
        "code": x.iloc[:, 1].str.strip(),
        "name": x.iloc[:, 2].str.strip(),
        "market": x.iloc[:, 3].str.strip(),
        "s33_code": x.iloc[:, 4].str.strip(),
        "sector33": x.iloc[:, 5].str.strip(),
        "s17_code": x.iloc[:, 6].str.strip(),
        "sector17": x.iloc[:, 7].str.strip(),
    })
    df = df[df["market"].apply(lambda m: any(m.startswith(k) for k in markets))]
    return df[df["s17_code"].str.fullmatch(r"\d+")].reset_index(drop=True)


def _latest(name: str) -> pd.DataFrame:
    p = LATEST / f"{name}.csv"
    if not p.exists():
        log.warning("%s が無いため、その項目は判定しません", p.name)
        return pd.DataFrame()
    return pd.read_csv(p, dtype={"code": str})


def short_info(codes: pd.Series, cfg: dict) -> pd.DataFrame:
    """銘柄ごとの、ショート可否・規制フラグ・逆日歩リスクスコア。"""
    r = cfg["risk"]
    out = pd.DataFrame({"code": codes.values}).set_index("code")

    t = _latest("taishaku")
    out["taishaku"] = out.index.isin(t.loc[t["taishaku"].astype(str) == "True", "code"]) if len(t) else False
    gm_path = ROOT / cfg["short"]["general_margin_csv"]
    gm = pd.read_csv(gm_path, dtype=str) if gm_path.exists() else pd.DataFrame(columns=["code"])
    out["general"] = out.index.isin(gm["code"].str.strip())

    flags: dict[str, list[str]] = {c: [] for c in out.index}
    ev: dict[str, dict] = {c: {} for c in out.index}     # タグごとの根拠（画面でクリックしたときに表示）
    for name in ("seigen", "jpx_zoutanpo", "jpx_hibi"):
        for _, row in _latest(name).fillna("").iterrows():
            c = row["code"]
            if c in flags and row["measure"] not in flags[c]:
                flags[c].append(row["measure"])
                ev[c][row["measure"]] = {"source": SOURCE[name][0], "url": SOURCE[name][1], "measure": row["measure"],
                                        "detail": str(row["detail"]), "since": str(row["since"])}

    # 逆日歩（年率%換算）：1株あたり料率 ÷ 品貸日数 × 365 ÷ 価格
    sh = _latest("shina")
    rate = pd.Series(0.0, index=out.index)
    if len(sh):
        sh = sh.dropna(subset=["rate_yen"]).set_index("code")
        sh = sh[sh.index.isin(out.index)]
        per_day = sh["rate_yen"] / sh["days"].clip(lower=1)
        rate.loc[sh.index] = (per_day * 365 / sh["price"]).fillna(0)
        for c in sh.index[sh["rate_yen"] > 0]:
            flags[c].append("逆日歩発生中")
            row = sh.loc[c]
            num = lambda v, f=float: f(v) if v == v else None    # NaN は None
            ev[c]["逆日歩発生中"] = {
                "source": SOURCE["shina"][0], "url": SOURCE["shina"][1], "date": str(row["date"]),
                "rate_yen": float(row["rate_yen"]), "days": num(row["days"], int) or 1, "price": num(row["price"]),
                "annual_pct": round(float(rate.loc[c]) * 100, 2), "max_rate_yen": num(row["max_rate_yen"]),
                "excess_shares": num(row["excess_shares"], int),
            }
    out["gyakuhibu_annual"] = rate

    z = _latest("zandaka")
    out["loan_lend_ratio"] = np.nan
    if len(z):
        z = z.drop_duplicates("code", keep="last").set_index("code")
        z = z[z.index.isin(out.index)]
        ratio = z["loan"] / z["lend"].replace(0, np.nan)
        out.loc[ratio.index, "loan_lend_ratio"] = ratio
        for c in ratio.index[ratio < 1]:
            flags[c].append("貸借倍率1倍割れ")
            ev[c]["貸借倍率1倍割れ"] = {"source": SOURCE["zandaka"][0], "url": SOURCE["zandaka"][1],
                                      "date": str(z.at[c, "date"]), "loan": int(z.at[c, "loan"]), "lend": int(z.at[c, "lend"]),
                                      "ratio": round(float(ratio.loc[c]), 2)}

    # 蓄積した逆日歩履歴での発生頻度（記録日数に対する発生日数）
    hist_path = STATE / "shina_history.csv"
    freq = pd.Series(0.0, index=out.index)
    n_days = 0
    if hist_path.exists():
        h = pd.read_csv(hist_path, dtype={"code": str}, parse_dates=["date"])
        h = h[h["date"] >= h["date"].max() - pd.Timedelta(days=r["history_lookback_days"])]
        n_days = max(h["date"].nunique(), 1)
        cnt = h[h["rate_yen"] > 0].groupby("code")["date"].nunique()
        cnt = cnt[cnt.index.isin(out.index)]
        freq.loc[cnt.index] = cnt / n_days

    # 逆日歩の発生履歴（記録を始めてからの日数のうち何日発生したか）も根拠に付ける
    for c in out.index:
        if "逆日歩発生中" in ev[c]:
            ev[c]["逆日歩発生中"]["history"] = {"days": int(round(freq.loc[c] * n_days)), "recorded": n_days}
    out["flags"] = [flags[c] for c in out.index]
    out["evidence"] = [ev[c] for c in out.index]
    out["risk_score"] = (
        r["w_current"] * (rate > 0)
        + r["w_caution"] * out["flags"].apply(lambda f: "注意喚起" in f)
        + r["w_ratio"] * (out["loan_lend_ratio"] < 1)
        + r["w_history"] * freq
    ).round(1)
    return out


def liquidity(turnover: pd.DataFrame, days: int) -> pd.Series:
    """直近 days 日の平均売買代金（百万円）。"""
    return (turnover.tail(days).mean() / 1e6).round(1)
