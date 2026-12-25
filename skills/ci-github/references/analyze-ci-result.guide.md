# CI 結果解析ガイド

## 目的
- GitHub Actions の CI 結果を workflow 外で解析するときに、`ci` スキルの CI 結果解析ガイドへ加える GitHub 固有の差分を定める。

## フロー
1. `ci` スキルの CI 結果解析ガイドの手順で解析する。
   - runtime 境界は `references/ci-runtime-boundary.reference.md` に従い、workflow と `.ci/scripts/**` から `a3-lint` / その他 `a3-*` コマンドを呼ばない。
2. 失敗の分類に次を加える。
   - trusted CI assets の解決失敗は、base の lock・資産状態（初期導入・不整合・fail closed）で分類する。bootstrap の詳細は [trusted CI assets bootstrap](references/runner-trust-policy.reference.md#trusted-ci-assets-bootstrap) に従う。
   - 失敗または中断で終了し、ログがなく step が0件の job は開始されていない。`gh api repos/{owner}/{repo}/actions/jobs/<job-id>`（job ID は `gh run view <run-id> --attempt <番号> --json jobs` の `databaseId`）の `check_run_url` に `/annotations` を付けて注釈を確認し、runner の割り当て失敗を示す場合だけ実行環境の失敗とする。runner の指定や課金・予算による停止は設定の失敗、特定できなければ原因未確定とする。
   - 他の job の失敗だけを受けて失敗した集約 job は、別の原因として数えない。
3. 分類に応じて再実行を決める。操作の承認は git スキルに従う。
   - 再実行すると、後続の job も `needs` と `if` に従って再評価され、完了を契機に別の workflow が起動し得る。Release または package の公開に到達し得る場合は、先に公開先の状態を確認し、`references/ci-workflow-use-cases.reference.yml` の `partial-or-unknown-publish` と `rerun`、package では `references/package-publish-recovery-state.reference.yml` に従って可否を判断する。
   - 公開に到達しない実行環境の失敗は、修正せずに該当 job だけを `gh run rerun --job <job-id>` で再実行し、新しい attempt で後続の job まで結果を確認する。開始されるまでその検証は未実施とし、合格にしない。コード、テスト、設定の失敗は、原因を修正してから検証する。
