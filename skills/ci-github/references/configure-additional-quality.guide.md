# 追加の品質検証の設定ガイド

## 目的

`references/configure-ci-preset.guide.md`の導入手順に、platform 別検証または複数の language profile の検証を加える。

## `quality-gate` に platform 別検証を追加する場合

platform 固有の runtime、artifact、installer の検証が必要な project だけが、次の順で optional asset を導入する。

manifestの作成・追加・変更・削除前に、[OS・版の選定と廃止判断](references/workflow-version-policy.reference.md#os-version-selection)を適用し、対応範囲・代表OS・共通検査・固定粒度の判断を既存の設計またはissueへ残す。

1. `.ci/platform-manifest.yml` に platform を宣言する（`id`、`runner`、`target`）。consumerが選ぶ版付きHosted labelと初回導入時の制約は[runner trust policy](references/runner-trust-policy.reference.md#platform-quality-check)に従う。
2. `.ci/quality-platforms.yml` に検証する platform の `id` だけを列挙する。manifest に無い id、重複 id は preflight で停止する。 任意の `sharedStandardChecks: true` は、標準Rustのformat/security/dependency-policyについてHOMEとprojectの設定・OS/architecture対象が全runnerで同等と利用projectが確認した場合だけ指定する。未指定/falseは全検査を維持し、trueは信頼済みbaseの宣言だけ有効になる。先頭platformが全検査、残りがnative検査を実行し、全platform成功を要求する。PR headだけの宣言やbootstrapでは省略しない。
3. 配布ガイドのoptional platform品質の取得手順に従い、callerとcallee検証用資材をfetchし、planにも同じasset選択を渡す。`jobs.platforms.with`に対応する製品設定を`--set`で渡し、確認済みplanのapplyで薄いcallerを配置する。入力定義はproviderの `.github/workflows/ci-quality-platforms.yml`、固定参照・公開状態はregistryの `qualityPlatformsReusableWorkflow` を参照する。calleeはconsumerへコピーしない。platform workflowのみの配置は停止する。companionのみの先行配置は後続導入のために許容する。
4. lock を再生成し、preflight を通す。
5. callerの `platform-summary` は `quality-gate-platforms / summary` の固定名で、calleeの失敗・中断・未実施・結果欠落を成功に読み替えない。provider側は期待platformの欠落、docs-only時の対象外記録、matrix結果を集約する。Hostedでcheck名と失敗伝播を受け入れるまで利用可能扱いにしない。
6. `.ci/README.md` の差分記録に、platform 別検証の採用と platform 選択の正本を残す。

### 既存 project への後続導入

base に `.ci/platform-manifest.yml` と `.ci/quality-platforms.yml` を先に配置して lock を再生成し、その後 platform workflow を導入する。preflight は companion のみの配置を許容し、platform workflow の配置時には companion を要求する。

## 複数の language profile を1つの caller で検証する場合

主言語に加えて補助言語の品質検査も必要な project は、`quality-gate` の代わりに `quality-gate-profiles` プリセットを導入する。一つの repository に両方を置かない。

1. profile ごとに、`quality-gate` の主callerと同じ選択（language profile、toolchain、必要なtoolのexact版、標準bundle IDまたは独自descriptor名）を決める。補助言語のlintなど標準bundleに無い検査は、project-owned descriptorで持つ。
2. 配布ガイドに従い `quality-gate-profiles` プリセットをfetchする。planでは `quality-profiles` に profile ごとのmapの配列を `--set` で渡す。各mapは、calleeの `workflow_call.inputs` のうち `runner` と `docs-only-patterns` を除く全入力をkeyに持ち、主callerと同じく使わない入力は空値にする。`language-profile` と `toolchain-version` は空にできない。`runner` と保護branchは全profileで共通の設定として渡す。
3. 確認済みplanのapplyで caller を配置し、lock を再生成して preflight を通す。preflight は profile ごとに主callerと同じ品質設定の検証を行い、未知の入力、入力の欠落、空の必須入力、重複したprofileを失敗にする。
4. caller の `profiles-summary` は `quality-gate-profiles / summary` の固定名で、matrix のいずれかの profile の失敗・中断・未実施を成功に読み替えない。`quality-gate` から移行する場合は required check をこの名前へ登録し直す。Hostedでcheck名と失敗伝播を受け入れるまで利用可能扱いにしない。
