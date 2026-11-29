"""日証金・JPX・TDnet から当日分を取得し、state/latest に保存、後から取れないものを state/*.csv に追記する。

- 日証金の公開CSVは「直近1日分」しか無いため、逆日歩・制限措置は毎日ここで蓄積しないと過去頻度が計算できない
- 取得に失敗した項目は前回の latest を残したまま続行する（他の項目は止めない）
"""
from __future__ import annotations

import re
import sys
from io import StringIO

import pandas as pd

from common import LATEST, STATE, append_csv, get, load_config, log, read_cp932_csv, setup_logging, today

TAISYAKU = "https://www.taisyaku.jp/data/"
JPX = "https://www.jpx.co.jp/markets/"
TDNET = "https://www.release.tdnet.info/inbs/I_list_{page:03d}_{date}.html"
TDNET_BASE = "https://www.release.tdnet.info/inbs/"


def _num(s: pd.Series) -> pd.Series:
    return pd.to_numeric(s.astype(str).str.replace(",", "").str.strip(), errors="coerce")


def taishaku_list() -> pd.DataFrame:
    """貸借取引対象銘柄。東証の区分 1=貸借銘柄（制度信用で売れる）、2=融資銘柄のみ。"""
    df = read_cp932_csv(get(TAISYAKU + "meigara.csv"), "貸借申込日")
    return pd.DataFrame({"code": df["コード"].str.strip(), "taishaku": df.iloc[:, 3].str.strip() == "1"})


def shina() -> pd.DataFrame:
    """品貸料率（逆日歩）。料率は1株あたりの円、'*****' は逆日歩なし。"""
    df = read_cp932_csv(get(TAISYAKU + "shina.csv"), "貸借申込日")
    rate = df["当日品貸料率（円）"].str.strip()
    return pd.DataFrame({
        "date": pd.to_datetime(df["貸借申込日"].str.strip(), format="%Y%m%d").dt.strftime("%Y-%m-%d"),
        "code": df["コード"].str.strip(),
        "rate_yen": _num(rate.where(rate != "*****")),
        "days": _num(df["当日品貸日数"].where(df["当日品貸日数"].str.strip() != "*****")),
        "max_rate_yen": _num(df["最高料率（円）"]),
        "price": _num(df["貸借値段（円）"]),
        "excess_shares": _num(df["貸株超過株数"]),
    })


def seigen() -> pd.DataFrame:
    """日証金の銘柄別制限措置（申込停止・注意喚起など）。"""
    df = read_cp932_csv(get(TAISYAKU + "seigenichiran.csv"), "銘柄コード")
    return pd.DataFrame({
        "code": df["銘柄コード"].str.strip(),
        "measure": df["実施措置"].str.strip(),
        "detail": df["実施内容"].str.strip(),
        "since": df["通知日・実施日"].str.strip(),
    }).query("code != ''")


def zandaka() -> pd.DataFrame:
    """銘柄別の融資・貸株残高。貸借倍率 = 融資残 ÷ 貸株残。"""
    raw = get(TAISYAKU + "zandaka.csv").decode("cp932", errors="replace")
    df = pd.read_csv(StringIO(raw), dtype=str)
    out = pd.DataFrame({
        "date": pd.to_datetime(df.iloc[:, 0]).dt.strftime("%Y-%m-%d"),
        "code": df.iloc[:, 2].str.strip(),
        "loan": _num(df.iloc[:, 9]),     # 融資残高（株）
        "lend": _num(df.iloc[:, 12]),    # 貸株残高（株）
    })
    return out


def jpx_table(path: str, kind: str) -> pd.DataFrame:
    """JPX の増担保規制 / 日々公表の HTML 表から、銘柄コードと日付を取る。
    表の1行目が見出し。「解除日」の表は解除済み銘柄の一覧なので読まない。"""
    html = get(JPX + path).decode("utf-8", errors="replace")
    frames = []
    for t in pd.read_html(StringIO(html), header=0):
        cols = [str(c).strip() for c in t.columns]
        if "コード" not in cols or "解除日" in cols:
            continue
        t.columns = cols
        date_col = next((c for c in cols if "日" in c), None)
        frames.append(pd.DataFrame({
            "code": t["コード"].astype(str).str.strip(),
            "measure": kind,
            "detail": t[cols[-1]].astype(str) if kind == "増担保" else "",
            "since": t[date_col].astype(str) if date_col else "",
        }))
    df = pd.concat(frames) if frames else pd.DataFrame(columns=["code", "measure", "detail", "since"])
    return df[df["code"].str.fullmatch(r"[0-9A-Z]{4}")]


