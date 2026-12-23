import { resolveConfigSnapshot } from '../actions/ci-config-snapshot/src/snapshot.ts';
import { classifyPaths, createDocsOnlyMatcher } from '../actions/ci-change-scope/src/scope.ts';
import { existsSync, globSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { LIMITS } from '../runtime/release-publication/io.ts';
import { transferTimeoutMs } from '../runtime/release-publication/observation.ts';
import yaml from 'yaml';
import { checkActionReferences, checkProviderReferences, checkRepository, registryPath, repositorySnapshot } from '../runtime/repository/check-provider-references.mjs';
import { verifyActionReferenceContracts } from '../runtime/repository/verify-action-reference-contracts.mjs';
import { collectActionPackages, sharedRuntimeVerificationPlan, verificationPlan } from '../runtime/repository/verify-action-packages.mjs';
import vitestConfig from '../vitest.config.mjs';
import path from 'node:path';
import { test, describe, expect, onTestFinished } from 'vitest';
import { runInNewContext } from 'node:vm';
import { releaseSkillsFixture } from '../runtime/release-publication/tests/fixtures.mjs';
import { assertPublicationReadback, spawnTimeoutMs, root, read, actionRef, includesAll, jobBlock, stepContaining, stepIndexContaining, stepBlock, summaryNeeds, assertNeeds, assertPublicationEntry, assertPublicationControl, unitRecord, referenceFixture, pinOldActionReferences } from "./workflow-contracts.fixtures.mjs";

const summaryJobCount = (workflow) => Object.values(workflow.jobs).filter((job) => (job.steps ?? []).some((step) => /\/actions\/ci-quality-summary@/.test(step.uses ?? ''))).length;

describe('contract.ci-release-assembly.outputs', () => {
  describe('same-release-skills', () => {
    // evidence_role: supplemental
    // integration_id: same-release-skills-asset-collision
    test('skills ZIP rejects a collision with a product asset before output', (t) => {
      // Arrange
      const f = releaseSkillsFixture(t);
      const directory = path.join(f.root, 'build/release-build-linux');
      const name = 'project-skills.zip';
      renameSync(path.join(directory, f.name), path.join(directory, name));
      renameSync(path.join(directory, `${f.name}.sha256`), path.join(directory, `${name}.sha256`));
      f.put(`build/release-build-linux/${name}.sha256`, `${f.buildManifest.assets[0].sha256}  ${name}\n`);
      f.buildManifest.assets[0].path = name;
      f.buildManifest.assets[0].checksum_path = `${name}.sha256`;
      f.put('build/release-build-linux/asset-manifest.json', f.buildManifest);
      // Act
      const assemble = f.assemble;
      // Assert
      expect(assemble).toThrow(/asset-name-collision/);
      expect(existsSync(f.options.outputRoot)).toBe(false);
    });
  });
});


describe('installer public naming references', () => {
  // evidence_role: supplemental
  // integration_id: standard-installer-entry-samples
  // test_level: integration
  describe('samples', () => {
  test('README and assembly samples use the authoritative public entry names', () => {
    // Arrange
    const contract = yaml.parse(read('skills/ci-release-installer/references/installer-standard-assembly-contract.reference.yml'));
    // Act
    const declaration = JSON.parse(read('skills/ci-release-installer/assets/examples/standard-assembly.example.json'));
    const readme = read('skills/ci-release-installer/assets/examples/readme-installation.example.md');
    // Assert
    expect(declaration.platforms[contract.publicEntryNames.windows.platform].assetName).toBe(contract.publicEntryNames.windows.assetName);
    expect(declaration.sharedWrapper.assetName).toBe(contract.publicEntryNames.unixShared.assetName);
    expect(readme).toContain(`/releases/download/<release-tag>/${contract.publicEntryNames.windows.assetName}' | iex`);
    expect(readme).toContain(`/releases/download/<release-tag>/${contract.publicEntryNames.unixShared.assetName}' | sh`);
    expect(readme).toContain(`--pattern '${contract.publicEntryNames.windows.assetName}'`);
    expect(readme).toContain(`-File '<作業ディレクトリ>\\${contract.publicEntryNames.windows.assetName}' -Source offline`);
    for (const platform of contract.platforms.native) expect(readme).toContain(`--pattern 'manifest-${platform}.json'`);
  });
  });
});


describe('contract.ci-selective-distribution.publication', () => {
  describe('repository-provider-binding', () => {
  // evidence_role: supplemental
  // Runs the quality-gate provider-binding step with mocked commands; it does not invoke check-provider-references.mjs.
  test('repository CI validates untagged connection candidates and preserves implementation preparation', () => {
    const step = yaml.parse(read('.github/workflows/quality-gate.yml')).jobs['contract-linux'].steps.find((entry) => entry.id === 'provider-binding');
    const script = /<<'NODE'\n([\s\S]*?)\nNODE/.exec(step.run)?.[1];
    expect(script).toBeDefined();
    const code = script.split('\n').filter((line) => !line.startsWith('import ')).join('\n');
    // A same-named tag is published state even when it does not contain the bound implementation.
    for (const [version, releaseTag, tagPresent, mode] of [['0.3.0\n', 'v0.2.11', true, '--preparation'], ['0.2.11\n', 'v0.2.10', true, '--preparation'], ['0.2.11\n', 'v0.2.11', false, '--candidate'], ['0.2.11\n', 'v0.2.11', true, '--preparation']]) {
      const calls = [];
      const context = {
        process: { cwd: () => root, execPath: process.execPath },
        readFileSync: (filename) => { expect(filename).toBe('VERSION'); return version; },
        repositorySnapshot: () => ({ registry: { actionization: { implementationSource: { releaseTag, exactRef: actionRef } } } }),
        execFileSync: (command, ...args) => {
          if (command === 'git') {
            expect(args).toEqual([['tag', '--list', releaseTag], { encoding: 'utf8' }]);
            return tagPresent ? `${releaseTag}\n` : '';
          }
          calls.push([command, ...args]);
        },
      };
      runInNewContext(code, context);
      expect(calls).toEqual([[process.execPath, ['runtime/repository/check-provider-references.mjs', '--contracts', mode], { stdio: 'inherit' }]]);
      expect(() => runInNewContext(code, { ...context, execFileSync: () => { throw new Error('fixed-reference-contract-failed'); } })).toThrow('fixed-reference-contract-failed');
      expect(() => runInNewContext(code, { ...context, repositorySnapshot: () => { throw new Error('registry-invalid'); } })).toThrow('registry-invalid');
    }
  });
  });
});


describe("workflow-contracts", () => {
  describe("quality-workflow-contract", () => {
    // integration_id: quality-workflow-contract
    test('shipped docs-only patterns keep nested markdown outside the docs tree in quality checks', () => {
      // Arrange
      const declared = [
        yaml.parse(read('actions/ci-change-scope/action.yml')).inputs['docs-only-patterns'].default,
        yaml.parse(read('.github/workflows/ci-quality.yml')).on.workflow_call.inputs['docs-only-patterns'].default,
        ...['quality-gate', 'quality-gate-profiles', 'quality-gate-platforms'].map((name) => Object.values(yaml.parse(read(`workflows/quality/${name}.yml`)).jobs).find((job) => job.with?.['docs-only-patterns']).with['docs-only-patterns']),
        yaml.parse(read('.github/workflows/quality-gate.yml')).jobs['contract-linux'].steps.find((step) => step.id === 'scope').with['docs-only-patterns'],
      ];
      // Act
      const classified = declared.map((patterns) => classifyPaths(['README.md', 'CHANGELOG.md', 'docs/guide/setup.md', 'skills/example/SKILL.md', 'packages/example/README.md'], createDocsOnlyMatcher(patterns.split(','))));
      // Assert
      expect(new Set(declared).size).toBe(1);
      for (const result of classified) expect(result).toStrictEqual({
        docsFiles: ['README.md', 'CHANGELOG.md', 'docs/guide/setup.md'],
        otherFiles: ['skills/example/SKILL.md', 'packages/example/README.md'],
      });
    });

    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('untrusted and Release builds use no Cargo cache and the trusted cache is saved only by a default-branch push', () => {
      // Arrange
      const quality = yaml.parse(read('.github/workflows/ci-quality.yml')).jobs;
      const release = yaml.parse(read('.github/workflows/ci-release-publication.yml')).jobs;
      const usesCache = job => (job.steps ?? []).some(step => /^actions\/cache(?:\/[a-z-]+)?@/.test(step.uses ?? ''));
      const save = quality.trusted.steps.find(step => /^actions\/cache\/save@/.test(step.uses ?? ''));
      // Assert
      expect(save.if).toBe("steps.cargo-cache-paths.outcome == 'success' && steps.cargo-cache.outputs.cache-hit != 'true' && github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
      expect(usesCache(quality['untrusted-pr'])).toBe(false);
      for (const [id, job] of Object.entries(release)) expect(usesCache(job), id).toBe(false);
    });


    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('quality caller preserves the summary check without copying quality jobs', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate.yml'));
      expect(summaryJobCount(caller)).toBe(1);
      expect(caller.jobs.quality.steps).toBe(undefined);
      const callee = yaml.parse(read('.github/workflows/ci-quality.yml'));
      const executionJobs = [callee.jobs.summary.needs].flat();
      // Provider-owned Actions compare without their ref so that a copy pinned to another commit is still detected. Generic Actions
      // such as checkout are shared by unrelated jobs and do not identify a copied provider job. Run steps have no Action identity,
      // so inlined copies are excluded by allowing only the summary Action as a caller step.
      const actionOf = (uses) => uses.replace(/@.*$/, '');
      const providerAction = (uses) => uses.startsWith('a3-suite/a3-ci-github/actions/');
      const executionActions = new Set(executionJobs.flatMap((id) => callee.jobs[id].steps.map((step) => step.uses).filter((uses) => uses && providerAction(uses)).map(actionOf)));
      for (const [id, job] of Object.entries(caller.jobs)) {
        expect(executionJobs, id).not.toContain(id);
        for (const step of job.steps ?? []) if (step.uses) expect(executionActions.has(actionOf(step.uses)), `${id}: ${step.uses}`).toBe(false);
        for (const step of job.steps ?? []) {
          expect(step.run, `${id}: ${step.name}`).toBe(undefined);
          expect(actionOf(step.uses ?? ''), `${id}: ${step.name}`).toBe('a3-suite/a3-ci-github/actions/ci-quality-summary');
        }
      }
      expect(caller.jobs.quality.permissions.contents).toBe('read');
      const registry = yaml.parse(read('skills/ci-github/assets/registry/ci-github-preset-assets.yml'));
      const { source, referencePlaceholder } = registry.qualityReusableWorkflow;
      expect(caller.jobs.quality.uses).toBe(`a3-suite/a3-ci-github/${source}@${referencePlaceholder}`);
      expect(caller.jobs.summary.if).toBe('always()');
    });

    // evidence_role: supplemental
    // The caller's input names, secrets, summary dependency and summary name are workflow details that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('quality caller passes every callee input and wires its summary to the quality job', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate.yml'));
      const callee = yaml.parse(read('.github/workflows/ci-quality.yml'));
      expect(caller.jobs.quality.secrets).toBe(undefined);
      expect(Object.keys(caller.jobs.quality.with).sort()).toStrictEqual(Object.keys(callee.on.workflow_call.inputs).sort());
      expect(caller.jobs.summary.needs).toBe('quality');
      expect(caller.jobs.summary.name).toBe(undefined);
    });

    // evidence_role: supplemental
    // The job IDs, the caller env, the callee trigger, secrets and concurrency, and the jq wiring are workflow details that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('quality caller and callee keep their job layout, trigger and jq wiring', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate.yml'));
      const callee = yaml.parse(read('.github/workflows/ci-quality.yml'));
      expect(Object.keys(caller.jobs)).toStrictEqual(['quality', 'summary']);
      expect(caller.env).toBe(undefined);
      expect(Object.keys(callee.on)).toStrictEqual(['workflow_call']);
      expect(callee.on.workflow_call.secrets).toBe(undefined);
      expect(callee.concurrency).toBe(undefined);
      expect(Object.keys(callee.jobs)).toStrictEqual(['trusted', 'untrusted-pr', 'summary']);
      expect(callee.on.workflow_call.inputs['jq-version'].required).toBe(false);
      expect(callee.on.workflow_call.inputs['jq-version'].default).toBe('');
      for (const id of ['trusted', 'untrusted-pr']) {
        const steps = callee.jobs[id].steps;
        const jqSteps = steps.filter((step) => /actions\/ci-(?:jq-provisioner|github-toolchain-verifier)@/.test(step.uses ?? ''));
        expect(jqSteps.length).toBe(2);
        for (const step of jqSteps) {
          expect(step.if).toBe("steps.change-scope.outputs['run-ci'] != 'false' && env.CI_JQ_VERSION != ''");
          expect(step.with['jq-version']).toBe('${{ env.CI_JQ_VERSION }}');
        }
        for (const step of steps.filter((step) => /actions\/ci-quality-(?:toolchain|adapter)@/.test(step.uses ?? ''))) {
          expect(step.if).toBe("steps.change-scope.outputs['run-ci'] != 'false'");
        }
      }
    });
  });
});


