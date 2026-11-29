'use strict';

// ペアトレード・スクリーナーのタブ。日次バッチが書き出した pairs/ranking.json を表示するだけ（計算はしない）。
(() => {
  const $ = (s) => document.querySelector(s);
  const FILTER_KEY = 'sector-rotation-chart:pairs';

  const ps = {
    data: null,
    sortKey: 'score',
    sortDesc: true,
    s17: '',
    q: '',
    hideWarn: false,
  };

  const pct = (v, d = 2) => (v > 0 ? '+' : '') + v.toFixed(d);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // [見出し, ソートキー, セルの描画, 左寄せ, 説明]
  const COLS = [
    ['#', null, (p, i) => i + 1],
    ['業種', 'group', (p) => `${esc(p.group)}<span class="sub">${esc(p.sector17)}</span>`, true],
    ['ロング', 'long', (p) => stock(p.long, 'long', p.long_flags), true],
    ['ショート', 'short', (p) => stock(p.short, 'short', p.short_flags) + `<span class="tag">${p.short_margin}</span>`, true],
    ['スコア', 'score', (p) => `<b>${pct(p.score)}%</b>`, false, 'コスト控除後の期待リターン'],
    ['取れる幅', 'edge_pct', (p) => `${p.edge_pct.toFixed(2)}%`],
    ['コスト', 'cost_pct', (p) => `${p.cost_pct.toFixed(2)}%`],
    ['合格率', 'pass_rate', (p) => `${Math.round(p.pass_rate * 100)}%<span class="sub">${p.windows}窓</span>`],
    ['p値', 'pvalue', (p) => p.pvalue.toFixed(3)],
    ['半減期', 'half_life', (p) => `${p.half_life}日<span class="sub">保有${Math.round(p.hold_days)}日</span>`],
    ['Z', 'absz', (p) => p.z.toFixed(2)],
    ['β', 'beta', (p) => p.beta.toFixed(2)],
    ['βブレ', 'beta_cv', (p) => p.beta_cv.toFixed(2)],
    ['逆日歩', 'short_risk', (p) => String(Math.round(p.short_risk))],
    ['相関', 'corr', (p) => p.corr.toFixed(2)],
  ];

  function stock(code, side, flags) {
    const s = ps.data.stocks[code] || { name: code };
    const tags = (flags || []).map((f) => `<span class="tag warn">${esc(f)}</span>`).join('');
    return `<span class="tag ${side}">${side === 'long' ? '買' : '売'}</span>${esc(s.name)}<span class="code">${code}</span>${tags ? '<span class="sub">' + tags + '</span>' : ''}`;
  }

  async function load() {
    for (const root of ['', '../']) {
      try {
        const r = await fetch(root + 'pairs/ranking.json', { cache: 'no-cache' });
        if (r.ok) return r.json();
      } catch (_) { /* 次の場所を試す */ }
    }
    throw new Error('pairs/ranking.json が見つかりません（日次バッチが未実行の可能性があります）');
  }

  function rows() {
    const q = ps.q.trim().toLowerCase();
    let list = ps.data.pairs.map((p) => ({ ...p, absz: Math.abs(p.z) }));
    if (ps.s17) list = list.filter((p) => String(p.s17_code) === ps.s17);
    if (ps.hideWarn) list = list.filter((p) => !p.short_flags.length && !p.long_flags.length);
    if (q) {
      list = list.filter((p) => [p.long, p.short].some((c) =>
        c.toLowerCase().includes(q) || (ps.data.stocks[c]?.name || '').toLowerCase().includes(q)));
    }
    const k = ps.sortKey, dir = ps.sortDesc ? -1 : 1;
    const val = (p) => (k === 'long' || k === 'short' ? ps.data.stocks[p[k]]?.name || '' : p[k]);
    return list.sort((a, b) => (val(a) > val(b) ? dir : val(a) < val(b) ? -dir : 0));
  }

  function render() {
    const d = ps.data;
    $('#p-table thead').innerHTML = '<tr>' + COLS.map(([h, k, , left, title]) =>
      `<th class="${left ? 'l' : ''}${k === ps.sortKey ? ' sorted' : ''}" data-k="${k || ''}"${title ? ` title="${title}"` : ''}>${h}${k === ps.sortKey ? (ps.sortDesc ? ' ▼' : ' ▲') : ''}</th>`).join('') + '</tr>';
    const list = rows();
    $('#p-table tbody').innerHTML = list.map((p, i) =>
      '<tr>' + COLS.map(([, , f, left]) => `<td class="${left ? 'l' : ''}">${f(p, i)}</td>`).join('') + '</tr>').join('')
      || `<tr><td class="l" colspan="${COLS.length}">条件に合うペアはありません</td></tr>`;
    const s = d.summary;
    const rej = Object.entries(s.rejected).map(([k, v]) => `${k} ${v}`).join('、');
    $('#p-info').innerHTML =
      `株価 <b>${d.price_date}</b> 時点（計算 ${d.generated_at.replace('T', ' ').slice(0, 16)}）｜ ` +
      `対象 ${s.universe} 銘柄・${d.params.group_by === 'sector33' ? '33業種' : '17業種'}内で ${s.tested} 組を検定 → ` +
      `<b>${s.passed}</b> 組が合格（表示 ${list.length} 組）<br><span class="small">不合格の内訳：${rej || 'なし'}／` +
      `ロング側：${d.params.long_mode === 'margin' ? '信用買い' : '現物'}</span>`;
  }

  function save() {
    try { localStorage.setItem(FILTER_KEY, JSON.stringify({ sortKey: ps.sortKey, sortDesc: ps.sortDesc, hideWarn: ps.hideWarn })); } catch (_) { /* 無視 */ }
  }

  async function open() {
    if (!ps.data) {
      try {
        ps.data = await load();
      } catch (e) {
        $('#p-info').innerHTML = `<span class="warn">${esc(e.message)}</span>`;
        return;
      }
      const seen = new Map(ps.data.pairs.map((p) => [String(p.s17_code), p.sector17]));
      $('#p-s17').innerHTML = '<option value="">すべて</option>' + [...seen].sort((a, b) => a[0] - b[0])
        .map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join('');
    }
    $('#p-s17').value = ps.s17;
    render();
  }

  // ---- タブ切替（#pairs?s17=15 のように業種で絞り込んで開ける） ----
  function route() {
    const [tab, query] = location.hash.replace('#', '').split('?');
    const pairs = tab === 'pairs';
    $('#tab-rotation').hidden = pairs;
    $('#tab-pairs').hidden = !pairs;
    for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === (pairs ? 'pairs' : 'rotation'));
    if (pairs) {
      ps.s17 = new URLSearchParams(query || '').get('s17') || ps.s17;
      open();
    } else {
      window.dispatchEvent(new Event('resize'));   // 非表示中に崩れたグラフを描き直す
    }
  }

  try { Object.assign(ps, JSON.parse(localStorage.getItem(FILTER_KEY) || '{}')); } catch (_) { /* 無視 */ }
  $('#p-hide-warn').checked = ps.hideWarn;

  $('#tabs').addEventListener('click', (e) => {
    const t = e.target.dataset.tab;
    if (t) location.hash = t === 'pairs' ? (ps.s17 ? `pairs?s17=${ps.s17}` : 'pairs') : 'rotation';
  });
  $('#p-table thead').addEventListener('click', (e) => {
    const k = e.target.closest('th')?.dataset.k;
    if (!k) return;
    ps.sortDesc = k === ps.sortKey ? !ps.sortDesc : !['pvalue', 'half_life', 'cost_pct', 'beta_cv', 'short_risk', 'group', 'long', 'short'].includes(k);
    ps.sortKey = k;
    save();
    render();
  });
  $('#p-s17').addEventListener('change', (e) => {
    ps.s17 = e.target.value;
    history.replaceState(null, '', ps.s17 ? `#pairs?s17=${ps.s17}` : '#pairs');
    render();
  });
  $('#p-q').addEventListener('input', (e) => { ps.q = e.target.value; render(); });
  $('#p-hide-warn').addEventListener('change', (e) => { ps.hideWarn = e.target.checked; save(); render(); });
  window.addEventListener('hashchange', route);
  route();
})();
