# Curatorium

単一Linuxホスト上で常駐コンテナを管理し、Unix domain socketを介して相互通信と構成変更を制御するOTPアプリケーションである。固定部分はElixir、SQLite、rootless Podman REST APIで構成し、初期コンテナはPythonで実装している。初期コンテナの言語はフレームワークの要件ではない。

## 起動

このソースは開発用の実装であり、実運用の前に専用Linuxホストで統合検証を行うこと。カーネル、Podman、cgroup、SELinux/AppArmor、外部ネットワークポリシーを信頼境界とする。ホストの通常利用アカウントではなく専用の非rootアカウントを使用し、管理ソケットをTCP公開せず、サービス用の外向き通信についてもホスト及び内部ネットワーク宛てを遮断する。

必要な環境: Elixir/Erlang/OTP、Mix、Git、curl、flock、Python 3、rootless Podman（catatonitなど、Podmanが使用するコンテナinitバイナリを含む）、slirp4netns、cgroup v2、64ビットLinux（非特権user/mount namespace、openat2対応）、util-linux、静的リンク可能なCコンパイラとlibc開発ファイル（HTTPプロキシ用。Debian系ではbuild-essential）。Hex依存はJasonとExqlite。WebクライアントのビルドにはRustとCargoを使う。ホスト上の開発ツール及びExqliteのビルド要件も用意する。ホストで要求された資源ポリシーはホスト管理者が管理する。

専用アカウントのセッションで以下を実行する。最初に管理者がPython実行環境のイメージを検証し、ローカルに導入する。

```sh
podman build -t curatorium-runtime -f initial/Containerfile initial
mix local.hex --force
mix local.rebar --force
mix deps.get
mix compile
umask 077
mkdir -p data
python3 bin/init_config.py --image curatorium-runtime --origin https://localhost:8443 --output data/bootstrap.json
bin/curatorium
```

タグは初期設定作成時に完全なローカルイメージIDへ解決され、論理ランタイム python との対応を 構成Gitとは別の data/runtimes.json に書き込む。イメージの内容と依存関係が監査済みであることは管理者の責務である。フレームワークはコンテナの作成前にローカルIDを検査する。既存のSQLite構成が存在する場合、bootstrap.jsonは構成を上書きしない。

初回起動時にはauthサービスが初期化パスワードを生成し、起動CLIに表示する。パスキー未登録時にはauth専用SQLiteに保持し、初回登録時に無効化する。稼働中のauthから現在有効なパスワードを再表示するには、同じホストアカウント・同じCURATORIUM_RUNで `python3 bin/bootstrap_status.py --wait 10` を実行する。別端末で固定フレームワークから独立したWebクライアントを起動する。ブラウザが信頼するTLS証明書（指定ホスト名に対する証明書と秘密鍵）を用意する。開発時はローカルCAで発行し、利用端末の信頼ストアに登録してもよい。

```sh
cd client
cargo build --release --locked
CURATORIUM_ORIGIN=https://localhost:8443 \
CURATORIUM_TLS_CERT=/absolute/path/cert.pem \
CURATORIUM_TLS_KEY=/absolute/path/key.pem \
./target/release/curatorium-client
```

ブラウザで https://localhost:8443 を開き、初期化パスワードを入力してWebAuthnパスキーを登録する。セッションは12時間、パスキー再認証で発行されるsudo JWTは10分間有効であり、有効期間中は複数の管理操作に使える。パスキー追加もsudoが必要。パスキーの全喪失に対するリカバリーは実装しない。管理者は単一の論理IDである。TLSのoriginはbootstrapとクライアントで一致させる。別端末からアクセスする場合は証明書・DNS・originを適切に設定し、`CURATORIUM_WEB_BIND` を待ち受けIPに指定する（既定は127.0.0.1）。ホスト側auth/admin/userの各Unix socketはTCP公開しない。

### リバースプロキシによるTLS終端

同一ホスト上のNginx等でTLSを終端する場合、公開HTTPS origin（例: `https://curatorium.example.com`）をbootstrapの `--origin` とクライアントの `CURATORIUM_ORIGIN` に指定する。クライアントには証明書を渡さず、次の設定で起動する。

```sh
cd client
CURATORIUM_ORIGIN=https://curatorium.example.com \
CURATORIUM_WEB_MODE=proxy \
CURATORIUM_WEB_PORT=8080 \
./target/release/curatorium-client
```

