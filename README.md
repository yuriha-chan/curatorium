# Curatorium

単一Linuxホスト上で常駐コンテナを管理し、Unix domain socketを介して相互通信と構成変更を制御するOTPアプリケーションである。固定部分はElixir、SQLite、rootless Podman REST APIで構成し、初期コンテナはPythonで実装している。初期コンテナの言語はフレームワークの要件ではない。

## 起動

このソースは開発用の実装であり、実運用の前に専用Linuxホストで統合検証を行うこと。カーネル、Podman、cgroup、SELinux/AppArmor、外部ネットワークポリシーを信頼境界とする。ホストの通常利用アカウントではなく専用の非rootアカウントを使用し、管理ソケットをTCP公開せず、サービス用の外向き通信についてもホスト及び内部ネットワーク宛てを遮断する。

必要な環境: Elixir/Erlang/OTP、Mix、Git、curl、flock、Python 3、rootless Podman、slirp4netns、cgroup v2、64ビットLinux、静的リンク可能なCコンパイラとlibc開発ファイル（HTTPプロキシ用。Debian系ではbuild-essential）。Hex依存はJasonとExqlite。ホスト上の開発ツール及びExqliteのビルド要件も用意する。ホストで要求された資源ポリシーはホスト管理者が管理する。

専用アカウントのセッションで以下を実行する。最初に管理者がPython実行環境のイメージを検証し、ローカルに導入する。

```sh
systemctl --user start podman.socket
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

タグは初期設定作成時に完全なローカルイメージIDへ解決される。イメージの内容と依存関係が監査済みであることは管理者の責務である。フレームワークはコンテナの作成前にローカルIDを検査する。既存のSQLite構成が存在する場合、bootstrap.jsonは構成を上書きしない。

初回起動時にはauthサービスが初期化パスワードを生成し、起動CLIに表示する。パスキー未登録時にはauth専用SQLiteに保持し、初回登録時に無効化する。稼働中のauthから現在有効なパスワードを再表示するには、同じホストアカウント・同じCURATORIUM_RUNで `python3 bin/bootstrap_status.py --wait 10` を実行する。別端末で固定フレームワークから独立したWebクライアントを起動する。ブラウザが信頼するTLS証明書（指定ホスト名に対する証明書と秘密鍵）を用意する。開発時はローカルCAで発行し、利用端末の信頼ストアに登録してもよい。

```sh
cd client
mix deps.get
mix compile
CURATORIUM_ORIGIN=https://localhost:8443 \
CURATORIUM_TLS_CERT=/absolute/path/cert.pem \
CURATORIUM_TLS_KEY=/absolute/path/key.pem \
mix run --no-halt
```

ブラウザで https://localhost:8443 を開き、初期化パスワードを入力してWebAuthnパスキーを登録する。セッションは12時間、パスキー再認証で発行されるsudo JWTは10分間有効であり、有効期間中は複数の管理操作に使える。パスキー追加もsudoが必要。パスキーの全喪失に対するリカバリーは実装しない。管理者は単一の論理IDである。TLSのoriginはbootstrapとクライアントで一致させる。別端末からアクセスする場合は証明書・DNS・originを適切に設定し、`CURATORIUM_WEB_BIND` を待ち受けIPに指定する（既定は127.0.0.1）。ホスト側auth/admin/userの各Unix socketはTCP公開しない。

### リバースプロキシによるTLS終端

同一ホスト上のNginx等でTLSを終端する場合、公開HTTPS origin（例: `https://curatorium.example.com`）をbootstrapの `--origin` とクライアントの `CURATORIUM_ORIGIN` に指定する。クライアントには証明書を渡さず、次の設定で起動する。

