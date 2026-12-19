# Curatorium

単一Linuxホスト上で常駐コンテナを管理し、Unix domain socketを介して相互通信と構成変更を制御するOTPアプリケーションである。固定部分はElixir、SQLite、rootless Podman REST APIで構成し、初期コンテナはPythonで実装している。初期コンテナの言語はフレームワークの要件ではない。

## 起動

このソースは開発用の実装であり、実運用の前に専用Linuxホストで統合検証を行うこと。カーネル、Podman、cgroup、SELinux/AppArmor、外部ネットワークポリシーを信頼境界とする。ホストの通常利用アカウントではなく専用の非rootアカウントを使用し、管理ソケットをTCP公開せず、サービス用の外向き通信についてもホスト及び内部ネットワーク宛てを遮断する。

必要な環境: Elixir/Erlang/OTP、Mix、Git、curl、flock、Python 3、rootless Podman、slirp4netns、cgroup v2、64ビットLinux。Hex依存はJasonとExqlite。ホスト上の開発ツール及びExqliteのビルド要件も用意する。カーネルの資源制限を適用できるようにする。

専用アカウントのセッションで以下を実行する。最初に管理者がPython実行環境のイメージを検証し、ローカルに導入する。

```sh
systemctl --user start podman.socket
podman pull docker.io/library/python:3-slim
mix local.hex --force
mix local.rebar --force
mix deps.get
mix compile
umask 077
mkdir -p data
python3 bin/init_config.py --image docker.io/library/python:3-slim --output data/bootstrap.json
bin/curatorium
```

タグは初期設定作成時に完全なローカルイメージIDへ解決される。イメージの内容と依存関係が監査済みであることは管理者の責務である。フレームワークはコンテナの作成前にローカルIDを検査する。既存のSQLite構成が存在する場合、bootstrap.jsonは構成を上書きしない。

別端末、同一ホストアカウントで管理する。

```sh
python3 bin/ctl.py status
python3 bin/ctl.py credential-set --endpoint https://api.openai.com/v1/chat/completions --model YOUR_MODEL
python3 bin/ctl.py credential-status
python3 bin/ctl.py credential-check
python3 bin/ctl.py chat 'こんにちは'
```

tokenは非表示入力で渡し、コマンドライン引数や固定フレームワークのSQLiteには置かない。providerはOpenAI互換のchat completions APIを対象とする。credential-checkは実際のcompletionを呼び出すため外部通信・利用料が発生しうる。対話のLLM呼出しも同様である。

主要な環境変数は `CURATORIUM_DATA`（既定はプロジェクト内data）、`CURATORIUM_RUN`（既定は $XDG_RUNTIME_DIR/curatorium）、`CURATORIUM_PODMAN_SOCKET`、`CURATORIUM_BOOTSTRAP`。管理CLIには必要に応じて `--run /path` をサブコマンドより前に指定する。runはUnix socketのパス長制約を満たす短いパスを使う。異なるインスタンスは別のdata/runを使う。

## 構成管理

管理者CLIと対話CLIは別々のUnix socketを利用する。rootがホストアカウントのsocketアクセスを管理者認証として扱う。対話のテキストはLLMへの入力であり、特権操作には変換されない。

例としてdialogueからHTTPサービスへの許可を要求する。

```sh
printf '%s\n' '{"action":"access","from":"dialogue","to":"http","allow":true}' > data/request.json
python3 bin/ctl.py propose data/request.json
python3 bin/ctl.py proposals
python3 bin/ctl.py review PROPOSAL_ID
python3 bin/ctl.py proposal PROPOSAL_ID
python3 bin/ctl.py approve PROPOSAL_ID
python3 bin/ctl.py status
python3 bin/ctl.py audit
```

承認は提案から30秒経過し、当該構成に対するAIアドバイザリが記録され、提出者と承認者が権限を持つ場合にだけ適用される。承認CLIはレビューと変更を表示し、明示的なID入力を求める。拒否は `reject PROPOSAL_ID`。構成変更が承認されると同一epochに対する未決の提案はstaleとなる。

