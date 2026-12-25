# 旧 CI プリセット manifest の移行ガイド

## 目的

現行契約で使用しない `.ci/ci-preset.yml` の内容を、現行の正本へ移す。

## 対応表

自動移行はせず、次の対応で正本へ移す。
`.ci/ci-assets.lock.json` は設定移行先ではなく配布同一性の検証入力であり、旧フィールドを転記しない。
workflow初期パラメータへ移す値は、現行templateの設定名と型を確認してplanの`--set`で渡し、生成結果を照合する。

| 旧フィールド | 現行の正本 |
| --- | --- |
| `id`、`preset` | registry の canonical destination に配置した workflow |
| `languageProfile` | workflow 初期パラメータ |
| `toolchain` | project の version 設定または workflow 初期パラメータ |
| `adapter`、`adapterBundleDescriptor` | quality workflowの標準bundle選択、または独自descriptor |
| `providerConfig.workflowFile` | registry の canonical destination |
| `requiredCallerInputs`、`requiredCallerSecrets` | reusable workflow の `workflow_call` と caller の `with`／`secrets` |
| `requiredRequestInputs` | request workflow の `workflow_dispatch.inputs` |
| `requiredAssets`、source declaration | workflow から到達する asset と配置実体 |

同じプリセットの旧 entry が複数ある場合は機械的に統合せず、残す canonical workflow と
trigger variant を owner が決めてから移行する。