このモードは127.0.0.1にのみHTTPで待ち受ける。公開HTTPSを構成済みのNginxのserver設定に以下を追加する。

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_buffering off;
    # 応答待ち期限は必要に応じて管理者が決定する。
}
```

プロキシがOrigin・Cookie・Set-Cookieを維持し、公開HTTPS経由だけでアクセスさせること。バックエンドは転送ヘッダーを認証根拠にせず、固定のHTTPS originを検証する。OAuthコールバックの1455ポートを公開しない。既に保存されたauth定義のorigin及びRP IDはbootstrapの再生成では変更されないため、登録済みの公開originを維持する。

公開 HTTPS URL を開くと、対応ブラウザのメニューから Curatorium をアプリとしてインストールできる。iOS の Safari では共有メニューの「ホーム画面に追加」を使う。インストール後もサーバーへの接続が必要。

### LLM接続

LLM接続画面から、sudoを有効にしてChatGPT / Codex（公式Sign in with ChatGPT）またはOpenCode Goを登録し、利用モデルを選ぶ。ChatGPTのOSS向けSign in with ChatGPTでは、OpenAIが指定するループバックURI（http://127.0.0.1:1455/auth/callback）へ戻る。公開HTTPS originを代入することはできない。ブラウザ端末からサーバーのループバックに届かない場合は、認証後の接続エラー画面のアドレス欄に表示された完全なURL（code、state、初回はclient_idを含む）を、認証を開始した同じCuratoriumセッションの入力欄に貼り付ける。コード交換が拒否された場合は表示されたエラーに従って認証を開始し直す。PCから自動で受け取るには、ブラウザを動かしているPC側で `ssh -N -L 1455:127.0.0.1:1455 curatorium@server` を実行できる。この場合も1455を外部公開せず、Webクライアントのループバック受信口から設定済み公開HTTPS originへ転送する。Goは「OpenCode Goでログイン」からOAuthデバイス認証を開始し、認証ページを開き、表示された確認コードを照合してGo契約のワークスペースを選択する。LLMサービスが認証結果をpollするため、ブラウザからのコールバック接続は不要である。認証完了後、利用モデルの一覧が自動取得されるので、使用するモデルを選択する。モデル一覧の参照にはsudoは不要だが、既定モデルの変更には必要である。ChatGPTでは当該アカウントの `/v1/models` が返す表示対象だけを順序どおり取得し、取得エラーと利用可能モデルがない場合を区別して表示する。APIキーの手動登録は代替手段として残す。GoのOAuthによる接続解除はCuratoriumの保存済み認証情報を削除する。必要に応じてConsole側でも認証許可を取り消す。Codex、OpenCodeのCLIは実行しない。直接のOpenAI互換APIトークンも登録可能であり、トークンはサービス内の専用データに格納する。対話とレビューの推論は外部通信・利用料を伴いうる。

通常対話はChatGPT、OpenCode Go、Responses互換の直接接続のいずれもResponses APIを利用する。対話画面を開くと登録済み接続のモデル一覧を取得し、入力ごとに選択できる。「モデルを取得」で再取得する。「既定」はLLM接続画面で設定したモデルを使用する。直接接続のURLは `/responses` 又は `/chat/completions` の完全なエンドポイントを指定し、ResponsesとChat Completionsの切替には同じbase URLを使用する。互換サーバー自身がResponses APIを実装している必要がある。認証情報と既定モデルの変更は管理経路に限定する。

LLMサービスのRPCは、テキスト推論 `{"op":"complete","messages":[...]}`、Responses推論 `{"op":"responses","input":[...],"tools":[...],"allow_tools":true}`、Chat Completions推論 `{"op":"chat_completions","messages":[...],"tools":[...],"allow_tools":true}` を提供する。toolsは任意で、各関数のname、description、parameters（JSON Schema）の配列である。明示的な推論APIの返値 `{"ok":{"text":"...","calls":[...],"history":[...],"fallback":false}}` は一回の推論に対応し、呼出し元がhistoryのモデル出力とツール結果を次回のinput/messagesへ追加する。Responsesの結果はfunction_call_outputのcall_id、Chat Completionsの結果はrole:toolのtool_call_idを使用する。ChatGPTプラン接続はResponsesのみ対応する。指定がなければ既定モデルを使用し、dialogueとrootはresolve_modelで確認したモデル参照を各呼出しのrouteに指定できる。LLMサービスは会話履歴を保持しない。

Agentはエージェントごとの短い連番IDとモデル非依存の履歴、モデル選択、effort、直近の入力トークン使用量を専用 `/data/conversations.sqlite3` に記録する。各LLM呼出し直前に共有領域のコンテキスト定義を読み、選択された履歴及びファイル内容からResponses入力を再構成する。選択されたツール記録に属する暗号化推論は同一モデル・接続の場合だけ再送する。時間・回数・履歴量による自動破棄は行わない。

Webクライアントは React 19 / Chakra UI 3 の宣言的コンポーネントで実装している。`client/frontend` の TypeScript/TSX を編集した場合は `cd client/frontend && npm ci && npm run build` で配信用JavaScript・CSS・フォントを生成する。ビルドはTypeScriptの型検査を先に実施し、esbuildで画面・重量級のレンダラーを分割する。成果物 `client/priv/static` は配布物に含む。Webサーバーは `client` を作業ディレクトリとして起動し、`priv/static` を配信する。ハッシュ付きチャンクは長期キャッシュ可能、入口HTML/JSはno-storeとし、CSPはHTMLごとに生成するスタイルnonceでChakraのスタイルを許可する（任意インラインスクリプトや外部接続を許可しない）。


構成管理の対象コンテナ行の「定義」から「定義を編集」を開き、置換するローカルソースファイルを選択すると、フォームにファイルの内容が取り込まれる。変更箇所以外の定義を維持して「変更を提案」で登録できる。コンテナ名と同じ `.md` ファイルはsecurity文書を置換する。変更を構成管理画面から承認または直接適用できる。

主要な環境変数は `CURATORIUM_DATA`（既定はプロジェクト内data）、`CURATORIUM_RUN`（既定は $XDG_RUNTIME_DIR/curatorium）、`CURATORIUM_BOOTSTRAP`。bin/curatoriumはrootless Podmanのuser namespace内に専用mount namespaceを作り、同じ名前空間で専用のPodman RESTサービスと固定部分を起動する。systemdのpodman.socketを起動する必要はない。既存の外部管理socketをマウント処理には使用しない。管理CLIには必要に応じて `--run /path` をサブコマンドより前に指定する。runはUnix socketのパス長制約を満たす短いパスを使う。異なるインスタンスは別のdata/runを使う。

## 構成管理

Webクライアントは管理操作をrootへ、通常対話をdialogueへ独立したUnix socketで接続する。両者がauthへ認証を照会する。対話はResponses APIを利用し、モデルとeffortを呼出しごとに選択できる。各Agentの履歴とモデル・effort設定を専用 /data/conversations.sqlite3 に自動保存し、ログインや再起動後に復元する。Agent Managerがプロジェクトとエージェントの登録・親子関係を管理し、会話を切り替えても他のAgentの生成は継続する。履歴を消去する操作、中断ボタン、応答テキストの逐次表示、現在の実行イベント1行、Markdownとコードの構文強調を提供する。中断は完了済みのツール実行を取り消さない。モデル切替時は意味履歴から文脈を再構成する。通常の本文を命令として実行しない。対話で作成した提案は管理画面で確認できる。

構成管理では定義、起動・停止、privilege、サービス接続、メッセージ許可、スケジューラーを同じ変更セットに順番に追加できる。タイトルを指定し、一件の提案として提出するか、sudoを経て直接適用する。起動・停止だけの提案はレビュー不要で、それ以外は全体を一度レビューし、言語と分量を指定できる。別の保留提案は元の候補とレビューを保持する。提案ごとのページでは候補コミット・レビュー・コメント・決定を時系列に表示し、コミットを選んで変更内容と対応するレビューを確認したうえで承認する。同秒の記録では、候補・レビュー・コメント・決定の種別順を用いる。シークレット管理は配信リポジトリから独立した構成管理のタブに置く。現行headが変わった場合、構成変更フックで意味的な統合候補を同じスレッドに追加し、改めてレビューする。承認に待機時間はない。詳細APIのJSONは最終手段である。rootによる直接適用も構成・権限検証を経る。

### HTTP(S)プロキシ

対話から呼び出すシェル内のcurl、git、pip等にHTTP(S)アクセスを許可する場合は、構成管理の「サービス接続」で、送信元shell、接続先http、許可を選択して提案・承認する。対話コンテナ自身ではなくシェル実行サービスへの許可である。同様の許可は任意のタスク・サービスコンテナに適用できる。初期構成ではgit-fetchの配信取得用にHTTPアクセスを付与する。shellなどのHTTP許可は明示的な構成変更を必要とする。許可後、フレームワークがそのコンテナを再作成し、標準プロキシ環境変数を自動設定する。

```sh
http_proxy=http://127.0.0.1:3128
https_proxy=http://127.0.0.1:3128
```

`HTTP_PROXY`、`HTTPS_PROXY` も同じ値で設定する。3128番は各コンテナ内のループバック専用であり、ホストに公開しない。元のcommandはそのまま実行され、コンテナのIPネットワーク権限は変化しない。環境変数を利用するソフトウェアであれば専用SDKやライブラリの変更は不要である。インストール済みのcurlで `curl https://example.org/`、Python標準ライブラリで `python3 -c 'import urllib.request; print(urllib.request.urlopen("https://example.org/").status)'` のように利用できる。

