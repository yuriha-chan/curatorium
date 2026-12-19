# Implementation and Security Auditability

Prioritize security auditability over testability and implementation convenience.

The implementation must make security boundaries, privilege usage, trusted inputs, and security-relevant state changes easy to identify and inspect.

Keep security-critical code small and explicit.

For each privileged operation, make it clear where authorization is checked and why the operation cannot bypass that check.

Avoid unnecessary indirection, dynamic dispatch, implicit behavior, and abstractions that obscure security-relevant execution paths.

Separate code that exercises privileges from code that does not require them.

Prefer explicit data structures and control flow when they make security properties easier to verify.

Keep the relationship between security design documents and the code implementing their guarantees clear.

When modifying security-relevant code, identify the guarantees and assumptions affected by the change.

Use tests to demonstrate typical functionality and error handling contracts. Do not substitute security design with listing security tests in known scenarios.

Do not introduce additional abstraction layers, dependency injection, or mocks solely to facilitate testing.

Prefer implementations whose security properties can be understood through code inspection and examination of the relevant system configuration.

# Goal
1 OTPアプリケーション、SQLite、Podman連携 コンテナの生成・起動・停止・状態復元ができる
2 Unix domain socket、メッセージング、接続制御 隔離されたコンテナ間で許可された通信だけが成立する
3 privilege、特権API、構成変更 権限のない操作が拒否され、変更が永続化される
4 rootタスク、管理者クライアント、承認 管理者が構成変更を承認・拒否できる
5 HTTPプロキシ、LLMサービス 外部HTTP通信とLLM利用、認証情報登録ができる
6 スケジューラー、初期タスク ユーザー対話と定期的な自律活動が動作する
7 AI監査、セキュリティモデル、動的更新 監査・承認を経てタスクやサービスを更新できる

# Rules
Use git.
Save architectural decisions / code structure in docs/architecture.md concisely.
Avoid overengineering. Avoid adding corner case tests, solve by simplification and responsibility definition.
Only leave necessary comments. Decisions should go in architecture, purpose should go in commit message, observation go in report. Never use code comment as a communication channel to User.
Never use version dependent language. Never use "v2", "revised", "old", "new","now" etc.