```sh
cd client
CURATORIUM_ORIGIN=https://curatorium.example.com \
CURATORIUM_WEB_MODE=proxy \
CURATORIUM_WEB_PORT=8080 \
mix run --no-halt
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

### LLM接続

LLM接続画面から、sudoを有効にしてChatGPT / Codex（公式Sign in with ChatGPT）またはOpenCode Goを登録し、利用モデルを選ぶ。ChatGPTのOSS向けSign in with ChatGPTでは、OpenAIが指定するループバックURI（http://127.0.0.1:1455/auth/callback）へ戻る。公開HTTPS originを代入することはできない。ブラウザ端末からサーバーのループバックに届かない場合は、認証後の接続エラー画面のアドレス欄に表示された完全なURL（code、state、初回はclient_idを含む）を、認証を開始した同じCuratoriumセッションの入力欄に貼り付ける。コード交換が拒否された場合は表示されたエラーに従って認証を開始し直す。PCから自動で受け取るには、ブラウザを動かしているPC側で `ssh -N -L 1455:127.0.0.1:1455 curatorium@server` を実行できる。この場合も1455を外部公開せず、Webクライアントのループバック受信口から設定済み公開HTTPS originへ転送する。Goは「OpenCode Goでログイン」からOAuthデバイス認証を開始し、認証ページを開き、表示された確認コードを照合してGo契約のワークスペースを選択する。LLMサービスが認証結果をpollするため、ブラウザからのコールバック接続は不要である。認証完了後、利用モデルの一覧が自動取得されるので、使用するモデルを選択する。モデル一覧の参照にはsudoは不要だが、既定モデルの変更には必要である。ChatGPTでは当該アカウントの `/v1/models` が返す表示対象だけを順序どおり取得し、取得エラーと利用可能モデルがない場合を区別して表示する。APIキーの手動登録は代替手段として残す。GoのOAuthによる接続解除はCuratoriumの保存済み認証情報を削除する。必要に応じてConsole側でも認証許可を取り消す。Codex、OpenCodeのCLIは実行しない。直接のOpenAI互換APIトークンも登録可能であり、トークンはサービス内の専用データに格納する。対話とレビューの推論は外部通信・利用料を伴いうる。

通常対話はChatGPT、OpenCode Go、Responses互換の直接接続のいずれもResponses APIを利用する。対話画面を開くと登録済み接続のモデル一覧を取得し、入力ごとに選択できる。「モデルを取得」で再取得する。「既定」はLLM接続画面で設定したモデルを使用する。直接接続のURLは `/responses` 又は `/chat/completions` の完全なエンドポイントを指定し、ResponsesとChat Completionsの切替には同じbase URLを使用する。互換サーバー自身がResponses APIを実装している必要がある。認証情報と既定モデルの変更は管理経路に限定する。

LLMサービスのRPCは、テキスト推論 `{"op":"complete","messages":[...]}`、Responses推論 `{"op":"responses","input":[...],"tools":[...],"allow_tools":true}`、Chat Completions推論 `{"op":"chat_completions","messages":[...],"tools":[...],"allow_tools":true}` を提供する。toolsは任意で、各関数のname、description、parameters（JSON Schema）の配列である。明示的な推論APIの返値 `{"ok":{"text":"...","calls":[...],"history":[...],"fallback":false}}` は一回の推論に対応し、呼出し元がhistoryのモデル出力とツール結果を次回のinput/messagesへ追加する。Responsesの結果はfunction_call_outputのcall_id、Chat Completionsの結果はrole:toolのtool_call_idを使用する。ChatGPTプラン接続はResponsesのみ対応する。指定がなければ既定モデルを使用し、dialogueとrootはresolve_modelで確認したモデル参照を各呼出しのrouteに指定できる。LLMサービスは会話履歴を保持しない。

対話コンテナは単一の会話識別子とモデル非依存のユーザー入力・応答・ツール結果を専用 /data/conversation.json に記録する。同じモデル・認証接続では現在のResponses出力項目を再送し、モデル切替・コンテナ再起動時には永続化された意味履歴から再構成する。別モデルに以前の暗号化推論やプロバイダー固有IDを送信しない。時間・回数・履歴量による自動破棄は行わない。

TypeScriptを編集した場合は `cd client/frontend && npm ci && npm run build` で配信JSを生成する。配布物にはコンパイル済みのJSを含む。

既存のSQLite構成を持つデプロイはbootstrap.jsonの再生成だけでは更新されない。auth、root/dialogue、http、shell、deciderの定義、ACLとイベント・設計・提案権限を、既存の管理手段と監査プロセスを用いて明示的に移行する。一度に上書きする移行処理は用意していない。

構成管理の対象コンテナ行の「定義」から「定義を編集」を開き、置換するローカルソースファイルを選択すると、フォームにファイルの内容が取り込まれる。変更箇所以外の定義を維持して「変更を提案」で登録できる。コンテナ名と同じ `.md` ファイルはsecurity文書を置換する。固定部分・初期コンテナ・Webの更新手順は下記の「既存環境の更新」を参照。

主要な環境変数は `CURATORIUM_DATA`（既定はプロジェクト内data）、`CURATORIUM_RUN`（既定は $XDG_RUNTIME_DIR/curatorium）、`CURATORIUM_PODMAN_SOCKET`、`CURATORIUM_BOOTSTRAP`。管理CLIには必要に応じて `--run /path` をサブコマンドより前に指定する。runはUnix socketのパス長制約を満たす短いパスを使う。異なるインスタンスは別のdata/runを使う。

## 構成管理

Webクライアントは管理操作をrootへ、通常対話をdialogueへ独立したUnix socketで接続する。両者がauthへ認証を照会する。対話はResponses APIを利用し、モデルとeffortを呼出しごとに選択できる。対話履歴はdialogueの専用 /data/conversation.json に自動保存し、ログインや再起動後に復元される。履歴を消去する操作、中断ボタン、応答テキストの逐次表示、現在の実行イベント1行、Markdownとコードの構文強調を提供する。中断は完了済みのツール実行を取り消さない。モデル切替時は意味履歴から文脈を再構成する。通常の本文を命令として実行しない。対話で作成した提案は管理画面で確認できる。

構成管理では定義、起動・停止、privilege、サービス接続、メッセージ許可、スケジューラーを同じ変更セットに順番に追加できる。タイトルを指定し、一件の提案として提出するか、sudoを経て直接適用する。起動・停止だけの提案はレビュー不要で、それ以外は全体を一度レビューし、言語と分量を指定できる。別の保留提案は変更後の構成で再検証し、有効ならレビューを解除して再レビュー可能にし、無効ならstaleとする。承認に待機時間はない。詳細APIのJSONは最終手段である。rootによる直接適用も構成・権限検証を経る。

### HTTP(S)プロキシ

対話から呼び出すシェル内のcurl、git、pip等にHTTP(S)アクセスを許可する場合は、構成管理の「サービス接続」で、送信元shell、接続先http、許可を選択して提案・承認する。対話コンテナ自身ではなくシェル実行サービスへの許可である。同様の許可は任意のタスク・サービスコンテナに適用できる。初期構成ではHTTPアクセスはまだ付与しない。許可後、フレームワークがそのコンテナを再作成し、標準プロキシ環境変数を自動設定する。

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

定義の中のimageは完全なsha256イメージID、commandは引数配列、filesはテキストファイル名と内容の対応、securityはセキュリティ設計文書、kindはtask/service、networkとsharedは真偽値、endpointはnull/admin/user/auth。ネットワークはserviceのみ、adminはrootのみ、userはdialogueのみ、authは非ネットワーク・非共有のauthサービスのみ。trace_connectionsは省略時trueの任意の設定である。サービスはオプションのprotocol（JSON要求・応答の説明）を定義できる。対話はprotocolを公開した起動中のサービスへの許可済み接続をツールとして利用できる。コマンドはスペースで連結してシェルに渡さない。任意言語の利用は、管理者が導入するベースイメージとcommandによって指定する。 workspaceはshellとdialogueに限り指定可能な追加の真偽値で、/shared を提供する。

```sh
python3 bin/definition.py --name example --kind task --image python:3-slim \
  --code ./my_code --security ./security.md --output data/define-example.json \
  python3 /curatorium/code/main.py
