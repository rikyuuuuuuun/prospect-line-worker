# GRAND FES 2027 集中試験

実際のWorkerをローカルのworkerdで起動し、実際のGASのdoPostと大会台帳同期をVMで実行する。Sheets、GASの所要時間と同時実行制限、LIFFからの投稿、LINEの認証・返信先は模擬する。全てのWorker外向き通信を捕捉し、未定義の宛先は失敗にする。個人情報や実際の認証情報は用意しない。

## 実行

Node 22.16以上、WorkerとGASの両方のチェックアウトが必要。Workerのルートをカレントディレクトリとし、隣に `../gas/` を置く。ローカルに事前生成するバンドルの既定パスは `../bundle/`。実行時の `FES_BUNDLE_DIR` と `FES_GAS_DIR` で個別に切り替えられる。どちらも入力ディレクトリだけを読み取る。

```sh
npm ci --ignore-scripts
npx --no-install wrangler deploy --dry-run --outdir ../bundle
node scripts/grand-fes-load/run.mjs n=60 mode=cliff gas=4000 output=../small.json
```

修正後は次の組合せで実行する。終了コード0は全ての該当基準に合格したことを示す。レポートには分子・分母、署名済みイベントの宛先、二重送信要求、台帳の不一致、待ち・手動確認、障害の注入回数を含める。フォーム6家庭は毎回LINE家庭に追加する。

| LINE家庭 | mode | gas | 追加引数 |
| --- | --- | --- | --- |
| 250、300 | wave、cliff（全4通り） | 4000 | なし |
| 250、300 | cliff | 4000 | `outage=300000` |
| 300 | wave | 15000 | なし |
| 300 | wave | 15000 | `fixed=1 profile=ledger`（全種類15秒固定。混在する画面と返信を起動し、全申込が台帳に確定するまでを採点） |
| 300 | cliff | 4000 | `linkOutage=60000` |

各行を `node scripts/grand-fes-load/run.mjs n=300 mode=wave gas=4000 output=../wave300.json` の形で実行する。時計を加速しないため1件数分かかる。負荷を比較するPCでは他の計算処理を避ける。GAS v61との組合せは `FES_GAS_DIR` に旧GASを指定し、`n=60 mode=cliff profile=compat` を使う。旧Workerとの組合せは `FES_BUNDLE_DIR` に旧Workerのdry-runバンドルを指定し、`n=60 mode=cliff page=baseline profile=compat` を使う。`page=baseline profile=baseline` は修正前の表示・投稿を測定し、新しい基準に満たない場合は終了1になる。

## 測定条件

- GASの同時実行上限は30。照合・印付けの処理時間は指定値の75～125%で、排他区間を設ける。監査と同じく読み取り専用呼び出しのサービス時間はその60%。GAS全停止では503を返し、会員連携表だけを止める試験では実際の名簿読み取りを例外にする。
- 公式トーク70%と転送30%を混在させる。実際のバンドルの `signalReply` を模擬SDKで二重に呼び、投稿が1行1回に収まるかを測る。転送先での投稿は会場webhookに届かない。模擬LINEは署名・利用者・会場用チャネルトークン・本文の受付番号と氏名を照合する。
- 画面の自動表示は実画面と同じ順序のAPI呼出しを使うモデル値。初期の待機間隔はバンドルから読み、以降は30秒間隔、10分を期限とする。番号はstateに現れた時点、詳細は0〜30秒後に取得する。非表示と復帰、SDKの保留、手動ボタンは画面の回帰試験で別に検証する。
- 反映時間は各家庭の最終ボタン押下から受付台帳に行が現れるまで。比較用にHTTP受理応答からも計測する。共有大会台帳は時間トリガーの模擬と最後の再同期を通し、フォームを含めた全行を申込元の名簿等と照合する。実サービスの所要時間はこの試験では測定しない。
