# 動的widgetの監査境界

widgetの信頼できない入力は、共有領域の定義JSONとWASM、利用者による
widget内の入力である。ブラウザ、固定の実行・描画コード、React/Chakra、
共有領域の既存の認証・ファイル境界は信頼する。widgetは任意のテキストと
画素を表示し、計算を行えるが、通信や共有ファイルへの書込み、認証、
dialogueへのメッセージ送信、構成変更などのホスト操作を要求するABIを持たない。

## 読むべき境界

次のフロントエンドのパスは client/frontend/ 相対。監査はファイル単位の
行数ではなく、外部作用を持つ入口と出口、データの検証に注目して行う。

| 境界 | 実装・監査事項 |
|---|---|
| 認証済みファイル取得 | widget-loader.ts の loadWidget と sharedPath。入力の絶対 /shared/ パスを検査し、固定の readShared で定義と、その定義に記載されたWASMだけを読む。取得結果から生成した定義はパス・生のJSON・API参照を含まない。api.ts の readShared / request、既存のrouterの workspace_get、initial/dialogue.py の認証、initial/workspace.py の parts / directory / read_file がこの読取経路の信頼境界。シンボリックリンクを辿らない検証はサーバー側でも必要。 |
| アプリへの組込み | widgets.tsx は再読込のrevisionを取得し、取得済みデータを渡す。認証、管理操作、UI contextそのものはwidget内部へ渡さない。 |
| Workerの生成と通信 | widget/transport.ts の openWidgetWorker が唯一のWorker生成箇所。固定URL /widget-worker.js を指定し、定義済みの init（バイト列・export名・出力位置）および compute（有限数値列）だけを送る。受信データは checkReply を通し、失敗時にはWorkerを停止する。Worker自身を状態管理やレンダラーに渡さない。 |
| 実際のWASM隔離 | widget/worker.ts は checkRequest で要求を検証し、importsなしのWASMだけを空のimport objectでinstantiateする。メモリ範囲を検査してRGBA8の独立コピーとUTF-8 JSON・有限数値のみを返す。client/lib/curatorium_client/router.ex の固定Workerルートは default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none' を指定する。build.mjs がこのTypeScriptから固定Workerの配信物を生成する。 |
| 定義・Workerプロトコル | widget/definition.ts の parseDefinition、widget/protocol.ts の checkRequest / checkReply とdescriptor検証、widget/view-data.ts の parseView。生JSONを描画やWorker送信へ流さず、許可された種類・属性・数値・参照のみを新しい型付きデータに構成する。任意のHTML・CSS・URL・イベントハンドラや操作種別を表現するフィールドはない。 |
| 描画と入力の出口 | widget/render/。型付きデータを固定のReact要素・Chakra要素・SVG・Canvasに写像し、数値入力とローカルの停止・再起動に限定する。未検証のprops spread、HTML/CSS解釈、URLロード、認証済みAPI呼出しへの接続を追加しない。 |

widget/runtime.ts は検証された数値状態・結果、順序付きのローカル操作と
計算キューを管理する。状態遷移・座標計算・描画アルゴリズムそれ自体に
新たなホスト権限を与えない。入力パッチも宣言済みIDと有限数値に限定する。
エラー、停止、定義の変更時はWorkerを終了する。

## 依存境界と変更時の確認

npm run build はTypeScriptコンパイル前に check-widget-deps.mjs を実行する。
widget内部はデータ定義・プロトコル・Worker・transport・状態管理・
描画の層に分類し、明示的な静的importのみを認める。データ・実行層から
描画層への逆参照はできず、描画層からアプリのAPI、UI context、transportや
Workerにアクセスするimportもできない。描画層は安全なデータ型・純粋な
プロトコル関数とReact/Chakra、描画層内の部品に依存する。既知の直接的な
通信・ブラウザストレージ・HTML挿入・URLを持つDOM属性の使用も回帰検査する。
npm run check:widget で単独実行できる。

これは開発時の構造・回帰検査であって、任意の悪意あるTypeScriptに対する
サンドボックスではない。レンダラーは認証済みWeb画面と同じoriginで動くため、
固定レンダラーと依存ライブラリはなお信頼境界にある。レンダラーに新たな
副作用を持つDOM/APIの使用を追加するときは監査を更新する。計算・配置・
局所的な表示の変更だけなら、WASMのABIやファイル取得・通信境界の再設計を
必要としない。ブラウザの実行環境隔離は変更していない。

npm run test:widget はWorkerのimports拒否、メモリ範囲、UTF-8/JSONの検査、
許されないメッセージ・属性と出力の拒否、ファイル取得の操作・パス、
Worker transportの固定URL・メッセージと依存制約を確認する。
test_dialogue_ui.py は実ブラウザで既存の計算・頂点ドラッグ・画素出力・
構造化テキスト・ノベル・不正な表示属性のエラー処理を確認する。
これらは明示された境界の回帰検査であり、ブラウザや依存ライブラリの
脆弱性の不存在を証明するものではない。