describe("workflow-contracts", () => {
  describe("quality-workflow-contract", () => {

    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('quality workflow declares trusted execution and aggregate summary', () => {
      const workflow = read('.github/workflows/ci-quality.yml').replaceAll('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', 'actions/checkout@<commit-sha>');
      const trusted = jobBlock(workflow, 'trusted');
      expect(trusted).toMatch(/^    if: \$\{\{ github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository \}\}$/m);
      includesAll(stepBlock(trusted, '- uses: actions/checkout@<commit-sha>'), [
        /^      - uses: actions\/checkout@<commit-sha>$/m,
        /^          ref: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}$/m,
      ]);
      includesAll(stepBlock(trusted, '- name: Checkout trusted CI assets'), [
        /^        uses: actions\/checkout@<commit-sha>$/m,
        /^          ref: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.base\.sha \|\| github\.sha \}\}$/m,
        /^          path: \.ci-base$/m,
      ]);
      const untrusted = jobBlock(workflow, 'untrusted-pr');
      expect(untrusted).toMatch(/^    if: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.repo\.full_name != github\.repository \}\}$/m);
      includesAll(stepBlock(untrusted, '- uses: actions/checkout@<commit-sha>'), [
        /^          ref: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}$/m,
      ]);
      includesAll(stepBlock(untrusted, '- name: Checkout trusted CI assets'), [
        /^          ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}$/m,
        /^          path: \.ci-base$/m,
      ]);
      const summary = jobBlock(workflow, 'summary');
      assertNeeds(summary, ['trusted', 'untrusted-pr']);
      includesAll(summary, [/if: always\(\)/, /uses: a3-suite\/a3-ci-github\/actions\/ci-quality-summary@/]);
      const main = yaml.parse(workflow).jobs;
      for (const job of [main.trusted, main['untrusted-pr']]) {
        const scope = job.steps.findIndex((step) => step.id === 'change-scope');
        const adapter = job.steps.findIndex((step) => step.id === 'quality-adapter');
        expect(scope).toBeGreaterThanOrEqual(0);
        expect(job.steps[scope].uses).toMatch(/\/actions\/ci-change-scope@/);
        expect(adapter).toBeGreaterThan(scope);
        const checkout = job.steps.findIndex(step => step.name === 'Checkout trusted CI assets');
        expect(checkout).toBeGreaterThanOrEqual(0);
        expect(adapter).toBeGreaterThan(checkout);
        expect(job.steps[adapter].if).toBe("steps.change-scope.outputs['run-ci'] != 'false'");
      }
      const ordered = main.trusted.steps;
      const adapterIndex = ordered.findIndex((step) => step.id === 'quality-adapter');
      expect(adapterIndex).toBeGreaterThan(ordered.findIndex((step) => step.name === 'Checkout trusted CI assets'));
      const trustedAssets = ordered.findIndex(step => step.id === 'trusted-assets');
      expect(trustedAssets).toBeGreaterThanOrEqual(0);
      expect(adapterIndex).toBeGreaterThan(trustedAssets);
      const platforms = yaml.parse(read('.github/workflows/ci-quality-platforms.yml'));
      for (const id of ['resolve-platforms', 'platform']) {
        const checkout = platforms.jobs[id].steps.find(step => step.name === 'Checkout trusted CI assets');
        expect(checkout.with.ref).toBe("${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || github.sha }}");
      }
    });
    // integration_id: quality-workflow-contract
    // evidence_role: supplemental
    test('quality workflow keeps adapter wiring, permissions and per-bundle trusted asset selection', () => {
      const workflow = read('.github/workflows/ci-quality.yml').replaceAll('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', 'actions/checkout@<commit-sha>');
      const trusted = jobBlock(workflow, 'trusted');
      const untrusted = jobBlock(workflow, 'untrusted-pr');
      const main = yaml.parse(workflow).jobs;
      includesAll(workflow, [/workflow_call:/, /permissions:\n  contents: read/]);
      includesAll(stepBlock(trusted, '- name: Run project quality adapter'), [
        /^        id: quality-adapter$/m,
        new RegExp(`^        uses: a3-suite/a3-ci-github/actions/ci-quality-adapter@${actionRef}$`, 'm'),
        /^          trusted-project-root: \$\{\{ steps\.trusted-assets\.outputs\.root \}\}$/m,
      ]);
      includesAll(stepBlock(untrusted, '- name: Run project quality adapter'), [
        new RegExp(`^        uses: a3-suite/a3-ci-github/actions/ci-quality-adapter@${actionRef}$`, 'm'),
        /^          standard-bundle-id: \$\{\{ env\.CI_STANDARD_BUNDLE_ID \}\}$/m,
      ]);
      const platforms = yaml.parse(read('.github/workflows/ci-quality-platforms.yml')).jobs;
      const baseCheckout = (job) => job.steps.find((step) => step.name === 'Checkout trusted CI assets');
      const resolver = main.trusted.steps.find((step) => step.id === 'trusted-assets');
      const standardBundles = JSON.parse(read('runtime/adapter/standard-quality-bundles.generated.ts')
        .match(/^export const STANDARD_QUALITY_BUNDLES = (\[[\s\S]*\]) as const;$/m)[1]);
      // Evaluate only the lowercase string comparisons and boolean operators exercised by these fixtures.
      const selected = (step, id, descriptor = '', runCi = 'true', root = '.ci-base') => runInNewContext(
        step.if.replaceAll('steps.change-scope', "steps['change-scope']").replaceAll('needs.resolve-platforms', "needs['resolve-platforms']"),
        { env: { CI_STANDARD_BUNDLE_ID: id, CI_ADAPTER_DESCRIPTOR: descriptor },
          steps: { 'change-scope': { outputs: { 'run-ci': runCi } } },
          needs: { 'resolve-platforms': { outputs: { trusted_root: root } } } },
      );
      for (const [id, descriptor, required] of [
        ['rust-cargo-quality', '', false], ['python-uv-quality', '', false],
        ['typescript-npm-quality', '', true], ['', '.ci/adapters/custom.yml', true],
        ['rust-cargo-quality', '.ci/adapters/custom.yml', true], ['unknown', '', true],
      ]) {
        expect(selected(baseCheckout(main.trusted), id, descriptor), `${id}: trusted checkout`).toBe(required);
        expect(selected(resolver, id, descriptor), `${id}: trusted resolver`).toBe(required);
        expect(selected(baseCheckout(main['untrusted-pr']), id, descriptor), `${id}: fork checkout`).toBe(descriptor !== '');
        expect(selected(baseCheckout(platforms.platform), id, descriptor), `${id}: platform checkout`).toBe(required);
        expect(selected(baseCheckout(platforms.platform), id, descriptor, 'true', '.'), `${id}: platform bootstrap`).toBe(false);
        expect(selected(baseCheckout(main.trusted), id, descriptor, 'false'), `${id}: docs-only checkout`).toBe(false);
        expect(selected(resolver, id, descriptor, 'false'), `${id}: docs-only resolver`).toBe(false);
        expect(selected(baseCheckout(main['untrusted-pr']), id, descriptor, 'false'), `${id}: docs-only fork`).toBe(false);
        if (!required) {
          const bundle = standardBundles.find((entry) => entry.id === id);
          expect(yaml.parse(bundle.descriptor).projectSettings.requiredScripts, `${id}: skipped trusted root must remain unused`).toStrictEqual([]);
        }
      }
      expect(baseCheckout(platforms['resolve-platforms']).if, 'manifest and selection resolution still require base assets').toBe(undefined);
    });

    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('platform caller retains the summary identity', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-platforms.yml'));
      const registry = yaml.parse(read('skills/ci-github/assets/registry/ci-github-preset-assets.yml'));
      const { source, referencePlaceholder } = registry.qualityPlatformsReusableWorkflow;
      expect(caller.jobs.platforms.uses).toBe(`a3-suite/a3-ci-github/${source}@${referencePlaceholder}`);
      expect(summaryJobCount(caller)).toBe(1);
    });

    // evidence_role: supplemental
    // The caller's input names are a workflow detail that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('platform caller passes every callee input', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-platforms.yml'));
      const callee = yaml.parse(read('.github/workflows/ci-quality-platforms.yml'));
      expect(Object.keys(caller.jobs.platforms.with).sort()).toStrictEqual(Object.keys(callee.on.workflow_call.inputs).sort());
    });

    // evidence_role: supplemental
    // The summary job name is a workflow detail that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('platform caller names its summary check apart from the callee summary', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-platforms.yml'));
      const callee = yaml.parse(read('.github/workflows/ci-quality-platforms.yml'));
      expect(caller.jobs['platform-summary'].name).toBe('quality-gate-platforms / summary');
      expect(callee.jobs['platform-summary'].name).not.toBe(caller.jobs['platform-summary'].name);
    });
    // integration_id: quality-workflow-contract
    // evidence_role: supplemental
    test('platform caller keeps its job layout, permissions and callee trigger configuration', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-platforms.yml'));
      const callee = yaml.parse(read('.github/workflows/ci-quality-platforms.yml'));
      expect(Object.keys(caller.jobs)).toStrictEqual(['platforms', 'platform-summary']);
      expect(caller.env).toBe(undefined);
      expect(caller.jobs.platforms.steps).toBe(undefined);
      expect(caller.jobs.platforms.secrets).toBe(undefined);
      expect(caller.jobs.platforms.permissions).toStrictEqual({ contents: 'read' });
      expect(Object.keys(callee.on)).toStrictEqual(['workflow_call']);
      expect(callee.on.workflow_call.secrets).toBe(undefined);
      expect(callee.concurrency).toBe(undefined);
      expect(caller.jobs['platform-summary'].needs).toBe('platforms');
      expect(caller.jobs['platform-summary'].if).toBe('always()');
      expect(Object.keys(callee.jobs)).toStrictEqual(['resolve-platforms', 'platform', 'platform-summary']);
    });

    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('profiles caller runs the quality callee once per language profile and retains one summary identity', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-profiles.yml'));
      const single = yaml.parse(read('workflows/quality/quality-gate.yml'));
      expect(caller.jobs.quality.uses).toBe(single.jobs.quality.uses);
      expect(caller.jobs.quality.strategy).toStrictEqual({ 'fail-fast': false, matrix: { include: '<quality-profiles>' } });
      expect(caller.jobs['profiles-summary'].needs).toBe('quality');
      expect(caller.jobs['profiles-summary'].if).toBe('always()');
      expect(summaryJobCount(caller)).toBe(1);
    });

    // evidence_role: supplemental
    // The whole strategy including the matrix's fail-fast setting, and the binding of each callee input are workflow details that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('profiles caller keeps every profile running and binds each callee input to the matrix', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-profiles.yml'));
      const single = yaml.parse(read('workflows/quality/quality-gate.yml'));
      const callee = yaml.parse(read('.github/workflows/ci-quality.yml'));
      expect(caller.jobs.quality.strategy).toStrictEqual({ 'fail-fast': false, matrix: { include: '<quality-profiles>' } });
      expect(caller.jobs.quality.strategy['fail-fast']).toBe(false);
      expect(Object.keys(caller.jobs.quality.with).sort()).toStrictEqual(Object.keys(callee.on.workflow_call.inputs).sort());
      for (const [name, value] of Object.entries(caller.jobs.quality.with)) {
        expect(value, name).toBe(['runner', 'docs-only-patterns'].includes(name) ? single.jobs.quality.with[name] : `\${{ matrix.${name} }}`);
      }
    });

    // evidence_role: supplemental
    // The summary job name is a workflow detail that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('profiles caller names its summary check', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-profiles.yml'));
      expect(caller.jobs['profiles-summary'].name).toBe('quality-gate-profiles / summary');
    });
    // integration_id: quality-workflow-contract
    // evidence_role: supplemental
    test('profiles caller keeps its job layout, permissions, trigger and concurrency configuration', () => {
      const caller = yaml.parse(read('workflows/quality/quality-gate-profiles.yml'));
      const single = yaml.parse(read('workflows/quality/quality-gate.yml'));
      expect(Object.keys(caller.jobs)).toStrictEqual(['quality', 'profiles-summary']);
      expect(caller.env).toBe(undefined);
      expect(caller.jobs.quality.steps).toBe(undefined);
      expect(caller.jobs.quality.secrets).toBe(undefined);
      expect(caller.jobs.quality.permissions).toStrictEqual({ contents: 'read' });
      expect(caller.on).toStrictEqual(single.on);
      expect(caller.concurrency).toStrictEqual(single.concurrency);
      expect(caller.jobs['profiles-summary'].needs).toBe('quality');
      expect(caller.jobs['profiles-summary'].if).toBe('always()');
    });

    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('optional platform quality workflow preserves trusted assets matrix execution and summary', () => {
      const workflow = read('.github/workflows/ci-quality-platforms.yml');
      const resolve = jobBlock(workflow, 'resolve-platforms');
      includesAll(resolve, [
        /id: trusted-assets/,
        /pull_request\.base\.sha/,
      ]);
      includesAll(jobBlock(workflow, 'platform'), [
        /needs: resolve-platforms/,
        /uses: a3-suite\/a3-ci-github\/actions\/ci-quality-adapter@/,
      ]);
      const summary = jobBlock(workflow, 'platform-summary');
      assertNeeds(summary, ['resolve-platforms', 'platform']);
      includesAll(summary, [
        /if: always\(\)/,
        /EXPECTED_PLATFORMS/,
        /uses: a3-suite\/a3-ci-github\/actions\/ci-quality-summary@/,
      ]);
    });

    // evidence_role: supplemental
    // The platform resolution expressions, the loader independence and the platform job matrix are workflow details that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('optional platform quality workflow keeps its resolution expressions and matrix wiring', () => {
      const workflow = read('.github/workflows/ci-quality-platforms.yml');
      const resolve = jobBlock(workflow, 'resolve-platforms');
      includesAll(resolve, [
        /matrix: .*steps\.resolve\.outputs\['quality-matrix'\]/,
        /expected: .*steps\.resolve\.outputs\['expected-platforms'\]/,
        new RegExp(`uses: a3-suite/a3-ci-github/actions/ci-platform-matrix@${actionRef}`),
        /manifest-path: .*steps\.trusted-assets\.outputs\.root.*env\.CI_PLATFORM_MANIFEST/,
        /selection-path: .*steps\.trusted-assets\.outputs\.root.*env\.CI_QUALITY_PLATFORM_SELECTION/,
        /runner-policy: \$\{\{ steps\.trusted-assets\.outputs\.source == 'base' && 'trusted' \|\| 'bootstrap' \}\}/,
        /bootstrap is limited to same-repository pull requests/,
      ]);
      expect(resolve).not.toMatch(/CoreLoader|PyYAML|pyyaml|Set up uv|uv run/);
      includesAll(jobBlock(workflow, 'platform'), [
        /matrix: .*needs\.resolve-platforms\.outputs\.matrix/,
        /trusted-project-root: .*trusted_root/,
      ]);
    });

    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('quality workflow keeps failed or missing checks visible', () => {
      const summary = jobBlock(read('.github/workflows/ci-quality.yml'), 'summary');
      for (const pattern of [
        /if: always\(\)/,
        /"rawResult":"\$\{\{ needs\.trusted\.result \}\}"/,
        /"applicable":\$\{\{ needs\.trusted\.result != 'skipped' \}\}/,
        /"rawResult":"\$\{\{ needs\.untrusted-pr\.result \}\}"/,
        /"applicable":\$\{\{ needs\.trusted\.result == 'skipped' \}\}/,
      ]) expect(summary).toMatch(pattern);
    });
  });
});