cat data/define-example.json # 管理画面の提案フォームに貼り付ける
```

対話でサービスやタスクの設計を指示すると、現行のローカルイメージ、Python SDK、構成を参照して定義を提出できる。必要な定義・権限・接続・起動を同じ順序付き提案に含められる。例えば記憶サービスと整理タスクには、サービスとタスクの定義、起動、対話と整理タスクからサービスへの接続、必要ならLLM接続、スケジューラーへの整理タスクの追加が必要となる。指定された複数タスクはtickごとに順番に選択する。停止しても専用データは保持する。フレームワークの再起動時には管理ラベルに一致するコンテナのみを照合し、必要な世代のコンテナとsocketを再構成する。

## コンテナAPI

各コンテナの `/curatorium/ipc/s` へUnix stream socketで接続し、UTF-8 JSONとLFからなる1行を送信する。通常RPCは1行の応答を読み終了する。応答は `{"ok":...}` または `{"error":"..."}`。送信元を指定するフィールドは使われない。コンテナに割り当てたsocketが認証済み識別子である。

- `{"op":"send","to":"other","body":...}` : 許可された宛先に任意JSONを配送する。
- `{"op":"receive"}` : 1メッセージを取り出す。なければokはnull。受信後のACK及び再配送は実装しない。
- `{"op":"connect","to":"service"}` : 許可されたサービスがacceptを待機していれば双方向のraw streamを確立する。
- `{"op":"accept"}` : サービスにのみ許される。接続成立時の応答のsourceが認証済み接続元である。
- `{"op":"shared_list"}`、`{"op":"shared_get","name":"file.txt"}`、`{"op":"shared_put","name":"file.txt","contents":"..."}` : sharedを許可したコンテナだけが使える名前付き共有ファイル領域。内容をUTF-8文字列（バイナリはbase64等）として交換する。POSIX共有mountではない。
- `{"op":"propose","change":...}` : action固有のpropose privilegeが必要。
- `{"op":"schedule_decision","nonce":"...","delivery":{"to":"task","body":...}}` : 登録済み決定タスクが受け取ったnonceを使用する。deliveryはnullでもよい。

実行イベントは `{"op":"activity","title":"結果を検証中","state":"progress","parent":123}` で明示的に発行できる。parentは省略可能で、自己の過去のイベントIDに限定する。メッセージ送受信とサービス接続はフレームワークが本文を記録せずに内部メタデータとして保持する。実行イベント取得APIは明示的なactivityと構成変更だけを返し、内部通信レコードを親子関係の探索に限って使用する。events:readの保有者は `{"op":"events_read"}`、events:streamの保有者は `{"op":"events_stream","after":123}` で取得する。WebクライアントはこれをSSEに変換し、親子関係を表示する。

root専用APIはcore.exを参照。初期サービスはstream上でJSON 1行の要求・応答を使用しているが、フレームワークはstream本文を解釈しない。PythonサンプルSDKはinitial/sdk.py。HTTPサービスの要求例は `{"op":"request","method":"GET","url":"https://example.org/"}`。LLMサービスの要求例は `{"op":"complete","messages":[{"role":"user","content":"こんにちは"}]}`。

## 検証

```sh
mix test --no-start
python3 -m pip install -r initial/requirements.txt
PYTHONPATH=initial python3 -m unittest discover -s test -p 'test_*.py' -v
(cd client && mix test --no-start)
```

実機では起動後に管理画面で全初期コンテナがrunningであること、パスキーでログイン及びsudo認証できること、プロバイダー接続・モデル選択を経て対話が応答し、実行イベントの階層が更新されること、5分周期でdata/private/dialogue/activity.txtに活動記録が残ることを確認する。管理クライアントから構成変更を提案・レビュー・承認し、権限の変更、停止・再起動、専用ストレージの保持、再起動時の構成復元を検証する。実運用の前にはPodman inspectで実際のmount、namespace、capability、cgroup、ネットワークポート、セキュリティラベルを検査する。

設計判断と信頼境界はdocs/architecture.md、検証結果と残作業はdocs/report.mdに記載している。

現行の固定値と撤廃した制限の一覧は [固定制限の監査](docs/limits.md) を参照。

固定資源制限の撤廃を既存構成へ反映する場合、固定フレームワークとWebを再コンパイル・再起動した上で、各初期コンテナ定義を私有データを保持したまま更新する。全コンテナのSDKが変更対象である。Webの配信済みJavaScriptも同梱する。

| コンテナ | 変更ファイル（initial/以下） |
| --- | --- |
| llm | sdk.py, llm.py, providers.py, network.py, llm.md |
| dialogue | sdk.py, dialogue.py, dialogue_tools.py, dialogue.md |
| shell | sdk.py, shell.py, shell.md |
| http | sdk.py, http_proxy.py, network.py, http.md |
| root | sdk.py |
| auth | sdk.py, auth.py, auth.md |
| decider | sdk.py |

llmとhttpのmanifestにquota.pyが含まれている場合はfilesから削除できる。llmをdialogueより先に更新する。シェル・HTTP・authの変更は対応するsdk.pyと同じ定義変更に含める。authの設定ファイル、既存の認証情報、私有データを初期化しない。固定部分の再起動時はgatewayのパス・Podmanの実行設定を適用するため、既存の管理対象コンテナを構成と私有データを保持して再作成する。

認証の有効期間を管理者が指定する場合は、auth定義内の `auth_config.json` に正の秒数 `session_seconds`、`sudo_seconds`、`challenge_seconds` を明示する。短時間のsudo JWT、署名検証、セッションへの束縛、使い切りchallengeは維持される。指定がなければ既存の認証契約との互換性を保つ。

対話がLLMへ返す各ツール結果は16,000 Unicode文字以内であり、この範囲に切り詰め通知を含める。超過した場合は部分結果であることと、focused read（対象ファイルの特定行を読む、検索範囲を絞る等）を促すメッセージを返す。会話のツール実行件数やコンテナ間RPCには同じ上限を適用しない。shellの既定実行期限は60秒で、ツール引数 `timeout_seconds` に正の有限秒数を指定すれば呼出しごとに変更できる。shellツールの `title` に処理内容を指定すると実行イベントにそのタイトルを表示する。例えば `{"title":"データを集計する","command":"python3 script.py","timeout_seconds":180}` は「データを集計する」のタイトルで180秒の期限を指定する。titleを省略した呼出しでは汎用のシェル実行タイトルを使用する。期限超過時は停止理由 `timeout` と、その時点までの標準出力・標準エラーが返る。

ツール結果とshellの実行期限を既存構成に反映する場合は、shell定義の `initial/shell.py` と `initial/shell.md`、続いてdialogue定義の `initial/dialogue_tools.py` と `initial/dialogue.md` を更新する（固定フレームワーク、Web、共通SDKの再ビルド・更新は不要）。

実行イベントのshellタイトルだけを既存構成に反映する場合は、構成管理のdialogue定義で `initial/dialogue_tools.py` と `initial/dialogue.md` を置換し、提案・レビュー・承認を行う。shell定義、固定フレームワーク、Webの更新は不要である。

## 共有ファイルと複数変更

初期構成ではshellとdialogueにだけ共通の /shared（ホストの data/workspace）をマウントする。各コンテナの /data は引き続き別々である。Webの「共有ファイル」からアップロード・ダウンロードできる。shell toolで /shared 内のファイルを作成・編集できる。対話の定義参照ツールでは出力先を指定して manifest.json、files/、security.md を書き出せる。提案ツールの define actionでは manifest_file にワークスペース内のmanifest、file_sources にファイル名とワークスペース相対パスの対応を指定できる。実際の源泉をその場で読み取って提案内に保存するため、後からワークスペースを変更しても承認対象は変化しない。共有ファイル自体は未信頼で、認証情報の保存場所にしない。既存SQLite上の shared RPCとは別である。

## 既存環境の更新

既存のSQLite、専用データ、パスキーやLLM認証を保持するため data/ は上書きせず、既存システムを停止した上でバックアップを取る。新しいソースを展開し、次の手順で更新する。bootstrap.json の再生成だけでは既存構成は更新されない。

1. 固定フレームワークを `mix deps.get && mix compile` で更新し、再起動する。Webも `cd client && mix deps.get && mix compile` で更新して再起動する。ビルド済み静的ファイルは同梱している。TypeScriptから再生成する場合は `cd client/frontend && npm ci && npm run build` を実行する。
2. 構成管理で最初にrootの定義を開き、`initial/root.py`、`initial/root.md`、`initial/sdk.py` を選択して置換し、単一の変更セットとして提案・レビュー・承認する。旧rootが動いている間は直接適用せず、他の構成を途中で変更しない。旧rootのレビュー・承認に必要な単一変更互換経路がある。旧rootでレビューを行うにはLLM接続が有効である必要がある。
3. rootの再起動完了後、次の定義更新を一つの変更セットに追加し、sudo認証後に直接適用できる（既存のその他の定義項目は維持する）。
   - llm: `initial/llm.py`、`initial/providers.py`、`initial/network.py`、`initial/sdk.py`、`initial/llm.md`
   - dialogue: `initial/dialogue.py`、`initial/dialogue_tools.py`、`initial/workspace.py`、`initial/sdk.py`、`initial/dialogue.md`。共有作業領域を有効にする。
   - shell: `initial/shell.md`。共有作業領域を有効にする。
4. 全コンテナがrunningになった後、ページを再読み込みし、認証済み対話、モデル・effort選択、履歴、共有ファイルの往復、構成管理を確認する。旧版でメモリだけに保持していた対話履歴は自動移行しない。
