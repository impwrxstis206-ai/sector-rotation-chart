'use strict';

// ペアトレード・スクリーナーのタブ。日次バッチが書き出した pairs/ranking.json と pairs/detail/<ID>.json を表示するだけ（計算はしない）。
(() => {
  const $ = (s) => document.querySelector(s);
  const FILTER_KEY = 'sector-rotation-chart:pairs';
  const SIZE_KEY = 'sector-rotation-chart:sizing';
  const UNIT = 100;            // 売買単位（株）
  const MARGIN_RATE = 0.3;     // 信用取引の委託保証金率（最低30%）
  let sizeCfg = { mode: 'amount', value: 2000000 };
  try { Object.assign(sizeCfg, JSON.parse(localStorage.getItem(SIZE_KEY) || '{}')); } catch (_) { /* 無視 */ }

  const ps = {
    root: null,
    data: null,
    sortKey: 'score',
    sortDesc: true,
    s17: '',
    q: '',
    hideWarn: false,
    applyEx: true,    // 除外ルールに当たる候補を隠す
    open: null,       // 詳細を開いているペアの ID
    detail: null,     // その detail json
    charts: [],
  };

  const pct = (v, d = 2) => (v > 0 ? '+' : '') + v.toFixed(d);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const name = (c) => ps.data.stocks[c]?.name || c;

  const KIND = { cluster: '業種横断', structural: '構造的' };
  // 表の見出し → 「見方」の節
  const HELP = {
    group: 'group', long: 'events', short: 'events', score: 'score', edge_pct: 'edge', cost_pct: 'cost',
    pass_rate: 'pass', pvalue: 'pvalue', half_life: 'hl', absz: 'z', beta: 'beta', beta_cv: 'betacv',
    short_risk: 'risk', n_events: 'events', bt_total: 'bt', corr: 'corr', held: 'positions', n_ex: 'sel',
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
    ['イベント', 'n_events', (p) => p.events.map((f) => window.evidence.tag(f, null, p.id)).join('') || '—', true],
    ['除外', 'n_ex', (p) => window.selectionUI.exTags(p.ex), true, '自動の除外ルールに当たった理由'],
    ['BT', 'bt_total', (p) => (p.bt ? `${pct(p.bt.total_pct, 1)}%<span class="sub">${p.bt.trades}回</span>` : '—'), false, 'バックテストの通算損益（参考）'],
    ['相関', 'corr', (p) => p.corr.toFixed(2)],
  ];

  function stock(code, side, flags) {
    const t = (flags || []).map((f) => window.evidence.tag(f, code)).join('');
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
    for (const p of list) { p.ex = window.selectionUI.exclusions(p, sizing(p), ps.data); p.n_ex = p.ex.length; }
    ps.nExcluded = list.filter((p) => p.n_ex).length;
    if (ps.applyEx) list = list.filter((p) => !p.n_ex);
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
      `<tr data-id="${p.id}" class="${p.id === ps.open ? 'sel' : ''}${p.n_ex ? ' excluded' : ''}">` + COLS.map(([, , f, left]) => `<td class="${left ? 'l' : ''}">${f(p, i)}</td>`).join('') + '</tr>').join('')
      || `<tr><td class="l" colspan="${COLS.length}">条件に合うペアはありません</td></tr>`;
    const s = d.summary;
    const rej = Object.entries(s.rejected).map(([k, v]) => `${k} ${v}`).join('、');
    const kinds = Object.entries(s.by_kind || {}).map(([k, v]) => `${KIND[k] || '業種内'} ${v}`).join('・');
    $('#p-info').innerHTML =
      `株価 <b>${d.price_date}</b> 時点（計算 ${d.generated_at.replace('T', ' ').slice(0, 16)}）｜ ` +
      `対象 ${s.universe} 銘柄で ${s.tested} 組を検定 → <b>${s.passed}</b> 組が合格${kinds ? `（${kinds}）` : ''}・除外ルールに当たる ${ps.nExcluded ?? 0} 組${ps.applyEx ? '（非表示）' : ''}・表示 ${list.length} 組<br>` +
      `<span class="small">不合格の内訳：${rej || 'なし'}／ロング側：${d.params.long_mode === 'margin' ? '信用買い' : '現物'}／行をタップで詳細／` +
      `<button class="help-i" data-help="flow">?</button> 判定の流れ <button class="help-i" data-help="update">?</button> 更新タイミング</span>`;
  }

  // ---- 建玉の株数 ----
  // スプレッド = log(y) − β·log(x) なので、y を1円建てたら x を β 円、逆向きに建てると共通の値動きが打ち消せる。
  // 株数は売買単位（100株）に切り下げ／四捨五入するため、実際の比率は β から少しずれる。
  function sizing(p) {
    const st = ps.data?.stocks || {};
    const py = st[p.y]?.close, px = st[p.x]?.close;
    if (!py || !px || !(sizeCfg.value > 0)) return null;
    const b = Math.abs(p.beta);
    // 損切り時の損失（y 建玉比）：乖離拡大と金額の損切りのうち先に当たる方＋コスト
    const lossPct = p.plan ? Math.min(p.plan.stop_move_pct, Math.abs(p.plan.money_stop_pct)) + p.cost_pct : null;
    const ny = sizeCfg.mode === 'risk' ? (lossPct ? sizeCfg.value / (lossPct / 100) : 0) : sizeCfg.value / (1 + b);
    const qy = Math.floor(ny / py / UNIT) * UNIT;
    if (qy === 0) return { tooSmall: true, minTotal: Math.round(py * UNIT * (1 + b)), minLoss: lossPct ? Math.round(py * UNIT * lossPct / 100) : null };
    const qx = Math.max(UNIT, Math.round((b * qy * py) / px / UNIT) * UNIT);
    const vy = qy * py, vx = qx * px;
    const q = { [p.y]: qy, [p.x]: qx }, v = { [p.y]: vy, [p.x]: vx };
    const longV = v[p.long], shortV = v[p.short];
    const marginLong = ps.data.params.long_mode === 'margin';
    return {
      qtyLong: q[p.long], qtyShort: q[p.short], valueLong: longV, valueShort: shortV,
      ratio: vx / vy, beta: b, err: (vx / vy - b) / b, vy,
      lossAtStop: lossPct ? vy * lossPct / 100 : null,
      // 利益側：利確まで戻ったとき（コスト控除後）と、合格率で割り引いた期待値（= スコア）
      gainAtTp: p.plan ? vy * (p.plan.tp_move_pct - p.cost_pct) / 100 : null,
      expected: vy * p.ev_pct / 100,
      cash: marginLong ? (longV + shortV) * MARGIN_RATE : longV + shortV * MARGIN_RATE,
      marginLong,
    };
  }
  window.pairsSizing = (row) => (ps.data ? sizing(row) : null);

  const yen = (v) => `${Math.round(v).toLocaleString('ja-JP')}円`;
  const man = (v) => (v >= 1e4 ? `約${(v / 1e4).toFixed(v >= 1e6 ? 0 : 1)}万円` : yen(v));

  function renderSize(p) {
    const box = $('#d-size');
    if (!box || !p) return;
    const s = sizing(p);
    const how = sizeCfg.mode === 'risk' ? `損切り時の損失 ${man(sizeCfg.value)} 以内` : `合計 ${man(sizeCfg.value)}`;
    if (!s) { box.innerHTML = ''; return; }
    if (s.tooSmall) {
      box.innerHTML = `<b>建玉の目安</b>（${how}）：金額が足りません。100株ずつでも合計 ${man(s.minTotal)}` +
        `${s.minLoss ? `（損切り時の損失 ${man(s.minLoss)}）` : ''} 必要です。上の「建玉」で金額を変えてください。`;
      return;
    }
    const warn = Math.abs(s.err) > 0.15 ? ` <span class="warn">100株単位の丸めで比率が β から ${Math.round(Math.abs(s.err) * 100)}% ずれています。金額を増やすとずれが小さくなります。</span>` : '';
    box.innerHTML = `<b>建玉の目安</b> <button class="help-i" data-help="size">?</button>（${how}）：` +
      `<span class="tag long">買</span>${esc(name(p.long))} <b>${s.qtyLong.toLocaleString()}株</b>（${man(s.valueLong)}）・` +
      `<span class="tag short">売</span>${esc(name(p.short))} <b>${s.qtyShort.toLocaleString()}株</b>（${man(s.valueShort)}）<br>` +
      rewardRisk(p, s) +
      `<span class="small">金額の比率 ${s.ratio.toFixed(2)}（β ${s.beta.toFixed(2)}、ずれ ${s.err >= 0 ? '+' : ''}${Math.round(s.err * 100)}%）・` +
      `必要資金の目安 ${man(s.cash)}（${s.marginLong ? '買い・売りとも信用' : '買いは現物'}、信用の保証金は${MARGIN_RATE * 100}%で計算。証券会社により最低保証金30万円など別の条件あり）</span>${warn}`;
  }

  // 損失と利益の見込み（金額）。過去の実績はバックテストの1回ごとの損益（y 建玉比%）を今の建玉額に換算する
  function rewardRisk(p, s) {
    const sgnYen = (v) => (v >= 0 ? '+' : '−') + man(Math.abs(v));
    const parts = [];
    if (s.gainAtTp != null) parts.push(`利確まで戻れば <b class="pos">${sgnYen(s.gainAtTp)}</b>`);
    if (s.lossAtStop != null) parts.push(`損切りに当たれば <b class="neg">−${man(s.lossAtStop)}</b>`);
    parts.push(`期待値 <b class="${s.expected >= 0 ? 'pos' : 'neg'}">${sgnYen(s.expected)}</b>（合格率 ${Math.round(p.pass_rate * 100)}% で割り引き）`);
    const rr = s.gainAtTp != null && s.lossAtStop ? `・利益と損失の比 ${(s.gainAtTp / s.lossAtStop).toFixed(2)}` : '';
    let hist = '';
    const tr = ps.detail && ps.detail.id === p.id && ps.detail.backtest ? ps.detail.backtest.trades.filter((t) => !t.reason.startsWith('期末')) : null;
    if (tr && tr.length >= 3) {
      const r = tr.map((t) => t.ret_pct).sort((a, b) => a - b);
      const q = (f) => { const i = (r.length - 1) * f, lo = Math.floor(i), hi = Math.ceil(i); return r[lo] + (r[hi] - r[lo]) * (i - lo); };
      const yen = (pctv) => sgnYen(s.vy * pctv / 100);
      hist = `<br><span class="small">過去の実績（このペアのバックテスト ${r.length} 回、今の建玉額に換算）：` +
        `中央値 <b>${yen(q(0.5))}</b>・真ん中の半分は ${yen(q(0.25))} 〜 ${yen(q(0.75))}・最悪 ${yen(r[0])}／最良 ${yen(r[r.length - 1])}` +
        `（選択バイアスで良く見えやすい）</span>`;
    } else if (ps.detail && ps.detail.id === p.id) {
      hist = '<br><span class="small">過去の実績：バックテストの売買が少ないため表示できません</span>';
    }
    return `${parts.join('・')}${rr}${hist}<br>`;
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
      `CUSUM ${p.cusum.toFixed(2)}（判定線 ${p.cusum_th?.toFixed(2) ?? '—'}）${p.events.map((f) => window.evidence.tag(f, null, p.id)).join('')}`;
    const pl = p.plan;
    $('#d-plan').innerHTML = pl
      ? `<b>今日の終値で建てた場合の目安</b> <button class="help-i" data-help="stoploss">?</button>：` +
        `利確 Z ${pl.tp_z >= 0 ? '+' : ''}${pl.tp_z}（スプレッドが ${pl.tp_move_pct}% 戻る）／` +
        `損切り Z ${pl.stop_z}（さらに ${pl.stop_move_pct}% 開く）・損失 ${pl.money_stop_pct}%・${pl.time_stop_date}（${pl.time_stop_days}営業日）までに戻らなければ・関係の崩れ・開示`
      : '';
    renderSize(p);
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    ps.detail = null;
    try {
      ps.detail = await fetchJson(`pairs/detail/${id}.json`);
    } catch (_) {
      $('#d-bt-stats').innerHTML = '<span class="warn">このペアの詳細データはありません（上位のペアだけ作成しています）</span>';
      disposeCharts();
      return;
    }
    if (ps.open === id) {
      renderSize(p);
      drawDetail();
    }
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

  // ---- グラフのかんたん解説（専門用語をなるべく使わず、開いているペアの数字で説明する） ----
  function guideHtml(p, d) {
    const L = esc(name(p.long)), S = esc(name(p.short));
    const Y = esc(name(p.y)), X = esc(name(p.x));
    const az = Math.abs(p.z);
    const gap = az >= 2 ? 'かなり開いています（めったに見ない水準）' : az >= 1 ? 'やや開いています' : 'いつもの範囲内です';
    const zSide = p.z >= 0 ? `${Y} が ${X} に比べて高め` : `${Y} が ${X} に比べて安め`;
    const sl = ps.data.config?.stoploss || {};

    let rollNow = '';
    if (d?.rolling) {
      const th = d.rolling.threshold, pv = d.rolling.pvalue, n = pv.length;
      const ok = pv.filter((v) => v <= th).length;
      const recent = pv.slice(-3).filter((v) => v <= th).length;
      rollNow = `過去 ${n} 回の期間のうち <b>${ok} 回</b>で「一緒に動く関係あり」でした。` +
        (recent === 3 ? '最近の3回もすべて関係ありで、関係は続いているようです。'
          : recent === 0 ? '<b>最近の3回はすべて関係なし</b>で、関係が弱まっている可能性があります。'
            : `最近の3回のうち ${recent} 回が関係ありです。`);
      const b = d.rolling.beta, mx = Math.max(...b), mn = Math.min(...b);
      rollNow += ` 比率（β）は ${mn.toFixed(2)}〜${mx.toFixed(2)} の間で動いており、` +
        ((mx - mn) / Math.abs(p.beta) > 0.3 ? '<b>ぶれが大きめ</b>です（株数の比率を決めにくい）。' : '比較的安定しています。');
    }

    let btNow = '';
    const bt = d?.backtest;
    if (bt) {
      const st = bt.stats;
      btNow = `通算 <b>${pct(st.total_pct)}%</b>・売買 ${st.trades} 回・勝った割合 ${st.win_rate == null ? '—' : Math.round(st.win_rate * 100) + '%'}・` +
        `いちばん大きく減ったとき ${st.max_dd_pct.toFixed(1)}%。` +
        (st.total_pct > 0 ? '過去はプラスでしたが、下の注意のとおり実際より良く見えている可能性があります。' : '過去のこのルールでは、利益が出ていませんでした。');
    }

    return `<div class="guide">
      <h3>このペアの考え方</h3>
      <p>${Y} と ${X} は、ふだんは似たような値動きをする2つの株です。ときどき片方だけが上がりすぎたり下がりすぎたりして2つの差が開きますが、しばらくすると<b>元の差に戻る</b>ことが多い、という性質を使います。</p>
      <p>今は <b>${S}</b> が <b>${L}</b> に比べて高くなりすぎているとみて、${S} を売り、${L} を買います。差が元に戻ったところで両方を手じまいして、その差の分の利益を狙います。相場全体が上がっても下がっても、両方を持っているので影響を受けにくいのが特徴です。</p>

      <h3>① 左上のグラフ：2つの株の「差」</h3>
      <ul>
        <li><b>青い線</b>は、${Y} と ${X} の値段の差です（値動きの大きさをそろえてから比べた差）。線が上にあるほど ${Y} が割高、下にあるほど ${X} が割高です。</li>
        <li>真ん中の <b>「平均」の線</b>が、いつもの差です。</li>
        <li><b>±1σ の点線</b>は「ふだんの振れ幅」です。たいていの日は、この中に収まります。</li>
        <li><b>±2σ の色付きの点線</b>は「めったに行かないほど離れた水準」です。線がこの外に出たときが、取引を考える目安です。</li>
        <li>線が平均の近くまで戻ってきたら、利益確定の目安です（今の設定では Z=${sl.z_exit ?? 0.5}、つまり平均の少し手前）。</li>
      </ul>
      <p class="now">いまの状態：右端で <b>${zSide}</b>（ふだんの振れ幅の ${az.toFixed(1)} 倍）。差は${gap}。</p>
      <p class="small muted">注意：線が ±2σ の外に出たまま長い間戻らないときは、2つの会社の関係そのもの（事業内容や業績の見通し）が変わってしまった可能性があります。</p>

      <h3>② 右上のグラフ：「一緒に動く関係」が続いているかのチェック</h3>
      <ul>
        <li>過去の期間を少しずつずらしながら、それぞれの期間で「2つの株が一緒に動く関係があったか」を調べた結果です。いちばん右が最近です。</li>
        <li><b>棒</b>（右の目盛り）は「関係の確かさの点数」で、<b>低いほど関係がはっきりしている</b>ことを示します。<b>赤い棒</b>は合格（点線より低い）、<b>灰色の棒</b>は不合格です。</li>
        <li><b>線</b>（左の目盛り）は、2つの株の値動きの大きさの比です。${Y} を1円分持つとき、${X} をいくら分持てば値動きを打ち消せるか、を表します。この比率で株数を決めています。線が大きく上下しているペアは、比率が安定していません。</li>
        <li>赤い棒が並んでいて、線がなだらかなペアほど、関係がしっかりしていて扱いやすいペアです。</li>
      </ul>
      ${rollNow ? `<p class="now">いまの状態：${rollNow}</p>` : ''}

      <h3>③ 下のグラフ：過去にこのルールで売買していたら</h3>
      <ul>
        <li>過去 約2年間、このペアを決めたルールで売り買いしていたら、損益がどう積み上がったかの試算です。<b>右肩上がりなら、過去は利益が出ていた</b>ことになります。</li>
        <li>毎回「その日までに分かっていたデータだけ」で判断した場合の計算で、後から分かったことは使っていません。売買の手数料や、株を借りて売る費用（貸株料・逆日歩）も差し引いています。</li>
        <li>ルール：差が ±2σ まで開いたら売り買いし、平均の近くまで戻ったら利益確定。逆にさらに開いたとき、長く戻らないとき、関係がなくなったときは損切りします。</li>
        <li>「売買の一覧」を開くと、いつ売り買いして、いつ・なぜ（利確・時間切れ・損切りなど）手じまったかが見られます。</li>
      </ul>
      ${btNow ? `<p class="now">このペアの結果：${btNow}</p>` : ''}
      <p class="small warn-note">注意：このペアは「今うまくいっている関係」だから候補に選ばれています。そのため過去の成績は、実際に売買した場合より良く見えがちです。また、上場廃止になった会社は試算に入っていません。参考程度に見てください。</p>

      <h3>④ 上の文字の欄</h3>
      <ul>
        <li><b>今日の終値で建てた場合の目安</b>：今日売り買いしたとすると、どこで利益確定し、どこで損切りするかの目安です。期限の日付までに差が戻らなければ、損切りします。</li>
        <li><b>建玉の目安</b>：何株ずつ売り買いすればよいかと、うまくいった場合・損切りになった場合の金額です。表の上の「建玉」で金額を変えられます。「過去の実績」の幅が、実際に起きやすい結果の目安です。</li>
        <li>オレンジ色のタグ（開示・注意喚起など）は、押すと理由と元の資料が見られます。</li>
      </ul>
      <p class="small muted">もっと詳しい計算方法は、右上の「？ 見方」から見られます。</p>
    </div>`;
  }

  function openGuide() {
    const p = ps.data?.pairs.find((x) => x.id === ps.open);
    if (!p) return;
    $('#ev-title').textContent = `グラフの見方：${name(p.long)} 買 / ${name(p.short)} 売`;
    $('#ev-body').innerHTML = guideHtml(p, ps.detail && ps.detail.id === p.id ? ps.detail : null);
    $('#ev-dialog').showModal();
    $('#ev-body').scrollTop = 0;
  }

  function closeDetail() {
    ps.open = null;
    ps.detail = null;
    disposeCharts();
    $('#p-detail').hidden = true;
    render();
  }

  function save() {
    try { localStorage.setItem(FILTER_KEY, JSON.stringify({ sortKey: ps.sortKey, sortDesc: ps.sortDesc, hideWarn: ps.hideWarn, applyEx: ps.applyEx })); } catch (_) { /* 無視 */ }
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
      window.evidence?.init(ps.data);
      window.positions?.init(ps.data, { render: () => {
        render();
        window.selectionUI.renderEval($('#p-eval'), 'reversion', ps.root);
        window.journal.render($('#p-journal'), 'reversion');
      }, openDetail });
      window.selectionUI.renderEval($('#p-eval'), 'reversion', ps.root);
      window.journal.render($('#p-journal'), 'reversion');
    }
    $('#p-s17').value = ps.s17;
    $('#p-disc-scope').value = window.selectionUI.scope();   // 順張り型タブで変えた場合に合わせる
    render();
  }

  // ---- タブ切替（#pairs?s17=15 のように業種で絞り込んで開ける） ----
  function route() {
    const [tab, query] = location.hash.replace('#', '').split('?');
    const cur = ['pairs', 'mom'].includes(tab) ? tab : 'rotation';
    const pairs = cur === 'pairs';
    $('#tab-rotation').hidden = cur !== 'rotation';
    $('#tab-pairs').hidden = cur !== 'pairs';
    $('#tab-mom').hidden = cur !== 'mom';
    for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.tab === cur);
    if (cur === 'mom') {
      // 順張り型は momentum.js が描く（momentum.js は後から読み込まれるので、最初の表示は少し待つ）
      setTimeout(() => window.momentum?.route(query), 0);
    } else if (pairs) {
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
  $('#p-apply-ex').checked = ps.applyEx;
  $('#p-apply-ex').addEventListener('change', (e) => { ps.applyEx = e.target.checked; save(); render(); });
  $('#p-disc-scope').value = window.selectionUI.scope();
  $('#p-disc-scope').addEventListener('change', (e) => {
    window.selectionUI.setScope(e.target.value);
    render();
    window.selectionUI.renderEval($('#p-eval'), 'reversion', ps.root);
  });
  $('#p-size-mode').value = sizeCfg.mode;
  $('#p-size-value').value = sizeCfg.value;
  const onSize = () => {
    sizeCfg = { mode: $('#p-size-mode').value, value: Number($('#p-size-value').value) || 0 };
    try { localStorage.setItem(SIZE_KEY, JSON.stringify(sizeCfg)); } catch (_) { /* 無視 */ }
    if (ps.open) renderSize(ps.data.pairs.find((x) => x.id === ps.open));
  };
  $('#p-size-mode').addEventListener('change', (e) => {
    $('#p-size-value').value = e.target.value === 'risk' ? 50000 : 2000000;   // 指定方法を変えたら、それらしい初期値にする
    onSize();
  });
  $('#p-size-value').addEventListener('change', onSize);

  $('#tabs').addEventListener('click', (e) => {
    const t = e.target.dataset.tab;
    if (t) location.hash = t === 'pairs' ? (ps.s17 ? `pairs?s17=${ps.s17}` : 'pairs') : t;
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
  $('#d-guide').addEventListener('click', openGuide);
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