describe("contract.ci-selective-distribution.publication", () => {
  describe("repository-selective-distribution-release", () => {
    // evidence_role: supplemental
    // Reads the release workflow definition only; it neither publishes nor dispatches a release.
    // integration_id: repository-selective-distribution-release
    test('repository release publishes and reads back the exact selective distribution asset set before aliases', () => {
      const workflow = read('.github/workflows/release.yml');
      expect(workflow).toMatch(/^permissions: \{\}$/m);
      expect(workflow).toMatch(/workflow_dispatch:/);
      expect(workflow).not.toMatch(/^  push:/m);
      const prepare = jobBlock(workflow, 'prepare-distribution');
      includesAll(prepare, [
        /contents: read/,
        /CI_RELEASE_VALIDATE_ONLY: 'true'/,
        /source_sha: \$\{\{ steps\.release-identity\.outputs\.source_sha \}\}/,
        /tag_object: \$\{\{ steps\.release-identity\.outputs\.tag_object \}\}/,
        /generate-distribution-release\.ts/,
        /a3-ci-github-distribution-manifest\.json/,
        /fetch-a3-ci-github\.mjs/,
        /SHA256SUMS/,
        /sha256sum --check --strict a3-ci-github-skills\.zip\.sha256/,
        /check-provider-references\.mjs --contracts --release-tag/,
        /implementation_binding_status: \$\{\{ steps\.provider-binding\.outputs\.implementation_binding_status \}\}/,
        /actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9/,
      ]);
      expect(prepare).not.toMatch(/contents: write/);
      expect(prepare).not.toContain('actions: read');
      expect(workflow).not.toContain('acceptance-run-urls');
      expect(prepare).not.toContain('verify-hosted-workflow-acceptance.mjs');
      expect(prepare).not.toContain('--acceptance-file');
      const publish = jobBlock(workflow, 'publish-distribution');
      assertNeeds(publish, ['prepare-distribution']);
      includesAll(publish, [
        /actions: read/,
        /contents: write/,
        /manage-distribution-release\.sh publish release-distribution/,
        /GH_TOKEN: \$\{\{ github\.token \}\}/,
        /EXPECTED_SOURCE_SHA: \$\{\{ needs\.prepare-distribution\.outputs\.source_sha \}\}/,
        /EXPECTED_TAG_OBJECT: \$\{\{ needs\.prepare-distribution\.outputs\.tag_object \}\}/,
      ]);
      expect(publish).not.toMatch(/--clobber|--force/);
      expect(publish).toContain('APPROVED_RELEASE_NOTES: ${{ inputs.release-notes }}');
      const readback = jobBlock(workflow, 'readback-distribution');
      assertNeeds(readback, ['prepare-distribution', 'publish-distribution']);
      includesAll(readback, [
        /contents: read/,
        /manage-distribution-release\.sh readback release-distribution/,
        /GH_TOKEN: \$\{\{ github\.token \}\}/,
      ]);
      const aliases = jobBlock(workflow, 'update-aliases');
      assertNeeds(aliases, ['prepare-distribution', 'readback-distribution']);
      expect(aliases).toMatch(/runtime\/repository\/update-release-aliases\.sh/);
      const summary = jobBlock(workflow, 'summary');
      assertNeeds(summary, [
        'prepare-distribution',
        'publish-distribution',
        'readback-distribution',
        'update-aliases',
      ]);
      includesAll(summary, [/if: always\(\)/, /test "\$READBACK_RESULT" = success/]);
    });
  });
});


describe("workflow-contracts", () => {
  describe("release-request-workflow-contract", () => {
    // integration_id: release-request-workflow-contract
    test('release request workflow binds annotated tags without release publication permission', () => {
      const workflow = read('workflows/release/release-request-tag.yml');
      expect(workflow).toMatch(/push:\n    tags:/);
      includesAll(jobBlock(workflow, 'request'), [/permissions:\n      contents: read\n    env:/, /ci-annotated-tag-resolver@/, /ci-release-request-handoff@/]);
      const definition = yaml.parse(workflow);
      const requestSteps = definition.jobs.request.steps;
      const tagIndex = requestSteps.findIndex((step) => step.uses?.includes('/ci-annotated-tag-resolver@'));
      const handoffIndex = requestSteps.findIndex((step) => step.uses?.includes('/ci-release-request-handoff@'));
      expect(tagIndex).toBeGreaterThanOrEqual(0);
      expect(handoffIndex).toBeGreaterThan(tagIndex);
      const handoff = requestSteps[handoffIndex];
      const uploadIndex = requestSteps.findIndex((step) => step.uses?.startsWith('actions/upload-artifact@'));
      expect(uploadIndex).toBeGreaterThan(handoffIndex);
      const upload = requestSteps[uploadIndex];
      expect(requestSteps[tagIndex].id).toBe('tag');
      expect(handoff.with).toMatchObject({
        'tag-source-sha': '${{ steps.tag.outputs.source-sha }}',
        'tag-object-sha': '${{ steps.tag.outputs.tag-object-sha }}',
      });
      expect(upload.with).toMatchObject({
        name: 'release-request',
        path: handoff.with['output-directory'],
        'if-no-files-found': 'error',
      });
      for (const step of [requestSteps[tagIndex], handoff, upload]) {
        expect(step.if).toBeUndefined();
        expect(step['continue-on-error']).toBeUndefined();
      }
      expect(definition.permissions).toStrictEqual({});
      for (const job of Object.values(definition.jobs)) {
        expect(job.permissions).toStrictEqual({ contents: 'read' });
      }
      includesAll(jobBlock(workflow, 'summary'), [/needs: request/, /if: always\(\)/, /permissions:\n      contents: read/, /ci-quality-summary@/]);
    });

    // evidence_role: supplemental
    // The absence of tool provisioning and of a quality summary in the request job is workflow wiring that no mapped contract guarantee observes.
    // integration_id: release-request-workflow-contract
    test('release request workflow provisions no tools and keeps the quality summary out of the request job', () => {
      const workflow = read('workflows/release/release-request-tag.yml');
      expect(workflow).not.toMatch(/CI_(?:GH|JQ|SHA256SUM)_VERSION|ci-(?:gh-provisioner|jq-provisioner|github-toolchain-verifier)@/);
      expect(jobBlock(workflow, 'request')).not.toMatch(/ci-quality-summary@/);
    });

    // integration_id: release-request-workflow-contract
    test('release request workflow reports handoff failure in its summary', () => {
      const workflow = read('workflows/release/release-request-tag.yml');
      const summary = jobBlock(workflow, 'summary');
      expect(yaml.parse(workflow).jobs.summary.needs).toBe('request');
      for (const pattern of [/if: always\(\)/, /ci-quality-summary@/, /request job result:/, /"rawResult":"\$\{\{ needs\.request\.result \}\}"/]) expect(summary).toMatch(pattern);
    });
  });
});


