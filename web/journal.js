'use strict';

// 「あなたのトレードの検証」：保有の記録（非公開リポジトリの positions.json・status_history.csv）を集計して、
// 自分の判断が成績を上げているかを振り返る。集計はすべてこの端末のブラウザの中で行い、どこにも送らない。
(() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pct = (v, d = 2) => (v == null || Number.isNaN(v) ? '—' : (v > 0 ? '+' : '') + Number(v).toFixed(d) + '%');
  const yen = (v) => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(Math.round(v)).toLocaleString('ja-JP') + '円');
  const QUESTIONS = {
    similar: '事業・収益源が近い', cause: '乖離の原因を説明できる', temporary: '原因は一時的', checked: '決算・開示を確認した',
    strong: '強い側に業績の裏付け', weak: '弱い側に業績の裏付け', notone: '単発の材料ではない',
  };
  let history = null;

  // 平日の数（祝日は考慮しない）
  function bdays(a, b) {
    if (!a || !b) return null;
    let n = 0;
    const d = new Date(a), e = new Date(b);
    const sign = d <= e ? 1 : -1;
    const [lo, hi] = sign > 0 ? [d, e] : [e, d];
    for (const x = new Date(lo); x < hi; x.setDate(x.getDate() + 1)) if (x.getDay() % 6) n++;
    return n * sign;
  }

  function enrich(p, evalItems, hist) {
    const rows = hist.filter((h) => h.id === p.id).map((h) => Number(h.pnl_pct)).filter((v) => !Number.isNaN(v));
    const mech = (evalItems || []).filter((x) => x.id === p.pair).sort((a, b) => Math.abs(bdays(a.date, p.entry_date)) - Math.abs(bdays(b.date, p.entry_date)))[0];
    const useMech = mech && Math.abs(bdays(mech.date, p.entry_date)) <= 5 ? mech : null;
    const ruleBasis = p.last_status?.pnl_pct ?? null;
    const sig = p.first_signal;
    const actual = p.realized_pct ?? ruleBasis;
    return {
      ...p, days: bdays(p.entry_date, p.exit_date), actual_pct: actual, rule_pct: ruleBasis,
      mech_pct: useMech?.ret_pct ?? null, mech_status: useMech?.status ?? null,
      mfe: rows.length ? Math.max(...rows) : null, mae: rows.length ? Math.min(...rows) : null,
      signal_delay: sig ? bdays(sig.date, p.exit_date) : null, signal_before_exit: Boolean(sig),
      win: (p.realized_yen ?? actual ?? 0) > 0,
    };
  }

  function group(list) {
    const v = list.map((t) => t.actual_pct).filter((x) => x != null);
    const yens = list.map((t) => t.realized_yen).filter((x) => x != null);
    return {
      n: list.length, win: list.length ? list.filter((t) => t.win).length / list.length : null,
      avg: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null,
      total_yen: yens.length ? yens.reduce((a, b) => a + b, 0) : null,
      days: list.length ? list.reduce((a, t) => a + (t.days || 0), 0) / list.length : null,
    };
  }

  const row = (label, g) => `<tr><td class="l">${label}</td><td>${g.n}</td><td>${g.win == null ? '—' : Math.round(g.win * 100) + '%'}</td>` +
    `<td>${pct(g.avg)}</td><td>${yen(g.total_yen)}</td><td>${g.days == null ? '—' : g.days.toFixed(1) + '日'}</td></tr>`;

  function csv(list) {
    const cols = ['id', 'kind', 'pair', 'long', 'long_name', 'short', 'short_name', 'entry_date', 'exit_date', 'days', 'long_price', 'short_price',
      'long_qty', 'short_qty', 'exit_long_price', 'exit_short_price', 'realized_yen', 'realized_pct', 'rule_pct', 'mech_pct', 'mfe', 'mae',
      'exit_reason', 'signal_delay', 'excluded_rules', 'disclosure_scope', 'checklist', 'entry_metrics', 'memo', 'exit_note'];
    const cell = (v) => {
      const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return '﻿' + [cols.join(','), ...list.map((t) => cols.map((c) => cell(t[c])).join(','))].join('\n');
  }

  async function render(box, kind) {
    const P = window.positions;
    if (!P?.connected?.()) {
      box.innerHTML = `<h2>あなたのトレードの検証 <button class="help-i" data-help="journal" data-help-tab="pairs">?</button></h2>
        <p class="small muted">保有の記録に接続すると（「保有中のペア」の「設定」）、手仕舞ったトレードを集計して、自分の判断が成績を上げているかを振り返れます。</p>`;
      return;
    }
    if (!history) history = await P.history();
    const evalData = await fetch((window.__pairsRoot || '') + 'pairs/candidate_eval.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      || await fetch('../pairs/candidate_eval.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const all = P.all().filter((p) => (p.kind || 'reversion') === kind);
    const closed = all.filter((p) => p.status === 'closed').map((p) => enrich(p, evalData?.items, history));
    const openN = all.length - closed.length;
    const kindName = kind === 'momentum' ? '順張り型' : '収束型';
    if (!closed.length) {
      box.innerHTML = `<h2>あなたのトレードの検証（${kindName}） <button class="help-i" data-help="journal" data-help-tab="pairs">?</button></h2>
        <p class="small muted">手仕舞ったトレードはまだありません（保有中 ${openN} 件）。手仕舞ったら「手仕舞いを記録」で手仕舞い値と理由を入れてください。</p>`;
      return;
    }
    const groups = [['全体', closed]];
    for (const r of [...new Set(closed.map((t) => t.exit_reason || '（未入力）'))]) groups.push([`　理由：${r}`, closed.filter((t) => (t.exit_reason || '（未入力）') === r)]);
    groups.push(['除外ルールに当たっていなかった', closed.filter((t) => !t.excluded_rules?.length)]);
    groups.push(['除外ルールに当たっていた', closed.filter((t) => t.excluded_rules?.length)]);
    for (const k of Object.keys(QUESTIONS)) {
      const ans = closed.filter((t) => t.checklist && k in t.checklist);
      if (!ans.length) continue;
      groups.push([`チェック「${QUESTIONS[k]}」はい`, ans.filter((t) => t.checklist[k] === 'はい')]);
      groups.push([`チェック「${QUESTIONS[k]}」いいえ・不明`, ans.filter((t) => t.checklist[k] !== 'はい')]);
    }
    const delays = closed.filter((t) => t.signal_delay != null).map((t) => t.signal_delay);
    const beforeSig = closed.filter((t) => !t.signal_before_exit).length;
    const mechPairs = closed.filter((t) => t.mech_pct != null && t.rule_pct != null);
    const mechDiff = mechPairs.length ? mechPairs.reduce((a, t) => a + (t.rule_pct - t.mech_pct), 0) / mechPairs.length : null;

    box.innerHTML = `<h2>あなたのトレードの検証（${kindName}） <button class="help-i" data-help="journal" data-help-tab="pairs">?</button>
        <button class="j-csv" data-kind="${kind}">CSV で書き出す</button></h2>
      <p class="small">手仕舞った ${closed.length} 件（保有中 ${openN} 件）。損益は、株数と約定値を入れたものは実際の金額、無いものはスプレッド基準の%です。</p>
      <div class="table-wrap"><table class="wf-table"><thead><tr><th class="l">グループ</th><th>件数</th><th>勝率</th><th>平均損益</th><th>合計（円）</th><th>平均保有</th></tr></thead>
      <tbody>${groups.filter(([, l]) => l.length).map(([n, l]) => row(n, group(l))).join('')}</tbody></table></div>
      <p class="small"><b>ルールの守り具合</b>：サインが出てから手仕舞いまで平均 ${delays.length ? (delays.reduce((a, b) => a + b, 0) / delays.length).toFixed(1) : '—'} 営業日（${delays.length} 件）・サインが出る前に手仕舞った ${beforeSig} 件。
      <b>機械的に売買した場合との差</b>：${mechDiff == null ? '比べられるトレードがまだありません' : `あなたの結果 − 同じ日にルールどおり売買した場合 ＝ 平均 ${pct(mechDiff)}（${mechPairs.length} 件、スプレッド基準）`}</p>
      <details class="trades"><summary>トレードの一覧</summary><div class="table-wrap"><table class="wf-table">
        <thead><tr><th class="l">建て</th><th class="l">手仕舞い</th><th class="l">ペア</th><th>日数</th><th>実際</th><th>ルール基準</th><th>機械的</th><th>最大含み益／損</th><th class="l">理由</th><th>サインからの遅れ</th></tr></thead>
        <tbody>${closed.sort((a, b) => (a.exit_date < b.exit_date ? 1 : -1)).map((t) => `<tr><td class="l">${t.entry_date}</td><td class="l">${t.exit_date}</td>` +
          `<td class="l"><span class="tag long">買</span>${esc(t.long_name)} <span class="tag short">売</span>${esc(t.short_name)}</td><td>${t.days ?? '—'}</td>` +
          `<td>${t.realized_yen != null ? yen(t.realized_yen) + `<span class="sub">${pct(t.realized_pct)}</span>` : pct(t.actual_pct)}</td><td>${pct(t.rule_pct)}</td>` +
          `<td>${pct(t.mech_pct)}${t.mech_status === 'open' ? '<span class="sub">保有中</span>' : ''}</td><td>${pct(t.mfe)} ／ ${pct(t.mae)}</td>` +
          `<td class="l">${esc(t.exit_reason || '—')}</td><td>${t.signal_delay == null ? '—' : t.signal_delay + '日'}</td></tr>`).join('')}</tbody></table></div></details>
      <p class="small muted">件数が少ないうちは、グループの差は偶然でも大きく出ます。数十件たまるまでは傾向を見る程度にしてください。</p>`;
    box.querySelector('.j-csv').onclick = () => {
      const blob = new Blob([csv(closed)], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `trades_${kind}_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
  }

  window.journal = { render, reset: () => { history = null; } };
})();