### 操作形式

| action | 内容 |
| --- | --- |
| define | manifest: 定義作成・更新。作成時は停止状態 |
| state | name, running: 起動・停止 |
| privilege | name, privileges: 提案権限等の明示的リスト |
| access | from, to, allow: サービス接続付与・剥奪 |
| message_access | from, to, allow: メッセージ送信付与・剥奪 |
| scheduler | settings: decider、targets、minutes、またはnull |

定義の中のimageは完全なsha256イメージID、commandは引数配列、filesはテキストファイル名と内容の対応、securityはセキュリティ設計文書、kindはtask/service、networkとsharedは真偽値、endpointはnull/admin/user。ネットワークはserviceのみ、adminはrootのみ、userはdialogueのみ。コマンドはスペースで連結してシェルに渡さない。任意言語の利用は、管理者が導入するベースイメージとcommandによって指定する。

```sh
python3 bin/definition.py --name example --kind task --image python:3-slim \
  --code ./my_code --security ./security.md --output data/define-example.json \
  python3 /curatorium/code/main.py
python3 bin/ctl.py propose data/define-example.json
```

定義承認後、必要なサービス接続権限、メッセージ権限、起動を個別に提案する。停止しても専用データは保持する。フレームワークの再起動時には管理ラベルに一致するコンテナのみを照合し、必要な世代のコンテナとsocketを再構成する。

## コンテナAPI

各コンテナの `/curatorium/ipc/s` へUnix stream socketで接続し、UTF-8 JSONとLFからなる1行を送信する。通常RPCは1行の応答を読み終了する。応答は `{"ok":...}` または `{"error":"..."}`。送信元を指定するフィールドは使われない。コンテナに割り当てたsocketが認証済み識別子である。

- `{"op":"send","to":"other","body":...}` : 許可された宛先に任意JSONを配送する。
- `{"op":"receive"}` : 1メッセージを取り出す。なければokはnull。受信後のACK及び再配送は実装しない。
- `{"op":"connect","to":"service"}` : 許可されたサービスがacceptを待機していれば双方向のraw streamを確立する。
- `{"op":"accept"}` : サービスにのみ許される。接続成立時の応答のsourceが認証済み接続元である。
- `{"op":"shared_list"}`、`{"op":"shared_get","name":"file.txt"}`、`{"op":"shared_put","name":"file.txt","contents":"..."}` : sharedを許可したコンテナだけが使える名前付き共有ファイル領域。内容をUTF-8文字列（バイナリはbase64等）として交換する。POSIX共有mountではない。
- `{"op":"propose","change":...}` : action固有のpropose privilegeが必要。
- `{"op":"schedule_decision","nonce":"...","delivery":{"to":"task","body":...}}` : 登録済み決定タスクが受け取ったnonceを使用する。deliveryはnullでもよい。

root専用APIはcore.exを参照。初期サービスはstream上でJSON 1行の要求・応答を使用しているが、フレームワークはstream本文を解釈しない。PythonサンプルSDKはinitial/sdk.py。HTTPサービスの要求例は `{"op":"request","method":"GET","url":"https://example.org/"}`。LLMサービスの要求例は `{"op":"complete","messages":[{"role":"user","content":"こんにちは"}]}`。

## 検証

```sh
mix test --no-start
python3 -m unittest discover -s test -p 'test_*.py' -v
```

実機では起動後にstatusで全初期コンテナがrunningであること、credential-checkに成功すること、chatが応答すること、5分周期でdata/private/dialogue/activity.txtに活動記録が残ることを確認する。管理クライアントから構成変更を提案・レビュー・承認し、権限の変更、停止・再起動、専用ストレージの保持、再起動時の構成復元を検証する。実運用の前にはPodman inspectで実際のmount、namespace、capability、cgroup、ネットワークポート、セキュリティラベルを検査する。

設計判断と信頼境界はdocs/architecture.md、検証結果と残作業はdocs/report.mdに記載している。