describe("workflow-contracts", () => {
  describe("release-publication-workflow-contract", () => {
    // flow_id: release-publication-workflow-contract
    test('release publication workflows separate request validation from privileged publication', () => {
      const caller = read('workflows/release/release-publication-caller.yml');
      const publication = read('.github/workflows/ci-release-publication.yml');
      const callerPublish = jobBlock(caller, 'publish');
      assertNeeds(callerPublish, ['validate-request']);
      includesAll(callerPublish, [/uses: a3-suite\/a3-ci-github\/\.github\/workflows\/ci-release-publication\.yml@<release-publication-workflow-sha>/]);
      const registry = yaml.parse(read('skills/ci-github/assets/registry/ci-github-preset-assets.yml'));
      const { source, referencePlaceholder } = registry.releasePublicationReusableWorkflow;
      expect(yaml.parse(caller).jobs.publish.uses).toBe(`a3-suite/a3-ci-github/${source}@${referencePlaceholder}`);
      expect(publication).toMatch(/workflow_call:/);
      assertPublicationControl(publication, 'release');
      const provider = yaml.parse(publication);
      const supplementalSteps = provider.jobs['supplemental-asset'].steps;
      const supplementalDownload = supplementalSteps.find(step => step.with?.pattern === 'supplemental-build-*');
      const finalAssembly = supplementalSteps.find(step => step.with?.operation === 'assemble');
      expect(finalAssembly.with['supplemental-build-root']).toBe(supplementalDownload.with.path);
      const publicationJob = jobBlock(publication, 'publish');
      assertNeeds(publicationJob, ['authority', 'assemble']);
      const checkout = stepIndexContaining(publicationJob, '- name: Verify trusted control checkout');
      const handoff = stepIndexContaining(publicationJob, '- name: Validate release handoff integrity');
      const approval = stepIndexContaining(publicationJob, '- name: Verify approval is still valid');
      const publish = stepIndexContaining(publicationJob, '- id: publish');
      expect(checkout).toBeGreaterThanOrEqual(0);
      expect(handoff).toBeGreaterThan(checkout);
      expect(approval).toBeGreaterThan(handoff);
      expect(publish).toBeGreaterThan(approval);
      assertPublicationReadback(provider.jobs.publish.steps);
      includesAll(stepContaining(publicationJob, '- id: publish'), [new RegExp(`ci-release-publisher@${actionRef}`)]);
      expect(stepContaining(publicationJob, '- id: publish')).not.toMatch(/ci-release-publish\.sh/);
    });

    // evidence_role: supplemental
    // The permissions of the caller, the publication entry checks and the needs, conditions and artifact paths of the build, supplemental asset and summary jobs are workflow wiring that no mapped contract guarantee observes.
    // flow_id: release-publication-workflow-contract
    test('release publication workflows wire the publication entry, the build and supplemental asset jobs and the summaries', () => {
      const caller = read('workflows/release/release-publication-caller.yml');
      const publication = read('.github/workflows/ci-release-publication.yml');
      includesAll(jobBlock(caller, 'publish'), [/contents: write/]);
      const callerSummary = jobBlock(caller, 'summary');
      assertNeeds(callerSummary, ['validate-request', 'publish']);
      includesAll(callerSummary, [/if: always\(\)/, /ci-quality-summary@/]);
      assertPublicationEntry(publication, 'release');
      const buildJob = jobBlock(publication, 'build');
      assertNeeds(buildJob, ['authority', 'source-gate']);
      const supplementalAssetJob = jobBlock(publication, 'supplemental-asset');
      assertNeeds(supplementalAssetJob, ['authority', 'source-gate', 'quality', 'build']);
      includesAll(supplementalAssetJob, [
        /^    if: inputs\.supplemental_release_asset_enabled && inputs\.supplemental_release_asset_implementation == 'owner-adapter'$/m,
      ]);
      includesAll(stepContaining(supplementalAssetJob, 'pattern: release-build-*'), [
        /actions\/download-artifact@/,
        /^          path: build$/m,
      ]);
      includesAll(stepContaining(supplementalAssetJob, '- name: Build and verify supplemental Release asset'), [
        new RegExp(`actions/ci-release-supplemental-asset@${actionRef}`),
        /^          operation: assemble$/m,
        /^          standard-build-root: build$/m,
        /^          output-directory: supplemental-asset$/m,
      ]);
      const publicationSummary = jobBlock(publication, 'summary');
      assertNeeds(publicationSummary, ['authority', 'source-gate', 'quality', 'build', 'supplemental-asset', 'assemble', 'publish']);
      includesAll(publicationSummary, [/if: always\(\)/, /ci-quality-summary@/]);
    });

    // evidence_role: supplemental
    // The owner input bindings, the credential bindings and the supplemental artifact paths are workflow wiring that no mapped contract guarantee observes.
    // flow_id: release-publication-workflow-contract
    test('release publication workflows bind owner inputs, credentials and supplemental artifact paths', () => {
      // Arrange
      const caller = read('workflows/release/release-publication-caller.yml');
      const publication = read('.github/workflows/ci-release-publication.yml');
      const provider = yaml.parse(publication);
      // Assert
      expect(yaml.parse(caller).jobs.publish.with).toMatchObject({
        supplemental_release_asset_enabled: '<supplemental-release-asset-enabled>',
        supplemental_release_asset_owner_contract: '<supplemental-release-asset-owner-contract>',
        supplemental_release_asset_implementation: '<supplemental-release-asset-implementation>',
        supplemental_release_asset_config_path: '<supplemental-release-asset-config-path>',
        release_skills_config_path: '<release-skills-config-path>',
      });
      expect(provider.jobs.publish.permissions.contents).toBe('write');
      expect(provider.jobs.publish.env).toMatchObject({
        CI_RELEASE_CREDENTIAL_SOURCE: 'standard-workflow-github-token',
        CI_RELEASE_CONTENTS_PERMISSION: 'write',
      });
      for (const id of ['publication_before', 'publish', 'verify_publication']) {
        expect(provider.jobs.publish.steps.find(step => step.id === id).env).toMatchObject({
          GH_TOKEN: '${{ github.token }}', GITHUB_TOKEN: '${{ github.token }}',
        });
      }
      for (const [id, job] of Object.entries(provider.jobs)) {
        if (id !== 'publish') expect(job.env?.CI_RELEASE_CREDENTIAL_SOURCE).toBeUndefined();
      }
      const publicationJob = jobBlock(publication, 'publish');
      expect(publicationJob).toMatch(/contents: write/);
      expect(publicationJob.split(/^    steps:$/m)[0]).not.toMatch(/GH_TOKEN|CI_GITHUB_TOKEN/);
      includesAll(stepContaining(publicationJob, '- id: publish'), [/GH_TOKEN: \$\{\{ github\.token \}\}/]);
      expect(stepContaining(publicationJob, '- id: publish')).not.toMatch(/CI_GITHUB_TOKEN/);
      const buildJob = jobBlock(publication, 'build');
      includesAll(stepContaining(buildJob, '- name: Build and verify supplemental Release asset platform'), [
        /^        if: inputs\.supplemental_release_asset_enabled$/m,
        new RegExp(`actions/ci-release-supplemental-asset@${actionRef}`),
        /^          operation: build-platform$/m,
        /^          standard-build-root: build\/\$\{\{ matrix\.id \}\}$/m,
        /^          output-directory: supplemental-build\/\$\{\{ matrix\.id \}\}$/m,
      ]);
      includesAll(stepContaining(buildJob, 'name: supplemental-build-${{ matrix.id }}'), [
        /actions\/upload-artifact@/,
        /^        if: inputs\.supplemental_release_asset_enabled$/m,
        /^          path: supplemental-build\/\$\{\{ matrix\.id \}\}$/m,
        /^          include-hidden-files: \$\{\{ inputs\.supplemental_release_asset_implementation == 'standard-installer' \}\}$/m,
        /^          if-no-files-found: error$/m,
      ]);
      expect(publication.match(/include-hidden-files:/g)).toHaveLength(1);
      const supplementalAssetJob = jobBlock(publication, 'supplemental-asset');
      includesAll(stepContaining(supplementalAssetJob, 'pattern: supplemental-build-*'), [
        /actions\/download-artifact@/,
        /^          path: supplemental-build$/m,
      ]);
      includesAll(stepContaining(supplementalAssetJob, '- name: Build and verify supplemental Release asset'), [
        /^          supplemental-build-root: supplemental-build$/m,
      ]);
    });

    // flow_id: release-publication-workflow-contract
    // evidence_role: supplemental
    test('release publication workflows keep their request, quality, artifact and authority configuration', () => {
      const request = read('workflows/release/release-publication-request.yml');
      const caller = read('workflows/release/release-publication-caller.yml');
      const publication = read('.github/workflows/ci-release-publication.yml');
      const provider = yaml.parse(publication);
      const buildJob = jobBlock(publication, 'build');
      expect(request).toMatch(/workflow_dispatch:/);
      includesAll(jobBlock(request, 'request'), [/contents: read/, /operation: create-request/]);
      includesAll(jobBlock(request, 'request'), [/if: always\(\)/, /ci-quality-summary@/]);
      expect(yaml.parse(request).jobs.summary).toBeUndefined();
      expect(caller).toMatch(/workflow_run:/);
      includesAll(jobBlock(caller, 'validate-request'), [/actions: read/, /contents: read/, /operation: verify-publication-request/]);
      // Release implementations are Rust-only, so the caller omits the optional Python tool version.
      expect(yaml.parse(caller).jobs.publish.with['uv-version']).toBeUndefined();
      expect(yaml.parse(publication).on.workflow_call.inputs['uv-version']).toMatchObject({ required: false, default: '' });
      const qualitySteps = yaml.parse(publication).jobs.quality.steps;
      const qualityAdapter = qualitySteps.find(step => step.id === 'quality-adapter');
      expect(qualityAdapter.with['bundle-path']).toBe("${{ env.CI_ADAPTER_DESCRIPTOR && format('.ci-base/{0}', env.CI_ADAPTER_DESCRIPTOR) || '' }}");
      expect(qualityAdapter.with['require-trusted-project-scripts']).toBe('true');
      expect(qualityAdapter.with['trusted-project-root']).toBe('.ci-base');
      const qualityCheckout = qualitySteps.find(step => step.with?.path === '.ci-base');
      const qualityVerification = qualitySteps.find(step => step.name === 'Verify trusted control checkout');
      expect(qualityCheckout.if).toBe("env.CI_STANDARD_BUNDLE_ID != 'rust-cargo-quality' || env.CI_ADAPTER_DESCRIPTOR != ''");
      expect(qualityVerification.if).toBe(qualityCheckout.if);
      includesAll(jobBlock(publication, 'authority'), [/Verify publication entry/, /Verify standard Release authority/]);
      for (const jobId of ['assemble', 'publish']) {
        expect(provider.jobs[jobId].steps.some(step => /actions\/ci-(?:gh-provisioner|jq-provisioner|github-toolchain-verifier)@/.test(step.uses ?? '')), jobId).toBe(false);
      }
      for (const jobId of ['source-gate', 'build']) {
        expect(provider.jobs[jobId].steps.some(step => /actions\/ci-jq-provisioner@/.test(step.uses ?? '')), jobId).toBe(true);
      }
      const uploads = Object.values(provider.jobs).flatMap(job => job.steps ?? []).filter(step => step.uses?.startsWith('actions/upload-artifact@'));
      for (const upload of uploads) {
        expect(upload.with['compression-level'], upload.with.name).toBe(upload.with.name === 'release-build-${{ matrix.id }}' ? 0 : undefined);
      }
      for (const [jobId, actionId] of [
        ['authority', 'ci-release-authority'], ['source-gate', 'ci-rust-source-gate'],
        ['build', 'ci-rust-release-build'], ['assemble', 'ci-release-assembly'], ['publish', 'ci-release-publisher'],
      ]) {
        const step = provider.jobs[jobId].steps.find(item => item.uses === `a3-suite/a3-ci-github/actions/${actionId}@${actionRef}`);
        expect(step, actionId).toBeDefined();
        expect(step.if, actionId).toBeUndefined();
        expect(step.run, actionId).toBeUndefined();
      }
      expect(publication).not.toMatch(/authority_owner|publish_owner|publication_notes|release_identity|CI_RELEASE_IMPLEMENTATION (?:==|!=)/);
      expect(provider.jobs.authority.outputs).toMatchObject({
        source_sha: '${{ steps.authority.outputs.source_sha }}',
        version: '${{ steps.authority.outputs.version }}',
        target_identity: '${{ steps.authority.outputs.target_identity }}',
        approval_id: "${{ steps.authority.outputs['approval-id'] }}",
        approval_body_sha256: "${{ steps.authority.outputs['body-sha256'] }}",
      });
      const configuration = yaml.parse(publication).jobs.authority.steps.find(step => step.id === 'config');
      const sourcesTemplate = configuration.with['sources-json'];
      const runtimeKeys = [
        'CI_LANGUAGE_PROFILE', 'CI_TOOLCHAIN_VERSION', 'CI_PLATFORM_MANIFEST',
        'CI_RELEASE_IMPLEMENTATION', 'CI_RELEASE_OWNER_CONTRACT', 'CI_CARGO_MANIFEST_PATH',
        'CI_CARGO_LOCK_PATH', 'CI_RELEASE_BINARY_NAME', 'CI_RELEASE_ASSET_PREFIX',
      ];
      const stringExpressions = [...runtimeKeys.map(key => `env.${key}`), 'inputs.supplemental_release_asset_owner_contract'];
      for (const expression of stringExpressions) {
        expect(sourcesTemplate.includes('${{ toJSON(' + expression + ') }}'), expression).toBeTruthy();
        for (const value of [String.raw`tool\u002fstable`, 'tool","CI_LANGUAGE_PROFILE":"other', 'a\t"\\b']) {
          for (const enabled of [false, true]) {
            const values = Object.fromEntries(runtimeKeys.map(key => [`env.${key}`, 'sample']));
            values['inputs.supplemental_release_asset_owner_contract'] = 'owner';
            values['inputs.supplemental_release_asset_enabled'] = enabled;
            values['inputs.supplemental_release_asset_implementation'] = 'owner-adapter';
            values['inputs.supplemental_release_asset_config_path'] = '__unset__';
            values['inputs.release_skills_config_path'] = '__unset__';
            values[expression] = value;
            const rendered = sourcesTemplate.replace(/\$\{\{\s*(toJSON\((?:env|inputs)\.[A-Za-z_]+\)|(?:env|inputs)\.[A-Za-z_]+)\s*\}\}/g, (_, entry) =>
              entry.startsWith('toJSON(') ? JSON.stringify(values[entry.slice(7, -1)]) : String(values[entry]));
            const snapshot = resolveConfigSnapshot(JSON.parse(rendered));
            const key = expression.startsWith('env.') ? expression.slice(4) : 'CI_SUPPLEMENTAL_RELEASE_ASSET_OWNER_CONTRACT';
            expect(snapshot.values[key], expression).toBe(value);
            expect(snapshot.values.CI_SUPPLEMENTAL_RELEASE_ASSET_ENABLED).toBe(String(enabled));
            for (const other of runtimeKeys.filter(other => other !== key)) expect(snapshot.values[other], other).toBe('sample');
          }
        }
      }
      includesAll(stepContaining(buildJob, 'name: release-build-${{ matrix.id }}'), [
        /actions\/upload-artifact@/,
        /^          path: build\/\$\{\{ matrix\.id \}\}$/m,
        /^          if-no-files-found: error$/m,
        /^          compression-level: 0$/m,
      ]);
      expect(publication).not.toMatch(/run: \.ci\/scripts\/ci-release-supplemental-asset\.sh/);
    });
     // contract_id: contract.ci-release-publication-workflow.publication
    // flow_id: release-publication-workflow-contract
    test('release publication workflow declares serialized publication', () => {
      // Arrange
      const provider = yaml.parse(read('.github/workflows/ci-release-publication.yml'));
      // Assert
      expect(provider.concurrency).toStrictEqual({
        group: '${{ github.workflow }}-${{ github.repository }}',
        'cancel-in-progress': false,
        queue: 'max',
      });
    });


    // integration_id: release-publication-workflow-contract
    // evidence_role: supplemental
    test('release builds overlap quality while assembly rejects every unsuccessful prerequisite', () => {
      // Arrange
      const { jobs } = yaml.parse(read('.github/workflows/ci-release-publication.yml'));
      const required = ['authority', 'source-gate', 'quality', 'build'];
      const assemble = (results, enabled = false, cancelled = false, implementation = 'owner-adapter') => runInNewContext(
        jobs.assemble.if.trim().slice(3, -2).replace(/needs\.([a-zA-Z0-9_-]+)/g, "needs['$1']"),
        { needs: Object.fromEntries(Object.entries(results).map(([id, result]) => [id, { result }])),
          inputs: { supplemental_release_asset_enabled: enabled, supplemental_release_asset_implementation: implementation }, cancelled: () => cancelled },
      );
      const successful = Object.fromEntries(required.map(id => [id, 'success']));
      // Act
      const canAssemble = assemble({ ...successful, 'supplemental-asset': 'skipped' });
      // Assert
      expect(jobs.build.needs).toStrictEqual(['authority', 'source-gate']);
      expect(jobs.build.permissions.contents).toBe('read');
      for (const id of required) expect(jobs.assemble.needs).toContain(id);
      expect(canAssemble).toBe(true);
      expect(assemble({ ...successful, 'supplemental-asset': 'success' }, true)).toBe(true);
      for (const id of required) {
        for (const result of ['failure', 'cancelled', 'skipped', '']) {
          expect(assemble({ ...successful, [id]: result, 'supplemental-asset': 'skipped' }), `${id}:${result}`).toBe(false);
        }
      }
      expect(assemble({ ...successful, 'supplemental-asset': 'failure' }, true)).toBe(false);
      expect(assemble({ ...successful, 'supplemental-asset': 'skipped' }, true)).toBe(false);
      expect(assemble({ ...successful, 'supplemental-asset': 'skipped' }, false, true)).toBe(false);
      expect(assemble({ ...successful, 'supplemental-asset': 'skipped' }, true, false, 'standard-installer')).toBe(true);
      expect(assemble({ ...successful, 'supplemental-asset': 'failure' }, true, false, 'standard-installer')).toBe(false);
      const standard = jobs.assemble.steps.find(step => step.name === 'Assemble standard installer');
      const source = jobs.assemble.steps.find(step => step.name === 'Checkout fixed assembly source');
      const handoff = jobs.assemble.steps.find(step => step.name === 'Assemble release handoff');
      const download = jobs.assemble.steps.find(step => step.with?.pattern === 'supplemental-build-*');
      expect(source.with).toMatchObject({ ref: '${{ needs.authority.outputs.source_sha }}', path: 'release-source', 'persist-credentials': false });
      expect(standard.with['source-root']).toBe(source.with.path);
      expect(handoff.with['build-root']).toBe('release-source/build');
      expect(handoff.with['authority-path']).toBe('release-source/authority/authority.json');
      expect(download.with.path).toBe('release-source/supplemental-build');
      expect(jobs.assemble.steps.indexOf(source)).toBeLessThan(jobs.assemble.steps.indexOf(download));
      expect(jobs.assemble.steps.indexOf(standard)).toBeLessThan(jobs.assemble.steps.indexOf(handoff));
      expect(jobs.assemble.permissions).toStrictEqual({ actions: 'read', contents: 'read' });
      for (const implementation of ['owner-adapter', 'standard-installer']) {
        for (const enabled of [true, false]) {
          const context = { inputs: { supplemental_release_asset_enabled: enabled, supplemental_release_asset_implementation: implementation } };
          expect(runInNewContext(jobs['supplemental-asset'].if, context)).toBe(enabled && implementation === 'owner-adapter');
          expect(runInNewContext(standard.if, context)).toBe(enabled && implementation === 'standard-installer');
          expect(runInNewContext(download.if, context)).toBe(enabled && implementation === 'standard-installer');
          const transferred = jobs.assemble.steps.find(step => step.with?.name === 'release-supplemental-asset');
          expect(runInNewContext(transferred.if, context)).toBe(enabled && implementation === 'owner-adapter');
        }
      }
      expect(jobs.publish.needs).toContain('assemble');
    });

    // evidence_role: supplemental
    // Disabling core.autocrlf before the platform build checkout is a step of the build procedure that no contract guarantee covers.
    // integration_id: release-publication-workflow-contract
    test('platform builds check out the committed line endings on every runner', () => {
      // Arrange
      const { jobs } = yaml.parse(read('.github/workflows/ci-release-publication.yml'));
      const { steps } = jobs.build;
      // Act
      const disable = steps.findIndex(step => step.run?.trim() === 'git config --global core.autocrlf false');
      const checkout = steps.findIndex(step => step.uses?.startsWith('actions/checkout@'));
      // Assert
      expect(jobs.build['runs-on']).toBe('${{ matrix.runner }}');
      expect(disable).toBe(0);
      expect(checkout).toBe(1);
      expect(steps[checkout].with.ref).toBe('${{ needs.authority.outputs.source_sha }}');
    });

    // integration_id: release-publication-workflow-contract
    test('release publication runs after successful assembly even when supplemental-asset is skipped', () => {
      // Arrange
      const { jobs } = yaml.parse(read('.github/workflows/ci-release-publication.yml'));
      const publish = (results, cancelled = false) => runInNewContext(
        jobs.publish.if.trim().slice(3, -2).replace(/needs\.([a-zA-Z0-9_-]+)/g, "needs['$1']"),
        { needs: Object.fromEntries(Object.entries(results).map(([id, result]) => [id, { result }])), cancelled: () => cancelled },
      );
      const successful = { authority: 'success', assemble: 'success' };
      // Act
      const canPublish = publish(successful);
      // Assert
      expect(canPublish).toBe(true);
      expect(publish(successful, true)).toBe(false);
      for (const id of Object.keys(successful)) {
        for (const result of ['failure', 'cancelled', 'skipped', '', 'unknown', undefined]) {
          expect(publish({ ...successful, [id]: result }), `${id}:${result}`).toBe(false);
        }
      }
    });

    // evidence_role: supplemental
    // The job IDs in the publish job needs are an implementation of the prerequisite order that no contract guarantee covers.
    // integration_id: release-publication-workflow-contract
    test('release publication depends on authority and assembly only', () => {
      // Arrange
      const { jobs } = yaml.parse(read('.github/workflows/ci-release-publication.yml'));
      // Assert
      expect(jobs.publish.needs).toStrictEqual(['authority', 'assemble']);
    });

    // integration_id: release-publication-workflow-contract
    // evidence_role: supplemental
    test('release publication workflows preserve failed and unknown outcomes', () => {
      const caller = yaml.parse(read('workflows/release/release-publication-caller.yml'));
      expect(caller.jobs.publish.needs).toBe('validate-request');
      expect(caller.jobs.publish.if).toBeUndefined();
    });

    // evidence_role: supplemental
    // The always condition and raw result of the failure summary steps are an implementation of the summary route that no contract guarantee covers.
    // integration_id: release-publication-workflow-contract
    test('release publication summaries run always and record the raw result', () => {
      const request = jobBlock(read('workflows/release/release-publication-request.yml'), 'request');
      const publication = jobBlock(read('workflows/release/release-publication-caller.yml'), 'summary');
      for (const pattern of [/if: always\(\)/, /"rawResult":"\$\{\{ job\.status \}\}"/]) expect(request).toMatch(pattern);
      for (const pattern of [/if: always\(\)/, /"rawResult":"\$\{\{ needs\.publish\.result \}\}"/]) expect(publication).toMatch(pattern);
    });
  });
});


