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

# Resource policy and implementation authority

The strategy of resisting goal hijacking and waste through possible rate limits does not delegate resource policy to the implementer. Not every resource requires protection, not every path crosses the same trust boundary, and the initial implementation need not enforce speculative limits. Select a simple architecture that identifies authenticated callers, separates privilege and external credentials, and leaves a suitable enforcement point for a future explicitly requested policy.

Do not introduce a quota, rate, count, size ceiling, retention policy, delay, deadline, resource allocation cap, or default value on the implementer's own authority. Before adding one, obtain an explicit requirement identifying the resource, threat, scope, trust boundary and the value or authority that decides it. Do not create a general quota subsystem or configurable arbitrary defaults solely to anticipate such requests. Preserve authorization, credential validity, protocol grammar and genuine system bounds; explain the source of a necessary bound rather than presenting application choices as technical necessities. Distinguish functional responsiveness and liveness contracts from resource quotas: bound work per request, paginate retained histories, and separate potentially blocking external operations from the process that owns authorization and configuration. Explain the semantics requiring serialization and keep them intact. Agree concrete deadlines and page defaults/maximums with the user; these are not authority to introduce unrelated limits. Prefer a single explicit approval contract over pre-release compatibility branches.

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
