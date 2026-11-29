# Development

## 読む順序

1. `README.md`
2. `sdd/dsl/requirements/items/requirements/`
3. `sdd/dsl/designs/scopes/repository/logical-structure.sdd.yml`
4. `sdd/dsl/designs/global/physical-structure.sdd.yml`
5. `docs/maintenance/action-construction.md`
6. `docs/maintenance/test-strategy.md`
7. 対象の公開契約と実装

## SSOT

- repository Release version: `VERSION`
- 要求・観測可能な契約・設計境界: `sdd/`
- Action の公開 I/O: `actions/<action-name>/action.yml`
- canonical workflow sourceとAction binding: [preset registry](skills/ci-github/assets/registry/ci-github-preset-assets.yml)
- 選択配布単位と依存閉包: `skills/ci-github/assets/registry/ci-distribution-assets.yml`
- 選択配布manifest生成・取得・適用・復旧: `runtime/distribution/`
- 配置・検証処理: `runtime/`
- Agent Skill の起動条件と操作導線: `skills/`
- repository保守用のproject-local Agent Skill: `.agents/skills/`
- provider再利用calleeと、このリポジトリ自身のCI: `.github/workflows/`

スキル文書へ workflow、Action、runtime の実装を複製しません。適用先へ配置するcaller・request workflowのsourceは`workflows/`に置き、個々のcanonical sourceとbindingは上記registryを参照します。

`skills/ci-github/references/` と `skills/ci-release-installer/references/` は consumer へ配布する portable public contract です。project 内部の契約・検証の基準は `sdd/` とし、同一契約を変更する場合は SDD の subject / test-map と reference を同一変更単位で更新します。