通常HTTPは公開80番への転送、HTTPSは公開443番へのCONNECTトンネルとなる。TLS証明書はクライアントが検証し、プロキシで復号しない。CONNECTは接続先の公開TCP 443へ双方向のバイト列を転送するため、暗号化通信内部のプロトコルや内容は検査しない。プライベートアドレスへの接続は拒否する。従来のJSON RPCは互換性のため維持する。標準プロキシとJSON RPCのどちらにもCuratorium独自の本文サイズ・回数・通信期限を設けない。外部サービスやホストのポリシーには従う。接続を撤回すると既存streamが切断され、プロキシ環境が除かれた構成へ復帰する。既存の私有データは保持される。

既存デプロイで利用するには固定フレームワークを更新して再コンパイル・再起動し、構成管理の定義変更で `http` に `initial/http_proxy.py`、`initial/network.py`、`initial/http.md` を、`shell` に `initial/shell.py`、`initial/shell.md` を反映する。対話のツール説明も更新するには `dialogue` に `initial/dialogue_tools.py` と `initial/dialogue.md` を反映する。bootstrapの再生成やWebクライアント・ベースイメージの再ビルドは不要である。

#### タスクの復元

構成管理画面のタスク行にある「復元履歴」から過去の構成epochを選択し、現在の構成と復元する構成を比較して、sudo認証を経て復元する。rootは対話コンテナやLLMに接続せずに実行できる。CLIでは `bin/ctl.py task-history dialogue`、`bin/ctl.py task-revision dialogue 0`、`bin/ctl.py rollback-task dialogue 0` を使用できる。epochは履歴から選ぶ。

