# Release・package プリセットの設定ガイド

## 目的

`references/configure-ci-preset.guide.md`の導入手順で Release または package のプリセットを配置するときに、設定値と接続を確定する。

## プリセット別の導入差分

`release-request` は tag variantをfetch→plan→applyで生成・配置し、新しい annotated tag の push から不変 request handoff だけを作成する。共通処理は固定SHAのActionに含まれるため、project wrapperを追加しない。tag解決とhandoff生成はAction内のNode runtimeで実行するため、この経路ではgh・jq・sha256sumの版設定や準備を要求しない。tag event handoff が欠落または失敗した場合は公開を停止し、別経路で補完しない。
旧 manual variant を配置済みの project は `.github/workflows/release-request.yml` を撤去してから配布同一性 lock を再生成する。

`release-publication` の処理順、入力境界、notes handoff の生成元、caller の検証責務は `references/implement-release-asset-publication-workflow.guide.md` に従う。本ガイドでは、同プリセットの request と caller を配置し、`references/configure-ci-preset.guide.md`の「設定場所」と、本ガイドの「release workflow の project 設定」へ値を割り当てる。

補助Release assetを選択しないprojectは、planの`--set`で`<supplemental-release-asset-enabled>`に対応する生成設定へ
JSON booleanの`false`、`<supplemental-release-asset-owner-contract>`へJSON文字列`"__unset__"`を渡す。
`release-publication`では、さらに`<supplemental-release-asset-implementation>`へ`"owner-adapter"`、
`<supplemental-release-asset-config-path>`へは`"__unset__"`を渡す。この場合は
補助adapterを配置せず、assembleは共通のauthorityとconfig snapshotだけを受け取り、補助handoffを
受け取らない。固定SHAの`ci-config-snapshot`は空値を拒否するため、無効値を空文字へ戻さない。

`asset-release-publication` のcallerには、`<supplemental-release-asset-implementation>`と`<supplemental-release-asset-config-path>`の入力がない。
calleeが`"owner-adapter"`と`"__unset__"`に固定するため、この2つは`--set`で渡さない。標準installer runtimeは選択できず、補助assetはowner adapterで実装する。
対応スキルの同梱と補助assetのどちらも選択しない構成は、公開時に停止する。

対応スキルを同梱しないprojectは、planの`--set`で`<release-skills-config-path>`へJSON文字列`"__unset__"`を渡す。
同梱する場合の値と準備は`references/publish-project-skills.guide.md`に従う。
補助Release assetとしてinstallerを配布するprojectは、ci-release-installerスキルへセットアップを委譲し、標準runtimeの適用範囲と固有実装の必要性を確認して、製品宣言・manifest・組立・製品READMEへのインストール手順追記を進める。`release-publication`では確定した実装選択・契約ID・製品宣言path、`asset-release-publication`では補助assetの有効化と契約IDをplanの`--set`で渡し、生成済みcallerの補助asset入力と照合する。workflow接続・権限・認証・公開とpreflightはCI側が担当する。

`release-publication`で非標準のowner adapterを使う場合は、既定の `owner-adapter` とconfig path `__unset__` を渡す。どちらのプリセットでも、owner adapterは
`release-supplemental-asset-build-scripts.adapterInterface` を実装する。選択値と契約IDは
Repository Variable、Secret、ファイル存在から解決しない。両経路ともauthorityに結び付いた
snapshotの選択だけを使い、既存outputや入力の変更を拒否する。

`release-publication` と `package-publication` はworkflowのコピーだけでは完成しない。registryの
選択した固定 SHA Action binding、残る`requiredExtensions`、有効な`conditionalExtensions`を
project固有の契約へ接続し、次を満たしてからpreflightへ進む。

- workflowが参照する正確な配置先にextensionが存在する。
- Action bindingを選択した処理はActionの公開契約、project-ownedのbuildやpublishはproject側が所有する。
- write権限を持つjobは検証済みhandoffだけを入力に使う。
- Variables、Secrets、workflow inputsを同じ値の重複正本にしない。

### release workflow の project 設定

`release-publication` の build 検証は、binary の `--version` 出力を provider の version 検証契約で release version と照合する。次のproject設定をplanの`--set`で渡し、生成済みcallerの初期パラメータと照合する。

- `CI_CARGO_MANIFEST_PATH` / `CI_CARGO_LOCK_PATH`: 検証対象 crate の manifest と lock の path。
- `CI_RELEASE_BINARY_NAME`: 検証対象の cargo bin 名。
- `CI_RELEASE_ASSET_PREFIX`: archive と asset 名の接頭辞。

consumer が渡すのは値だけであり、`--version` の出力形式や受理規則は設定しない。受理規則は provider の version 検証契約に従い、出力に release version（または `v`・`V` を1文字付けた版）が独立トークンとして現れることを検証する。導入時に project 側で出力形式を確定する必要はない。

## 共通の公開・準備 workflow の参照

package 準備の提供側 workflow、固定参照と公開状態は preset registry の
`packagePreparationReusableWorkflow` に従う。提供側 workflow は導入先へコピーせず、
owner の build／publication adapter は維持する。`pending-release` の間は適用しない。

Release・Package 公開 callee は consumer へコピーせず、caller の `jobs.publish.uses` から provider を固定参照する。固定参照と公開状態は preset registry の `releasePublicationReusableWorkflow`／`assetReleasePublicationReusableWorkflow`／`packagePublicationReusableWorkflow`、設定入力は provider の `workflow_call.inputs` を正本とする。設定はplanの`--set`で静的なowner値を渡し、生成されたcallerの`jobs.publish.with`と照合する。Releaseのrequest run IDとPackageの検証済みhandoff identity以外の設定を実行時リクエストから取得しない。`pending-release` の間は導入しない。

旧構成からは既存 callee の設定を caller 入力へ移し、許可された作業範囲で plan の差分確認を経て caller を切り替える。旧 callee の削除は所有と参照がないことを確認して別途承認する。提供元 SHA と consumer の `github.workflow_sha` は別の値であり、control checkout は後者と `github.repository` を使用する。

Packageのregistry secretはcallerの `jobs.publish.secrets` から明示注入し、consumerのowner publisherを呼ぶ。準備calleeの固定参照は `packagePreparationReusableWorkflow` の既存契約を維持する。