公開スキルの導入版の扱いは、[公開導入ガイドの版選定](docs/maintenance/README.md#公開導入ガイドの版選定)に従います。

installer の実装・配布生成・テストは `runtime/installer/` で保守します。公開スキルの配備は実装の配布を代替しません。配置、言語の例外理由、検証と配布生成の手順は [installer 保守](docs/maintenance/installer-maintenance.md) を参照してください。

## 依存グラフの扱い

`sdd/dsl/designs/scopes/repository/logical-structure.sdd.yml` の `dependencies` は、component 間で許可する実装依存の辺を表し、directed graph として非循環を維持します。canonical workflow や skill reference などの配布資産を検証・比較のために読み取る参照は、実装依存と区別し、循環を生む経路は依存辺として宣言しません。資産参照を依存として扱う必要が生じた場合は、先に component 分解を見直します。

## 選択配布のローカル検証

```sh
npm test -- runtime/distribution/tests/selective-distribution.test.mjs runtime/distribution/tests/selective-distribution.integration.test.mjs
```

Release assetの組立は`runtime/distribution/generate-distribution-release.ts`を使い、HEADと一致するfull commit SHAのGit objectだけを入力として、新規output directoryへmanifest、fetch CLI、checksums、`.ci/release-skills.json`で宣言したスキルのZIPとその`.sha256`を生成します。スキルのowner証跡は`skills-evidence/`へ出力してhandoffに含め、Releaseには公開しません。working treeの変更は配布byteへ混入しません。`.github/workflows/release.yml`はexact tagを検証して5 assetだけを公開し、remote byte readback成功後にmajor・minor aliasを更新します。

```sh
runtime/preset/node_modules/.bin/tsx runtime/distribution/generate-distribution-release.ts \
  --repository-root . --output-directory <new-directory> \
  --source-revision <full-commit-sha> --release-tag <exact-tag>
```

標準品質bundleの正本は `runtime/adapter/bundles/` です。言語共通の規約・lintルールは言語ownerに残し、標準CIで実行するcommandと準備・実行境界はこのリポジトリで保守します。生成物は正本pathとSHA256を保持し、固定Actionへ同梱します。通常のbuild、生成、consumerは外部skill checkoutを必要としません。commandを生成物側で手書き更新しません。

```bash
node runtime/adapter/generate-standard-quality-bundles.mjs
node runtime/adapter/generate-standard-quality-bundles.mjs --check
npm test -- runtime/adapter/tests/generate-standard-quality-bundles.test.mjs runtime/adapter/tests/standard-quality-footprint.test.mjs runtime/preset/tests/standard-quality-bundles.test.mjs
```

コピー0の受入は、consumerの固有設定・依存・lockを保存し、標準bindingだけを返すことを検証します。repository正本のbundleが不変であることも確認します。Hosted実行と正式版提供は別の受入です。

主品質workflowの実行本体は `.github/workflows/ci-quality.yml`、導入先のcallerは `workflows/quality/quality-gate.yml` が所有します。callerの明示inputをcalleeの環境変数へ接続し、preflightの固定source依存としてのみcalleeを配布します。consumerのworkflow directoryや管理asset lockへcalleeをコピーしません。callerの短いsummary jobは既存check identityを維持し、calleeの非成功を成功へ読み替えないために残します。正式refとHosted check-name互換性はローカル検証の成功だけで確定しません。

```sh
actionlint .github/workflows/ci-quality.yml
npm test -- tests/workflow-contracts.test.mjs
npm test -- runtime/preset/tests/reusable-quality-workflow.test.mjs
```

## コミットゲート

Action・workflow・公開参照を変更する前に、[固定参照の更新順序](docs/maintenance/action-construction.md#固定参照の更新順序)を確認してください。コミットゲートで準備段階と利用可能化を区別し、Actionと再利用workflowそれぞれの確定SHA・受入証拠を確認します。

コミット前のリポジトリ固有ゲートと実行手順は[コミットゲート](.agents/skills/commit-gate/references/run-repository-commit-gates.guide.md)を正本とします。公開スキルの配備は、対象を`.agents/skill-deploy.yml`、配備先を`.env`で指定し、project-skill-deploy スキルに従います。

## Action catalog

```sh
node runtime/repository/update-action-index.mjs --write
node runtime/repository/update-action-index.mjs --check
```

## 基本検証

```sh
npm test -- tests/action-index-gate.test.mjs
npm test -- tests/action-dist-gate.test.mjs tests/action-dist-gate-plan.test.mjs
npm test -- runtime/github-toolchain/tests/verify-github-toolchain.test.mjs
npm test -- runtime/rust-release/tests/rust-release-scripts.test.mjs
node tests/coverage-tools/contract-subject-coverage.mjs --check
npm ci --ignore-scripts --no-audit --no-fund
npm test -- tests/contract-subject-execution.test.mjs runtime/repository/tests/contract-coverage-aggregation.test.mjs
```

カバレッジの取得・集計・品質判定は元ソースのみを対象とします。`dist/` などの生成済み配布物のカバレッジは取得せず、ソースの計測値へ合算・読み替えもしません。配布物は動作と生成結果の同一性を検証します。

`tests/coverage-tools/` は契約対象別の実行・集計と元ソースの計測を担当し、テストrunnerは固定版Vitestへ委譲します。標準Istanbulで変換前に作った同じカウンタをVitestとNode子プロセス・workerに渡します。Vitestのファイル隔離が終わる前に結果を保存し、未ロード分も同じ分母の0件として集計します。異なるカウンタ一覧や変換失敗は測定エラーです。保守依存はconsumer配布runtime・presetへ追加せず、LCOVの関数数をC0へ読み替えません。

各 JavaScript / TypeScript Action の依存復元、test、lint、dist 同一性は対象 Action の `package.json` と `runtime/repository/check-action-dist.mjs` に従います。統合、ローカルE2E、Hosted E2Eの境界と追加コマンドは[テスト戦略](docs/maintenance/test-strategy.md)を参照してください。

`node runtime/repository/verify-action-packages.mjs` は Action の source 検証に加え、`tsconfig.cli.json` に従って公開 CLI のソースを strict 型検査します。compiler と Node 型定義は復元済み Action の固定開発依存を再利用します。

## SDD検証（ローカル保守・リリース前受入）

CI runtime へ `a3-*` を持ち込まない方針のため、SDD 正本の検証はローカルまたは承認済み保守環境で workspace ルートから実行します。owner スキルの探索先は環境変数 `A3_SDD_OWNER_SKILL_DISCOVERY_ROOT` で指定します（値は利用者のスキル配置に合わせます）。

```sh
A3_SDD_OWNER_SKILL_DISCOVERY_ROOT="$HOME/.agents/skills" a3-sdd sdd check --workspace-root . --format json
```

テスト対象の解決には、profile `vitest-5.1.1` を持つ `a3-sdd` と sdd-specs（0.5.0 以降）が必要です。

契約テスト参照は全 test map を同じ Vitest 実収集へ渡して確認します。workspace ルートの Bash または Zsh で実行します。

```sh
test_map_args=()
for test_map in sdd/dsl/specs/contract-core/subjects/*/test-maps.sdd.yml; do
  test_map_args+=(--test-map "$test_map")
done
a3-sdd sdd resolve-test-targets --workspace-root . \
  --resolver-profile vitest-5.1.1 "${test_map_args[@]}" --format json
```

全対象の `verified` を確認し、`unresolved`、`not-supported`、収集失敗を成功扱いにしません。`sdd check` の構文・参照構造の成功だけではテスト名の実在を保証しません。

`root_layout_scan` と `owner_outcomes` を確認し、failure、未分類、対象0件を成功扱いにしません。`sdd/dsl/**/.a3-sdd` は生成状態であり、正本ツリーへ残しません。生成状態の配置は sdd-core の `definition-file-locations` に従います。

## 契約対象ごとの回帰

回帰方式の選択は `regression-test` スキルに従います。契約対象を1つに絞る場合は、その subject の test map だけを解決し、`verified` のテストファイルだけを実行します。

```sh
test_map=sdd/dsl/specs/contract-core/subjects/<subject-dir>/test-maps.sdd.yml
a3-sdd sdd resolve-test-targets --workspace-root . \
  --resolver-profile vitest-5.1.1 --test-map "$test_map" --format json
```

返った `targets[].path` のうち `status` が `verified` のものを `npm test --` へ渡します。`verified` 以外の対象があるときは、成功扱いにしません。所要時間は契約対象ごとに大きく異なり、`repository-action-distribution` のように全体とほぼ同じ時間がかかるものがあります。

フル回帰が停止した場合に止まったファイルを特定できるよう、進捗をファイルにも残して実行します。ログは一時領域へ置きます。

```sh
(set -o pipefail; npm test 2>&1 | tee "$TMPDIR/vitest.log")
```

テストが同期で起動する外部プロセスの `timeout` は、実測した所要時間の約5倍(最小5秒)を上限とします。同期呼び出しはワーカーを止め、Vitest の `testTimeout` では中断できません。タイムアウトした場合は、上限を上げる前に、その呼び出しの性能改善または分割を検討します。

## 移行記録

移行元の revision と切替時点の受入結果は [移行記録](docs/maintenance/migration-baseline.md)、旧公開資産の保全条件は [README.md](README.md) を参照してください。

Vitestの依存は `npm ci --ignore-scripts --no-audit --no-fund`、計測依存は `npm --prefix tests/coverage-tools ci --ignore-scripts --no-audit --no-fund` で復元し、全体は `npm test`、ソース計測は `npm run test:coverage` で実行します。通常のテスト配置と契約参照は維持し、実装を持つAction entrypointはファイル名だけで除外しません。
