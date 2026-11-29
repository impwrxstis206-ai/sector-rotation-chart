"""② 候補ペアの生成。全銘柄の総当たりはせず、次の3つの経路で作った候補だけを検定する（多重検定対策）。

1. 業種内：設定した業種区分（既定は33業種）の中の組み合わせ
2. クラスタ：日次リターンの PCA ローディングを OPTICS でクラスタリングし、同じクラスタの業種をまたぐ組み合わせ
3. 構造的ペア：config/structural_pairs.csv の手入力（親子上場など）。相関の足切りをしない
"""
from __future__ import annotations

from itertools import combinations

import numpy as np
import pandas as pd

from common import ROOT, log


def _returns(logp: pd.DataFrame, window: int) -> pd.DataFrame:
    return logp.tail(window + 1).diff().iloc[1:]


def clusters(ret: pd.DataFrame, cc: dict) -> dict[str, list[str]]:
    from sklearn.cluster import OPTICS
    from sklearn.decomposition import PCA
    from sklearn.preprocessing import StandardScaler

    r = ret.dropna(axis=1)
    z = (r - r.mean()) / r.std()
    pca = PCA(n_components=min(cc["pca_components"], z.shape[1] - 1)).fit(z.values)
    loadings = StandardScaler().fit_transform(pca.components_.T)          # 銘柄 × 主成分
    labels = OPTICS(min_samples=cc["min_samples"], xi=cc["xi"]).fit(loadings).labels_
    out: dict[str, list[str]] = {}
    for lab in sorted(set(labels) - {-1}):
        members = list(r.columns[labels == lab])
        if len(members) <= cc["max_cluster_size"]:
            out[f"クラスタ{lab}"] = members
    log.info("クラスタ: %d 個（銘柄 %d、PCA の説明率 %.0f%%）", len(out), sum(map(len, out.values())),
             pca.explained_variance_ratio_.sum() * 100)
    return out


def candidates(logp: pd.DataFrame, meta: pd.DataFrame, cfg: dict) -> list[tuple[str, str, str, str, float]]:
    """(グループ名, 種類, 銘柄a, 銘柄b, 相関) のリスト。種類は sector / cluster / structural。"""
    g = cfg["groups"]
    W = cfg["stats"]["formation_days"]
    ret = _returns(logp, W)
    corr = ret.corr()
    key = "sector33" if g["by"] == "sector33" else "sector17"
    seen: set[frozenset] = set()
    out = []

    def add(group: str, kind: str, a: str, b: str, need_corr: bool) -> None:
        pair = frozenset((a, b))
        if a == b or pair in seen or a not in corr.columns or b not in corr.columns:
            return
        c = float(corr.at[a, b])
        if need_corr and not (c >= g["min_return_corr"]):
            return
        seen.add(pair)
        out.append((group, kind, a, b, c))

    # 3. 構造的ペア（最優先。同じ業種でもこちらの種類で載せる）
    sp = ROOT / g["structural_pairs_csv"]
    if sp.exists():
        for _, row in pd.read_csv(sp, dtype=str).dropna(subset=["code_a", "code_b"]).iterrows():
            a, b = row["code_a"].strip(), row["code_b"].strip()
            if a in meta.index and b in meta.index:
                add("構造的ペア", "structural", a, b, need_corr=False)
            else:
                log.warning("構造的ペア %s-%s はユニバース外（流動性・履歴の条件）のため検定しません", a, b)

    # 1. 業種内
    for grp, codes in meta.groupby(key).groups.items():
        for a, b in combinations(sorted(codes), 2):
            add(grp, "sector", a, b, need_corr=True)
    n_sector = len(out)

    # 2. クラスタ（業種をまたぐ組み合わせだけ。同じ業種のものは 1. で検定済み）
    if g["clustering"]["enabled"]:
        try:
            for name, members in clusters(ret, g["clustering"]).items():
                for a, b in combinations(sorted(members), 2):
                    if meta.at[a, key] != meta.at[b, key]:
                        add(name, "cluster", a, b, need_corr=True)
        except Exception as e:
            log.warning("クラスタリングに失敗（業種内の候補だけで続行）: %s", e)
    log.info("候補ペア: 業種内・構造的 %d 組、クラスタ（業種横断） %d 組", n_sector, len(out) - n_sector)
    return out
