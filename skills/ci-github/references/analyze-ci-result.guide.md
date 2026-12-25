# CI 結果解析ガイド

## 目的
- GitHub Actions の CI 結果を workflow 外で解析するときに、`ci` スキルの CI 結果解析ガイドへ加える GitHub 固有の差分を定める。

## フロー
1. `ci` スキルの CI 結果解析ガイドの手順で解析する。
   - runtime 境界は `references/ci-runtime-boundary.reference.md` に従い、workflow と `.ci/scripts/**` から `a3-lint` / その他 `a3-*` コマンドを呼ばない。
2. 失敗の分類に次を加える。
   - trusted CI assets の解決失敗は、base の lock・資産状態（初期導入・不整合・fail closed）で分類する。bootstrap の詳細は [trusted CI assets bootstrap](references/runner-trust-policy.reference.md#trusted-ci-assets-bootstrap) に従う。
   - 失敗または中断で終了し、ログがなく step が0件の job は、開始されていない。job ID は `gh run view <run-id> --attempt <番号> --json jobs` の `databaseId` で、調べる attempt を指定して特定し、`gh api repos/{owner}/{repo}/actions/jobs/<job-id>` で runner の割り当てと `check_run_url` を、`gh api <check_run_url>/annotations` で注釈を確認する。
     - GitHub-hosted の標準 runner を使う job で、注釈が割り当て失敗（`The job was not acquired by Runner` など）を示し、同じリポジトリの同じ runner label で最近開始できた実績、または発生時刻に対応する provider の混雑・障害の情報がある場合だけ、実行環境の失敗に分類する。
     - runner label や runner group の誤り、課金や予算による停止は設定の失敗に分類する。self-hosted や larger runner では、割り当て設定と runner の稼働を先に確認する。どちらとも特定できなければ原因未確定とし、再実行で原因を決めつけない。
   - 他の job の失敗だけを受けて失敗した集約 job は、別の原因として数えない。
3. 分類に応じて再実行を決める。操作の承認は git スキルに従う。
   - job を再実行すると、依存する後続の job も `needs` と `if` に従って再評価される。対象 job、後続の job、完了を契機に起動する workflow のいずれかが Release または package の公開に到達し得る場合は、先に公開先の状態を確認し、`references/ci-workflow-use-cases.reference.yml` の `partial-or-unknown-publish` と `rerun`、package では `references/package-publish-recovery-state.reference.yml` に従って可否を判断する。
   - 公開に到達しない job の実行環境の失敗は、修正せずに該当 job だけを `gh run rerun --job <job-id>` で再実行し、新しい attempt で対象 job と後続の job の結果を確認する。job が開始されない間、その検証は未実施とし、検証対象から外して合格にしない。繰り返し開始されない場合は、provider の障害情報とともに報告する。
   - コード、テスト、設定の失敗は、再実行で解消を待たず、原因を修正してから検証する。
