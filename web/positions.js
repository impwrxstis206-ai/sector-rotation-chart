'use strict';

// 保有ペアの記録（非公開リポジトリの positions.json）と、判定結果（同じリポジトリの status.json）の表示。
// 書き込みには、そのリポジトリだけに権限を絞った GitHub のトークンを使い、この端末のブラウザにだけ保存する。
(() => {
  const $ = (s) => document.querySelector(s);
  const AUTH_KEY = 'sector-rotation-chart:positions-auth';
  const DEFAULT_REPO = 'impwrxstis206-ai/pair-positions';

  const pos = {
    auth: null,        // { token, repo }
    doc: null,         // positions.json の中身
    sha: null,
    status: null,      // status.json の中身
    sets: {},          // 種類 → ランキング（reversion: pairs/ranking.json、momentum: pairs/momentum.json）
    hooks: {},         // 種類 → { render, openDetail }
    error: null,
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const sgn = (v, d = 2) => (v > 0 ? '+' : '') + Number(v).toFixed(d);
  const todayJst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

  try { pos.auth = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); } catch (_) { pos.auth = null; }

  // ---- GitHub API ----
  async function api(path, opts = {}) {
    // 末尾に「/」が付くと GitHub が CORS の事前確認に 404 を返し、ブラウザが通信を止める（Failed to fetch）
    const r = await fetch(`https://api.github.com/repos/${pos.auth.repo}${path ? `/${path}` : ''}`, {
      ...opts,
      headers: { Authorization: `Bearer ${pos.auth.token}`, Accept: 'application/vnd.github+json', ...(opts.headers || {}) },
      cache: 'no-store',
    });
    if (!r.ok) {
      const e = new Error(`GitHub API ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return r.json();
  }
  const b64decode = (s) => decodeURIComponent(escape(atob(s.replace(/\n/g, ''))));
  const b64encode = (s) => btoa(unescape(encodeURIComponent(s)));

  async function getFile(name) {
    try {
      const f = await api(`contents/${name}`);
      return { json: JSON.parse(b64decode(f.content)), sha: f.sha };
    } catch (e) {
      if (e.status === 404) return { json: null, sha: null };
      throw e;
    }
  }

  async function load() {
    if (!pos.auth) return;
    try {
      const [p, s] = await Promise.all([getFile('positions.json'), getFile('status.json')]);
      pos.doc = p.json || { version: 1, positions: [] };
      pos.sha = p.sha;
      pos.status = s.json;
      pos.error = null;
    } catch (e) {
      pos.error = e.status === 401 ? 'トークンが無効です（期限切れの可能性）' : e.status === 404 ? 'リポジトリが見つかりません（名前かトークンの権限を確認してください）' : e.message;
    }
    renderPanel();
    rerender();
  }
  const rerender = () => Object.values(pos.hooks).forEach((h) => h.render?.());

  // 変更を加えて保存する。他の端末と同時に書いて衝突したら、読み直して1回だけやり直す
  async function save(mutate, message) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const doc = structuredClone(pos.doc || { version: 1, positions: [] });
      mutate(doc);
      try {
        const res = await api('contents/positions.json', {
          method: 'PUT',
          body: JSON.stringify({ message, content: b64encode(JSON.stringify(doc, null, 1)), ...(pos.sha ? { sha: pos.sha } : {}) }),
        });
        pos.doc = doc;
        pos.sha = res.content.sha;
        renderPanel();
        rerender();
        return true;
      } catch (e) {
        if ((e.status === 409 || e.status === 422) && attempt === 0) {
          const p = await getFile('positions.json');
          pos.doc = p.json || { version: 1, positions: [] };
          pos.sha = p.sha;
          continue;
        }
        alert(`保存できませんでした：${e.message}`);
        return false;
      }
    }
    return false;
  }

  const openPositions = () => (pos.doc?.positions || []).filter((p) => p.status === 'open');
  const heldFor = (pairId) => openPositions().find((p) => p.pair === pairId);
  const name = (code) => Object.values(pos.sets).map((d) => d?.stocks?.[code]?.name).find(Boolean) || code;
  const kindOf = (p) => p.kind || 'reversion';

  // ---- 保有中ペアの一覧 ----
  function renderPanel() {
    const html = panelHtml();
    document.querySelectorAll('.pos-panel').forEach((box) => { box.innerHTML = html; });
  }

  function panelHtml() {
    if (!pos.auth) {
      return `<div class="pos-head"><h2>保有中のペア</h2><button data-pos-setup>設定</button></div>
        <p class="small muted">表の「保有」にチェックを入れると、トレード中のペアを記録し、利確・損切りのタイミングを通知できます。最初に「設定」から接続してください。</p>`;
    }
    const list = openPositions();
    const st = pos.status;
    const when = st?.generated_at ? `最終判定 ${st.generated_at.replace('T', ' ').slice(0, 16)}（${st.price_date || '—'} 終値）` : 'まだ判定されていません';
    const rows = list.map((p) => {
      const s = st?.positions?.[p.id];
      const badge = !s ? '<span class="tag">未判定</span>'
        : s.action === 'take_profit' ? '<span class="tag act-tp">利確</span>'
          : s.action === 'stop' ? '<span class="tag act-stop">損切り</span>' : '<span class="tag">保有</span>';
      const msgs = s ? [...s.exits, ...s.warns].map((x) => `<li>${esc(x.msg)}</li>`).join('') : '';
      const kindTag = kindOf(p) === 'momentum' ? '<span class="tag">順張り</span>' : '<span class="tag">収束</span>';
      const nums = s && s.kind === 'momentum'
        ? `差の動き（建ててから）<b class="${s.pnl_pct >= 0 ? 'pos' : 'neg'}">${sgn(s.move_pct)}%</b>・最良から ${s.from_best_pct}% 戻り（損切り幅 ${s.trail_pct}%）｜ ` +
          `損益 <b class="${s.pnl_pct >= 0 ? 'pos' : 'neg'}">${sgn(s.pnl_pct)}%</b>${s.pnl_yen != null ? `（${sgn(s.pnl_yen, 0)}円）` : ''} ｜ 保有 ${s.held_days}/${s.max_hold_days} 営業日`
        : s
        ? `Z <b>${s.z.toFixed(2)}</b>（建て ${s.z_entry.toFixed(2)}・利確 ${s.tp_z}・損切り ${s.stop_z}）｜ 損益 <b class="${s.pnl_pct >= 0 ? 'pos' : 'neg'}">${sgn(s.pnl_pct)}%</b>` +
          `${s.pnl_yen != null ? `（${sgn(s.pnl_yen, 0)}円）` : ''}・金額の損切り線 ${s.money_stop_pct}% ｜ 保有 ${s.held_days}/${s.max_hold_days} 営業日`
        : '次回の自動判定（毎日の終値）で計算されます';
      return `<div class="pos-item">
        <div class="pos-line">${badge}${kindTag}<span class="tag long">買</span>${esc(p.long_name || name(p.long))}
          <span class="tag short">売</span>${esc(p.short_name || name(p.short))}
          <span class="small muted">${p.entry_date} 建て${p.checklist ? `・チェック はい ${Object.values(p.checklist).filter((v) => v === 'はい').length}/${Object.keys(p.checklist).length}` : ''}${p.excluded_rules?.length ? '・<span class="warn">除外ルールに当たる候補</span>' : ''}</span>
          <span class="pos-btns"><button data-pos-detail="${esc(p.pair)}" data-pos-kind="${kindOf(p)}">詳細</button><button data-pos-close="${esc(p.id)}">手仕舞いを記録</button></span></div>
        <div class="small">${nums}</div>${msgs ? `<ul class="small pos-msgs">${msgs}</ul>` : ''}
      </div>`;
    }).join('');
    return `<div class="pos-head"><h2>保有中のペア <button class="help-i" data-help="positions" data-help-tab="pairs">?</button></h2>
        <span class="small muted">${when}</span><button data-pos-setup>設定</button></div>
      ${pos.error ? `<p class="warn">${esc(pos.error)}</p>` : ''}
      ${rows || '<p class="small muted">保有中のペアはありません。表の「保有」にチェックを入れると記録できます。</p>'}`;
  }

  // ---- 設定（トークン） ----
  function openSettings() {
    $('#pos-token').value = pos.auth?.token || '';
    $('#pos-repo').value = pos.auth?.repo || DEFAULT_REPO;
    $('#pos-test').textContent = '';
    $('#pos-settings').showModal();
  }
  async function saveSettings(e) {
    e.preventDefault();
    const token = $('#pos-token').value.trim();
    const repo = $('#pos-repo').value.trim() || DEFAULT_REPO;
    if (!token) return;
    pos.auth = { token, repo };
    $('#pos-test').textContent = '接続を確認しています…';
    try {
      const r = await api('');
      if (!r.private) $('#pos-test').innerHTML = '<span class="warn">注意：このリポジトリは公開設定です。保有内容が誰でも見られます。</span>';
      try { localStorage.setItem(AUTH_KEY, JSON.stringify(pos.auth)); } catch (_) { /* 保存できない環境 */ }
      $('#pos-settings').close();
      await load();
    } catch (err) {
      $('#pos-test').innerHTML = `<span class="warn">接続できません（${err.status === 401 ? 'トークンが無効' : err.status === 404 ? 'リポジトリが見つからないか権限がありません' : esc(err.message)}）</span>`;
    }
  }
  function clearSettings() {
    try { localStorage.removeItem(AUTH_KEY); } catch (_) { /* 無視 */ }
    pos.auth = pos.doc = pos.status = null;
    $('#pos-settings').close();
    renderPanel();
    rerender();
  }

  // ---- 建てた記録 / 手仕舞いの記録 ----
  // 選んだ理由のチェックリスト（後で「選んだペア」の成績と突き合わせて、選び方を見直すため）
  const CHECKLIST = {
    reversion: [
      ['similar', '2社の事業内容・収益源は近いか'],
      ['cause', '今の乖離の原因を説明できるか'],
      ['temporary', 'その原因は一時的か（業績や事業内容の変化ではない）'],
      ['checked', '直近の決算・重要な開示を確認したか'],
    ],
    momentum: [
      ['strong', '強い側（買い）の強さに業績の裏付けがあるか（上方修正・増益など）'],
      ['weak', '弱い側（売り）の弱さに業績の裏付けがあるか（下方修正・減益など）'],
      ['notone', '単発のニュースや需給だけの動きではないか'],
      ['checked', '直近の決算・重要な開示を確認したか'],
    ],
  };
  const checklistHtml = (kind) => `<fieldset class="checklist"><legend>選んだ理由のチェック（任意）</legend>` +
    CHECKLIST[kind].map(([k, q]) => `<div class="cl-row"><span>${q}</span><span class="cl-opts">` +
      ['はい', 'いいえ', '不明'].map((v) => `<label><input type="radio" name="cl-${k}" value="${v}">${v}</label>`).join('') + '</span></div>').join('') +
    '</fieldset>';
  const EXIT_REASONS = ['ルールの利確サインに従った', 'ルールの損切りサインに従った', 'サインが出る前に裁量で手仕舞った',
    'サインが出た後、遅れて手仕舞った', 'その他'];
  let editing = null;
  function openEntry(row, kind) {
    const d = pos.sets[kind];
    editing = { mode: 'entry', row, kind };
    const sz = (kind === 'momentum' ? window.momSizing : window.pairsSizing)?.(row);
    const qL = sz && !sz.tooSmall ? sz.qtyLong : '', qS = sz && !sz.tooSmall ? sz.qtyShort : '';
    $('#pe-title').innerHTML = `記録：<span class="tag long">買</span>${esc(name(row.long))} <span class="tag short">売</span>${esc(name(row.short))}`;
    $('#pe-body').innerHTML = `
      <label>建てた日 <input type="date" id="pe-date" value="${todayJst()}" required></label>
      <div class="pe-grid">
        <label>買値（${esc(name(row.long))}） <input type="number" step="any" id="pe-lp" value="${d.stocks[row.long]?.close ?? ''}"></label>
        <label>株数 <input type="number" step="100" id="pe-lq" placeholder="任意" value="${qL}"></label>
        <label>売値（${esc(name(row.short))}） <input type="number" step="any" id="pe-sp" value="${d.stocks[row.short]?.close ?? ''}"></label>
        <label>株数 <input type="number" step="100" id="pe-sq" placeholder="任意" value="${qS}"></label>
      </div>
      <label>売り側の信用 <select id="pe-margin"><option${row.short_margin === '制度' ? ' selected' : ''}>制度</option><option${row.short_margin === '一般' ? ' selected' : ''}>一般</option></select></label>
      ${checklistHtml(kind)}
      <label>メモ <input type="text" id="pe-memo" placeholder="任意（選んだ理由など）"></label>
      <p class="small muted">価格の初期値は ${d.price_date} の終値、株数の初期値は「建玉」の指定から計算した目安です。株数まで入れると円での損益も出します。` +
      (kind === 'momentum'
        ? `β（${row.beta.toFixed(3)}）と損切り幅（${row.trail_pct}%）は今日のランキングの値で固定し、追いかける損切り・期限（${row.plan.time_stop_days}営業日）の判定に使います。</p>`
        : `β（${row.beta.toFixed(3)}）・標準偏差・半減期（${row.half_life}日）は今日のランキングの値で固定し、Z・損切り判定に使います。</p>`);
    $('#pos-entry').showModal();
  }
  function openClose(p) {
    editing = { mode: 'close', p };
    $('#pe-title').innerHTML = `手仕舞い：<span class="tag long">買</span>${esc(p.long_name || name(p.long))} <span class="tag short">売</span>${esc(p.short_name || name(p.short))}`;
    const st = pos.status?.positions?.[p.id];
    const sig = pos.status?.first_signal?.[p.id];
    const lastClose = (code) => st?.close?.[code] ?? Object.values(pos.sets).map((d) => d?.stocks?.[code]?.close).find(Boolean) ?? '';
    $('#pe-body').innerHTML = `
      <label>手仕舞いした日 <input type="date" id="pe-date" value="${todayJst()}" required></label>
      <div class="pe-grid">
        <label>買い側の手仕舞い値（${esc(p.long_name || name(p.long))}） <input type="number" step="any" id="pe-xlp" value="${lastClose(p.long)}"></label><span></span>
        <label>売り側の手仕舞い値（${esc(p.short_name || name(p.short))}） <input type="number" step="any" id="pe-xsp" value="${lastClose(p.short)}"></label><span></span>
      </div>
      <label>手仕舞いの理由 <select id="pe-reason">
        ${EXIT_REASONS.map((r) => `<option${(sig && r.startsWith(sig.action === 'take_profit' ? 'ルールの利確' : 'ルールの損切り')) ? ' selected' : ''}>${r}</option>`).join('')}
      </select></label>
      <label>メモ <input type="text" id="pe-memo" placeholder="任意（判断の理由など）"></label>
      <p class="small muted">手仕舞い値の初期値は最新の終値です。実際の約定値に直してください。${sig ? `ルールのサインは ${sig.date} に出ています（${sig.action === 'take_profit' ? '利確' : '損切り'}）。` : ''}記録は「手仕舞い済み」になり、以後は判定・通知しません。あとで「あなたのトレードの検証」で成績を振り返れます。</p>`;
    $('#pos-entry').showModal();
  }
  async function submitEntry(e) {
    e.preventDefault();
    const num = (id) => { const v = $(id)?.value; return v === '' || v == null ? null : Number(v); };
    const btn = $('#pe-save');
    btn.disabled = true;
    let ok = false;
    if (editing.mode === 'entry') {
      const r = editing.row, d = pos.sets[editing.kind];
      const common = {
        id: `${r.id}-${Date.now()}`, pair: r.id, y: r.y, x: r.x, long: r.long, short: r.short,
        long_name: name(r.long), short_name: name(r.short), kind: editing.kind, ref_date: d.price_date, beta: r.beta,
      };
      const specific = editing.kind === 'momentum'
        ? { trail: r.trail_pct / 100, time_stop_days: r.plan.time_stop_days }
        : { sd: r.spread_sd, half_life: r.half_life, z_ref: r.z, edge_pct: r.edge_pct };
      const rec = {
        ...common, ...specific, entry_date: $('#pe-date').value,
        long_price: num('#pe-lp'), short_price: num('#pe-sp'), long_qty: num('#pe-lq'), short_qty: num('#pe-sq'),
        short_margin: $('#pe-margin').value, memo: $('#pe-memo').value, status: 'open',
        checklist: Object.fromEntries(CHECKLIST[editing.kind].map(([k]) => [k, document.querySelector(`input[name="cl-${k}"]:checked`)?.value || ''])),
        excluded_rules: (editing.row.ex || editing.row.exclusions || []).map((e) => e.rule),
        disclosure_scope: window.selectionUI?.scope?.() || 'all',
        entry_metrics: Object.fromEntries(['score', 'z', 'momentum_z', 'edge_pct', 'cost_pct', 'pass_rate', 'pvalue', 'half_life',
          'beta_cv', 'vr', 'trail_pct', 'move_pct', 'short_risk', 'corr'].filter((k) => r[k] != null).map((k) => [k, r[k]])),
        created_at: new Date().toISOString(),
      };
      ok = await save((doc) => doc.positions.push(rec), `open ${rec.pair} ${rec.entry_date}`);
    } else {
      const id = editing.p.id, date = $('#pe-date').value, memo = $('#pe-memo').value;
      const xl = num('#pe-xlp'), xs = num('#pe-xsp');
      const st = pos.status?.positions?.[id];
      ok = await save((doc) => {
        const t = doc.positions.find((x) => x.id === id);
        if (!t) return;
        // 実際の損益（株数と約定値があるとき）：買い側の値上がり益 ＋ 売り側の値下がり益。％は建てた時の買い＋売りの合計金額に対して
        let yen = null, pctGross = null;
        if (t.long_qty && t.short_qty && t.long_price && t.short_price && xl && xs) {
          yen = Math.round(t.long_qty * (xl - t.long_price) + t.short_qty * (t.short_price - xs));
          pctGross = Math.round(yen / (t.long_qty * t.long_price + t.short_qty * t.short_price) * 10000) / 100;
        }
        Object.assign(t, {
          status: 'closed', exit_date: date, exit_note: memo, exit_long_price: xl, exit_short_price: xs,
          exit_reason: $('#pe-reason').value, realized_yen: yen, realized_pct: pctGross,
          // ルール上の最終状態（スプレッド基準の損益・最初にサインが出た日）を一緒に残す
          last_status: st ? { date: st.date, pnl_pct: st.pnl_pct, action: st.action, exits: st.exits.map((x) => x.type) } : null,
          first_signal: pos.status?.first_signal?.[id] || null,
        });
      }, `close ${editing.p.pair} ${date}`);
    }
    btn.disabled = false;
    if (ok) $('#pos-entry').close();
  }

  // ---- pairs.js から呼ぶ ----
  window.positions = {
    init(data, hooks, kind = 'reversion') {
      pos.sets[kind] = data;
      pos.hooks[kind] = hooks;
      renderPanel();
      if (pos.auth && !pos.doc) load();
    },
    isHeld: (pairId) => Boolean(heldFor(pairId)),
    all: () => pos.doc?.positions || [],
    connected: () => Boolean(pos.auth && pos.doc),
    status: () => pos.status,
    // 非公開リポジトリの状態の履歴（status_history.csv）。無ければ空
    async history() {
      if (!pos.auth) return [];
      try {
        const f = await api('contents/status_history.csv');
        const [head, ...lines] = b64decode(f.content).trim().split(/\r?\n/);
        const cols = head.split(',');
        return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
      } catch (_) { return []; }
    },
    toggle(row, kind = 'reversion') {
      if (!pos.auth) { openSettings(); return; }
      const held = heldFor(row.id);
      if (held) openClose(held); else openEntry(row, kind);
    },
  };

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-pos-setup]')) openSettings();
    const det = e.target.closest('[data-pos-detail]');
    if (det) {
      const id = det.dataset.posDetail, kind = det.dataset.posKind || 'reversion';
      if (pos.sets[kind]?.pairs.some((p) => p.id === id)) location.hash = `${kind === 'momentum' ? 'mom' : 'pairs'}?id=${id}`;
      else alert('このペアは今日のランキングに入っていないため、詳細画面はありません（保有中の判定は続けています）。');
    }
    const cl = e.target.closest('[data-pos-close]');
    if (cl) {
      const p = openPositions().find((x) => x.id === cl.dataset.posClose);
      if (p) openClose(p);
    }
  });
  $('#pos-form').addEventListener('submit', saveSettings);
  $('#pos-clear').addEventListener('click', clearSettings);
  $('#pos-cancel').addEventListener('click', () => $('#pos-settings').close());
  $('#pe-form').addEventListener('submit', submitEntry);
  $('#pe-cancel').addEventListener('click', () => $('#pos-entry').close());
})();