describe("workflow-contracts", () => {
  describe("asset-release-publication-workflow-contract", () => {
    const publication = read('.github/workflows/ci-asset-release-publication.yml');
    const { concurrency, env, permissions, jobs } = yaml.parse(publication);
    const evaluate = (condition, results, inputs, cancelled = false) => runInNewContext(
      condition.trim().slice(3, -2).replace(/(needs|inputs)\.([a-zA-Z0-9_-]+)/g, "$1['$2']"),
      { needs: Object.fromEntries(Object.entries(results).map(([id, result]) => [id, { result }])), inputs, cancelled: () => cancelled },
    );

    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication runs no product build and checks the asset selection before authority', () => {
      // Arrange
      const authoritySteps = jobs.authority.steps;
      const selection = authoritySteps.find(step => step.name === 'Verify asset selection');
      // Assert
      expect(Object.keys(jobs)).not.toContain('build');
      expect(Object.keys(jobs)).not.toContain('source-gate');
      expect(selection).toBeDefined();
      expect(authoritySteps.indexOf(selection)).toBeLessThan(authoritySteps.findIndex(step => step.id === 'authority'));
    });

    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication separates request validation from privileged publication', () => {
      // Arrange
      const caller = yaml.parse(read('workflows/release/asset-release-publication-caller.yml'));
      const { source, referencePlaceholder } = yaml.parse(read('skills/ci-github/assets/registry/ci-github-preset-assets.yml')).assetReleasePublicationReusableWorkflow;
      const publishSteps = jobs.publish.steps;
      const usesAction = (step, action) => step.uses === `a3-suite/a3-ci-github/actions/${action}@${actionRef}`;
      const order = [
        step => step.name === 'Verify trusted control checkout',
        step => usesAction(step, 'ci-handoff-integrity') && step.with['handoff-root'] === 'release-handoff',
        step => usesAction(step, 'ci-release-publication-control') && step.with.operation === 'verify-approval',
        step => usesAction(step, 'ci-release-publisher') && step.id === 'publish',
      ].map(matches => publishSteps.findIndex(matches));
      // Assert
      expect(caller.jobs.publish.needs).toBe('validate-request');
      expect(caller.jobs.publish.uses).toBe(`a3-suite/a3-ci-github/${source}@${referencePlaceholder}`);
      // The asset release shares the entry job, control jobs and caller path of the standard Release.
      assertPublicationControl(publication, 'release');
      expect(jobs.publish.needs).toStrictEqual(['authority', 'assemble']);
      expect(order).not.toContain(-1);
      expect(order).toStrictEqual([...order].sort((a, b) => a - b));
      assertPublicationReadback(publishSteps);
    });

    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication removes credentials from the fixed assembly source checkout', () => {
      // Arrange
      const checkouts = jobs.assemble.steps.filter(step => step.uses?.startsWith('actions/checkout@') && step.with.ref === '${{ needs.authority.outputs.source_sha }}');
      // Assert
      expect(checkouts.map(step => step.with['persist-credentials'])).toStrictEqual([false]);
    });

    // evidence_role: supplemental
    // The publication entry checks and the job permissions are workflow wiring that no mapped contract guarantee observes.
    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication checks its entry and grants write access only to the publish job', () => {
      // Assert
      assertPublicationEntry(publication, 'release');
      expect(permissions).toStrictEqual({});
      expect(Object.fromEntries(Object.entries(jobs).map(([id, job]) => [id, job.permissions]))).toStrictEqual({
        authority: { actions: 'read', contents: 'read' },
        quality: { contents: 'read' },
        'supplemental-asset': { actions: 'read', contents: 'read' },
        assemble: { actions: 'read', contents: 'read' },
        publish: { actions: 'read', contents: 'write' },
        summary: { contents: 'read' },
      });
    });

    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication workflow declares serialized publication', () => {
      // Assert
      expect(concurrency).toStrictEqual({
        group: '${{ github.workflow }}-${{ github.repository }}',
        'cancel-in-progress': false,
        queue: 'max',
      });
    });

    // evidence_role: supplemental
    // Time limits keep a stalled job from holding the serialized queue; jobs that run owner commands have no provider-known duration.
    // integration_id: asset-release-publication-workflow-contract
    test('serialized publication workflows limit the time of every job without owner commands', () => {
      // Arrange
      const limits = (name) => Object.fromEntries(Object.entries(yaml.parse(read(`.github/workflows/ci-${name}.yml`)).jobs)
        .map(([id, job]) => [id, job['timeout-minutes']]));
      // Assert
      expect(limits('release-publication')).toStrictEqual({
        authority: 15, 'source-gate': 15, quality: undefined, build: undefined, 'supplemental-asset': undefined, assemble: 60, publish: 180, summary: 10,
      });
      expect(limits('asset-release-publication')).toStrictEqual({
        authority: 15, quality: undefined, 'supplemental-asset': undefined, assemble: 60, publish: 180, summary: 10,
      });
      expect(limits('package-publication')).toStrictEqual({ publish: undefined, summary: 10 });
      // One upload and three readbacks of the maximum total size.
      expect(180 * 60_000).toBeGreaterThan(4 * transferTimeoutMs(LIMITS.totalBytes));
    });

    // evidence_role: supplemental
    // The jq preparation of the quality job is an implementation of the tool selection that no contract guarantee covers.
    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication quality prepares jq only for a selected version', () => {
      // Arrange
      const jqSteps = jobs.quality.steps.filter(step => /actions\/ci-(?:jq-provisioner|github-toolchain-verifier)@/.test(step.uses ?? ''));
      // Assert
      expect(jqSteps.map(step => step.uses.match(/actions\/([^@]+)@/)[1])).toStrictEqual(['ci-jq-provisioner', 'ci-github-toolchain-verifier']);
      expect(jqSteps[1].with.mode).toBe('jq');
      expect(env.CI_JQ_VERSION).toBe('${{ inputs.jq-version }}');
      expect(jobs.quality.env?.CI_JQ_VERSION).toBeUndefined();
      for (const step of jqSteps) {
        expect(step.if).toBe("env.CI_JQ_VERSION != ''");
        expect(step.env?.CI_JQ_VERSION).toBeUndefined();
        expect(step.with['jq-version']).toBe('${{ env.CI_JQ_VERSION }}');
      }
    });

    // evidence_role: supplemental
    // The condition under which the quality job runs is an implementation of the profile selection that no contract guarantee covers.
    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication runs quality only for a selected profile', () => {
      // Arrange
      const assemble = (results, inputs) => evaluate(jobs.assemble.if, results, inputs);
      const unprofiled = { 'language-profile': '', supplemental_release_asset_enabled: false };
      const profiled = { 'language-profile': 'node', supplemental_release_asset_enabled: true };
      // Act
      const withoutQuality = assemble({ authority: 'success', quality: 'skipped', 'supplemental-asset': 'skipped' }, unprofiled);
      const withQuality = assemble({ authority: 'success', quality: 'success', 'supplemental-asset': 'success' }, profiled);
      // Assert
      expect(jobs.quality.if).toBe("inputs.language-profile != ''");
      expect(withoutQuality).toBe(true);
      expect(withQuality).toBe(true);
      expect(assemble({ authority: 'success', quality: 'skipped', 'supplemental-asset': 'success' }, profiled)).toBe(false);
    });

    // integration_id: asset-release-publication-workflow-contract
    // evidence_role: supplemental
    test('asset release publication keeps its job layout, selection rule, snapshot and supplemental configuration', () => {
      // Arrange
      const authoritySteps = jobs.authority.steps;
      const selection = authoritySteps.find(step => step.name === 'Verify asset selection');
      const selects = (skills, enabled) => spawnSync('bash', ['-c', selection.run], { env: { ...process.env, SKILLS_CONFIG_PATH: skills, SUPPLEMENTAL_ENABLED: enabled } }).status === 0;
      const snapshot = authoritySteps.find(step => step.id === 'config');
      const runtime = JSON.parse(snapshot.with['sources-json'].replace(/"?\$\{\{[^}]*\}\}"?/g, '"bound"')).runtime;
      const supplemental = jobs['supplemental-asset'].steps.find(step => step.uses?.includes('/actions/ci-release-supplemental-asset@'));
      const handoff = jobs.assemble.steps.find(step => step.name === 'Assemble release handoff');
      // Assert
      expect(Object.keys(jobs)).toStrictEqual(['authority', 'quality', 'supplemental-asset', 'assemble', 'publish', 'summary']);
      expect([selects('.ci/release-skills.yml', 'false'), selects('__unset__', 'true'), selects('__unset__', 'false'), selects('', 'true')]).toStrictEqual([true, true, false, false]);
      expect(runtime).toMatchObject({ CI_RELEASE_IMPLEMENTATION: 'asset-release', CI_LANGUAGE_PROFILE: '__unset__', CI_TOOLCHAIN_VERSION: '__unset__', CI_PLATFORM_MANIFEST: '__unset__' });
      expect(supplemental.with).toMatchObject({ operation: 'assemble', 'standard-build-root': 'build', 'supplemental-build-root': 'supplemental-build' });
      expect(jobs['supplemental-asset'].steps.find(step => step.name === 'Create empty build roots').run).toBe('mkdir build supplemental-build');
      for (const input of ['build-root', 'platform-manifest-path', 'platform-matrix']) expect(handoff.with).not.toHaveProperty(input);
    });

    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication blocks on every unsuccessful prerequisite', () => {
      // Arrange
      const successful = { authority: 'success', quality: 'success', 'supplemental-asset': 'success' };
      const inputs = { 'language-profile': 'node', supplemental_release_asset_enabled: true };
      const unsuccessful = ['failure', 'cancelled', 'skipped', '', 'unknown', undefined];
      // Act
      const blocked = Object.keys(successful).flatMap(id => unsuccessful
        .map(result => [`${id}:${result}`, evaluate(jobs.assemble.if, { ...successful, [id]: result }, inputs)]))
        .filter(([, allowed]) => allowed !== false);
      // Assert
      expect(blocked).toStrictEqual([]);
      expect(evaluate(jobs.assemble.if, successful, inputs, true)).toBe(false);
      const publicationPrerequisites = { authority: 'success', assemble: 'success' };
      expect(jobs.publish.needs).toStrictEqual(Object.keys(publicationPrerequisites));
      expect(evaluate(jobs.publish.if, publicationPrerequisites, inputs)).toBe(true);
      expect(evaluate(jobs.publish.if, publicationPrerequisites, inputs, true)).toBe(false);
      for (const id of Object.keys(publicationPrerequisites)) {
        for (const result of unsuccessful) {
          expect(evaluate(jobs.publish.if, { ...publicationPrerequisites, [id]: result }, inputs), `${id}:${result}`).toBe(false);
        }
      }
    });

    // evidence_role: supplemental
    // The always condition and the needs list of the summary jobs are an implementation of the summary route that no contract guarantee covers.
    // integration_id: asset-release-publication-workflow-contract
    test('asset release publication summaries run always after every job', () => {
      // Arrange
      const caller = yaml.parse(read('workflows/release/asset-release-publication-caller.yml'));
      // Assert
      expect(jobs.summary.if).toBe('always()');
      expect(jobs.summary.needs).toStrictEqual(['authority', 'quality', 'supplemental-asset', 'assemble', 'publish']);
      expect(caller.jobs.summary.if).toBe('always()');
    });
  });
});


describe("workflow-contracts", () => {
  describe("job-execution-condition", () => {
    // GitHub's implicit success() skips a job when any transitive ancestor was skipped, even if its direct needs succeeded.
    // evidence_role: supplemental
    test('jobs below a conditional ancestor declare their own status-function condition', () => {
      // Arrange
      const files = globSync(['.github/workflows/*.yml', 'workflows/**/*.yml'], { cwd: root }).sort();
      const violations = [];
      // Act
      for (const file of files) {
        const jobs = yaml.parse(read(file)).jobs ?? {};
        const ancestors = (id, seen = new Set()) => {
          for (const parent of [jobs[id]?.needs ?? []].flat()) if (!seen.has(parent)) { seen.add(parent); ancestors(parent, seen); }
          return seen;
        };
        for (const id of Object.keys(jobs)) {
          const conditional = [...ancestors(id)].filter(parent => jobs[parent]?.if !== undefined);
          if (conditional.length > 0 && !/\b(?:always|cancelled|failure)\(\)/.test(String(jobs[id].if ?? ''))) violations.push(`${file}#${id} <- ${conditional.join(',')}`);
        }
      }
      // Assert
      expect(files.length).toBeGreaterThan(0);
      expect(violations).toStrictEqual([]);
    });
  });
});