def tdnet(date: str, keywords: list[str]) -> pd.DataFrame:
    """その日の適時開示のうち、タイトルがキーワードに一致するもの。"""
    ymd = date.replace("-", "")
    rows = []
    for page in range(1, 30):
        try:
            html = get(TDNET.format(page=page, date=ymd), retries=1).decode("utf-8", errors="replace")
        except RuntimeError:
            break
        found = re.findall(
            r'kjTime[^>]*>([^<]*)<.*?kjCode[^>]*>([^<]*)<.*?kjName[^>]*>([^<]*)<.*?kjTitle[^>]*>\s*<a[^>]*href="([^"]*)"[^>]*>([^<]*)<',
            html, re.S)
        if not found:
            break
        for tm, code, name, href, title in found:
            hit = [k for k in keywords if k in title]
            if hit:
                rows.append({"date": date, "time": tm.strip(), "code": code.strip()[:4], "name": name.strip(),
                             "title": title.strip(), "keywords": "|".join(hit), "url": TDNET_BASE + href.strip()})
    # PDF は TDnet に約1か月しか残らない（それ以降はリンク切れになる）
    return pd.DataFrame(rows, columns=["date", "time", "code", "name", "title", "keywords", "url"])


def backfill_tdnet(days: int, keywords: list[str]) -> None:
    """TDnet は約1か月さかのぼれるので、初回だけ過去分をまとめて取り込む。"""
    end = pd.Timestamp(today())
    for d in pd.bdate_range(end - pd.Timedelta(days=days), end):
        ds = d.strftime("%Y-%m-%d")
        n = append_csv(STATE / "tdnet_hits.csv", tdnet(ds, keywords), ["date", "time", "code", "title"])
        log.info("適時開示 %s: %d 行追記", ds, n)


def main() -> int:
    setup_logging()
    cfg = load_config()
    if "--tdnet-backfill" in sys.argv:
        backfill_tdnet(int(sys.argv[sys.argv.index("--tdnet-backfill") + 1]), cfg["events"]["tdnet_keywords"])
        return 0
    LATEST.mkdir(parents=True, exist_ok=True)
    date = today()
    jobs = {
        "taishaku": taishaku_list,
        "shina": shina,
        "seigen": seigen,
        "zandaka": zandaka,
        "jpx_zoutanpo": lambda: jpx_table("equities/margin-reg/index.html", "増担保"),
        "jpx_hibi": lambda: jpx_table("equities/margin-daily/index.html", "日々公表"),
        "tdnet": lambda: tdnet(date, cfg["events"]["tdnet_keywords"]),
    }
    got: dict[str, pd.DataFrame] = {}
    for name, fn in jobs.items():
        try:
            got[name] = fn()
            got[name].to_csv(LATEST / f"{name}.csv", index=False, encoding="utf-8")
            log.info("%s: %d 行", name, len(got[name]))
        except Exception as e:
            log.error("%s の取得に失敗（前回の latest を使う）: %s", name, e)

    # 後から取れないものを蓄積（逆日歩は「付いた銘柄」だけ。0.00 円＝0銭品貸も発生として記録）
    if "shina" in got:
        hit = got["shina"].dropna(subset=["rate_yen"])
        log.info("逆日歩履歴に %d 行追記", append_csv(STATE / "shina_history.csv", hit, ["date", "code"]))
    restr = [got[k].assign(seen=date) for k in ("seigen", "jpx_zoutanpo", "jpx_hibi") if k in got]
    if restr:
        log.info("規制履歴に %d 行追記",
                 append_csv(STATE / "restrictions_history.csv", pd.concat(restr), ["code", "measure", "since"]))
    if "tdnet" in got:
        log.info("適時開示に %d 行追記", append_csv(STATE / "tdnet_hits.csv", got["tdnet"], ["date", "time", "code", "title"]))
    return 0 if got else 1


if __name__ == "__main__":
    sys.exit(main())
