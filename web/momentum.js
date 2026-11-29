'use strict';

// ペアトレード（順張り型）のタブ。日次バッチが書き出した pairs/momentum.json と pairs/detail/m-<ID>.json、
// 過去検証の結果 pairs/walkforward_momentum.json（収束型は pairs/walkforward.json）を表示するだけ（計算はしない）。
(() => {
  const $ = (s) => document.querySelector(s);
  const FILTER_KEY = 'sector-rotation-chart:mom';
  const SIZE_KEY = 'sector-rotation-chart:sizing';   // 建玉の指定は収束型と共通
  const UNIT = 100, MARGIN_RATE = 0.3;

  const ms = { root: null, data: null, sortKey: 'score', sortDesc: true, s17: '', q: '', hideWarn: false, applyEx: true, open: null, detail: null, charts: [], wf: null };
  let sizeCfg = { mode: 'amount', value: 2000000 };

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pct = (v, d = 2) => (v > 0 ? '+' : '') + Number(v).toFixed(d);
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const name = (c) => ms.data?.stocks?.[c]?.name || c;
  const man = (v) => (Math.abs(v) >= 1e4 ? `約${(Math.abs(v) / 1e4).toFixed(Math.abs(v) >= 1e6 ? 0 : 1)}万円` : `${Math.round(Math.abs(v)).toLocaleString('ja-JP')}円`);
  const sgnYen = (v) => (v >= 0 ? '+' : '−') + man(v);
  const evTag = (f, code, pairId) => window.evidence?.tag(f, code, pairId) || `<span class="tag warn">${esc(f)}</span>`;

  const HELP = { score: 'm-score', move_pct: 'm-move', move_long_pct: 'm-move', vr: 'm-vr', coint_p: 'm-coint', beta: 'm-beta',
    trail_pct: 'm-trail', cost_pct: 'm-cost', short_risk: 'risk', bt_total: 'm-bt', held: 'positions', group: 'm-flow', long: 'events', short: 'events', n_ex: 'sel' };

  const COLS = [
    ['保有', 'held', (p) => `<input type="checkbox" class="pos-check" title="トレード中として記録"${window.positions?.isHeld(p.id) ? ' checked' : ''}>`],
    ['#', null, (p, i) => i + 1],
    ['業種', 'group', (p) => `${esc(p.group)}<span class="sub">${esc(p.sector17)}</span>`, true],
    ['ロング', 'long', (p) => stock(p.long, 'long', p.long_flags), true],
    ['ショート', 'short', (p) => stock(p.short, 'short', p.short_flags) + `<span class="tag">${p.short_margin}</span>`, true],
    ['勢いZ', 'score', (p) => `<b>${p.score.toFixed(2)}</b>`, false, '60日で差がふだんの何倍開いたか'],
    ['60日の開き', 'move_pct', (p) => `${pct(p.move_pct, 1)}%`],
    ['120日の開き', 'move_long_pct', (p) => `${pct(p.move_long_pct, 1)}%`],
    ['持続しやすさ', 'vr', (p) => p.vr.toFixed(2)],
    ['関係の点数', 'coint_p', (p) => (p.coint_p == null ? '—' : p.coint_p.toFixed(2))],
    ['β', 'beta', (p) => p.beta.toFixed(2)],
    ['損切り幅', 'trail_pct', (p) => `${p.trail_pct.toFixed(1)}%`],
    ['コスト', 'cost_pct', (p) => `${p.cost_pct.toFixed(2)}%`],
    ['逆日歩', 'short_risk', (p) => String(Math.round(p.short_risk))],
    ['BT', 'bt_total', (p) => (p.bt ? `${pct(p.bt.total_pct, 1)}%<span class="sub">${p.bt.trades}回</span>` : '—')],
    ['除外', 'n_ex', (p) => window.selectionUI.exTags(p.ex), true],
  ];

  function stock(code, side, flags) {
    const t = (flags || []).map((f) => evTag(f, code)).join('');
    return `<span class="tag ${side}">${side === 'long' ? '買' : '売'}</span>${esc(name(code))}<span class="code">${code}</span>${t ? '<span class="sub">' + t + '</span>' : ''}`;
  }

  async function fetchJson(path) {
    for (const root of ms.root != null ? [ms.root] : ['', '../']) {
      try {
        const r = await fetch(root + path, { cache: 'no-cache' });
        if (r.ok) { ms.root = root; return r.json(); }
      } catch (_) { /* 次の場所を試す */ }
    }
    throw new Error(`${path} が見つかりません`);
  }

  function rows() {
    const q = ms.q.trim().toLowerCase();
    let list = ms.data.pairs.map((p) => ({ ...p, bt_total: p.bt ? p.bt.total_pct : -1e9, held: window.positions?.isHeld(p.id) ? 1 : 0 }));
    for (const p of list) { p.ex = window.selectionUI.exclusions(p, sizing(p), ms.data); p.n_ex = p.ex.length; }
    ms.nExcluded = list.filter((p) => p.n_ex).length;
    if (ms.applyEx) list = list.filter((p) => !p.n_ex);
    if (ms.s17) list = list.filter((p) => (p.s17_codes || []).includes(Number(ms.s17)));
    if (ms.hideWarn) list = list.filter((p) => !p.short_flags.length && !p.long_flags.length);
    if (q) list = list.filter((p) => [p.long, p.short].some((c) => c.toLowerCase().includes(q) || name(c).toLowerCase().includes(q)));
    const k = ms.sortKey, dir = ms.sortDesc ? -1 : 1;
    const val = (p) => (k === 'long' || k === 'short' ? name(p[k]) : p[k]);
    return list.sort((a, b) => (val(a) > val(b) ? dir : val(a) < val(b) ? -dir : 0));
  }

  function render() {
    const d = ms.data;
    $('#m-table thead').innerHTML = '<tr>' + COLS.map(([h, k, , left, title]) =>
      `<th class="${left ? 'l' : ''}${k === ms.sortKey ? ' sorted' : ''}" data-k="${k || ''}"${title ? ` title="${title}"` : ''}>${h}${k === ms.sortKey ? (ms.sortDesc ? ' ▼' : ' ▲') : ''}` +
      `${HELP[k] ? ` <button class="help-i" data-help="${HELP[k]}" data-help-tab="${['risk', 'events', 'positions', 'sel'].includes(HELP[k]) ? 'pairs' : 'mom'}">?</button>` : ''}</th>`).join('') + '</tr>';
    const list = rows();
    $('#m-table tbody').innerHTML = list.map((p, i) =>
      `<tr data-id="${p.id}" class="${p.id === ms.open ? 'sel' : ''}${p.n_ex ? ' excluded' : ''}">` + COLS.map(([, , f, left]) => `<td class="${left ? 'l' : ''}">${f(p, i)}</td>`).join('') + '</tr>').join('')
      || `<tr><td class="l" colspan="${COLS.length}">条件に合うペアはありません（勢いの条件を満たすペアは日によって少ないことがあります）</td></tr>`;
    const s = d.summary;
    const rej = Object.entries(s.rejected).map(([k, v]) => `${k} ${v}`).join('、');
    $('#m-info').innerHTML =
      `株価 <b>${d.price_date}</b> 時点（計算 ${d.generated_at.replace('T', ' ').slice(0, 16)}）｜ 対象 ${s.universe} 銘柄で ${s.tested} 組を調べ → <b>${s.passed}</b> 組が条件に合格・除外ルールに当たる ${ms.nExcluded ?? 0} 組${ms.applyEx ? '（非表示）' : ''}・表示 ${list.length} 組<br>` +
      `<span class="small">不合格の内訳：${rej || 'なし'}／行をタップで詳細／<button class="help-i" data-help="m-flow" data-help-tab="mom">?</button> 判定の流れ</span>`;
  }

  // ---- 過去検証（仕組み全体）の比較 ----
  async function renderWf() {
    const box = $('#m-wf');
    const [mom, rev] = await Promise.all([fetchJson('pairs/walkforward_momentum.json').catch(() => null), fetchJson('pairs/walkforward.json').catch(() => null)]);
    if (!mom && !rev) { box.innerHTML = '<p class="small muted">過去検証の結果はまだありません。</p>'; return; }
    const line = (kind, v) => {
      const seg = v.segments || {};
      const cell = (x) => (x ? `${pct(x.total_pct, 1)}%<span class="sub">1回 ${x.avg_trade_pct == null ? '—' : pct(x.avg_trade_pct)}%（${x.avg_trade_ci95 ? x.avg_trade_ci95.map((n) => pct(n)).join('〜') : '—'}）</span>` : '—');
      const ok = ['開発用', '確認用'].every((k) => seg[k] && seg[k].avg_trade_ci95 && seg[k].avg_trade_ci95[0] > 0);
      return `<tr><td class="l">${kind}</td><td class="l">${esc(v.name)}</td><td>${cell(seg['開発用'])}</td><td>${cell(seg['確認用'])}</td>` +
        `<td>${v.stats.trades}</td><td>${v.stats.win_rate == null ? '—' : Math.round(v.stats.win_rate * 100) + '%'}</td><td>${v.stats.max_dd_pct}%</td>` +
        `<td>${ok ? '<span class="tag act-tp">合格</span>' : '<span class="tag">不合格</span>'}</td></tr>`;
    };
    const trs = [...(mom?.variants || []).map((v) => line('順張り型', v)), ...(rev?.variants || []).map((v) => line('収束型', v))].join('');
    const b = (mom || rev).benchmark;
    const per = (mom || rev).period;
    box.innerHTML = `<h2>過去検証（仕組み全体） <button class="help-i" data-help="m-wf" data-help-tab="mom">?</button></h2>
      <p class="small">期間 ${per[0]} 〜 ${per[1]}・初期資金 ${((mom || rev).settings.initial_capital / 1e4).toFixed(0)}万円・最大 ${(mom || rev).settings.max_positions} ペア。各時点で「その日までのデータだけ」で選び、ルールどおり売買した試算です。
      開発用は ${(mom || rev).holdout_from ? `〜${(mom || rev).holdout_from.slice(0, 4) - 1}年` : '—'}、確認用は ${(mom || rev).holdout_from?.slice(0, 4) ?? '—'}年（条件の調整に使っていない期間）。
      参考：TOPIX を持ち続けた場合 ${pct(b.total_pct, 1)}%（最大の落ち込み ${b.max_dd_pct}%）</p>
      <div class="table-wrap"><table class="wf-table"><thead><tr><th class="l">方式</th><th class="l">条件</th><th>開発用</th><th>確認用</th><th>売買</th><th>勝率</th><th>最大の落ち込み</th><th>判定</th></tr></thead><tbody>${trs}</tbody></table></div>
      <p class="small muted">「1回」は1回の売買の平均損益と95%の範囲。合格＝開発用・確認用の両方で95%の範囲がプラスに収まること。上場廃止銘柄を含まない・逆日歩を0とみなすなど、実際より良く出やすい前提です。</p>`;
  }

  // ---- 建玉の株数 ----
  function sizing(p) {
    const st = ms.data?.stocks || {};
    const py = st[p.y]?.close, px = st[p.x]?.close;
    if (!py || !px || !(sizeCfg.value > 0)) return null;
    const b = Math.abs(p.beta);
    const lossPct = p.trail_pct + p.cost_pct;
    const ny = sizeCfg.mode === 'risk' ? sizeCfg.value / (lossPct / 100) : sizeCfg.value / (1 + b);
    const qy = Math.floor(ny / py / UNIT) * UNIT;
    if (qy === 0) return { tooSmall: true, minTotal: Math.round(py * UNIT * (1 + b)), minLoss: Math.round(py * UNIT * lossPct / 100) };
    const qx = Math.max(UNIT, Math.round((b * qy * py) / px / UNIT) * UNIT);
    const vy = qy * py, vx = qx * px;
    const q = { [p.y]: qy, [p.x]: qx }, v = { [p.y]: vy, [p.x]: vx };
    const marginLong = ms.data.params.long_mode === 'margin';
    return { qtyLong: q[p.long], qtyShort: q[p.short], valueLong: v[p.long], valueShort: v[p.short], ratio: vx / vy, beta: b,
      err: (vx / vy - b) / b, vy, lossAtStop: vy * lossPct / 100,
      cash: marginLong ? (vx + vy) * MARGIN_RATE : v[p.long] + v[p.short] * MARGIN_RATE, marginLong };
  }
  window.momSizing = (row) => (ms.data ? sizing(row) : null);

  function renderSize(p) {
    const s = sizing(p);
    const how = sizeCfg.mode === 'risk' ? `損切り時の損失 ${man(sizeCfg.value)} 以内` : `合計 ${man(sizeCfg.value)}`;
    if (!s) { $('#md-size').innerHTML = ''; return; }
    if (s.tooSmall) {
      $('#md-size').innerHTML = `<b>建玉の目安</b>（${how}）：金額が足りません。100株ずつでも合計 ${man(s.minTotal)}（損切り時の損失 ${man(s.minLoss)}）必要です。`;
      return;
    }
    let hist = '';
    const tr = ms.detail?.id === p.id ? ms.detail.backtest.trades.filter((t) => !t.reason.startsWith('期末')) : null;
    if (tr && tr.length >= 3) {
      const r = tr.map((t) => t.ret_pct).sort((a, b) => a - b);
      const q = (f) => { const i = (r.length - 1) * f, lo = Math.floor(i), hi = Math.ceil(i); return r[lo] + (r[hi] - r[lo]) * (i - lo); };
      const yen = (x) => sgnYen(s.vy * x / 100);
      hist = `<br><span class="small">過去の実績（このペアの試算 ${r.length} 回、今の建玉額に換算）：中央値 <b>${yen(q(0.5))}</b>・真ん中の半分は ${yen(q(0.25))} 〜 ${yen(q(0.75))}・最悪 ${yen(r[0])}／最良 ${yen(r[r.length - 1])}</span>`;
    } else if (ms.detail?.id === p.id) {
      hist = '<br><span class="small">過去の実績：このペアで条件を満たした回数が少ないため、幅は出せません（タブ上部の「過去検証」で方式全体の成績を見てください）</span>';
    }
    const warn = Math.abs(s.err) > 0.15 ? ` <span class="warn">100株単位の丸めで比率が β から ${Math.round(Math.abs(s.err) * 100)}% ずれています。</span>` : '';
    $('#md-size').innerHTML = `<b>建玉の目安</b> <button class="help-i" data-help="size" data-help-tab="pairs">?</button>（${how}）：` +
      `<span class="tag long">買</span>${esc(name(p.long))} <b>${s.qtyLong.toLocaleString()}株</b>（${man(s.valueLong)}）・` +
      `<span class="tag short">売</span>${esc(name(p.short))} <b>${s.qtyShort.toLocaleString()}株</b>（${man(s.valueShort)}）<br>` +
      `損切りに当たれば <b class="neg">−${man(s.lossAtStop)}</b>（建てた水準からすぐ損切り幅だけ戻った場合）・利益は勢いが続く限り伸び、上限は決めていません${hist}<br>` +
      `<span class="small">金額の比率 ${s.ratio.toFixed(2)}（β ${s.beta.toFixed(2)}）・必要資金の目安 ${man(s.cash)}（${s.marginLong ? '買い・売りとも信用' : '買いは現物'}、保証金30%で計算）</span>${warn}`;
  }

  // ---- 詳細画面 ----
  async function openDetail(id) {
    const p = ms.data.pairs.find((x) => x.id === id);
    if (!p) return;
    ms.open = id;
    render();
    $('#m-detail').hidden = false;
    $('#md-title').innerHTML = `<span class="tag long">買</span>${esc(name(p.long))} <span class="tag short">売</span>${esc(name(p.short))}`;
    $('#md-summary').innerHTML = `勢いZ <b>${p.momentum_z.toFixed(2)}</b>（60日で ${pct(p.move_pct, 1)}%、120日で ${pct(p.move_long_pct, 1)}% 開いた）｜ 持続しやすさ ${p.vr.toFixed(2)}・` +
      `関係の点数 ${p.coint_p == null ? '—' : p.coint_p.toFixed(2)}・β ${p.beta.toFixed(3)}・日々の振れ幅 ${p.sigma_pct.toFixed(2)}%`;
    $('#md-plan').innerHTML = `<b>今日の終値で建てた場合の目安</b>：差が今後の最良の水準から <b>${p.plan.trail_pct}%</b> 戻ったら損切り（追いかける損切り）／` +
      `${p.plan.time_stop_date}（${p.plan.time_stop_days}営業日）で期限／開示・規制が出たら手仕舞い`;
    renderSize(p);
    $('#m-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    ms.detail = null;
    try {
      ms.detail = await fetchJson(`pairs/detail/${id}.json`);
    } catch (_) {
      $('#md-bt-stats').innerHTML = '<span class="warn">このペアの詳細データはありません（上位のペアだけ作成しています）</span>';
      dispose();
      return;
    }
    if (ms.open === id) { renderSize(p); draw(); }
  }

  function dispose() { ms.charts.forEach((c) => c.dispose()); ms.charts = []; }

  function base() {
    const muted = css('--muted');
    return {
      animation: false, textStyle: { color: css('--text') },
      grid: { left: 52, right: 70, top: 28, bottom: 36 },
      tooltip: { trigger: 'axis', confine: true, backgroundColor: css('--panel'), borderColor: css('--border'), textStyle: { color: css('--text'), fontSize: 12 } },
      xAxis: { type: 'category', axisLine: { lineStyle: { color: muted } }, axisLabel: { color: muted, hideOverlap: true } },
      yAxis: { type: 'value', scale: true, axisLabel: { color: muted, formatter: '{value}%' }, splitLine: { lineStyle: { color: css('--grid') } } },
    };
  }

  function draw() {
    const d = ms.detail, p = ms.data.pairs.find((x) => x.id === ms.open);
    dispose();
    const accent = css('--accent'), pos = css('--pos'), neg = css('--neg'), muted = css('--muted');
    const yN = name(d.y), xN = name(d.x);
    const c1 = echarts.init($('#md-spread'));
    c1.setOption({
      ...base(),
      legend: { top: 0, textStyle: { color: muted } },
      xAxis: { ...base().xAxis, data: d.spread.dates },
      tooltip: { ...base().tooltip, valueFormatter: (v) => (v == null ? '—' : `${v.toFixed(2)}%`) },
      series: [
        { name: `差（${yN} − β×${xN}）`, type: 'line', showSymbol: false, color: accent, data: d.spread.values,
          markLine: { silent: true, symbol: 'none', data: [{ yAxis: d.spread.stop_level, lineStyle: { color: '#e8590c', type: 'dashed' }, label: { formatter: '損切り', color: '#e8590c' } }] } },
        { name: `${ms.data.config.momentum.ma_short}日平均`, type: 'line', showSymbol: false, color: pos, lineStyle: { width: 1 }, data: d.spread.ma_short },
        { name: `${ms.data.config.momentum.ma_long}日平均`, type: 'line', showSymbol: false, color: neg, lineStyle: { width: 1 }, data: d.spread.ma_long },
      ],
    });
    ms.charts.push(c1);
    const bt = d.backtest, st = bt.stats;
    $('#md-bt-stats').innerHTML = `通算 <b>${pct(st.total_pct)}%</b>・売買 ${st.trades} 回・勝率 ${st.win_rate == null ? '—' : Math.round(st.win_rate * 100) + '%'}・最大ドローダウン ${st.max_dd_pct.toFixed(2)}%・平均保有 ${st.avg_days ?? '—'} 日` +
      (Object.keys(st.exits).length ? `<br>手仕舞いの内訳：${Object.entries(st.exits).map(([k, n]) => `${esc(k)} ${n}`).join('・')}` : '') +
      `<br><span class="small">ルール：勢いZ が ${bt.rule.min_momentum_z} 以上で長い期間・移動平均の向きも揃ったら建て、最良の水準から振れ幅×√${bt.rule.trail_days}×${bt.rule.trail_sigma} 戻るか ${bt.rule.time_stop_days} 営業日で手仕舞い。損益は ${esc(yN)} の建玉金額に対する%</span>`;
    const c2 = echarts.init($('#md-equity'));
    c2.setOption({ ...base(), xAxis: { ...base().xAxis, data: bt.dates }, tooltip: { ...base().tooltip, valueFormatter: (v) => `${v.toFixed(2)}%` },
      series: [{ name: '累積損益', type: 'line', showSymbol: false, color: st.total_pct >= 0 ? pos : neg, areaStyle: { opacity: 0.08 }, data: bt.equity_pct }] });
    ms.charts.push(c2);
    const legs = (dir) => (dir === 'スプレッド買い' ? `${esc(yN)} 買 / ${esc(xN)} 売` : `${esc(yN)} 売 / ${esc(xN)} 買`);
    $('#md-trades').innerHTML = '<tr><th>建て</th><th>手仕舞い</th><th style="text-align:left">売買</th><th>日数</th><th>損益</th><th>理由</th></tr>' +
      bt.trades.map((t) => `<tr><td>${t.in}</td><td>${t.out}</td><td style="text-align:left">${legs(t.dir)}</td><td>${t.days}</td><td class="${t.ret_pct >= 0 ? 'pos' : 'neg'}">${pct(t.ret_pct)}%</td><td>${t.reason}</td></tr>`).join('');
  }

  function guide() {
    const p = ms.data.pairs.find((x) => x.id === ms.open);
    if (!p) return;
    const L = esc(name(p.long)), S = esc(name(p.short));
    const st = ms.detail?.id === p.id ? ms.detail.backtest.stats : null;
    $('#ev-title').textContent = `グラフの見方：${name(p.long)} 買 / ${name(p.short)} 売`;
    $('#ev-body').innerHTML = `<div class="guide">
      <h3>このペアの考え方（順張り）</h3>
      <p>${L} と ${S} は同じ業種の会社ですが、ここ数か月、<b>${L} が ${S} より強い状態が続いて</b>います。この差の開きがまだ続くとみて、強い ${L} を買い、弱い ${S} を売ります。2つを同時に持つので、相場全体や業種全体の上げ下げの影響は受けにくくなります。</p>
      <p>収束型（差が元に戻る方に賭ける）とは逆で、<b>差がさらに開けば利益、縮まれば損失</b>になります。利益確定の目標は決めず、勢いが止まって差が一定以上縮んだところで降ります。</p>
      <h3>① 上のグラフ：2つの株の「差」の推移</h3>
      <ul>
        <li><b>青い線</b>が差です（値動きの大きさをそろえて比べたもの）。線が上がっているほど ${esc(name(p.y))} が相対的に強くなっています。</li>
        <li><b>赤系の線</b>は最近${ms.data.config.momentum.ma_short}日、<b>青系の細い線</b>は最近${ms.data.config.momentum.ma_long}日の平均です。差が短い平均の外側にあり、短い平均が長い平均の外側にある＝勢いがそろっている状態が、建てる条件の一つです。</li>
        <li><b>オレンジの点線</b>は、今日建てた場合の損切りラインです。差がこれから伸びれば、ラインも一緒に引き上げます（追いかける損切り）。</li>
      </ul>
      <p class="now">いまの状態：60日で差が ${pct(p.move_pct, 1)}%、120日で ${pct(p.move_long_pct, 1)}% 開いています（ふだんの振れ幅の ${Math.abs(p.momentum_z).toFixed(1)} 倍の動き）。</p>
      <h3>② 下のグラフ：過去にこのルールで売買していたら</h3>
      <ul>
        <li>このペアだけを、同じルール（勢いがそろったら建て、最良の水準から一定以上戻ったら降りる）で売り買いしていた場合の損益の積み上がりです。</li>
        <li>毎回その日までに分かっていたデータだけで判断し、手数料や貸株料も引いています。</li>
        <li>順張りは「小さく何度か負けて、たまに大きく勝つ」形になりやすく、勝率は5割を下回っても不思議ではありません。</li>
      </ul>
      ${st ? `<p class="now">このペアの結果：通算 ${pct(st.total_pct)}%・売買 ${st.trades} 回。回数が少ないペアは、たまたまの結果の影響が大きいので、タブ上部の「過去検証（仕組み全体）」の成績も必ず見てください。</p>` : ''}
      <h3>③ 上の文字の欄</h3>
      <ul>
        <li><b>今日の終値で建てた場合の目安</b>：損切りの幅（最良の水準から何%戻ったら降りるか）と期限です。</li>
        <li><b>建玉の目安</b>：何株ずつ売り買いするかと、すぐ損切りになった場合の損失です。利益側は上限を決めていないので、金額の目標は出していません。</li>
      </ul>
      <p class="small muted">計算方法の詳細は右上の「？ 見方」から見られます。</p></div>`;
    $('#ev-dialog').showModal();
    $('#ev-body').scrollTop = 0;
  }

  function save() {
    try { localStorage.setItem(FILTER_KEY, JSON.stringify({ sortKey: ms.sortKey, sortDesc: ms.sortDesc, hideWarn: ms.hideWarn, applyEx: ms.applyEx })); } catch (_) { /* 無視 */ }
  }

  async function open(query) {
    try { Object.assign(sizeCfg, JSON.parse(localStorage.getItem(SIZE_KEY) || '{}')); } catch (_) { /* 無視 */ }
    $('#m-size-mode').value = sizeCfg.mode;
    $('#m-size-value').value = sizeCfg.value;
    if (!ms.data) {
      try {
        ms.data = await fetchJson('pairs/momentum.json');
      } catch (e) {
        $('#m-info').innerHTML = `<span class="warn">${esc(e.message)}（日次バッチが未実行の可能性があります）</span>`;
        return;
      }
      const seen = new Map(ms.data.pairs.map((p) => [String(p.s17_codes[0]), p.sector17]));
      $('#m-s17').innerHTML = '<option value="">すべて</option>' + [...seen].sort((a, b) => a[0] - b[0]).map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join('');
      window.evidence?.init(ms.data);
      window.positions?.init(ms.data, { render: () => {
        render();
        window.selectionUI.renderEval($('#m-eval'), 'momentum', ms.root);
        window.journal.render($('#m-journal'), 'momentum');
      }, openDetail }, 'momentum');
      window.journal.render($('#m-journal'), 'momentum');
      renderWf();
      window.selectionUI.renderEval($('#m-eval'), 'momentum', ms.root);
    }
    const q = new URLSearchParams(query || '');
    if (q.has('s17')) ms.s17 = q.get('s17');
    $('#m-s17').value = ms.s17;
    $('#m-disc-scope').value = window.selectionUI.scope();   // 収束型タブで変えた場合に合わせる
    render();
    if (q.has('id') && q.get('id') !== ms.open) openDetail(q.get('id'));
    else ms.charts.forEach((c) => c.resize());
  }

  try { Object.assign(ms, JSON.parse(localStorage.getItem(FILTER_KEY) || '{}')); } catch (_) { /* 無視 */ }
  $('#m-hide-warn').checked = ms.hideWarn;
  $('#m-apply-ex').checked = ms.applyEx;
  $('#m-apply-ex').addEventListener('change', (e) => { ms.applyEx = e.target.checked; save(); render(); });
  $('#m-disc-scope').value = window.selectionUI.scope();
  $('#m-disc-scope').addEventListener('change', (e) => {
    window.selectionUI.setScope(e.target.value);
    render();
    window.selectionUI.renderEval($('#m-eval'), 'momentum', ms.root);
  });
  try { Object.assign(sizeCfg, JSON.parse(localStorage.getItem(SIZE_KEY) || '{}')); } catch (_) { /* 無視 */ }
  $('#m-size-mode').value = sizeCfg.mode;
  $('#m-size-value').value = sizeCfg.value;
  const onSize = () => {
    sizeCfg = { mode: $('#m-size-mode').value, value: Number($('#m-size-value').value) || 0 };
    try { localStorage.setItem(SIZE_KEY, JSON.stringify(sizeCfg)); } catch (_) { /* 無視 */ }
    if (ms.open) renderSize(ms.data.pairs.find((x) => x.id === ms.open));
  };
  $('#m-size-mode').addEventListener('change', (e) => { $('#m-size-value').value = e.target.value === 'risk' ? 50000 : 2000000; onSize(); });
  $('#m-size-value').addEventListener('change', onSize);
  $('#m-table thead').addEventListener('click', (e) => {
    const k = e.target.closest('th')?.dataset.k;
    if (!k) return;
    ms.sortDesc = k === ms.sortKey ? !ms.sortDesc : !['coint_p', 'cost_pct', 'trail_pct', 'short_risk', 'group', 'long', 'short'].includes(k);
    ms.sortKey = k;
    save();
    render();
  });
  $('#m-table tbody').addEventListener('click', (e) => {
    const id = e.target.closest('tr')?.dataset.id;
    if (!id) return;
    if (e.target.classList.contains('pos-check')) {
      e.preventDefault();
      window.positions?.toggle(ms.data.pairs.find((p) => p.id === id), 'momentum');
      return;
    }
    openDetail(id);
  });
  $('#md-close').addEventListener('click', () => { ms.open = null; ms.detail = null; dispose(); $('#m-detail').hidden = true; render(); });
  $('#md-guide').addEventListener('click', guide);
  $('#m-s17').addEventListener('change', (e) => { ms.s17 = e.target.value; history.replaceState(null, '', ms.s17 ? `#mom?s17=${ms.s17}` : '#mom'); render(); });
  $('#m-q').addEventListener('input', (e) => { ms.q = e.target.value; render(); });
  $('#m-hide-warn').addEventListener('change', (e) => { ms.hideWarn = e.target.checked; save(); render(); });
  $('#theme').addEventListener('click', () => setTimeout(() => { if (ms.detail) draw(); }, 0));
  let rt;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => ms.charts.forEach((c) => c.resize()), 150); });

  window.momentum = { route: open };
})();
