'use strict';

// 表のタグ（注意喚起・開示・逆日歩など）をクリックしたときに、判定の根拠と元の資料を出す。
// 根拠の中身は日次バッチが ranking.json の evidence（銘柄 → タグ → 中身）に書き出している。
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const num = (v) => (v == null ? '—' : Number(v).toLocaleString('ja-JP'));
  const link = (url, text) => (url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(text)} ↗</a>` : '');
  const row = (k, v) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`;
  const table = (rows) => `<table class="ev-table">${rows.join('')}</table>`;

  const sets = [];      // 収束型・順張り型のランキング（どちらにも evidence がある）
  let data = null;      // 開いているタグが属するランキング
  let cfg = null;

  const MEANING = {
    注意喚起: '日本証券金融（日証金）が、その銘柄の貸株（制度信用の売りに使う株）が不足しそうなときに出す注意です。このあと申込停止や逆日歩の上昇につながることがあります。',
    申込停止: '日証金が、その銘柄の新規の貸借取引（制度信用での新規の売り）の申込を止めている状態です。新たに制度信用で売ることはできません。売り側に付いているペアは、最初から候補から外しています。',
    申込制限: '日証金が、その銘柄の貸借取引の申込に制限をかけている状態です。',
    増担保: '取引所が、信用取引の委託保証金率を引き上げている（増担保規制）状態です。過熱した銘柄に出され、建玉に必要なお金が増えます。売り側に付いているペアは候補から外しています。',
    日々公表: '取引所が、信用取引の残高を毎日公表する銘柄に指定している状態です。信用取引が過熱気味で、増担保規制の前段階のことがあります。売り側に付いているペアは候補から外しています。',
  };

  function body(code, flag, e, pair) {
    const stock = data.stocks[code] || {};
    const who = `${esc(stock.name || code)}（${code}）`;

    if (flag === '構造変化の疑い') {
      const ev = cfg?.events || {};
      return {
        title: '構造変化の疑い',
        html: `<p>直近 ${ev.cusum_days ?? 40} 日のスプレッドが、平均回帰では説明しにくいほど片側に偏っています。関係が崩れ始めている可能性があります。</p>` +
          table([
            row('CUSUM の値', `<b>${pair.cusum.toFixed(2)}</b>`),
            row('判定線', `${pair.cusum_th?.toFixed(2) ?? '—'}（同じ半減期 ${pair.half_life} 日の模擬データで、正常なペアを誤って判定する割合が ${Math.round((ev.cusum_alpha ?? 0.05) * 100)}% になる線）`),
          ]) +
          `<p class="small muted">計算：スプレッドを平均・標準偏差で標準化した値を直近の日数だけ累積し、半減期から求めた自己相関で補正して、最大の絶対値を取ります。一次資料は無く、株価から計算した結果です。</p>` +
          `<p><button data-ev-open-detail="${esc(pair.id)}">このペアの詳細画面（スプレッドのグラフ）を開く</button></p>`,
      };
    }

    if (flag.startsWith('開示:')) {
      const kw = flag.slice(3);
      const items = Array.isArray(e) ? e : [];
      return {
        title: `${who} の適時開示「${esc(kw)}」`,
        html: `<p>直近 ${cfg?.events?.tdnet_lookback_days ?? 30} 日に、タイトルに「${esc(kw)}」を含む適時開示がありました。決算修正・TOB・増資などは株価が大きく動き、ペアの関係が崩れる原因になります。保有中なら、建てた後の開示は「イベント」の損切り対象です。</p>` +
          `<ul class="ev-list">${items.map((x) => `<li><b>${esc(x.date)} ${esc(x.time)}</b>　${esc(x.title)}<br>${link(x.url, '開示資料（PDF・TDnet）を開く')}</li>`).join('')}</ul>` +
          `<p class="small muted">出典：東京証券取引所 TDnet（適時開示情報閲覧サービス）。TDnet の PDF は約1か月で閲覧できなくなります。それ以降は会社の IR ページで確認してください。</p>`,
      };
    }

    if (flag.startsWith('決算')) {
      return {
        title: `${who} の決算発表予定`,
        html: `<p>決算発表の予定日が、${e.kind === 'momentum' ? 'この先しばらく（順張り型は10営業日以内）' : '想定保有期間中'}に来ます。決算では業績や見通しが大きく変わることがあり、2つの株の関係が一気に崩れる原因になります。自動除外ルールの「決算が近い」に当たります。</p>` +
          table([row('決算発表の予定日', `<b>${esc(e.date)}</b>`), row('判定に使った期間の終わり', esc(e.until))]) +
          `<p class="small muted">出典：${esc(e.source)}。銘柄によっては日付が1日ずれていたり、予定が未定のこともあります。正確な日程は会社の IR ページで確認してください。</p>` +
          `<p>${link(e.url, 'Yahoo!ファイナンスでこの銘柄を見る')}</p>`,
      };
    }

    if (flag.startsWith('権利落ち')) {
      return {
        title: `${who} の権利落ち予定`,
        html: `<p>想定保有期間中に、配当の権利落ち日が来ると推定しました。権利日の前後は株不足から逆日歩が跳ねやすく、売り側なら配当落調整金の支払いも発生します。</p>` +
          table([
            row('推定した権利落ち日', `<b>${esc(e.est_date)}</b> 頃`),
            row('過去に配当落ちがあった月', (e.months || []).map((m) => `${m}月`).join('・') || '—'),
            row('想定保有期間の終わり', esc(e.hold_until)),
          ]) +
          `<p class="small muted">推定の方法：過去2年の「調整後終値 ÷ 終値」が段差状に変わった日（配当落ちの日）から配当の月を求め、その月末の最終営業日の1営業日前を権利落ち日としています。祝日や決算期の変更は考慮していません。一次資料ではないため、正確な日付は会社の配当予想・IR 資料で確認してください。</p>` +
          `<p>${link(`https://kabutan.jp/stock/?code=${code}`, '株探でこの銘柄を見る')}</p>`,
      };
    }

    if (flag === '逆日歩発生中') {
      const h = e.history;
      return {
        title: `${who} の逆日歩（品貸料）`,
        html: `<p>貸株が不足し、日証金の品貸料（逆日歩）が付いています。逆日歩は<b>信用で売っている側が支払う</b>費用で、コストの計算と逆日歩リスクの点数に入れています。</p>` +
          table([
            row('貸借申込日', esc(e.date)),
            row('品貸料', `<b>${e.rate_yen} 円/株</b>（${e.days} 日分）`),
            row('年率に直すと', `<b>${e.annual_pct}%</b>（${e.rate_yen} 円 ÷ ${e.days} 日 × 365 ÷ 株価 ${num(e.price)} 円）`),
            row('最高料率', e.max_rate_yen == null ? '—' : `${e.max_rate_yen} 円/株（これを上限に入札で決まる）`),
            row('貸株超過株数', `${num(e.excess_shares)} 株`),
            row('記録している発生履歴', h ? `記録 ${h.recorded} 日のうち ${h.days} 日で発生` : '—'),
          ]) +
          `<p class="small muted">出典：${esc(e.source)}。公開データは直近1日分だけのため、2026年11月から毎日記録して履歴を貯めています。</p>` +
          `<p>${link(e.url, '日証金のデータ（品貸料率一覧）')}</p>`,
      };
    }

    if (flag === '貸借倍率1倍割れ') {
      return {
        title: `${who} の貸借倍率`,
        html: `<p>貸株残（信用売りのために借りられている株）が融資残（信用買いのために貸されているお金に対応する株）を上回り、株が足りなくなりやすい状態です。逆日歩が付きやすくなります。</p>` +
          table([
            row('日付', esc(e.date)),
            row('融資残高', `${num(e.loan)} 株`),
            row('貸株残高', `${num(e.lend)} 株`),
            row('貸借倍率', `<b>${e.ratio} 倍</b>（融資残 ÷ 貸株残。1倍未満で表示）`),
          ]) +
          `<p class="small muted">出典：${esc(e.source)}（日証金の貸借取引の残高で、取引所が公表する信用残とは別のものです）。</p>` +
          `<p>${link(e.url, '日証金のデータ（銘柄別残高一覧）')}</p>`,
      };
    }

    // 注意喚起・申込停止・増担保・日々公表など、規制・措置
    return {
      title: `${who}：${esc(flag)}`,
      html: `<p>${MEANING[flag] || '規制・措置が出ています。'}</p>` +
        table([
          row('措置', `<b>${esc(e.measure || flag)}</b>`),
          ...(e.detail ? [row('内容', esc(e.detail))] : []),
          row('通知日・実施日', esc(e.since) || '—'),
        ]) +
        `<p class="small muted">出典：${esc(e.source)}</p><p>${link(e.url, '公表ページを開く')}</p>`,
    };
  }

  function open(code, flag, pairId) {
    data = sets.find((d) => (pairId ? d.pairs.some((p) => p.id === pairId) : d.evidence?.[code]?.[flag] != null)) || sets[0];
    cfg = data?.config || null;
    const pair = pairId ? data.pairs.find((p) => p.id === pairId) : null;
    const e = code ? data.evidence?.[code]?.[flag] : null;
    if (!pair && e == null) {
      alert('このタグの根拠データがありません（次回の日次バッチで作られます）');
      return;
    }
    const b = body(code, flag, e, pair);
    $('#ev-title').innerHTML = b.title;
    $('#ev-body').innerHTML = b.html + `<p class="small"><button class="help-i" data-help="events">?</button> タグの判定ルール全体の説明</p>`;
    $('#ev-dialog').showModal();
  }

  window.evidence = {
    init(d) { if (!sets.includes(d)) sets.push(d); },
    // タグの HTML。code が無いものはペア単位（構造変化）
    tag(flag, code, pairId) {
      const attr = code ? `data-ev-code="${esc(code)}" data-ev-flag="${esc(flag)}"` : `data-ev-pair="${esc(pairId)}" data-ev-flag="${esc(flag)}"`;
      return `<button type="button" class="tag warn ev-tag" ${attr} title="クリックで根拠を表示">${esc(flag)}</button>`;
    },
  };

  document.addEventListener('click', (e) => {
    const t = e.target.closest('.ev-tag');
    if (t && sets.length) {
      e.stopPropagation();
      open(t.dataset.evCode, t.dataset.evFlag, t.dataset.evPair);
      return;
    }
    const d = e.target.closest('[data-ev-open-detail]');
    if (d) {
      $('#ev-dialog').close();
      location.hash = `pairs?id=${d.dataset.evOpenDetail}`;
    }
  }, true);
  $('#ev-close').addEventListener('click', () => $('#ev-dialog').close());
  $('#ev-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
})();
