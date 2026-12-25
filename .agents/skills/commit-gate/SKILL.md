---
name: commit-gate
description: a3-ci-github リポジトリでコミット前に staged snapshot を検証し、Action・workflowの固定参照と更新順序を含むコミット可否を確認するときに使う。
metadata:
  repository: https://github.com/a3-suite/a3-ci-github
---

# commit-gate / SKILL

## 目的
- staged snapshot に対するリポジトリ固有ゲートの結果から、コミットへ進めるかを fail closed で判定する。

## 原則
- リポジトリ固有ゲートの定義は、他スキルへ分散させない。
- 各ゲートが利用する別スキルの処理は再定義せず、公開実行面を利用する。

## 責務境界
- 所有: リポジトリ固有ゲートの適用条件、実行入口、順序、終了条件（成功、検証失敗、実行エラー）
- 所有: 固定参照更新順序ゲートによる、実装準備と利用可能化の区別・接続先の証拠確認
- 所有: 共通 `git` の `local_gate_result` 契約に従う各ゲート結果の返却
- 非対象: リポジトリ固有ゲート以外のコミットフローのゲート、`commit author`、コミットメッセージ、push の有無、最終承認 payload（git スキル）
- 非対象: 回帰範囲、回帰テストの実行順序と報告形式（regression-test スキル）

## 関連スキル
- 必須: git

## 注意
- ゲート成功は staged snapshot に対する判定であり、未ステージ差分の品質を保証しない。
- ゲートが停止した場合は、対象差分や実行条件を変更せずに同じ手順を繰り返さない。

## トリガー＆アクション
### a3-ci-github でコミット前のリポジトリ固有ゲートを実行したい
- アクション: 実行ガイドの適用条件を確認し、該当するゲートを実行する。後続へ進むかは git スキルの集約規則に委譲する。
- 成果物: 成功、停止、判定不能、非適用を含む、ゲートごとに1件の結果
- 参照: references/run-repository-commit-gates.guide.md