describe("workflow-contracts", () => {
  describe("package-publication-workflow-contract", () => {
    // flow_id: package-publication-workflow-contract
    test('package workflows separate preparation request validation and publication', () => {
      const caller = read('workflows/package/package-publication-caller.yml');
      const preparation = read('.github/workflows/ci-package-preparation.yml');
      const callerDefinition = yaml.parse(caller);
      expect(callerDefinition.jobs.prepare.secrets).toBeUndefined();
      expect(callerDefinition.jobs.publish.secrets).toStrictEqual({ PACKAGE_REGISTRY_TOKEN: '${{ secrets.PACKAGE_REGISTRY_TOKEN }}' });

      const publication = read('.github/workflows/ci-package-publication.yml');
      expect(yaml.parse(publication).concurrency).toStrictEqual({
        group: '${{ github.workflow }}-${{ github.repository }}-${{ inputs.target_identity }}',
        'cancel-in-progress': false,
        queue: 'max',
      });
      const registry = yaml.parse(read('skills/ci-github/assets/registry/ci-github-preset-assets.yml'));
      const providerReference = ({ source, referencePlaceholder }) => `a3-suite/a3-ci-github/${source}@${referencePlaceholder}`;
      expect(callerDefinition.jobs.prepare.uses).toBe(providerReference(registry.packagePreparationReusableWorkflow));
      expect(callerDefinition.jobs.publish.uses).toBe(providerReference(registry.packagePublicationReusableWorkflow));
      const prepareJob = jobBlock(caller, 'prepare');
      assertNeeds(prepareJob, ['validate-request']);
      expect(prepareJob).toMatch(/uses: a3-suite\/a3-ci-github\/\.github\/workflows\/ci-package-preparation\.yml@<package-preparation-workflow-sha>/);
      const publishJob = jobBlock(caller, 'publish');
      assertNeeds(publishJob, ['validate-request', 'prepare']);
      includesAll(publishJob, [/uses: a3-suite\/a3-ci-github\/\.github\/workflows\/ci-package-publication\.yml@<package-publication-workflow-sha>/]);
      const callerSummary = jobBlock(caller, 'summary');
      assertNeeds(callerSummary, ['validate-request', 'prepare', 'publish']);
      includesAll(callerSummary, [/if: always\(\)/, /ci-quality-summary@/]);
      expect(preparation).toMatch(/workflow_call:/);
      const preparationContract = yaml.parse(preparation);
      expect(Object.keys(preparationContract.on.workflow_call.inputs).sort()).toStrictEqual(['language_profile', 'runner', 'source_sha', 'target_identity', 'toolchain', 'version']);
      expect(Object.values(preparationContract.on.workflow_call.inputs).every((input) => input.required === true && input.type === 'string')).toBeTruthy();
      expect(preparationContract.permissions).toStrictEqual({});
      expect(preparationContract.on.workflow_call.secrets).toBe(undefined);
      expect(preparationContract.jobs.build.permissions).toStrictEqual({ contents: 'read' });

      expect(publication).toMatch(/workflow_call:/);
      assertPublicationControl(publication, 'package');
      const publicationJob = jobBlock(publication, 'publish');
      expect(stepIndexContaining(publicationJob, '- name: Validate package handoff integrity') < stepIndexContaining(publicationJob, '- name: Publish verified package handoff')).toBeTruthy();
      expect(publicationJob.split(/^    steps:$/m)[0]).not.toMatch(/PACKAGE_REGISTRY_TOKEN|CI_GITHUB_TOKEN/);
      const providerDefinition = yaml.parse(publication);
      for (const [id, provider] of [['prepare', yaml.parse(preparation)], ['publish', providerDefinition]]) {
        const declared = provider.on.workflow_call.inputs;
        const bound = callerDefinition.jobs[id].with;
        expect(Object.keys(bound).sort()).toStrictEqual(Object.keys(declared).sort());
        for (const [name, input] of Object.entries(declared)) {
          expect(input.required).toBe(true);
          expect(input.type).toBe('string');
          expect(typeof bound[name]).toBe(input.type);
        }
      }
      const ownerPublish = providerDefinition.jobs.publish.steps.find(step => step.name === 'Publish verified package handoff');
      expect(ownerPublish.if).toBeUndefined();
      expect(ownerPublish['continue-on-error'] ?? false).toBe(false);
      expect(JSON.stringify(providerDefinition.env ?? {})).not.toContain('PACKAGE_REGISTRY_TOKEN');
      for (const job of Object.values(providerDefinition.jobs)) {
        for (const bindings of [job.env, job.with, job.secrets]) expect(JSON.stringify(bindings ?? {})).not.toContain('PACKAGE_REGISTRY_TOKEN');
        for (const step of job.steps ?? []) {
          if (job === providerDefinition.jobs.publish && step.name === 'Publish verified package handoff') continue;
          expect(JSON.stringify({ env: step.env, with: step.with, run: step.run })).not.toContain('PACKAGE_REGISTRY_TOKEN');
        }
      }

      includesAll(stepContaining(publicationJob, '- name: Publish verified package handoff'), [
        /PACKAGE_REGISTRY_TOKEN: \$\{\{ secrets\.PACKAGE_REGISTRY_TOKEN \}\}/,
        /CI_GITHUB_TOKEN: \$\{\{ github\.token \}\}/,
        /\.ci\/trusted\/ci-package-publish\.sh package-handoff/,
      ]);
      includesAll(jobBlock(publication, 'summary'), [/needs: publish/, /if: always\(\)/, /ci-quality-summary@/]);
    });

    // evidence_role: supplemental
    // The registry permission and the publication entry checks are workflow wiring that no mapped contract guarantee observes.
    // flow_id: package-publication-workflow-contract
    test('package publication workflows grant the registry permission and verify the publication entry first', () => {
      const caller = read('workflows/package/package-publication-caller.yml');
      const publication = read('.github/workflows/ci-package-publication.yml');
      includesAll(jobBlock(caller, 'publish'), [/packages: write/]);
      assertPublicationEntry(publication, 'package');
      const publicationJob = jobBlock(publication, 'publish');
      includesAll(publicationJob, [
        /packages: write/,
        /^      - name: Verify publication entry$/m,
        /CALLER_WORKFLOW_REF: \$\{\{ github\.workflow_ref \}\}/,
      ]);
      expect(stepIndexContaining(publicationJob, '- name: Verify publication entry') < stepIndexContaining(publicationJob, '- name: Validate package handoff integrity')).toBeTruthy();
    });




    // integration_id: package-publication-workflow-contract
    test('package workflows preserve failed and unknown outcomes', () => {
      const request = jobBlock(read('workflows/package/package-publication-request.yml'), 'request');
      const publication = jobBlock(read('workflows/package/package-publication-caller.yml'), 'summary');
      const caller = yaml.parse(read('workflows/package/package-publication-caller.yml'));
      expect(caller.jobs.prepare.needs).toBe('validate-request');
      expect(caller.jobs.prepare.if).toBeUndefined();
      expect(caller.jobs.publish.needs).toStrictEqual(['validate-request', 'prepare']);
      expect(caller.jobs.publish.if).toBeUndefined();
      for (const pattern of [/if: always\(\)/, /"rawResult":"\$\{\{ job\.status \}\}"/]) expect(request).toMatch(pattern);
      for (const pattern of [/if: always\(\)/, /"rawResult":"\$\{\{ needs\.publish\.result \}\}"/]) expect(publication).toMatch(pattern);
    });
  });
});