復元対象はrootを除くタスクの承認済み定義、起動状態、privilege、サービス接続、関連メッセージ許可である。復元は構成変更として記録され、実行世代を変更する。私有データ、他コンテナの定義、全体のスケジューラー設定は保持する。以前のイメージはホストに保持する必要がある。既存SQLiteを使用する場合は、履歴を記録する固定部分とroot管理定義を導入し、起動時点のタスク構成を履歴の基準とする。

## 操作形式

| action | 内容 |
| --- | --- |
| define | manifest: 定義作成・更新。作成時は停止状態 |
| state | name, running: 起動・停止 |
| privilege | name, privileges: 提案権限等の明示的リスト |
| access | from, to, allow: サービス接続付与・剥奪 |
| message_access | from, to, allow: メッセージ送信付与・剥奪 |
| scheduler | settings: decider、targets、minutes、またはnull |

定義の中のruntimeは論理ランタイム名、commandは引数配列、filesはテキストファイル名と内容の対応、securityはセキュリティ設計文書、kindはtask/service、networkとsharedは真偽値、endpointはnull/admin/user/auth。ネットワークはserviceのみ、adminはrootのみ、userはdialogueのみ、authは非ネットワーク・非共有のauthサービスのみ。trace_connectionsは省略時trueの任意の設定である。サービスはオプションのprotocol（JSON要求・応答の説明）を定義できる。対話はprotocolを公開した起動中のサービスへの許可済み接続をツールとして利用できる。コマンドはスペースで連結してシェルに渡さない。任意言語の利用は、管理者が導入するベースイメージとcommandによって指定する。 workspaceはshellとdialogueに限り指定可能な追加の真偽値で、/shared を提供する。

```sh
python3 bin/definition.py --name example --kind task --runtime python \
  --code ./my_code --security ./security.md --output data/define-example.json \
  python3 /curatorium/code/main.py
cat data/define-example.json # 管理画面の提案フォームに貼り付ける
```

対話でサービスやタスクの設計を指示すると、現行の論理ランタイム、Python SDK、構成を参照して定義を提出できる。必要な定義・権限・接続・起動を同じ順序付き提案に含められる。例えば記憶サービスと整理タスクには、サービスとタスクの定義、起動、対話と整理タスクからサービスへの接続、必要ならLLM接続、スケジューラーへの整理タスクの追加が必要となる。指定された複数タスクはtickごとに順番に選択する。停止しても専用データは保持する。フレームワークの再起動時には管理ラベルに一致するコンテナのみを照合し、必要な世代のコンテナとsocketを再構成する。

## コンテナAPI

各コンテナの `/curatorium/ipc/s` へUnix stream socketで接続し、UTF-8 JSONとLFからなる1行を送信する。通常RPCは1行の応答を読み終了する。応答は `{"ok":...}` または `{"error":"..."}`。送信元を指定するフィールドは使われない。コンテナに割り当てたsocketが認証済み識別子である。

- `{"op":"send","to":"other","body":...}` : 許可された宛先に任意JSONを配送する。
- `{"op":"receive"}` : 1メッセージを取り出す。なければokはnull。受信後のACK及び再配送は実装しない。
- `{"op":"connect","to":"service"}` : 許可されたサービスがacceptを待機していれば双方向のraw streamを確立する。
- `{"op":"accept"}` : サービスにのみ許される。接続成立時の応答のsourceが認証済み接続元である。
- `{"op":"shared_list"}`、`{"op":"shared_get","name":"file.txt"}`、`{"op":"shared_put","name":"file.txt","contents":"..."}` : sharedを許可したコンテナだけが使える名前付き共有ファイル領域。内容をUTF-8文字列（バイナリはbase64等）として交換する。POSIX共有mountではない。
- `{"op":"propose","change":...}` : action固有のpropose privilegeが必要。
- `{"op":"schedule_decision","nonce":"...","delivery":{"to":"task","body":...}}` : 登録済み決定タスクが受け取ったnonceを使用する。deliveryはnullでもよい。

