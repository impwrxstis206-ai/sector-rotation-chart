'use strict';

// 「見方」の説明ダイアログ。window.openHelp(tab, sectionId) で開く。
// ペアの説明に出す閾値・料率は、日次バッチが ranking.json に書き出した設定（config）から取る。
(() => {
  const $ = (s) => document.querySelector(s);
  let pairsCfg = null;

  async function loadPairsCfg() {
    if (pairsCfg) return pairsCfg;
    for (const root of ['', '../']) {
      try {
        const r = await fetch(root + 'pairs/ranking.json', { cache: 'no-cache' });
        if (r.ok) { pairsCfg = (await r.json()).config || null; return pairsCfg; }
      } catch (_) { /* 次の場所を試す */ }
    }
    return null;
  }

  // 設定値の取り出し（無ければ「設定値」と表示）
  const v = (cfg, path, fmt = (x) => x) => {
    const val = path.split('.').reduce((o, k) => (o == null ? o : o[k]), cfg);
    return val == null ? '（設定値）' : `<b>${fmt(val)}</b>`;
  };
  const pct = (x) => `${+(x * 100).toFixed(2)}%`;

  // 次回の定期実行（平日 JST 18:30）の目安
  function nextPairsRun() {
    const now = new Date(Date.now() + 9 * 3600e3);   // JST を UTC の器で扱う
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 18, 30));
    if (now >= d) d.setUTCDate(d.getUTCDate() + 1);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${'日月火水木金土'[d.getUTCDay()]}）18:30`;
  }

  const UPDATE_COMMON = `
    <p class="small muted">更新は GitHub Actions（GitHub の無料の自動実行サービス）が行っています。GitHub は、利用の少ないリポジトリの定期実行を後回しにしたり間引いたりするため、予定時刻どおりには動きません。</p>`;

  function rotationHelp() {
    return `
    <h3 id="h-update">更新タイミング</h3>
    <ul>
      <li>設定上は、平日の取引時間中（9:05〜15:40）に30分ごと、引け後（16:30）に1回、データを取り直します。</li>
      <li><b>実際は1日に数回（夕方〜深夜）しか動いていません。</b>GitHub が定期実行を間引くためです。日中の推移をリアルタイムに近い形で見る用途には向きません。</li>
      <li>右上の「データ更新」が、最後にデータを取り直した時刻です。ページを開いたままにすると、10分ごとに最新のデータを読み込み直します。</li>
      <li>株価は Yahoo Finance から取得しています（遅延あり）。</li>
    </ul>${UPDATE_COMMON}

    <h3 id="h-rs">TOPIX比（相対強度）</h3>
    <p>基準時点を 0% として、各業種ETFが TOPIX（1306）よりどれだけ強かったかを表します。</p>
    <p class="formula">RS(t) = (P(t) ÷ P₀) ÷ (B(t) ÷ B₀) − 1</p>
    <p>P は業種ETF、B は TOPIX連動ETF（1306）の終値、₀ は基準時点の値です。プラスなら基準時点以降 TOPIX を上回っている（資金が入っている側）、マイナスなら下回っています。「単純変化率」に切り替えると P(t) ÷ P₀ − 1 を表示します。</p>

    <h3 id="h-base">基準点</h3>
    <ul>
      <li>指定した日時に足が無い場合（昼休み・休場日など）は、その時刻以前で一番近い足の終値を基準にします。実際に使った足は、操作欄の下に表示しています。</li>
      <li>「今日の寄り」は当日最初の足の<b>終値</b>（30分足なら 9:00〜9:30 の終値）です。</li>
      <li>「グラフのクリックで基準点を設定」をオンにすると、グラフ上のクリックした位置を基準点にできます。</li>
    </ul>

    <h3 id="h-ranking">ランキング</h3>
    <ul>
      <li><b>バー</b>：終点時点の RS を大きい順に並べています。</li>
      <li><b>▲▼の数字（傾き）</b>：直近 N 本で RS がどれだけ変化したか（ポイント）。▲は直近で TOPIX に対して強くなっている（資金流入が加速）、▼は弱くなっていることを示します。</li>
      <li>行をタップすると、その業種の線の表示・非表示を切り替えます。「ペア」を押すと、その業種のペアトレード候補を開きます。</li>
    </ul>

    <h3 id="h-color">色と線</h3>
    <ul>
      <li>業種群ごとに色をそろえています：<b>緑</b>＝ディフェンシブ、<b>橙〜赤</b>＝景気敏感、<b>青</b>＝金融、<b>紫〜桃</b>＝ハイテク。</li>
      <li>半導体ETF（200A・2644）は「半導体を強調」で太線になります。</li>
      <li>出来高の少ない業種ETFは約定の無い足があります。その足は前の足の終値で埋め、ツールチップに「約定なし」と表示します。</li>
    </ul>`;
  }

  function pairsHelp(c) {
    return `
    <h3 id="h-update">更新タイミング</h3>
    <ul>
      <li>平日の大引け後、<b>日本時間 18:30</b> に1日1回、ランキングを計算し直す設定です。次回の予定は <b>${nextPairsRun()}</b> です。</li>
      <li><b>GitHub の都合で、数時間遅れることがよくあります。</b>夜〜翌朝のどこかで更新されると考えてください。</li>
      <li>表の上の「株価 ○○ 時点」が使った終値の日付、「計算」が計算した時刻です。</li>
      <li>逆日歩・制限措置などの日証金のデータは、公表の時刻の都合で、前の営業日の分になることがあります。</li>
      <li>計算はすべて決まった式で行っており、AI は使っていません。</li>
    </ul>${UPDATE_COMMON}

    <h3 id="h-flow">判定の流れ</h3>
    <ol>
      <li><b>① 取引できる銘柄に絞る</b>：市場 ${v(c, 'universe.markets', (x) => x.join('・'))}、直近 ${v(c, 'universe.turnover_days')} 日の平均売買代金 ${v(c, 'universe.min_turnover_mil', (x) => `${x}百万円`)} 以上、株価の履歴 ${v(c, 'universe.min_history_days')} 日以上。</li>
      <li><b>② 候補ペアを作る</b>：全銘柄の総当たりはしません（偶然の「当たり」が大量に出るのを防ぐため）。次の3つだけを候補にします。
        <ul>
          <li>同じ <b>33業種</b> の中の組み合わせ</li>
          <li>PCA とクラスタリング（OPTICS）で見つけた「業種をまたいで似た動きをするグループ」の中の組み合わせ（<b>業種横断</b>）</li>
          <li>config/structural_pairs.csv に登録した親子上場などのペア（<b>構造的</b>）</li>
        </ul>
        さらに、直近 ${v(c, 'stats.formation_days')} 日の日次リターンの相関が ${v(c, 'groups.min_return_corr')} 未満の組み合わせは検定しません（構造的ペアは除く）。</li>
      <li><b>③ 統計で選ぶ</b>：次をすべて満たすペアだけを残します。
        <ul>
          <li>共和分検定の p 値 ≤ ${v(c, 'stats.adf_pvalue_max')}</li>
          <li>半減期が ${v(c, 'stats.half_life_min')}〜${v(c, 'stats.half_life_max')} 日</li>
          <li>Hurst 指数 &lt; ${v(c, 'stats.hurst_max')}</li>
          <li>合格率 ≥ ${v(c, 'stats.rolling_pass_rate_min', pct)}</li>
          <li>想定保有日数（半減期 × ${v(c, 'stats.holding_multiplier')}）が、信用の返済期限 ${v(c, 'stats.margin_deadline_days')} 営業日から余裕 ${v(c, 'stats.deadline_buffer_days')} 日を引いた日数以内</li>
        </ul></li>
      <li><b>④ 売る側をチェックする</b>：現在のスプレッドの向きで「どちらを売るか」を決め、売る側が貸借銘柄（制度信用）か、一般信用の登録銘柄であることを確認します。売る側に ${v(c, 'short.exclude_flags', (x) => x.join('・'))} が付いていれば除外します。</li>
      <li><b>⑤ コストを引いて順位を付ける</b>：スコア（下記）の大きい順に並べます。</li>
    </ol>

    <h3 id="h-score">スコア</h3>
    <p>コストを差し引いた後の期待リターン（%）です。順位はこの値で付けています。</p>
    <p class="formula">スコア ＝ 取れる幅 × 合格率 − コスト</p>
    <p>「平均まで戻ったときに取れる値幅」を、「この関係が続いている確率の代わり（合格率）」で割り引き、保有中にかかる費用を引いたものです。${c && c.score && c.score.mode === 'sharpe' ? '現在は、これをスプレッドの標準偏差で割った値（リスク当たりの効率）で並べています。' : ''}値幅の大きい（値動きの激しい）ペアほど高く出やすい点に注意してください。</p>

    <h3 id="h-edge">取れる幅</h3>
    <p class="formula">取れる幅 ＝ (|Z| − ${v(c, 'stoploss.z_exit')}) × スプレッドの標準偏差</p>
    <p>今の乖離が、手仕舞いの水準（Z = ${v(c, 'stoploss.z_exit')}）まで戻ったときに得られる値幅の目安です。スプレッドの式の銘柄A（β を掛けない側。詳細画面のグラフの凡例に出ます）の建玉金額に対する%で表します。スコア・コストも同じ基準です。</p>

    <h3 id="h-cost">コスト</h3>
    <p>想定保有期間（半減期 × ${v(c, 'stats.holding_multiplier')} 営業日）の間にかかる費用の合計です。</p>
    <ul>
      <li>売る側の貸株料：制度信用 ${v(c, 'costs.lending_fee_seido', pct)}／一般信用 ${v(c, 'costs.lending_fee_ippan', pct)}（年率）</li>
      <li>売る側の逆日歩：現在の逆日歩を年率に直し、保有中に続く割合 ${v(c, 'costs.gyakuhibu_weight')} を掛けたもの</li>
      <li>買う側の買方金利：ロング側を信用買いにした場合だけ ${v(c, 'costs.buy_interest', pct)}（年率）。現在の設定は<b>${c && c.long ? (c.long.mode === 'margin' ? '信用買い' : '現物') : '（設定値）'}</b>です。</li>
      <li>売買手数料 ${v(c, 'costs.commission_rate', pct)}＋スリッページ ${v(c, 'costs.slippage_rate', pct)}（片道）× 2銘柄 × 往復</li>
      <li>配当落調整金は、配当調整済みの株価でスプレッドを計算しているため、別には計上していません。</li>
    </ul>
    <p class="small muted">料率は config/pairs.yaml の costs で変えられます。お使いの証券会社の現行料率に合わせてください。</p>

    <h3 id="h-pass">合格率（最重要）</h3>
    <p>共和分検定の期間（${v(c, 'stats.formation_days')} 日）を ${v(c, 'stats.rolling_step')} 日ずつ過去へずらした ${v(c, 'stats.rolling_count')} 個の期間（窓）のうち、p 値が ${v(c, 'stats.adf_pvalue_max')} 以下だった割合です。一時的に関係が成り立っただけのペアを除くための、最も重要な指標です。詳細画面の「ローリング p 値」の棒グラフで、窓ごとの結果を見られます。</p>

    <h3 id="h-pvalue">p値（共和分検定）</h3>
    <p>直近 ${v(c, 'stats.formation_days')} 日の対数株価で、Engle-Granger 共和分検定を行った結果です。「2銘柄の価格差（スプレッド）が一定の水準のまわりを行き来する関係」がどれだけ確からしいかを表し、小さいほど確からしくなります。どちらを基準にするかで結果が変わるため、両方向で検定して小さい方を採っています。</p>

    <h3 id="h-hl">半減期・保有日数</h3>
    <p>スプレッドの乖離が半分に戻るまでの営業日数の目安です。スプレッドの日々の変化を前日の水準で回帰し（Δs = λ·s + c）、半減期 ＝ −ln2 ÷ λ で求めます。「保有」は、これに ${v(c, 'stats.holding_multiplier')} を掛けた想定保有日数です。</p>

    <h3 id="h-z">Z（乖離の大きさ）</h3>
    <p>今のスプレッドが、直近 ${v(c, 'stats.formation_days')} 日の平均から標準偏差の何倍離れているかを示します。絶対値が大きいほど乖離が大きく、表の「売」側が割高、「買」側が割安になっています。符号は内部の計算の向きによるものなので、売買の向きは表の「買」「売」で判断してください。</p>

    <h3 id="h-beta">β（ヘッジ比率）</h3>
    <p>スプレッド ＝ log(銘柄A) − β × log(銘柄B) − α の β で、直近 ${v(c, 'stats.formation_days')} 日の回帰（最小二乗法）で求めます。銘柄Aを1建てるとき、銘柄Bをβの金額だけ反対に建てると、2銘柄の共通の値動きを打ち消せる、という目安です。</p>

    <h3 id="h-betacv">βブレ</h3>
    <p>合格率と同じ ${v(c, 'stats.rolling_count')} 個の窓で β を求め、そのばらつき（標準偏差 ÷ 平均の絶対値）を出したものです。小さいほどヘッジ比率が安定していて、建て方を決めやすいペアです。</p>

    <h3 id="h-risk">逆日歩リスク（0〜100）</h3>
    <p>売る側の銘柄について、逆日歩（品貸料）が発生しやすいかを点数にしたものです。</p>
    <ul>
      <li>現在、逆日歩が付いている：${v(c, 'risk.w_current')} 点</li>
      <li>日証金の注意喚起が出ている：${v(c, 'risk.w_caution')} 点</li>
      <li>貸借倍率（融資残 ÷ 貸株残）が 1 倍未満：${v(c, 'risk.w_ratio')} 点</li>
      <li>直近 ${v(c, 'risk.history_lookback_days')} 日に逆日歩が付いた日の割合 × ${v(c, 'risk.w_history')} 点</li>
    </ul>
    <p class="small muted">日証金の公開データは直近1日分しかないため、2026年11月から毎日記録を貯めています。貯まるほど、最後の「割合」の精度が上がります。</p>

    <h3 id="h-events">イベント・銘柄の下のタグ</h3>
    <ul>
      <li><b>構造変化の疑い</b>：直近 ${v(c, 'events.cusum_days')} 日のスプレッドが、平均回帰では説明しにくいほど片側に偏っています（CUSUM という方法）。同じ半減期の模擬データで、正常なペアを誤って判定する割合が ${v(c, 'events.cusum_alpha', pct)} になる線を超えたら表示します。関係が崩れ始めている可能性があります。半減期の長いペアでは見逃しやすい点に注意してください。</li>
      <li><b>開示:○○</b>：直近 ${v(c, 'events.tdnet_lookback_days')} 日に、その銘柄の適時開示（TDnet）のタイトルに「公開買付」「業績予想の修正」などのキーワードがあったことを示します。</li>
      <li><b>権利落ち○/○頃</b>：過去の配当落ちの月から推定した次の権利落ち日が、想定保有期間中に来ることを示します。権利日の前後は逆日歩が跳ねやすく、配当落調整金も発生します。</li>
      <li><b>逆日歩発生中</b>：現在、日証金の品貸料（逆日歩）が付いています。</li>
      <li><b>貸借倍率1倍割れ</b>：貸株残が融資残より多く、株不足（逆日歩）になりやすい状態です。</li>
      <li><b>注意喚起</b>：日証金が貸借取引の注意喚起を出しています。</li>
      <li><b>申込停止・増担保・日々公表</b>：売る側にこれらが付いたペアは、最初から除外しています（買う側に付いている場合は表示のみ）。</li>
      <li><b>制度／一般</b>：売る側を制度信用（貸借銘柄）で売るか、一般信用（config/general_margin.csv に登録した銘柄）で売るかを示します。</li>
      <li>オレンジのタグは<b>クリックすると、判定の根拠（日付・数値・計算方法）と元の資料へのリンク</b>を表示します（開示なら TDnet の PDF、規制なら日証金・JPX の公表ページ）。</li>
    </ul>

    <h3 id="h-group">業種・業種横断・構造的</h3>
    <p>上段はペアを組んだグループ（33業種名、またはクラスタ番号）、下段は17業種です。<b>業種横断</b>は、PCA（主成分分析）で各銘柄の値動きの特徴を数値にし、OPTICS でクラスタに分けて見つけた、業種が違っても似た動きをするペアです。<b>構造的</b>は手入力で登録したペアです。</p>

    <h3 id="h-corr">相関</h3>
    <p>直近 ${v(c, 'stats.formation_days')} 日の日次リターンの相関係数です。候補を絞るための足切り（${v(c, 'groups.min_return_corr')} 以上）に使っています。相関が高くても共和分があるとは限らないため、順位には使っていません。</p>

    <h3 id="h-bt">BT（バックテスト）</h3>
    <p>詳細画面のバックテストの通算損益（銘柄A の建玉金額に対する%。銘柄B は β 倍の金額を建てる前提）と売買回数です。</p>
    <ul>
      <li>直近 ${v(c, 'backtest.test_days')} 営業日を対象に、各日の時点では<b>その日より前のデータだけ</b>で β・平均・標準偏差を推定します（${v(c, 'backtest.refit_every')} 日ごとに推定し直す「ウォークフォワード」）。</li>
      <li>|Z| ≥ ${v(c, 'backtest.z_entry')} で建て、下の「利確・損切りのルール」で手仕舞います（適時開示と逆日歩のルールは過去データが無いため使いません）。建てている間の Z は、建てた時点の β・標準偏差で固定して計算します。</li>
      <li>売買手数料・スリッページ・貸株料・逆日歩（現在値で推定）・買方金利（信用買い時）を差し引いています。</li>
    </ul>
    <p class="warn-note small">⚠ ペアは「今の時点で共和分が成り立っている」ことを条件に選んでいるため、過去の成績は実際より良く見えます（選択バイアス）。上場廃止になった銘柄も含まれません。参考程度にしてください。</p>

    <h3 id="h-stoploss">利確・損切りのルール</h3>
    <p>収束に賭ける取引なので、片方の銘柄の値段ではなく、すべてスプレッド（2銘柄の差）で判断します。建てている間の Z は、<b>建てた時点の β・標準偏差で固定</b>して計算します（保有中に計算し直すと基準が動き、損切りが遅れるため）。このルールは、バックテスト・詳細画面の目安・保有ペアの通知で共通です。</p>
    <ul>
      <li><b>利確</b>：Z が ${v(c, 'stoploss.z_exit')} まで戻ったら（平均の少し手前で降りる設定）。</li>
      <li><b>乖離拡大</b>：|Z| が建てた時より ${v(c, 'stoploss.z_stop_add')} 以上広がったら。</li>
      <li><b>時間切れ</b>：保有が半減期の ${v(c, 'stoploss.time_multiplier')} 倍（営業日）を超えたら。予定どおりに戻らないこと自体が、前提が崩れているサインです。信用の返済期限（${v(c, 'stats.margin_deadline_days')} 営業日 − 余裕 ${v(c, 'stats.deadline_buffer_days')} 日）も上限にします。</li>
      <li><b>金額</b>：損失が、建てた時の「取れる幅」の ${v(c, 'stoploss.money_multiplier')} 倍に達したら。</li>
      <li><b>関係の崩れ</b>：直近 ${v(c, 'stats.formation_days')} 日で共和分を検定し直し、p 値が ${v(c, 'stoploss.break_pvalue')} を超えたら（バックテストでは ${v(c, 'backtest.refit_every')} 日ごと、保有ペアの判定では毎日）。</li>
      <li><b>イベント</b>：建てた後に、どちらかの銘柄で「公開買付」「業績予想の修正」などの適時開示が出たら。</li>
      <li><b>コスト</b>：売り側の逆日歩の累計見込みが「取れる幅」の ${v(c, 'stoploss.gyakuhibu_edge_ratio', pct)} を超えたら。売り側に申込停止・増担保・日々公表が付いたときも。</li>
    </ul>
    <p class="small muted">初期値は、上位ペアのバックテストで「期限2.5〜6倍・利確Z 0/0.5・損切り幅1.5/2.5」の組み合わせを比べ、極端な値を避けて中間を選んでいます。どの組み合わせでも勝率は約5割、通算の差は小さく、同じデータで選びすぎると過去にだけ合った設定になるためです。config/pairs.yaml の stoploss で変えられます。</p>
    <p class="small muted">やらない方がいいこと：片方の銘柄の値段だけで損切りする（ヘッジが外れる）、乖離が広がるたびにナンピンする。</p>

    <h3 id="h-size">建玉の株数</h3>
    <p>スプレッドは log(銘柄A) − β × log(銘柄B) なので、銘柄A を1円分建てたら、銘柄B を β 円分、逆向きに建てると、2銘柄に共通の値動き（相場全体や業種全体の上げ下げ）を打ち消せます。この比率で株数を出しています。</p>
    <ul>
      <li><b>合計金額で</b>：買いと売りの約定代金の合計がその金額になるように、銘柄A の金額 ＝ 合計 ÷ (1 + β) とします。</li>
      <li><b>損切り時の損失で</b>：損切り（乖離拡大か金額の、先に当たる方）に当たったときの損失がその金額に収まるように、銘柄A の金額 ＝ 損失 ÷ (損切りまでの値幅% ＋ コスト%) とします。「1回の損切りで資金の1%」のように決めるときに使います。</li>
      <li>株数は売買単位の100株に合わせます（銘柄A は切り下げ、銘柄B は四捨五入）。そのため実際の金額の比率は β から少しずれます。値段の高い銘柄（1株数万円）を含むペアは、金額が小さいとずれが大きくなります。ずれが15%を超えたら警告を出します。</li>
      <li><b>利益と損失の見込み</b>（すべて今の建玉額での金額）：
        <ul>
          <li>利確まで戻れば：スプレッドが利確の Z まで戻ったときの利益（取れる幅 − コスト）。</li>
          <li>損切りに当たれば：乖離拡大か金額の損切りの、先に当たる方での損失（コスト込み）。</li>
          <li>期待値：取れる幅 × 合格率 − コスト（＝スコア）を金額にしたもの。「戻る確率」の代わりに合格率を使った目安です。<b>合格率が高いペアでは利確時の利益とほぼ同じ額になり、楽観的に出ます。</b>実際には利確まで戻らずに時間切れや損切りで終わる取引も多いため、下の「過去の実績」と必ず見比べてください。</li>
          <li>利益と損失の比：利確時の利益 ÷ 損切り時の損失。1を下回るペアは、勝率が5割を大きく超えないと割に合いません。</li>
          <li>過去の実績：そのペアのバックテストの1回ごとの損益を今の建玉額に換算し、中央値・真ん中の半分（25〜75%）・最悪・最良を出します。ペアの選び方による選択バイアスで、実際より良く見えやすい点に注意してください。</li>
        </ul></li>
      <li>必要資金は、買いを現物にした場合は「買いの代金 ＋ 売りの代金 × 30%（委託保証金）」の目安です。証券会社によって、最低30万円などの条件や、保証金率が異なります。</li>
      <li>指定した金額はこの端末のブラウザにだけ保存されます。保有の記録画面では、この株数を初期値として入れます。</li>
    </ul>

    <h3 id="h-positions">保有ペアの記録と通知</h3>
    <ul>
      <li>表の「保有」にチェックを入れると、建てた日・価格・株数（任意）を記録できます。記録は<b>非公開リポジトリ</b>（pair-positions）に保存され、公開サイトには載りません。</li>
      <li>記録したときの β・標準偏差・半減期・Z（その日のランキングの値）で固定し、以後の Z と損切りの判定に使います。</li>
      <li>非公開リポジトリの自動実行が<b>毎日の終値</b>で判定し、利確・損切りのサインが<b>新しく出たときだけ</b> ntfy でスマホに通知します。同じサインは繰り返し通知しません。</li>
      <li>判定は平日の夜（日本時間20:00の予定）と翌朝（7:30）の2回です。GitHub の都合で遅れることがあります。記録を追加・変更したときも、数分後に判定が走ります。日中の値動きでの即時の通知ではありません。</li>
      <li>「保有中のペア」の欄に、現在の Z・損益（スプレッドの変化から貸株料などを引いた%、株数を入れていれば円）・保有日数・出ているサインが表示されます。</li>
      <li>手仕舞ったら「手仕舞いを記録」を押してください。以後は判定しません。</li>
      <li>記録の読み書きには、その非公開リポジトリだけに権限を絞った GitHub のトークンを使います。トークンはこの端末のブラウザにだけ保存されます。</li>
    </ul>

    <h3 id="h-detail">詳細画面のグラフ</h3>
    <ul>
      <li><b>スプレッドと ±1σ・±2σ</b>：log(銘柄A) − β·log(銘柄B) の平均からの乖離（%）です。±2σ の外に出ると、乖離が大きい状態です。</li>
      <li><b>ローリング β と p 値</b>：合格率の計算に使った窓ごとの β（線）と p 値（棒）です。赤い棒は合格（p 値 ≤ ${v(c, 'stats.adf_pvalue_max')}）、灰色は不合格です。最近の窓で不合格が増えていたら、関係が弱まっているサインです。</li>
      <li><b>バックテスト</b>：上の BT の内容の損益曲線と、売買の一覧です。</li>
    </ul>

    <h3 id="h-caution">注意</h3>
    <p>統計的な関係は将来も続くとは限りません。決算・TOB・増資・経営統合などで急に崩れることがあります。決算予定日はまだ判定に入っていません。最終的な売買の判断はご自身で行ってください。</p>`;
  }


  function momHelp(c) {
    return `
    <h3 id="h-update">更新タイミング</h3>
    <ul>
      <li>収束型と同じく、平日の大引け後（日本時間 18:30 予定、GitHub の都合で夜〜翌朝）に1日1回計算し直します。</li>
      <li>表の上の「株価 ○○ 時点」が使った終値の日付です。計算はすべて決まった式で行い、AI は使っていません。</li>
    </ul>

    <h3 id="h-m-flow">考え方と判定の流れ</h3>
    <p>同じ業種の2つの株のうち、<b>相対的に強くなり続けている方を買い、弱くなり続けている方を売り</b>、差がさらに開く方に乗ります。2つを同時に持つので、相場全体や業種全体の上げ下げの影響は受けにくくなります。収束型（差が元に戻る方に賭ける）とは逆の考え方です。</p>
    <ol>
      <li><b>候補</b>：同じ33業種の2銘柄で、日々の値動きの相関が ${v(c, 'groups.min_return_corr')} 以上（似た動きをする組み合わせ）。銘柄の条件（市場・売買代金）は収束型と同じです。</li>
      <li><b>持続しやすさ</b>が ${v(c, 'momentum.min_variance_ratio')} 以上（差の動きが同じ向きに続きやすい）。</li>
      <li><b>「一緒に動く関係」があるペアは外す</b>（関係の点数 ≤ ${v(c, 'momentum.exclude_cointegrated_p')}）。こうしたペアは差が元に戻りやすく、順張りに向かないためです。</li>
      <li><b>勢い</b>：直近 ${v(c, 'momentum.lookback')} 日に、差がふだんの振れ幅の ${v(c, 'momentum.min_momentum_z')} 倍以上開いている。</li>
      <li><b>向きの確認</b>：${v(c, 'momentum.confirm_days')} 日で見ても同じ向きで、差が ${v(c, 'momentum.ma_short')} 日平均の外側、${v(c, 'momentum.ma_short')} 日平均が ${v(c, 'momentum.ma_long')} 日平均の外側にある。</li>
      <li><b>売る側のチェック</b>：貸借銘柄（または一般信用の登録銘柄）で、申込停止などの規制が無いこと（収束型と同じ）。</li>
      <li>勢いZ の大きい順に並べます。</li>
    </ol>

    <h3 id="h-m-score">勢いZ</h3>
    <p class="formula">勢いZ ＝ 直近 ${v(c, 'momentum.lookback')} 日の差の変化 ÷ (日々の差の変化の標準偏差 × √${v(c, 'momentum.lookback')})</p>
    <p>差が「ふだんの揺れ方から考えて、どれだけ珍しいほど一方向に動いたか」を表します。2なら、ふだんの振れ幅の2倍の動きです。プラスは表の上の銘柄（銘柄A）が強い、マイナスは銘柄B が強い向きで、売り買いの向きは表の「買」「売」で判断してください。</p>

    <h3 id="h-m-move">60日・120日の開き</h3>
    <p>買う側から見て、差が直近60日・120日でどれだけ開いたか（%）です。両方がプラスで、短い期間でも長い期間でも同じ向きに開いていることを確かめています。</p>

    <h3 id="h-m-vr">持続しやすさ</h3>
    <p class="formula">持続しやすさ ＝ ${v(c, 'momentum.vr_days')}日間の差の変化のばらつき ÷ (${v(c, 'momentum.vr_days')} × 1日の差の変化のばらつき)</p>
    <p>直近 ${v(c, 'momentum.beta_days')} 日で測ります。1 より大きいほど、差の動きが「同じ向きに続きやすい」ことを示します。1 より小さいと、行ったり来たりしやすく（元に戻りやすく）、順張りには向きません。</p>

    <h3 id="h-m-coint">関係の点数</h3>
    <p>収束型で使っている「2つの株が一緒に動く関係」の確かさ（共和分検定の p 値）です。<b>小さいほど関係がはっきりしていて、差が戻りやすい</b>ペアです。順張り型では逆に、${v(c, 'momentum.exclude_cointegrated_p')} 以下のペアを外しています。</p>

    <h3 id="h-m-beta">β（ヘッジ比率）</h3>
    <p>銘柄A を1円分持つとき、銘柄B をいくら分持てば2つの共通の値動きを打ち消せるか、の比率です。順張り型では、直近 ${v(c, 'momentum.beta_days')} 日の<b>日々の値動きの比</b>から求めます（値段の水準で比べると、トレンドそのものを打ち消してしまうため）。株数の比率もこれで決めます。</p>

    <h3 id="h-m-trail">損切り幅（追いかける損切り）</h3>
    <p class="formula">損切り幅 ＝ 日々の差の振れ幅 × √${v(c, 'momentum.trail_days')} × ${v(c, 'momentum.trail_sigma')}</p>
    <p>建てた後、差が<b>保有中にいちばん開いた水準から</b>この幅だけ縮んだら手仕舞います。差が伸びれば損切りラインも一緒に引き上がるので、利益が出ていれば利益の一部を残して降りられます。利益確定の目標は決めていません。ほかに、${v(c, 'momentum.time_stop_days')} 営業日の期限と、開示・規制が出たときにも手仕舞います。</p>

    <h3 id="h-m-cost">コスト</h3>
    <p>${v(c, 'momentum.hold_days_for_cost')} 営業日持つと仮定したときの、売り側の貸株料・逆日歩（現在値）、信用買いの場合の買方金利、売買手数料・スリッページの合計です（銘柄A の建玉に対する%）。料率は収束型と共通です。</p>

    <h3 id="h-m-chart">詳細画面のグラフ</h3>
    <ul>
      <li><b>上のグラフ</b>：2つの株の差（値動きの大きさをそろえたもの）の推移と、${v(c, 'momentum.ma_short')} 日・${v(c, 'momentum.ma_long')} 日の平均、今日建てた場合の損切りライン。</li>
      <li><b>下のグラフ</b>：このペアだけを同じルールで売買していた場合の損益の積み上がり（下の「BT」）。</li>
    </ul>

    <h3 id="h-m-bt">BT（このペアの過去の試算）</h3>
    <p>直近 ${v(c, 'momentum.backtest_days')} 営業日、このペアだけを順張りのルールで売買した試算です。毎回その日までのデータだけで判断し、コストも引いています。条件を満たす日が少ないため回数が少なく、たまたまの結果の影響が大きい点に注意してください。</p>

    <h3 id="h-m-wf">過去検証（仕組み全体）</h3>
    <p>タブ上部の表は、収束型と同じ方法で、<b>方式全体にエッジがあるか</b>を試算したものです。各時点で「その日までのデータだけ」で候補を選び、条件を満たしたペアを勢いの強い順に最大10ペアまで建て、ルールどおり手仕舞った場合の成績です。</p>
    <ul>
      <li>開発用の期間と、条件の調整に使っていない確認用の期間に分けています。</li>
      <li>「合格」は、両方の期間で1回の売買の平均損益の95%の範囲がプラスに収まった場合だけです。</li>
      <li>上場廃止銘柄を含まない・逆日歩を0とみなす・終値ちょうどで約定できる、という前提なので、実際の成績はこれより悪くなりやすいです。</li>
    </ul>

    <h3 id="h-m-caution">注意</h3>
    <p>順張りは「小さな負けを何度か重ね、たまの大きな勝ちで取り返す」形になりやすく、勝率は5割を下回るのが普通です。勢いは急に反転することがあり、決算などのイベントで一気に差が縮むこともあります。決算予定日はまだ判定に入っていません。最終的な売買の判断はご自身で行ってください。</p>`;
  }

  let momCfg = null;
  async function loadMomCfg() {
    if (momCfg) return momCfg;
    for (const root of ['', '../']) {
      try {
        const r = await fetch(root + 'pairs/momentum.json', { cache: 'no-cache' });
        if (r.ok) {
          const d = await r.json();
          momCfg = { ...(d.config || {}), groups: (await loadPairsCfg())?.groups };
          return momCfg;
        }
      } catch (_) { /* 次の場所を試す */ }
    }
    return null;
  }

  async function openHelp(tab, section) {
    const dlg = $('#help');
    const pairs = tab === 'pairs', mom = tab === 'mom';
    $('#help-title').textContent = mom ? 'ペアトレード（順張り型）の見方' : pairs ? 'ペアトレード（収束型）の見方' : 'ローテーションの見方';
    $('#help-body').innerHTML = mom ? momHelp(await loadMomCfg()) : pairs ? pairsHelp(await loadPairsCfg()) : rotationHelp();
    if (!dlg.open) dlg.showModal();
    const target = section && document.getElementById(`h-${section}`);
    if (target) {
      target.scrollIntoView({ block: 'start' });
      target.classList.add('flash');
      setTimeout(() => target.classList.remove('flash'), 1200);
    } else {
      $('#help-body').scrollTop = 0;
    }
  }

  window.openHelp = openHelp;
  // #pairs?help=score のように URL で説明の節を直接開ける
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  if (q.get('help')) openHelp(location.hash.startsWith('#pairs') ? 'pairs' : location.hash.startsWith('#mom') ? 'mom' : 'rotation', q.get('help'));
  const tabOfHash = () => (location.hash.startsWith('#pairs') ? 'pairs' : location.hash.startsWith('#mom') ? 'mom' : 'rotation');
  $('#help-btn').addEventListener('click', () => openHelp(tabOfHash()));
  $('#help-close').addEventListener('click', () => $('#help').close());
  // 背景（ダイアログの外側）をクリックしても閉じる
  $('#help').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  // 本文中の ? ボタン（data-help）から開く
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-help]');
    if (!b) return;
    e.stopPropagation();
    openHelp(b.dataset.helpTab || 'pairs', b.dataset.help);
  }, true);
})();
