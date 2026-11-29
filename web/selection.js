'use strict';

// 候補から実際に売買するペアを選ぶための共通部品（収束型・順張り型の両タブで使う）。
// - exclusions：日次バッチの除外判定（開示・決算・権利落ち・売り側コスト・βのブレ）に、画面でしか判定できない
//   流動性（建玉が売買代金の何%か）と株数の丸めずれを足す
// - renderEval：毎日記録した候補のその後の成績（pairs/candidate_eval.json）を、保有の記録と突き合わせて比べる
(() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pct = (v, d = 2) => (v > 0 ? '+' : '') + Number(v).toFixed(d);
  let evalData = null;
  // 「重要な開示」の除外範囲：all＝すべての開示（業績修正を含む・既定）／structural＝TOB・増資・合併などの構造的な開示だけ
  const SCOPE_KEY = 'sector-rotation-chart:disclosure-scope';
  const scope = () => { try { return localStorage.getItem(SCOPE_KEY) || 'all'; } catch (_) { return 'all'; } };
  const setScope = (v) => { try { localStorage.setItem(SCOPE_KEY, v); } catch (_) { /* 保存できない環境 */ } };
  // 記録した候補の rules（| 区切り）から、今の範囲で除外になるルールだけを返す
  const effectiveRules = (rules) => {
    const rs = new Set(String(rules || '').split('|').filter(Boolean));
    if (scope() === 'structural' && !rs.has('disclosure_struct')) rs.delete('disclosure');
    rs.delete('disclosure_struct');
    return [...rs];
  };

  function exclusions(p, s, data) {
    const sel = data?.config?.selection;
    const out = (p.exclusions || []).filter((e) => !(e.rule === 'disclosure' && scope() === 'structural' && !e.structural));
    if (!sel || !s || s.tooSmall) return out;
    const st = data.stocks || {};
    if (sel.rules.liquidity) {
      for (const [side, code, v] of [['買', p.long, s.valueLong], ['売', p.short, s.valueShort]]) {
        const t = (st[code]?.turnover_mil || 0) * 1e6;
        if (t > 0 && v / t > sel.liquidity_max) out.push({ rule: 'liquidity', label: `流動性（${side}側の建玉が売買代金の ${(v / t * 100).toFixed(1)}%）` });
      }
    }
    if (sel.rules.rounding && Math.abs(s.err) > sel.rounding_max) {
      out.push({ rule: 'rounding', label: `株数の丸めずれ ${Math.round(Math.abs(s.err) * 100)}%` });
    }
    return out;
  }

  const exTags = (list) => (list.length ? list.map((e) => `<span class="tag ex-tag">${esc(e.label)}</span>`).join('') : '—');

  async function load(root) {
    if (evalData) return evalData;
    for (const r of root != null ? [root] : ['', '../']) {
      try {
        const res = await fetch(r + 'pairs/candidate_eval.json', { cache: 'no-cache' });
        if (res.ok) { evalData = await res.json(); return evalData; }
      } catch (_) { /* 次 */ }
    }
    return null;
  }

  function summarize(items) {
    const closed = items.filter((x) => x.status === 'closed');
    const r = closed.map((x) => x.ret_pct);
    const n = r.length;
    const mean = n ? r.reduce((a, b) => a + b, 0) / n : null;
    const sd = n > 1 ? Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : null;
    return { n: items.length, closed: n, open: items.length - n, avg_pct: mean, win_rate: n ? r.filter((x) => x > 0).length / n : null,
      ci95: sd != null ? [mean - 1.96 * sd / Math.sqrt(n), mean + 1.96 * sd / Math.sqrt(n)] : null };
  }

  const RULE_NAME = { disclosure: '重要な開示', earnings: '決算が近い', exdiv: '権利落ち', short_cost: '売り側のコスト', beta_unstable: 'βのブレ' };

  async function renderEval(box, kind, root) {
    const d = await load(root);
    const kindName = kind === 'momentum' ? '順張り型' : '収束型';
    if (!d || !d.groups[kind]) {
      box.innerHTML = `<h2>選定の評価 <button class="help-i" data-help="eval" data-help-tab="pairs">?</button></h2><p class="small muted">候補の記録はまだありません。毎日の候補を記録しはじめたところなので、成績が比べられるまで数週間〜数か月かかります。</p>`;
      return;
    }
    const items = d.items.filter((x) => x.kind === kind);
    // 保有の記録（非公開リポジトリ）と突き合わせて「選んだペア」を出す（同じペアで、記録の日から5日以内に建てたもの）
    const mine = window.positions?.all?.().filter((p) => (p.kind || 'reversion') === kind) || [];
    const picked = items.filter((x) => mine.some((p) => p.pair === x.id && Math.abs((new Date(p.entry_date) - new Date(x.date)) / 864e5) <= 7));
    const rows = [
      ['全候補', summarize(items)],
      ['除外ルールを通過', summarize(items.filter((x) => !effectiveRules(x.rules).length))],
      ['除外された', summarize(items.filter((x) => effectiveRules(x.rules).length))],
      ...Object.keys(RULE_NAME).filter((r) => items.some((x) => effectiveRules(x.rules).includes(r)))
        .map((r) => [`　除外：${RULE_NAME[r]}`, summarize(items.filter((x) => effectiveRules(x.rules).includes(r)))]),
      ...(window.positions?.connected?.() ? [['あなたが選んだペア', summarize(picked)]] : []),
    ];
    const cell = (s) => (s.closed ? `${pct(s.avg_pct)}%<span class="sub">${s.ci95 ? `${pct(s.ci95[0])}〜${pct(s.ci95[1])}` : '—'}</span>` : '—');
    box.innerHTML = `<h2>選定の評価（${kindName}） <button class="help-i" data-help="eval" data-help-tab="pairs">?</button></h2>
      <p class="small">重要な開示の範囲：<b>${scope() === 'structural' ? '構造的な開示だけ' : 'すべての開示（業績修正を含む）'}</b>。${d.since} から毎日記録した候補を、その日の終値で建ててルールどおりに手仕舞った場合の成績です（${d.price_date} 終値まで）。同じペアが続けて出た場合は、20営業日以上空いたものだけを新しい候補として数えています。</p>
      <div class="table-wrap"><table class="wf-table"><thead><tr><th class="l">グループ</th><th>候補数</th><th>決着</th><th>保有中</th><th>1回の平均（95%の範囲）</th><th>勝率</th></tr></thead>
      <tbody>${rows.map(([n, s]) => `<tr><td class="l">${n}</td><td>${s.n}</td><td>${s.closed}</td><td>${s.open}</td><td>${cell(s)}</td><td>${s.win_rate == null ? '—' : Math.round(s.win_rate * 100) + '%'}</td></tr>`).join('')}</tbody></table></div>
      <p class="small muted">「除外ルールを通過」が「全候補」より良く、「あなたが選んだペア」がさらに良ければ、選び方に価値がある可能性があります。決着した件数が少ないうちは差が偶然でも出るので、95%の範囲が重ならなくなるまでは判断を保留してください。損益は銘柄A の建玉に対する%で、逆日歩は含みません。</p>`;
  }

  window.selectionUI = { exclusions, exTags, renderEval, scope, setScope };
})();