実行イベントは `{"op":"activity","title":"結果を検証中","state":"progress","parent":123}` で明示的に発行できる。parent は省略でき、通常は自己のイベント ID を使う。発行元は `activity_allow_child` に `parent`（自己のイベント ID）と `to`（許可先のコンテナ名）を指定し、別のコンテナがそのイベントを親に指定することを許可できる。許可は宛先の登録に結び付き、履歴の閲覧やイベントの変更を許可しない。詳細は `metadata` に JSON オブジェクトとして付けられる。メッセージ送受信とサービス接続はフレームワークが本文を記録せずに内部メタデータとして保持する。実行イベント取得APIは明示的なactivityと構成変更だけを返し、内部通信レコードを記録時の表示用親IDの導出に使用する。events:readの保有者は `{"op":"events_read"}`、events:streamの保有者は `{"op":"events_stream","after":123}` で取得する。履歴（events_read）は `before`、stream（events_stream）は `after` を排他的IDカーソルとして指定する。両方とも `limit` でページ件数を指定できる（既定100件、最大1,000件）。履歴の返値は `{"items":[...],"next_before":...}` であり、next_beforeがnullならこれより前の記録はない。streamは昇順の配列である。Webは過去のページを追加取得でき、後続はSSEとして配信する。rootのauditも同じbefore、limit、next_beforeを使う（`bin/ctl.py audit --limit 100 --before 123`）。保存した履歴の自動削除は行わない。

コンテナは `rpc("sleep")` で自分の休眠を申告できる。停止までの既定の猶予は60分。`rpc("sleep", now=True)` は停止猶予を省く。受信待ちメッセージや接続があると `sleep_busy` を返し、確立済みの中継が残る間は停止しない。休眠中でも認可済みのメッセージまたはサービス接続で起床する。管理者による停止とは異なり、登録と私有データを維持する。ホスト endpoint への直接入力は Core による起床を起こさない。申告する側は停止前に必要な状態を保存し、休眠後に Core を経由しない仕事を始めない。 停止判断前であれば、申告したコンテナは `rpc("cancel_sleep")` で申告を取り消せる。

Agent は `shell_sleep_policy` で、自分が所有する Shell の休眠方針を取得・変更できる。既定の `idle` ではコマンド終了後に猶予付きで休眠を申告し、`immediate` では猶予を省く。休眠でバックグラウンドのプロセスも停止するため、プロセスを維持したい場合は `keep_awake` を選ぶ。

root専用APIはcore.exを参照。初期サービスはstream上でJSON 1行の要求・応答を使用しているが、フレームワークはstream本文を解釈しない。PythonサンプルSDKはinitial/sdk.py。HTTPサービスの要求例は `{"op":"request","method":"GET","url":"https://example.org/"}`。LLMサービスの要求例は `{"op":"complete","messages":[{"role":"user","content":"こんにちは"}]}`。

## コンテナの種類・インスタンス・build

管理画面では種類の定義、権限、ビルド設定を編集し、その下に論理インスタンスの起動状態・実行世代IDを表示する。instantiableな種類はインスタンスを生成・削除でき、個別privilege、サービス接続・メッセージACLを設定できる。defaultは種類名で、名前付きインスタンスは `shell/worker-a` のような形式で指定する。削除は専用データも除去する。shellの初期インスタンスは context と workspace であり、対話からのshell呼出しでinstanceを省略するとworkspaceを使用する。

buildを有効にした定義には、論理ランタイム名をFROMにしたContainerfile、コンテキストのテキストファイル、ビルド用HTTP(S) proxyの有無を設定する。承認後に自動ビルドし、成功時のイメージIDで起動する。管理画面から明示的に再ビルドできる。Podman/BuildahとOCI runtimeには最新のセキュリティ修正を適用し、ビルド中にホストの秘密情報や追加mountが注入されない設定を確認する。ビルドの出力はホスト側の `data/build/<job-id>/output.log` で確認できる。

## 検証

```sh
mix test --no-start
python3 -m pip install -r initial/requirements.txt
PYTHONPATH=initial python3 -m unittest discover -s test -p 'test_*.py' -v
(cd client && cargo test --locked)
```

実機では起動後に管理画面で全初期コンテナがrunningであること、パスキーでログイン及びsudo認証できること、プロバイダー接続・モデル選択を経て対話が応答し、実行イベントの階層が更新されること、5分周期でdialogueの専用 /data/activity.txt（ホスト上のdata/private/<storage-id>/activity.txt）に活動記録が残ることを確認する。管理クライアントから構成変更を提案・レビュー・承認し、権限の変更、停止・再起動、専用ストレージの保持、再起動時の構成復元を検証する。構成変更RPCはSQLiteへの確定後に応答し、Podman状態の照合は独立ワーカーで継続する。1回のPodman REST通信は15秒を期限とし、実行状態が反映中またはエラーの場合も別の認可済み要求を処理できる。実運用の前にはPodman inspectで実際のmount、namespace、capability、cgroup、ネットワークポート、セキュリティラベルを検査する。

設計判断と信頼境界はdocs/architecture.md、検証結果と残作業はdocs/report.mdに記載している。

現行の固定値と撤廃した制限の一覧は [固定制限の監査](docs/limits.md) を参照。

認証の有効期間を管理者が指定する場合は、auth定義内の `auth_config.json` に正の秒数 `session_seconds`、`sudo_seconds`、`challenge_seconds` を明示する。短時間のsudo JWT、署名検証、セッションへの束縛、使い切りchallengeは維持される。指定がなければ既存の認証契約との互換性を保つ。