describe("workflow-contracts", () => {
  describe("repository-quality-delivery-regression", () => {




    // evidence_role: supplemental
    // integration_id: repository-quality-action-reference-contracts
    test('fixed quality Action references preserve rejection contracts and expose old registry pins', (t) => {
      // Arrange
      const fixture = referenceFixture(t);
      const current = checkRepository(fixture);
      // Act
      const accepted = verifyActionReferenceContracts(fixture, current.actionReferences, current.snapshot);
      // Assert
      const quality = accepted.observations.filter(({ case: name }) => name.startsWith('quality-'));
      expect(quality.map(({ case: name }) => name)).toEqual(['quality-custom', 'quality-reserved']);
      expect(quality.every(({ passed }) => passed)).toBe(true);
      // Arrange
      pinOldActionReferences(fixture);
      const pinned = checkRepository(fixture);
      // Act
      const rejected = verifyActionReferenceContracts(fixture, pinned.actionReferences, pinned.snapshot);
      // Assert
      expect(pinned.diagnostics).toEqual([]);
      expect(rejected.diagnostics.filter((diagnostic) => diagnostic.includes('/ci-quality-adapter@'))).toHaveLength(1);
      expect(rejected.diagnostics.join('\n')).toContain('quality-reserved');
    });

    // evidence_role: supplemental
    // The repository reference gate is a separate call that no release publication control guarantee covers.
    // integration_id: repository-publication-action-reference-contracts
    test('fixed publication Action references require owner decisions and expose old registry pins', (t) => {
      // Arrange
      const fixture = referenceFixture(t);
      const current = checkRepository(fixture);
      // Act
      const accepted = verifyActionReferenceContracts(fixture, current.actionReferences, current.snapshot);
      // Assert
      const publication = accepted.observations.filter(({ case: name }) => name.startsWith('publication-'));
      expect(publication.map(({ case: name }) => name)).toEqual(['publication-valid', 'publication-INPUT_RELEASE-VERSION', 'publication-INPUT_TARGET-IDENTITY', 'publication-owner-decision']);
      expect(publication.every(({ passed }) => passed)).toBe(true);
      // Arrange
      pinOldActionReferences(fixture);
      const pinned = checkRepository(fixture);
      // Act
      const rejected = verifyActionReferenceContracts(fixture, pinned.actionReferences, pinned.snapshot);
      // Assert
      expect(pinned.diagnostics).toEqual([]);
      expect(rejected.diagnostics.filter((diagnostic) => diagnostic.includes('/ci-release-publication-control@'))).toHaveLength(1);
      expect(rejected.diagnostics.join('\n')).toContain('publication-owner-decision');
    });

    // integration_id: repository-action-reference-contracts
    // evidence_role: supplemental
    test.each([
      '.github/workflows/ci-release-publication.yml',
      'workflows/release/release-publication-caller.yml',
      'actions/ci-release-publisher/action.yml',
    ])('fixed Action metadata rejects invalid paths in %s', (relative) => {
      // Arrange
      const snapshot = repositorySnapshot(root);
      const step = { uses: `a3-suite/a3-ci-github/actions/ci-release-publisher/not-an-action@${actionRef}` };
      const document = relative.startsWith('actions/') ? { runs: { using: 'composite', steps: [step] } } : { jobs: { publish: { steps: [step] } } };
      // Act
      const result = checkActionReferences(root, { ...snapshot, targets: [relative], read: () => yaml.stringify(document) });
      // Assert
      expect(result.diagnostics.join('\n')).toContain('invalid first-party Action path');
    });

    // integration_id: repository-action-reference-contracts
    // evidence_role: supplemental
    test('fixed Action metadata rejects input output and installer binding drift', () => {
      // Arrange
      const snapshot = repositorySnapshot(root);
      const relative = '.github/workflows/ci-release-publication.yml';
      const workflow = yaml.parse(snapshot.read(relative));
      const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
      const control = steps.find((step) => step.uses?.includes('/ci-release-publication-control@'));
      delete control.with.operation;
      control.id = 'contract-control';
      control.with['undeclared-input'] = 'value';
      const installer = steps.find((step) => step.env?.A3_INSTALLER_PROVIDER_REVISION);
      installer.env.A3_INSTALLER_PROVIDER_REVISION = 'f'.repeat(40);
      const job = Object.values(workflow.jobs).find((job) => job.steps?.includes(control));
      job.steps.push({ run: `echo \"${'${{'} steps.${control.id}.outputs.undeclared-output }}\"` });
      // Act
      const releaseTag = snapshot.registry.actionization.implementationSource.releaseTag;
      const candidate = releaseTag === `v${read('VERSION').trim()}` && !execFileSync('git', ['tag', '--list', releaseTag], { cwd: root, encoding: 'utf8', timeout: spawnTimeoutMs }).trim();
      const result = checkActionReferences(root, { ...snapshot, read: (target) => target === relative ? yaml.stringify(workflow) : snapshot.read(target) }, { candidate, preparation: !candidate });
      // Assert
      expect(result.interfaceDiagnostics.join('\n')).toContain('missing required Action input operation');
      expect(result.interfaceDiagnostics.join('\n')).toContain('undeclared Action input undeclared-input');
      expect(result.interfaceDiagnostics.join('\n')).toContain('undeclared Action output undeclared-output');
      expect(result.diagnostics.join('\n')).toContain('installer provider revision differs');
    });

    // integration_id: repository-quality-delivery-regression
    // evidence_role: supplemental
    test('repository quality workflow scopes branch events and cancels only stale PR runs', () => {
      const workflow = read('.github/workflows/quality-gate.yml');
      expect(workflow).toMatch(/^  push:\n(?:    #.*\n)?    branches: \[main, develop, 'hotfix\/\*\*'\]$/m);
      expect(workflow).toMatch(/^  pull_request:\n    branches: \[main, develop, 'release\/\*\*', 'hotfix\/\*\*'\]$/m);
      expect(workflow).toMatch(/^  group: quality-gate-\$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name == 'pull_request' && format\('pr-\{0\}', github\.event\.pull_request\.number\) \|\| format\('run-\{0\}', github\.run_id\) \}\}$/m);
      expect(workflow).toMatch(/^  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
    });

    // integration_id: repository-quality-delivery-regression
    // evidence_role: supplemental
    test('repository quality workflow keeps the required hosted check behind Linux and Windows evidence', () => {
      const workflow = read('.github/workflows/quality-gate.yml');
      const linux = jobBlock(workflow, 'contract-linux');
      const windows = jobBlock(workflow, 'rust-windows');
      const installerLinux = jobBlock(workflow, 'installer-linux');
      const installerWindows = jobBlock(workflow, 'installer-windows');
      const installerWindowsNative = jobBlock(workflow, 'installer-windows-native');
      const installerMacos = jobBlock(workflow, 'installer-macos');
      const installerHandoff = jobBlock(workflow, 'installer-handoff');
      const aggregate = jobBlock(workflow, 'contract');
      expect(linux).toMatch(/^    name: CI Action contract \/ Linux$/m);
      includesAll(windows, [
        /^    name: Rust release contract \/ Windows$/m,
        /^    runs-on: windows-2025$/m,
        /--testNamePattern="PowerShell\|Windows"/,
        /runtime\/rust-release\/tests\/rust-release-scripts\.process\.test\.mjs/,
        /runtime\/release-publication\/tests\/assembly\.process\.test\.mjs/,
      ]);
      includesAll(installerWindows, [
        /^    name: Installer contract \/ Windows$/m,
        /^    runs-on: windows-2025$/m,
        /actions\/setup-python@[0-9a-f]{40}/,
        /python-version: '3\.11'/,
      ]);
      // The native PowerShell checks do not feed the handoff, so they run in their own job and do not delay it.
      includesAll(installerWindowsNative, [
        /^    name: Installer native safety \/ Windows$/m,
        /^    runs-on: windows-2025$/m,
        /actions\/setup-python@[0-9a-f]{40}/,
        /python-version: '3\.11'/,
        /python -m unittest discover -s runtime\/installer\/tests -p test_build_installer\.py -v/,
        /python -m unittest discover -s runtime\/installer\/tests -p test_runtime_installer\.py -k test_windows -v/,
        /name: Test native Windows installer safety \/ Windows PowerShell 5\.1\n\s+shell: powershell\n\s+env:\n\s+CI_INSTALLER_POWERSHELL: powershell/,
        /name: Test native Windows installer safety \/ PowerShell 7\n\s+shell: pwsh\n\s+env:\n\s+CI_INSTALLER_POWERSHELL: pwsh/,
      ]);
      expect(installerWindowsNative).not.toMatch(/npm ci|actions\/setup-node|upload-artifact/);
      expect(installerWindows).not.toContain('Test native Windows installer safety');
      for (const native of [installerWindows, installerMacos]) {
        expect(native).toContain('npm test -- actions/ci-release-supplemental-asset/tests/standard-installer.test.ts');
        expect(native).toContain('npm ci --ignore-scripts --no-audit --no-fund');
        includesAll(stepContaining(native, '- name: Upload installer platform evidence'), [
          /name: installer-platform-\$\{\{ runner\.os \}\}/,
          /path: tests\/tmp\/installer-platform-acceptance/,
          /include-hidden-files: true/,
          /if-no-files-found: error/,
        ]);
      }
      includesAll(installerMacos, [
        /^    runs-on: macos-15$/m,
        /test "\$\(uname -m\)" = arm64/,
        /python3 -m unittest discover -s runtime\/installer\/tests -p 'test_\*\.py' -v/,
      ]);
      includesAll(installerLinux, [
        /node tests\/coverage-tools\/measure-installer-coverage\.mjs report "\$A3_CI_INSTALLER_COVERAGE_OUTPUT"/,
        /name: installer-python-source-coverage/,
        /if-no-files-found: error/,
      ]);
      expect(installerLinux.indexOf('name: Set up Python source coverage tool')).toBeLessThan(installerLinux.indexOf('name: Test installer regression with source coverage'));
      const sourceStep = stepContaining(linux, '- name: Verify all bundled Action sources');
      const installerStep = stepContaining(installerLinux, '- name: Test installer regression with source coverage');
      const reportStep = stepContaining(installerLinux, '- name: Report installer Python source coverage');
      for (const step of [installerStep, reportStep]) expect(step).toContain('A3_CI_INSTALLER_COVERAGE_OUTPUT: tests/tmp/coverage/installer/run-${{ github.run_id }}-${{ github.run_attempt }}');
      expect(sourceStep).toContain('node runtime/repository/verify-action-packages.mjs --scope=actions');
      expect(installerStep).toContain('npm test -- runtime/installer/tests/common-regression.test.mjs');
      expect(linux).not.toContain('measure-installer-coverage.mjs');
      expect(linux).not.toContain('common-regression.test.mjs');
      const reporter = stepContaining(installerLinux, '- name: Test contract-subject coverage reporter');
      expect(reporter).toContain('npm --prefix tests/coverage-tools ci --ignore-scripts --no-audit --no-fund');
      expect(reporter).toContain('npm test -- tests/contract-subject-execution.test.mjs runtime/repository/tests/contract-coverage-aggregation.test.mjs');
      expect(reporter).not.toMatch(/continue-on-error|if:/);
      expect(linux).not.toContain('Test contract-subject coverage reporter');
      expect(reportStep).not.toContain('test:coverage:installer');
      expect(new Set(summaryNeeds(aggregate))).toStrictEqual(new Set(['contract-linux', 'installer-linux', 'rust-windows', 'installer-windows', 'installer-windows-native', 'installer-macos', 'installer-handoff']));
      expect(aggregate).toContain('INSTALLER_LINUX_RESULT: ${{ needs.installer-linux.result }}');
      expect(aggregate).toContain('test "$INSTALLER_LINUX_RESULT" = success');
      const diagnostics = stepContaining(linux, '- name: Test failure diagnostics');
      for (const file of ['runtime/diagnostics/tests/failure.test.mjs', 'runtime/diagnostics/tests/failure.integration.test.mjs', 'tests/action-failure-diagnostics.test.mjs', 'tests/runtime-failure-diagnostics.test.mjs', 'tests/workflow-failure-diagnostics.test.mjs']) {
        expect(diagnostics).toContain(file);
      }
      expect(diagnostics).not.toMatch(/continue-on-error|if:/);
      const cores = stepContaining(linux, '- name: Test shared verification cores');
      for (const file of ['runtime/github-toolchain/tests/verify-github-toolchain.test.mjs', 'runtime/path/tests/same-file-core.test.mjs', 'runtime/platform/tests/platform-manifest-core.test.mjs', 'runtime/vitest/tests/vitest-report-core.test.mjs']) {
        expect(cores).toContain(file);
        expect(linux.split(file)).toHaveLength(2);
      }
      includesAll(installerHandoff, [
        /producer: contract-linux/,
        /name: installer-platform-\$\{\{ matrix\.platform \}\}/,
        /CI_INSTALLER_PLATFORM_INPUT: tests\/tmp\/installer-platform-acceptance/,
        /-t 'revalidates downloaded platform evidence'/,
        /needs: \[contract-linux, installer-windows, installer-macos\]/,
        /producer: installer-windows/,
        /producer: installer-macos/,
        /uses: \.\/actions\/ci-handoff-integrity/,
        /source-sha: \$\{\{ needs\[matrix\.producer\]\.outputs\.source-sha \}\}/,
      ]);
      includesAll(aggregate, [
        /^    name: CI Action contract \/ hosted$/m,
        /^    if: always\(\)$/m,
        /test "\$LINUX_RESULT" = success/,
        /test "\$WINDOWS_RESULT" = success/,
        /test "\$INSTALLER_WINDOWS_RESULT" = success/,
        /test "\$INSTALLER_WINDOWS_NATIVE_RESULT" = success/,
        /test "\$INSTALLER_MACOS_RESULT" = success/,
        /test "\$INSTALLER_HANDOFF_RESULT" = success/,
        /INSTALLER_MACOS_RESULT: \$\{\{ needs\.installer-macos\.result \}\}/,
        /INSTALLER_WINDOWS_RESULT: \$\{\{ needs\.installer-windows\.result \}\}/,
        /INSTALLER_WINDOWS_NATIVE_RESULT: \$\{\{ needs\.installer-windows-native\.result \}\}/,
      ]);
    });

    // integration_id: repository-quality-delivery-regression
    // evidence_role: supplemental
    test('repository CI runs every Vitest file the root configuration collects', () => {
      // Arrange
      const collected = globSync(vitestConfig.test.include, { cwd: root });
      const workflowTests = ['.github/workflows/quality-gate.yml', '.github/workflows/release.yml']
        .flatMap((file) => read(file).match(/[\w./-]+\.test\.(?:ts|mjs)/g) ?? []);
      const planTests = [...verificationPlan(collectActionPackages(root)), ...sharedRuntimeVerificationPlan(root)]
        .filter((step) => step.phase === 'test')
        .flatMap((step) => step.args.filter((arg) => /\.test\.(?:ts|mjs)$/.test(arg)).map((arg) => path.relative(root, arg)));
      // Act
      const selected = new Set([...workflowTests, ...planTests]);
      // Assert
      expect(collected.filter((file) => !selected.has(file))).toStrictEqual([]);
    });

    // evidence_role: supplemental
    test('repository CI discovers every tracked Python test file', () => {
      // Arrange
      const collected = execFileSync('git', ['ls-files', '-z', '--', '*test*.py'], { cwd: root, encoding: 'utf8' })
        .split('\0').filter((file) => /^test.*\.py$/.test(path.basename(file)));
      const discovers = ['.github/workflows/quality-gate.yml', '.github/workflows/release.yml']
        .flatMap((file) => [...read(file).matchAll(/unittest discover -s (\S+)(?: -p (\S+))?/g)])
        .map(([, start, pattern]) => ({ start, pattern: pattern?.replace(/^'|'$/g, '') ?? 'test*.py' }));
      // Act
      const undiscovered = collected.filter((file) => !discovers.some(({ start, pattern }) =>
        path.dirname(file) === start && path.matchesGlob(path.basename(file), pattern)));
      // Assert
      expect(undiscovered).toStrictEqual([]);
    });

    // integration_id: repository-quality-delivery-regression
    // evidence_role: supplemental
    test('provider callees connect every job runner only through approved inputs', () => {
      // Arrange
      const assertProviderRunners = (name, document) => {
        for (const [jobId, job] of Object.entries(document.jobs)) {
          const matrixJob = (name === 'ci-quality-platforms' && jobId === 'platform')
            || (name === 'ci-release-publication' && jobId === 'build');
          const expected = matrixJob ? '${{ matrix.runner }}' : '${{ inputs.runner }}';
          expect(job['runs-on']).toBe(expected);
          if (expected === '${{ inputs.runner }}') {
            expect(document.on.workflow_call.inputs.runner.type).toBe('string');
            expect(document.on.workflow_call.inputs.runner.required).toBe(true);
          }
        }
      };
      for (const name of ['ci-quality', 'ci-quality-platforms', 'ci-package-preparation', 'ci-release-publication', 'ci-asset-release-publication', 'ci-package-publication']) {
        const document = yaml.parse(read(`.github/workflows/${name}.yml`));
        // Act / Assert
        assertProviderRunners(name, document);
        for (const selector of ['${{ github.event.pull_request.head.ref }}', '${{ inputs.other }}']) {
          const copy = structuredClone(document);
          Object.values(copy.jobs)[0]['runs-on'] = selector;
          expect(() => assertProviderRunners(name, copy)).toThrow();
        }
        const addedJob = structuredClone(document);
        addedJob.jobs.injected = { 'runs-on': '${{ github.head_ref }}', steps: [] };
        expect(() => assertProviderRunners(name, addedJob)).toThrow();
      }
    });

    // integration_id: repository-quality-delivery-regression
    // evidence_role: supplemental
    test('provider reference gate rejects first-party binding drift', () => {
      // Arrange
      const binding = { repository: 'a3-suite/a3-ci-github', exactRef: actionRef };
      const workflow = yaml.stringify({ jobs: { verify: { steps: [{ uses: `a3-suite/a3-ci-github/actions/ci-quality-adapter@${'f'.repeat(40)}` }] } } });
      // Act
      const diagnostics = checkProviderReferences(workflow, '.github/workflows/ci-quality.yml', new Map(), binding);
      // Assert
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toContain('first-party');
    });

    // integration_id: repository-quality-delivery-regression
    // evidence_role: supplemental
    test('repository gate Action steps match their action.yml inputs', () => {
      const job = jobBlock(read('.github/workflows/quality-gate.yml'), 'contract-linux');
      const actionInputs = (name) => {
        const inputsSection = read(`actions/${name}/action.yml`).split(/^inputs:\s*$/m)[1];
        if (!inputsSection) return [];
        return inputsSection.split(/^\S/m)[0]
          .split(/^  (?=[a-zA-Z0-9_-]+:)/m)
          .filter((entry) => /^([a-zA-Z0-9_-]+):/.test(entry))
          .map((entry) => ({
            name: entry.match(/^([a-zA-Z0-9_-]+):/)[1],
            required: /^    required:\s*true\s*$/m.test(entry),
          }));
      };
      let checked = 0;
      let direct = 0;
      for (const step of job.split('\n      - ').slice(1)) {
        const useMatch = step.match(/^        uses: \.\/actions\/([a-zA-Z0-9_-]+)$/m);
        const runMatch = step.match(/\bnode actions\/([a-zA-Z0-9_-]+)\/dist\/index\.js\b/);
        const action = useMatch?.[1] ?? runMatch?.[1];
        if (!action) continue;
        const stepName = step.match(/^        name: (.+)$/m)?.[1] ?? action;
        const declared = actionInputs(action);
        const provided = useMatch
          ? [...(step.split(/^        with:\s*$/m)[1] ?? '').split(/^        \S/m)[0]
              .matchAll(/^          ([a-zA-Z0-9_-]+):/gm)].map((match) => match[1])
          : [...(step.split(/^        env:\s*$/m)[1] ?? '').split(/^        \S/m)[0]
              .matchAll(/^          INPUT_([A-Z0-9_-]+):/gm)].map((match) => match[1].toLowerCase());
        const declaredNames = declared.map((input) => input.name);
        for (const input of provided) {
          expect(declaredNames.includes(input), `${stepName} passes undeclared input ${input} to ${action}`).toBeTruthy();
        }
        for (const input of declared) {
          if (input.required) {
            expect(provided.includes(input.name), `${stepName} omits required input ${input.name} of ${action}`).toBeTruthy();
          }
        }
        if (runMatch) direct += 1;
        checked += 1;
      }
      expect(checked > 0, 'expected the repository gate to use local Action steps').toBeTruthy();
      expect(direct > 0, 'expected the repository gate to validate direct Action invocations').toBeTruthy();
    });

    // integration_id: repository-quality-delivery-regression
    // evidence_role: supplemental
    test('canonical workflow summaries cover exactly their needs jobs', () => {
      const workflows = [
        ['workflows/release/release-request-tag.yml', 'summary'],
        ['workflows/quality/quality-gate.yml', 'summary'],
        ['workflows/quality/quality-gate-platforms.yml', 'platform-summary'],
        ['workflows/quality/quality-gate-profiles.yml', 'profiles-summary'],
        ['.github/workflows/ci-quality.yml', 'summary'],
        ['workflows/release/release-publication-caller.yml', 'summary'],
        ['.github/workflows/ci-release-publication.yml', 'summary'],
        ['workflows/package/package-publication-caller.yml', 'summary'],
        ['.github/workflows/ci-package-preparation.yml', 'summary'],
        ['.github/workflows/ci-package-publication.yml', 'summary'],
      ];
      for (const [relative, summaryId] of workflows) {
        const summary = jobBlock(read(relative), summaryId);
        const needs = summaryNeeds(summary);
        const rows = [...summary.matchAll(/"rawResult":"\$\{\{ needs\.([a-zA-Z0-9_-]+)\.result \}\}"/g)]
          .map(([, job]) => job);
        expect([...rows].sort(), `${relative} summary rows must match needs`).toStrictEqual([...needs].sort());
        expect(new Set(rows).size, `${relative} summary rows must be unique`).toBe(rows.length);
      }
    });
  });
});


describe("workflow-contracts", () => {
  describe("failure-diagnostics-contract", () => {
    // integration_id: failure-diagnostics-contract
    // evidence_role: supplemental
    // test_level: integration
    test('every packaged contract defines subject-specific diagnostics under the shared minimum', () => {
      // Arrange
      const base = 'sdd/dsl/specs/contract-core';
      const packageData = yaml.parse(read(`${base}/contract-package.sdd.yml`));
      const diagnosticPartition = 'runtime-context.failure-diagnostic-required';
      const shared = yaml.parse(read(`${base}/subjects/ci-failure-diagnostics/subject.sdd.yml`)).contracts[0];
      // Act
      const subjects = packageData.subject_scopes.map((scopePath) => ({
        ...yaml.parse(read(`${base}/${scopePath}subject.sdd.yml`)),
        testMaps: yaml.parse(read(`${base}/${scopePath}test-maps.sdd.yml`)).test_maps,
      }));
      // Assert
      const commonGuarantees = shared.guarantees.filter((entry) => entry.boundary === 'boundary.diagnostic-result');
      const commonSelectors = commonGuarantees.map(({ statement }) => /^`([^`]+)`/.exec(statement)?.[1]);
      const minimumFields = [
        'failure-subject', 'failure-operation', 'failure-stage', 'failure-reason', 'failure-cause',
        'execution-context-run-binding', 'execution-context-job-binding', 'execution-context-source-binding',
        'comparison-expected', 'comparison-observed', 'evidence-location-log', 'execution-outcome', 'last-confirmed-stage', 'next-check-rule',
      ];
      expect(commonSelectors).toEqual(expect.arrayContaining(minimumFields));
      const policyClaims = commonGuarantees.filter(({ id }) => id.startsWith('diagnostic-'));
      expect(policyClaims.length).toBeGreaterThan(0);
      for (const guarantee of policyClaims) {
        expect(guarantee.statement).toMatch(/^`[^`]+` is one of `"absent"`\./);
      }
      for (const subject of subjects) {
        if (subject.subject.id === 'subject.ci.failure-diagnostics') {
          expect(shared.guarantees.filter((entry) => entry.applies_to === undefined || entry.applies_to.includes(diagnosticPartition))).toHaveLength(minimumFields.length + policyClaims.length);
          continue;
        }
        for (const contract of subject.contracts) {
          const guarantee = contract.guarantees.find((entry) => entry.id.startsWith('diagnostic-failure-stage-'));
          expect(guarantee, contract.id).toBeDefined();
          expect(guarantee.boundary, contract.id).toBe('boundary.diagnostic-result');
          expect(guarantee.statement, contract.id).toMatch(/`(?:classification\.stage|failure-stage)`/);
          expect(guarantee.statement, contract.id).toContain(shared.id);
          const mapping = subject.testMaps.find((entry) => entry.contract_id === contract.id);
          expect(guarantee.applies_to?.length, contract.id).toBeGreaterThan(0);
          for (const partition of guarantee.applies_to) {
            expect(contract.conditions.map(({ id }) => id), contract.id).toContain(partition);
            const diagnosticGuarantees = [...(mapping?.tests ?? []), ...(mapping?.pending ?? [])]
              .filter((entry) => entry.partition === partition)
              .flatMap((entry) => entry.guarantees ?? [guarantee.id]);
            expect(diagnosticGuarantees, `${contract.id} / ${partition}`).toContain(guarantee.id);
          }
        }
      }
    });

    const failureSummaryWorkflows = [
      ['workflows/release/release-request-tag.yml', 'summary'],
      ['workflows/quality/quality-gate.yml', 'summary'],
      ['.github/workflows/ci-quality.yml', 'summary'],
      ['workflows/quality/quality-gate-platforms.yml', 'platform-summary'],
      ['workflows/quality/quality-gate-profiles.yml', 'profiles-summary'],
      ['.github/workflows/ci-quality-platforms.yml', 'platform-summary'],
      ['workflows/release/release-publication-caller.yml', 'summary'],
      ['.github/workflows/ci-release-publication.yml', 'summary'],
      ['.github/workflows/ci-asset-release-publication.yml', 'summary'],
      ['workflows/release/asset-release-publication-caller.yml', 'summary'],
      ['workflows/package/package-publication-caller.yml', 'summary'],
      ['.github/workflows/ci-package-preparation.yml', 'summary'],
      ['.github/workflows/ci-package-publication.yml', 'summary'],
    ];

    // contract_id: contract.ci-failure-diagnostics.workflow-evidence
    // integration_id: failure-diagnostics-contract
    test('managed workflows expose correlated secret-safe failure evidence without hiding source results', () => {
      for (const [relative, summaryId] of failureSummaryWorkflows) {
        const source = read(relative);
        const summary = jobBlock(source, summaryId);
        const { jobs } = yaml.parse(source);
        const sourceJobs = summaryNeeds(summary);
        expect(sourceJobs.length, relative).toBeGreaterThan(0);
        for (const sourceJob of sourceJobs) {
          expect(jobs[sourceJob], `${relative}: ${sourceJob}`).toBeDefined();
          expect(jobs[sourceJob]['continue-on-error'] ?? false, `${relative}: ${sourceJob}`).toBe(false);
        }
        includesAll(summary, [
          /^    if: always\(\)$/m,
          /ci-quality-summary@/,
          /"reason"/,
        ]);
        expect(summary).not.toMatch(/secrets(?:\.|\s*\[)/);
        const summaryIndex = jobs[summaryId].steps.findIndex(step => step.uses?.includes('/ci-quality-summary@'));
        const summaryStep = jobs[summaryId].steps[summaryIndex];
        // A step after others needs always() to survive their failure.
        expect(summaryStep.if, relative).toBe(summaryIndex === 0 ? undefined : 'always()');
        expect(summaryStep['continue-on-error'] ?? false, relative).toBe(false);

        if (summaryId === 'platform-summary' && relative === '.github/workflows/ci-quality-platforms.yml') {
          expect(jobs[summaryId].env).toMatchObject({
            RESOLVE_RESULT: '${{ needs.resolve-platforms.result }}',
            PLATFORM_RESULT: '${{ needs.platform.result }}',
          });
          continue;
        }

        for (const sourceJob of sourceJobs) {
          const record = unitRecord(summary, sourceJob);
          const escapedJob = sourceJob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          // The row passes the raw GitHub job result; failed and missing states are normalized by the ci-quality-summary contract.
          expect(record).toMatch(new RegExp(`"rawResult":"\\$\\{\\{ needs\\.${escapedJob}\\.result \\}\\}"`));
          expect(record).toMatch(new RegExp(`"reason":"[^"]*needs\\.${escapedJob}\\.result`));
        }
      }
      for (const relative of ['workflows/package/package-publication-request.yml', 'workflows/release/release-publication-request.yml']) {
        const { jobs } = yaml.parse(read(relative));
        const steps = jobs.request.steps;
        const summary = steps.at(-1);
        expect(summary.uses, relative).toMatch(/\/ci-quality-summary@/);
        expect(summary.if, relative).toBe('always()');
        expect(summary['continue-on-error'] ?? false, relative).toBe(false);
        expect(JSON.stringify(summary), relative).not.toMatch(/secrets(?:\.|\s*\[)/);
        const { jobs: rows } = JSON.parse(summary.with['summary-json']);
        expect(rows, relative).toEqual([expect.objectContaining({
          unit: 'request', rawResult: '${{ job.status }}', reason: expect.stringContaining('${{ job.status }}'),
        })]);
      }
    });

    // evidence_role: supplemental
    // The applicability and evidence fields of summary rows and the platform summary's result mapping are workflow wiring; no contract guarantee observes them.
    // integration_id: failure-diagnostics-contract
    test('managed workflow summaries pass caller-owned applicability and leave row evidence to the summary Action', () => {
      for (const [relative, summaryId] of failureSummaryWorkflows) {
        const summary = jobBlock(read(relative), summaryId);
        if (summaryId === 'platform-summary' && relative === '.github/workflows/ci-quality-platforms.yml') {
          includesAll(summary, [
            /^      WORKFLOW_RUN_URL: \$\{\{ github\.server_url \}\}\/\$\{\{ github\.repository \}\}\/actions\/runs\/\$\{\{ github\.run_id \}\}$/m,
            /^      RESOLVE_RESULT: \$\{\{ needs\.resolve-platforms\.result \}\}$/m,
            /^      PLATFORM_RESULT: \$\{\{ needs\.platform\.result \}\}$/m,
            /elif \[\[ "\$\{RESOLVE_RESULT:-\}" == "success" && "\$\{PLATFORM_RESULT:-\}" == "success" \]\]; then\n\s+result="success"/,
            /elif \[\[ "\$\{PLATFORM_RESULT:-\}" == "failure" \|\| "\$\{RESOLVE_RESULT:-\}" == "failure" \]\]; then\n\s+result="failed"/,
            /elif \[\[ "\$\{PLATFORM_RESULT:-\}" == "cancelled" \|\| "\$\{PLATFORM_RESULT:-\}" == "skipped" \]\]; then\n\s+result="未実施"/,
            /else\n\s+result="判定不能"/,
            /"evidence": os\.environ\["EVIDENCE"\]/,
            /"reason": os\.environ\["REASON"\]/,
          ]);
          continue;
        }

        for (const sourceJob of summaryNeeds(summary)) {
          const record = unitRecord(summary, sourceJob);
          expect(record).toMatch(/"applicable":/);
          // ci-quality-summary fills the run URL when a row omits evidence.
          expect(record).not.toMatch(/"evidence"/);
        }
      }
    });
  });
});


describe("workflow-contracts", () => {
  describe("quality-workflow-contract", () => {
    const toolchainCallerJobs = [['.github/workflows/ci-quality.yml', 'trusted'], ['.github/workflows/ci-quality.yml', 'untrusted-pr'], ['.github/workflows/ci-quality-platforms.yml', 'platform'], ['.github/workflows/ci-release-publication.yml', 'quality']];

    // contract_id: contract.ci-quality-workflow.execution
    // integration_id: quality-workflow-contract
    test('quality toolchain callers bind five inputs and preserve execution gates', () => {
      const bindings = {
        'language-profile': 'CI_LANGUAGE_PROFILE',
        'toolchain-version': 'CI_TOOLCHAIN_VERSION',
        'uv-version': 'CI_UV_VERSION',
        'cargo-audit-version': 'CI_CARGO_AUDIT_VERSION',
        'cargo-deny-version': 'CI_CARGO_DENY_VERSION',
      };
      for (const [file, jobId] of toolchainCallerJobs) {
        const workflow = yaml.parse(read(file));
        const job = workflow.jobs[jobId];
        const calls = job.steps.filter((step) => step.uses?.includes('/actions/ci-quality-toolchain@'));
        expect(calls, file).toHaveLength(1);
        const [call] = calls;
        expect(call.uses).toBe(`a3-suite/a3-ci-github/actions/ci-quality-toolchain@${actionRef}`);
        const environment = { ...workflow.env, ...job.env, ...call.env };
        for (const [input, variable] of Object.entries(bindings)) {
          expect(call.with[input], `${file} ${input}`).toBe(`\${{ env.${variable} }}`);
          const source = jobId === 'platform' && input === 'toolchain-version'
            ? '${{ needs.resolve-platforms.outputs.toolchain-version }}'
            : `\${{ inputs.${input} }}`;
          expect(environment[variable], `${file} ${jobId} ${variable}`).toBe(source);
        }
        expect(call['continue-on-error']).toBeUndefined();
      }
    });

    // evidence_role: supplemental
    // The complete input set of the toolchain step and the absence of the adapter result report are workflow details that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('quality toolchain callers pass exactly the declared inputs and omit the adapter result report', () => {
      for (const [file, jobId] of toolchainCallerJobs) {
        const job = yaml.parse(read(file)).jobs[jobId];
        const call = job.steps.filter((step) => step.uses?.includes('/actions/ci-quality-toolchain@'));
        expect(call[0].with).toStrictEqual({ 'language-profile': '${{ env.CI_LANGUAGE_PROFILE }}', 'toolchain-version': '${{ env.CI_TOOLCHAIN_VERSION }}', 'uv-version': '${{ env.CI_UV_VERSION }}', 'cargo-audit-version': '${{ env.CI_CARGO_AUDIT_VERSION }}', 'cargo-deny-version': '${{ env.CI_CARGO_DENY_VERSION }}',
          ...(call[0].with['version-policy'] !== undefined ? { 'version-policy': file.includes('ci-quality.yml') ? 'compatible' : 'exact' } : {}),
          ...(jobId === 'platform' ? { 'auxiliary-tools': "${{ steps.execution-scope.outputs.scope == 'native' && 'skip' || 'install' }}" } : {}) });
        expect(job.steps.every((step) => step.name !== 'Report project quality adapter result' && !step.env?.CI_QUALITY_RESULT_PATH)).toBeTruthy();
      }
    });

    // evidence_role: supplemental
    // The version policy default, the run condition of the toolchain step, the adapter step and the absence of manual setup steps are workflow details that no mapped contract guarantee observes.
    // integration_id: quality-workflow-contract
    test('quality toolchain callers keep the version policy default, run condition and adapter step', () => {
      const contract = yaml.parse(read('actions/ci-quality-toolchain/action.yml'));
      for (const [file, jobId] of toolchainCallerJobs) {
        const job = yaml.parse(read(file)).jobs[jobId];
        const call = job.steps.filter((step) => step.uses?.includes('/actions/ci-quality-toolchain@'));
        expect(contract.inputs['version-policy'].default).toBe('exact');
        expect(call[0].if).toBe(file.includes('ci-quality.yml') ? "steps.change-scope.outputs['run-ci'] != 'false'" : undefined);
        expect(job.steps.some((step) => step.uses?.includes('/actions/ci-quality-adapter@'))).toBeTruthy();
        expect(!job.steps.some((step) => step.run?.includes('rustup toolchain install') || step.uses?.startsWith('actions/setup-node@') || step.uses?.startsWith('actions/setup-python@') || step.uses?.startsWith('astral-sh/setup-uv@'))).toBeTruthy();
      }
    });

    // integration_id: quality-workflow-contract
    // evidence_role: supplemental
    test('quality ranges resolve once and exact versions propagate to adapters and platform jobs', () => {
      const main = yaml.parse(read('.github/workflows/ci-quality.yml'));
      for (const id of ['trusted', 'untrusted-pr']) {
        const steps = main.jobs[id].steps;
        expect(steps.find(step => step.id === 'quality-toolchain').with['version-policy']).toBe('compatible');
        expect(steps.find(step => step.id === 'quality-adapter').with['toolchain-version']).toBe('${{ steps.quality-toolchain.outputs.resolved-toolchain-version }}');
      }
      const jobs = yaml.parse(read('.github/workflows/ci-quality-platforms.yml')).jobs;
      const resolver = jobs['resolve-platforms'];
      expect(resolver.steps.filter(step => step.id === 'toolchain-resolution')).toHaveLength(1);
      expect(resolver.steps.find(step => step.id === 'toolchain-resolution').if).toContain("steps.configuration.outputs['resolve-toolchain'] == 'true'");
      expect(resolver.steps.find(step => step.id === 'toolchain-resolution').with['auxiliary-tools']).toBe('skip');
      const platformSteps = jobs.platform.steps;
      expect(platformSteps.findIndex(step => step.id === 'execution-scope')).toBeLessThan(platformSteps.findIndex(step => step.uses?.includes('/ci-quality-toolchain@')));
      expect(resolver.outputs['toolchain-version']).toBe("${{ steps.configuration.outputs['resolve-toolchain'] == 'true' && steps.toolchain-resolution.outputs.resolved-toolchain-version || steps.configuration.outputs['toolchain-version'] }}");
      expect(jobs.platform.env.CI_TOOLCHAIN_VERSION).toBe('${{ needs.resolve-platforms.outputs.toolchain-version }}');
      expect(jobs.platform.steps.find(step => step.uses?.includes('/ci-quality-toolchain@')).with['version-policy']).toBeUndefined();
      const release = yaml.parse(read('.github/workflows/ci-release-publication.yml')).jobs;
      expect(release.quality.steps.find(step => step.uses?.includes('/ci-quality-toolchain@')).with['version-policy']).toBeUndefined();
      expect(release.authority.steps.find(step => step.id === 'platform-matrix').with['runner-policy']).toBe('trusted');
    });
  });
});
