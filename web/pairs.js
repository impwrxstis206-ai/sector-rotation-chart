'use strict';

// ペアトレード・スクリーナーのタブ。日次バッチが書き出した pairs/ranking.json と pairs/detail/<ID>.json を表示するだけ（計算はしない）。
(() => {
  const $ = (s) => document.querySelector(s);
  const FILTER_KEY = 'sector-rotation-chart:pairs';

  const ps = {
    root: null,
    data: null,
    sortKey: 'score',
    sortDesc: true,
    s17: '',
    q: '',
    hideWarn: false,
    open: null,       // 詳細を開いているペアの ID
    detail: null,     // その detail json
    charts: [],
  };

  const pct = (v, d = 2) => (v > 0 ? '+' : '') + v.toFixed(d);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const name = (c) => ps.data.stocks[c]?.name || c;
  const tags = (list, cls = 'warn') => (list || []).map((f) => `<span class="tag ${cls}">${esc(f)}</span>`).join('');

  const KIND = { cluster: '業種横断', structural: '構造的' };
  // 表の見出し → 「見方」の節
  const HELP = {
    group: 'group', long: 'events', short: 'events', score: 'score', edge_pct: 'edge', cost_pct: 'cost',
    pass_rate: 'pass', pvalue: 'pvalue', half_life: 'hl', absz: 'z', beta: 'beta', beta_cv: 'betacv',
    short_risk: 'risk', n_events: 'events', bt_total: 'bt', corr: 'corr', held: 'positions',
  };

  // [見出し, ソートキー, セルの描画, 左寄せ, 説明]
  const COLS = [
    ['保有', 'held', (p) => `<input type="checkbox" class="pos-check" title="トレード中として記録"${window.positions?.isHeld(p.id) ? ' checked' : ''}>`],
    ['#', null, (p, i) => i + 1],
    ['業種', 'group', (p) => `${esc(p.group)}${KIND[p.kind] ? ` <span class="tag">${KIND[p.kind]}</span>` : ''}<span class="sub">${esc(p.sector17)}</span>`, true],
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
    ['イベント', 'n_events', (p) => tags(p.events) || '—', true],
    ['BT', 'bt_total', (p) => (p.bt ? `${pct(p.bt.total_pct, 1)}%<span class="sub">${p.bt.trades}回</span>` : '—'), false, 'バックテストの通算損益（参考）'],
    ['相関', 'corr', (p) => p.corr.toFixed(2)],
  ];

  function stock(code, side, flags) {
    const t = tags(flags);
    return `<span class="tag ${side}">${side === 'long' ? '買' : '売'}</span>${esc(name(code))}<span class="code">${code}</span>${t ? '<span class="sub">' + t + '</span>' : ''}`;
  }

  async function fetchJson(path) {
    const roots = ps.root != null ? [ps.root] : ['', '../'];
    for (const root of roots) {
      try {
        const r = await fetch(root + path, { cache: 'no-cache' });
        if (r.ok) { ps.root = root; return r.json(); }
      } catch (_) { /* 次の場所を試す */ }
    }
    throw new Error(`${path} が見つかりません`);
  }

  function rows() {
    const q = ps.q.trim().toLowerCase();
    let list = ps.data.pairs.map((p) => ({ ...p, absz: Math.abs(p.z), n_events: p.events.length, bt_total: p.bt ? p.bt.total_pct : -1e9,
      held: window.positions?.isHeld(p.id) ? 1 : 0 }));
    if (ps.s17) list = list.filter((p) => (p.s17_codes || [p.s17_code]).includes(Number(ps.s17)));
    if (ps.hideWarn) list = list.filter((p) => !p.short_flags.length && !p.long_flags.length && !p.events.length);
    if (q) list = list.filter((p) => [p.long, p.short].some((c) => c.toLowerCase().includes(q) || name(c).toLowerCase().includes(q)));
    const k = ps.sortKey, dir = ps.sortDesc ? -1 : 1;
    const val = (p) => (k === 'long' || k === 'short' ? name(p[k]) : p[k]);
    return list.sort((a, b) => (val(a) > val(b) ? dir : val(a) < val(b) ? -dir : 0));
  }

  function render() {
    const d = ps.data;
    $('#p-table thead').innerHTML = '<tr>' + COLS.map(([h, k, , left, title]) =>
      `<th class="${left ? 'l' : ''}${k === ps.sortKey ? ' sorted' : ''}" data-k="${k || ''}"${title ? ` title="${title}"` : ''}>${h}${k === ps.sortKey ? (ps.sortDesc ? ' ▼' : ' ▲') : ''}` +
      `${HELP[k] ? ` <button class="help-i" data-help="${HELP[k]}" title="${h}の説明">?</button>` : ''}</th>`).join('') + '</tr>';
    const list = rows();
    $('#p-table tbody').innerHTML = list.map((p, i) =>
      `<tr data-id="${p.id}"${p.id === ps.open ? ' class="sel"' : ''}>` + COLS.map(([, , f, left]) => `<td class="${left ? 'l' : ''}">${f(p, i)}</td>`).join('') + '</tr>').join('')
      || `<tr><td class="l" colspan="${COLS.length}">条件に合うペアはありません</td></tr>`;
    const s = d.summary;
    const rej = Object.entries(s.rejected).map(([k, v]) => `${k} ${v}`).join('、');
    const kinds = Object.entries(s.by_kind || {}).map(([k, v]) => `${KIND[k] || '業種内'} ${v}`).join('・');
    $('#p-info').innerHTML =
      `株価 <b>${d.price_date}</b> 時点（計算 ${d.generated_at.replace('T', ' ').slice(0, 16)}）｜ ` +
      `対象 ${s.universe} 銘柄で ${s.tested} 組を検定 → <b>${s.passed}</b> 組が合格${kinds ? `（${kinds}）` : ''}・表示 ${list.length} 組<br>` +
      `<span class="small">不合格の内訳：${rej || 'なし'}／ロング側：${d.params.long_mode === 'margin' ? '信用買い' : '現物'}／行をタップで詳細／` +
      `<button class="help-i" data-help="flow">?</button> 判定の流れ <button class="help-i" data-help="update">?</button> 更新タイミング</span>`;
  }

  // ---- 詳細画面 ----
  async function openDetail(id) {
    const p = ps.data.pairs.find((x) => x.id === id);
    if (!p) return;
    ps.open = id;
    render();
    const box = $('#p-detail');
    box.hidden = false;
    $('#d-title').innerHTML = `<span class="tag long">買</span>${esc(name(p.long))} <span class="tag short">売</span>${esc(name(p.short))}`;
    $('#d-summary').innerHTML =
      `スコア <b>${pct(p.score)}%</b>（取れる幅 ${p.edge_pct.toFixed(2)}% × 合格率 ${Math.round(p.pass_rate * 100)}% − コスト ${p.cost_pct.toFixed(2)}%）｜ ` +
      `Z ${p.z.toFixed(2)}・半減期 ${p.half_life}日・β ${p.beta.toFixed(3)}・p値 ${p.pvalue.toFixed(3)}・Hurst ${p.hurst.toFixed(2)}・` +
      `CUSUM ${p.cusum.toFixed(2)}（判定線 ${p.cusum_th?.toFixed(2) ?? '—'}）${tags(p.events)}`;
    const pl = p.plan;
    $('#d-plan').innerHTML = pl
      ? `<b>今日の終値で建てた場合の目安</b> <button class="help-i" data-help="stoploss">?</button>：` +
        `利確 Z ${pl.tp_z >= 0 ? '+' : ''}${pl.tp_z}（スプレッドが ${pl.tp_move_pct}% 戻る）／` +
        `損切り Z ${pl.stop_z}（さらに ${pl.stop_move_pct}% 開く）・損失 ${pl.money_stop_pct}%・${pl.time_stop_date}（${pl.time_stop_days}営業日）までに戻らなければ・関係の崩れ・開示`
      : '';
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    ps.detail = null;
    try {
      ps.detail = await fetchJson(`pairs/detail/${id}.json`);
    } catch (_) {
      $('#d-bt-stats').innerHTML = '<span class="warn">このペアの詳細データはありません（上位のペアだけ作成しています）</span>';
      disposeCharts();
      return;
    }
    if (ps.open === id) drawDetail();
  }

  function disposeCharts() {
    ps.charts.forEach((c) => c.dispose());
    ps.charts = [];
  }

  function base() {
    const muted = css('--muted');
    return {
      animation: false,
      textStyle: { color: css('--text') },
      grid: { left: 52, right: 52, top: 24, bottom: 36 },
      tooltip: { trigger: 'axis', confine: true, backgroundColor: css('--panel'), borderColor: css('--border'), textStyle: { color: css('--text'), fontSize: 12 } },
      xAxis: { type: 'category', axisLine: { lineStyle: { color: muted } }, axisLabel: { color: muted, hideOverlap: true } },
      yAxis: { type: 'value', scale: true, axisLabel: { color: muted }, splitLine: { lineStyle: { color: css('--grid') } } },
    };
  }

  function drawDetail() {
    const d = ps.detail;
    disposeCharts();
    const yN = name(d.y), xN = name(d.x);
    const accent = css('--accent'), pos = css('--pos'), neg = css('--neg'), muted = css('--muted');

    // スプレッド（% 表示、平均からの乖離）と ±1σ・±2σ
    const m = d.spread.mean, sd = d.spread.sd * 100;
    const band = (k, color, type) => ({ yAxis: k * sd, lineStyle: { color, type, width: 1 }, label: { formatter: k === 0 ? '平均' : `${k > 0 ? '+' : ''}${k}σ`, color } });
    const c1 = echarts.init($('#d-spread'));
    c1.setOption({
      ...base(),
      xAxis: { ...base().xAxis, data: d.spread.dates },
      yAxis: { ...base().yAxis, axisLabel: { color: muted, formatter: '{value}%' } },
      tooltip: { ...base().tooltip, valueFormatter: (v) => `${v.toFixed(2)}%（Z ${(v / sd).toFixed(2)}）` },
      series: [{
        name: `log(${yN}) − β·log(${xN})`, type: 'line', showSymbol: false, color: accent,
        data: d.spread.values.map((v) => +((v - m) * 100).toFixed(3)),
        markLine: { silent: true, symbol: 'none', data: [band(0, muted, 'solid'), band(1, muted, 'dashed'), band(-1, muted, 'dashed'), band(2, pos, 'dashed'), band(-2, neg, 'dashed')] },
      }],
    });

    // ローリングβ（線、左軸）と p 値（棒、右軸）
    const c2 = echarts.init($('#d-rolling'));
    c2.setOption({
      ...base(),
      grid: { left: 52, right: 84, top: 28, bottom: 36 },
      legend: { top: 0, textStyle: { color: muted }, data: ['β', 'p値'] },
      xAxis: { ...base().xAxis, data: d.rolling.dates },
      yAxis: [
        { ...base().yAxis },
        { type: 'value', min: 0, max: Math.max(0.1, ...d.rolling.pvalue), axisLabel: { color: muted }, splitLine: { show: false } },
      ],
      series: [
        { name: 'β', type: 'line', data: d.rolling.beta, color: accent, symbolSize: 6 },
        {
          name: 'p値', type: 'bar', yAxisIndex: 1, barMaxWidth: 18,
          data: d.rolling.pvalue.map((v) => ({ value: v, itemStyle: { color: v <= d.rolling.threshold ? pos : muted, opacity: 0.6 } })),
          markLine: { silent: true, symbol: 'none', data: [{ yAxis: d.rolling.threshold }], lineStyle: { color: pos, type: 'dashed' }, label: { formatter: `合格 ≤ ${d.rolling.threshold}`, color: pos } },
        },
      ],
    });
    ps.charts.push(c1, c2);

    // バックテスト
    const bt = d.backtest;
    if (!bt) {
      $('#d-bt-stats').innerHTML = '履歴が足りないためバックテストはありません';
      $('#d-trades').innerHTML = '';
      return;
    }
    const st = bt.stats, rule = bt.rule;
    $('#d-bt-stats').innerHTML =
      `通算 <b>${pct(st.total_pct)}%</b>・売買 ${st.trades} 回・勝率 ${st.win_rate == null ? '—' : Math.round(st.win_rate * 100) + '%'}・` +
      `最大ドローダウン ${st.max_dd_pct.toFixed(2)}%・平均保有 ${st.avg_days ?? '—'} 日` +
      (st.exits ? `<br>手仕舞いの内訳：${Object.entries(st.exits).map(([k, n]) => `${esc(k)} ${n}`).join('・')}` : '') +
      `<br><span class="small">ルール：|Z| ≥ ${rule.z_entry} で建て、Z が ${rule.z_exit} まで戻ったら利確。` +
      (rule.z_stop_add != null
        ? `損切りは |Z| が建てた時より ${rule.z_stop_add} 広がる・損失が取れる幅の ${rule.money_multiplier} 倍・保有が半減期の ${rule.time_multiplier} 倍・関係の崩れ（p 値 > ${rule.break_pvalue}）。保有中の Z は建てた時の β・標準偏差で固定。`
        : '') +
      `β等は直前 ${ps.data.params.formation_days} 日で推定し ${rule.refit_every} 日ごとに更新。損益は ${esc(yN)} の建玉金額に対する%</span>`;
    const c3 = echarts.init($('#d-equity'));
    c3.setOption({
      ...base(),
      xAxis: { ...base().xAxis, data: bt.dates },
      yAxis: { ...base().yAxis, axisLabel: { color: muted, formatter: '{value}%' } },
      tooltip: { ...base().tooltip, valueFormatter: (v) => `${v.toFixed(2)}%` },
      series: [{ name: '累積損益', type: 'line', showSymbol: false, color: st.total_pct >= 0 ? pos : neg, areaStyle: { opacity: 0.08 }, data: bt.equity_pct }],
    });
    ps.charts.push(c3);
    const legs = (dir) => (dir === 'スプレッド買い' ? `${esc(yN)} 買 / ${esc(xN)} 売` : `${esc(yN)} 売 / ${esc(xN)} 買`);
    $('#d-trades').innerHTML = '<tr><th>建て</th><th>手仕舞い</th><th style="text-align:left">売買</th><th>日数</th><th>損益</th><th>理由</th></tr>' +
      bt.trades.map((t) => `<tr><td>${t.in}</td><td>${t.out}</td><td style="text-align:left">${legs(t.dir)}</td><td>${t.days}</td>` +
        `<td class="${t.ret_pct >= 0 ? 'pos' : 'neg'}">${pct(t.ret_pct)}%</td><td>${t.reason}</td></tr>`).join('');
  }

  function closeDetail() {
    ps.open = null;
    ps.detail = null;
    disposeCharts();
    $('#p-detail').hidden = true;
    render();
  }

  function save() {
    try { localStorage.setItem(FILTER_KEY, JSON.stringify({ sortKey: ps.sortKey, sortDesc: ps.sortDesc, hideWarn: ps.hideWarn })); } catch (_) { /* 無視 */ }
  }

  async function open() {
    if (!ps.data) {
      try {
        ps.data = await fetchJson('pairs/ranking.json');
      } catch (e) {
        $('#p-info').innerHTML = `<span class="warn">${esc(e.message)}（日次バッチが未実行の可能性があります）</span>`;
        return;
      }
      const seen = new Map();
      for (const p of ps.data.pairs) {
        const codes = p.s17_codes || [p.s17_code];
        const names = p.sector17.split(' / ');
        codes.forEach((c, i) => { if (!seen.has(String(c)) && names.length === codes.length) seen.set(String(c), names[i]); });
        if (names.length === 1) codes.forEach((c) => { if (!seen.has(String(c))) seen.set(String(c), names[0]); });
      }
      $('#p-s17').innerHTML = '<option value="">すべて</option>' + [...seen].sort((a, b) => a[0] - b[0])
        .map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join('');
      window.positions?.init(ps.data, { render, openDetail });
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
      const q = new URLSearchParams(query || '');
      if (q.has('s17')) ps.s17 = q.get('s17');
      // #pairs?id=<ペアID> で詳細を直接開ける（ブックマーク・共有用）
      open().then(() => (q.has('id') && q.get('id') !== ps.open ? openDetail(q.get('id')) : ps.charts.forEach((c) => c.resize())));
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
  $('#p-table tbody').addEventListener('click', (e) => {
    const id = e.target.closest('tr')?.dataset.id;
    if (!id) return;
    if (e.target.classList.contains('pos-check')) {
      e.preventDefault();   // チェックの状態は記録の保存結果で決める
      window.positions?.toggle(ps.data.pairs.find((p) => p.id === id));
      return;
    }
    openDetail(id);
  });
  $('#d-close').addEventListener('click', closeDetail);
  $('#p-s17').addEventListener('change', (e) => {
    ps.s17 = e.target.value;
    history.replaceState(null, '', ps.s17 ? `#pairs?s17=${ps.s17}` : '#pairs');
    render();
  });
  $('#p-q').addEventListener('input', (e) => { ps.q = e.target.value; render(); });
  $('#p-hide-warn').addEventListener('change', (e) => { ps.hideWarn = e.target.checked; save(); render(); });
  $('#theme').addEventListener('click', () => setTimeout(() => { if (ps.detail) drawDetail(); }, 0));
  let rt;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => ps.charts.forEach((c) => c.resize()), 150); });
  window.addEventListener('hashchange', route);
  route();
})();