対話がLLMへ返す各ツール結果は16,000 Unicode文字以内であり、この範囲に切り詰め通知を含める。超過した場合は部分結果であることと、focused read（対象ファイルの特定行を読む、検索範囲を絞る等）を促すメッセージを返す。会話のツール実行件数やコンテナ間RPCには同じ上限を適用しない。shellの既定実行期限は60秒で、ツール引数 `timeout_seconds` に正の有限秒数を指定すれば呼出しごとに変更できる。shellツールの `title` に処理内容を指定すると実行イベントにそのタイトルを表示する。例えば `{"title":"データを集計する","command":"python3 script.py","timeout_seconds":180}` は「データを集計する」のタイトルで180秒の期限を指定する。titleを省略した呼出しでは汎用のシェル実行タイトルを使用する。期限超過時は停止理由 `timeout` と、その時点までの標準出力・標準エラーが返る。



## 共有ファイルと複数変更

初期構成ではagent-managerに共有ルート /shared（ホストの data/workspace）をRWで割り当てる。agentとshellにはインスタンスごとに /shared/conversation/<id> RW、/shared/attachment/<id> RO、必要な /shared/project/<project>、/shared/context/common を割り当てる。共通コンテキストはメインRW・サブROである。種類manifestのworkspace_allocatableには割り当てを許す親ディレクトリと最大ro/rwを指定し、instantiateのworkspaceでその範囲を狭められる。指定を省略しても割り当て可能領域の全体はマウントしない。種類manifestのworkspaceは論理インスタンス名（または既定規則の "*"）から相対サブディレクトリとro/rwの対応表へのマップであり、空文字のパスは共有ルートである。ホスト側でopenat2によりシンボリックリンクを含まないマウント元を取得し、固定したディレクトリを共有領域外の一時bind mountにしてPodmanへ渡す。各コンテナの /data は引き続き別々である。Webの「共有ファイル」からファイルを選択・アップロード・プレビュー・ダウンロードできる。アップロードはボタン押下で開始し、ファイル別に結果を表示する。チャットへの画像添付は /shared/attachment/<id> に保存し、Markdown画像参照を入力する。shell toolで /shared 内のファイルを作成・編集できる。対話の定義参照ツールでは出力先を指定して manifest.json、files/、security.md を書き出せる。提案ツールの define actionでは manifest_file にワークスペース内のmanifest、file_sources にファイル名とワークスペース相対パスの対応を指定できる。実際の源泉をその場で読み取って提案内に保存するため、後からワークスペースを変更しても承認対象は変化しない。共有ファイル自体は未信頼で、認証情報の保存場所にしない。既存SQLite上の shared RPCとは別である。


### Gitによる構成管理

構成管理画面でGitの承認済みコミットを確認できる。data/config.git の approved branch を参照するには以下を実行する。直接編集して実行構成を書き換えるインタフェースではない。

```sh
git --git-dir="${CURATORIUM_DATA:-data}/config.git" log --graph approved
git --git-dir="${CURATORIUM_DATA:-data}/config.git" ls-tree -r approved
```

提案はスレッドであり、各候補のコミット、議論、レビューを保持する。候補を選択してレビュー・承認できる。基点が現行headと異なる場合は「現在の構成と統合」を実行する。初期integratorタスクは構成変更イベントを受けて自動的に統合候補の作成を要求する。競合したキーは管理画面の選択フォームで解決できる。タイトル付き下書きの変更セットは既存スレッドに追加できる。起動・停止・再ビルド及びインスタンス登録は実行状態として管理する。個別許可を持つインスタンスの削除は許可の消滅だけをGitに記録する。

「配信リポジトリ」で信頼する配信者の公開HTTPS URLと参照（例: refs/heads/approved）を登録する。登録後、対話に取得・更新・統合提案を依頼できる。rootも画面から取得・配信ファイルの確認・統合提案を実行できる。取得、提案、承認は独立している。複数配信元を登録可能であり、承認される統合候補はローカルapprovedコミットと配信コミットを親にする。

#### 配信者用

初期定義を格納するGitリポジトリはbootstrap.jsonから以下のコマンドで作成できる。特定用途の配信にはmanifests及びchangesをその用途に対応する範囲だけにしたJSONを渡す。既存の配信先bareリポジトリを指定すると配信履歴を継続する。配信者が手動で初期リポジトリを作成する場合は次を実行できる。

```sh
mix run --no-start bin/export_distribution.exs -- data/bootstrap.json distribution.git
git --git-dir=distribution.git push https://example.com/distribution.git refs/heads/approved
```

#### curatorium-init の継続配信

`yuriha-chan/curatorium` の main へのpush又は手動実行で、Actionsの **Update initial distribution** が `yuriha-chan/curatorium-init` をbare cloneし、正規化した初期定義を develop にpushする。配信候補の生成では `init_config.py --distribution` を使い、Podmanイメージの解決やruntimes.jsonの作成は行わない。配信元のapprovedにあるauthのoriginを維持する。配信コミットには生成元CuratoriumのコミットIDを記録し、同一内容の再生成では空コミットを作成しない。developとapprovedの履歴を引き継ぎ、force pushしない。

初回の設定:

1. GitHubでfine-grained PATを発行し、アクセス先を **curatorium-init のみ**、権限を **Contents: Read and write** にする。
2. Curatoriumリポジトリの Settings → Secrets and variables → Actions に `CURATORIUM_INIT_TOKEN` として登録する。認証情報はpushステップだけに渡す。ワークフロー自身のGITHUB_TOKENはCuratoriumの読取専用である。
3. curatorium-initのapprovedにブランチ保護/rulesetを設定し、PR経由の変更のみを許可し、直接pushへのバイパスとforce pushを無効にする。独立したレビュアーがいる場合は承認を必須とし、追加pushで承認を失効させる。単独の管理者がレビューする場合は必須承認数を設定せず、差分を確認して手動マージする。

[develop → approved の比較・PR作成](https://github.com/yuriha-chan/curatorium-init/compare/approved...develop?expand=1) で候補の実装と権限等をレビューし、承認した内容を **Create a merge commit** で反映する。配信履歴の祖先を保持するためsquash/rebaseは使用しない。Actionsはapprovedを更新せず、PRの作成・レビュー・マージを自動実行しない。利用側では引き続き `refs/heads/approved` を登録し、承認済み配信だけを取得する。

初期構成の配信祖先を初回起動時から含める場合は、インフラメンテナが発行済みブランチのbundleとコミットIDを指定できる。ローカルbootstrapと配信スナップショットがauthのorigin以外で一致しない場合は起動しない。

```sh
git --git-dir=distribution.git bundle create initial.bundle refs/heads/approved
export CURATORIUM_INITIAL_BUNDLE="$PWD/initial.bundle"
export CURATORIUM_INITIAL_COMMIT="$(git --git-dir=distribution.git rev-parse approved)"
bin/curatorium
```

配信から追加された種類のdefaultインスタンスは停止状態で登録される。起動・停止設定はGitの対象外であるため、追加サービスは承認後に構成管理画面から起動する。例えばAgent Managerを含む初期構成への更新では、agent-managerの起動設定とdialogueからの接続許可を確認する。agentとshellの各実行インスタンスはManagerが作るため、defaultを起動する必要はない。

配信ツリーの正規形は [`Snapshot`](lib/curatorium/snapshot.ex) が定義する。構成履歴と配信の責任分界は [設計文書](docs/architecture.md) を参照する。配信から種類定義をなくすことは種類を削除する操作として適用しない。取得用サービスは公開HTTPSのみ対応し、非公開配信元の認証情報やGit署名の検証・強制は実装していない。

### ランタイム

定義は `"runtime":"python"`、Containerfileは `FROM python` のように論理名を指定する。インフラメンテナはランタイムの実体、標準コマンドの対応、意図しない自動実行の不存在、セキュリティ更新を管理する。対応表の場所は環境変数 `CURATORIUM_RUNTIMES` で変更可能である。対応表の変更後に固定フレームワークを再起動すると該当する定義の実体を再解決する。git-fetchを実行するランタイムにはgit及びCA証明書が必要である（initial/Containerfileに含む）。

### 接続スコープ

サービスの定義に `"scopes":["basic","admin"]` のように使用するスコープを宣言する。接続の変更では `{"action":"access","from":"worker","to":"service","allow":true,"scope":["basic"]}` のように許可・剥奪するスコープを指定する。省略時はbasicである。個別接続も同じscope配列を指定する。SDKのサービス側は認証済みsourceの `source["scope"]` から実効スコープを参照する。複数のスコープがある場合はセキュリティモデルに対応する操作・データアクセスを記述する。

レビューは変更対象の提案コード全文と、対応関係が明瞭な場合は変更差分、そうでなければ変更前の定義全文を含める。関連コンテナのセキュリティモデル・構成メタデータも含める。「関連コンテナの実装をレビューコンテキストに含める」を有効にすると定義変更のない関連コンテナの現行実装も含める。

### シークレット

構成管理画面の「シークレット管理」で名前・値・利用主体を設定する。管理にはadminスコープ、値の取得にはbasicスコープの接続許可と利用主体の登録が必要である。SDKでは `result(service("secrets", {"op":"get","name":"my-secret"}))` で取得する。利用主体は種類全体もしくは論理インスタンス名単位であり、シークレットサービス固有の内部データである。利用者は取得した値・複製を永続化せず、再起動で消滅させ、意図した宛先のみに送信することを保証する。対話に値を渡したり、イベント・ソースコード・提案に値を記述したりしない。管理画面は値を返さない。

### エージェントとプロジェクト

Dialogueは認証とWebとの通信を担当し、Agent Managerはプロジェクト、エージェントの親子関係、ストレージ、シェル割り当てを管理する。AgentとShellは個別にインスタンス化する。会話一覧でプロジェクトを作成し、所属する会話または未所属の会話を作成する。サブエージェントは親会話の配下に表示される。会話を選び直しても応答生成は中断しない。生成中に追加指示を送信でき、質問にはボタンまたはテキストで回答する。

Agentはspawn_agent、send_message、answer_question、agents、wait、question、cancel_agent、shell_createを使える。Managerは認証済み発信元と親子関係を検査して永続メールボックスへ配送し、応答や完了を待つことなく受付を返す。専用シェルを既定とし、追加シェルを独立した/dataだけで生成することもできる。会話設定のフォークは、選択元のモデル設定、履歴、コンテキストファイルと添付を複製する。プロジェクト共有ファイルは参照を維持し、個別の作業領域は複製しない。初期コンテナのセキュリティモデルはinitial/agent-manager.md、agent.md、shell.md、dialogue.mdに記述する。

種類定義とインスタンスには表示用titleを指定できる。実行イベントは発行元の論理名と記録時点のタイトルを併記する。

### 送信コンテキストと動的表示

会話IDが1の場合、`/shared/conversation/1/context/context.txt` が送信コンテキストを定義する。各行を記述順に展開する。例えば:

```
system:@/shared/context/common/AGENTS.md
@./summaries/summary1.md
!messages[34-42]
!messages[62-]
system:!runningSubagents
system:!contextUsage
```

`!messages[ID]` は1記録、`!messages[A-B]` は両端を含む、`!messages[A-]` は以降の記録を指定する。一回のAPI出力に含まれるすべてのツール呼出し及びその結果を順序付きの1記録として扱う。ファイル参照と動的指示には `system:`、`user:`、`assistant:` を付けてロールを指定できる（省略時user）。履歴範囲は記録固有のロールを維持する。参照ファイルを不変として作成し、すべての準備を終えたら定義ファイルを原子的に置換する。次のLLM呼出しから反映される。参照ファイルは割り当て済み共有領域の通常ファイルのみを許し、@./ は自身のcontextディレクトリを起点とする。!runningSubagentsは空なら省略し、存在する場合は短いIDと状態だけを挿入する。再帰的な定義展開はしない。履歴消去は対象会話のみでコンテキスト定義を初期化するが、連番を再利用せず、共有ファイルを削除しない。

LLMサービスの `initial/model_capabilities.jsonl` が provider・API・モデル名の組合せごとに `reasoningValidatesPrefix`（未確認はnull）、`systemRole`、`systemInstructionsAfterContext` を定義する。通常対話はResponsesを使用する。GPT-6.2以降では永続system指示をdeveloperメッセージに変換し、最後の開放型履歴範囲の後にあるsystem指示だけをトップレベルinstructionsとして送る。既存のcontext.txtは書き換えないので、この形式を使うには上記のように明示する。モデル・接続・APIが一致し、prefixを検証するモデルでは実効入力のハッシュが一致する場合に保存済みreasoningを再投入する。圧縮前には `compression_instructions` ツールを呼び出してモデル固有の手順を確認する。明示的なChat Completions利用では `resolve_model` に `api:"chat_completions"` を指定できる。

Markdownの `![description](/shared/path/to/image.png)` のような実在する共有ファイルへの画像埋め込みはPNG、JPEG、GIF、WebPの画像入力となり、ツール結果にも使用できる。Markdownとしてパースし、コード例やエスケープされた記法は画像入力としない。画像を読めない場合はモデル入力に短い説明を付加して応答を続ける。SVGはサニタイズした表示用画像として扱う。Mermaidは `mermaid` フェンス、動的コンポーネントは `widget` フェンスで参照する。

```widget
{"path":"/shared/conversation/1/workspace/widget.json","data":{"x":3}}
```

例えば定義ファイルは以下のように記述する。

```json
{"widgets":[{"type":"text","text":"二乗"},{"type":"range","id":"x","label":"x","min":0,"max":10,"step":1,"value":2},{"type":"output","label":"結果"}],"wasm":"/shared/conversation/1/workspace/square.wasm","export":"compute"}
```

上記は従来の定義である。新しいversion 2では、状態IDと参照、行・列・グリッドのレイアウト、ボタン、数値・範囲・チェック・色入力、出力、グラフ、ドラッグ可能な図形、汎用の構造化テキスト表示（view）、WASMのRGBA8画素バッファを定義できる。画素バッファにはポインタの座標・押下状態を割り当てられるため、カラーピッカー自体の描画と色計算もWASMで実装できる。viewは任意の色・背景・文字装飾・配置と選択肢を定義でき、静的な表示定義またはWASMが出力するUTF-8 JSONツリーを描画する。差分計算やノベルの状態遷移はwidget側に委譲する。WASMのcomputeは数値状態を受け取り、multi-valueの結果を状態と出力へ割り当てる。output及びrangeの数値表示には `"format":".2f"` などの書式を指定でき、計算値そのものは変更しない。初期PythonランタイムにはWABT、Clang/LLD、Rust/Cargoとwasm32-unknown-unknown向け標準ライブラリを含む。仕様と実装例は `initial/widget_spec.md`、対話エージェントからは `widget_spec` ツールで取得できる。実装の監査境界は [docs/widget-security.md](docs/widget-security.md) を参照。Markdownの数式は `$...$` と `$$...$$` をTemmlでMathMLに描画する。WASMはimportsを持たない専用Workerで動作する。共有ファイルへの書込み、ネットワーク、dialogueへの送信を許さない。定義とWASMは表示のたび、実行完了イベント及びWebアップロード完了時に再取得され、保存済みメッセージ自体は参照のみを保持する。
