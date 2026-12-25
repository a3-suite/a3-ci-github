import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { parse } from 'yaml';
import { createInspectionContext, createReport } from '../validation-report.ts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { loadRegistry } from '../preset-registry.ts';
import { prepareBootstrapRuntime } from './support/release-request-fixture.mjs';
import { providerWithActionStatus, validateCiPresetCli } from './support/preset-cli.mjs';
import { describe, expect, test } from 'vitest';
import { supplementalOwnerAdapterEntrypoint, validatePublicationConcurrency, validateReleasePublicationFlow } from '../publication-validation.ts';
import { resolvePublicationWorkflow } from '../ci-preset-assets.ts';
import { inspectWorkflowAsset, remapPublicationDiagnostics } from '../workflow-validation.ts';

const consumerReleasePreflight = (t) => {
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  fs.mkdirSync(path.join(repository, 'tmp'), { recursive: true });
  const root = fs.mkdtempSync(path.join(repository, 'tmp', 'consumer-release-'));
  t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  prepareBootstrapRuntime({ repositoryRoot: repository, runtimeRoot: path.join(repository, 'runtime/preset'), consumerRoot: root });
  const preset = loadRegistry(createReport()).presets.find(item => item.id === 'release-publication');
  const callerAsset = preset.workflowAssets.find(item => item.id === 'release-publication-caller');
  const requestAsset = preset.workflowAssets.find(item => item.id === 'release-publication-request');
  fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
  return (mutate = () => {}) => {
    const caller = parse(fs.readFileSync(path.join(repository, callerAsset.source), 'utf8'));
    Object.assign(caller.jobs.publish.with, {
      runner: 'ubuntu-24.04', 'language-profile': 'rust', 'release-implementation': 'rust-cli-release',
      'standard-bundle-id': 'rust-cargo-quality', 'adapter-descriptor': '', 'platform-manifest': '.ci/platform-manifest.yml',
      supplemental_release_asset_enabled: false, supplemental_release_asset_owner_contract: '__unset__',
      supplemental_release_asset_implementation: 'owner-adapter', supplemental_release_asset_config_path: '__unset__', release_skills_config_path: '__unset__',
    });
    const request = parse(fs.readFileSync(path.join(repository, requestAsset.source), 'utf8'));
    mutate({ root, caller, request });
    fs.writeFileSync(path.join(root, callerAsset.destination), stringify(caller));
    fs.writeFileSync(path.join(root, requestAsset.destination), stringify(request));
    const result = spawnSync(process.execPath, [
      path.join(repository, 'runtime/preset/run-validate-ci-preset.mjs'),
      '--audit-mode', 'read-only', '--repo-root', root, '--preset', 'release-publication',
    ], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(1);
    return JSON.parse(result.stdout);
  };
};

describe("contract.ci-preset-assurance.verification", () => {
  describe("consumer-release-publication-drift", () => {
    // contract_id: contract.ci-preset-assurance.verification
    // flow_id: consumer-release-publication-drift
    test('public preflight fails when the consumer request omits the owner version or target input', (t) => {
      const finding = 'standard Release request must bind explicit owner version and target';
      // Arrange
      const preflight = consumerReleasePreflight(t);
      const baseline = preflight();
      for (const field of ['release_version', 'target_identity']) {
        // Act
        const report = preflight(({ request }) => { delete request.on.workflow_dispatch.inputs[field]; });
        // Assert
        expect(report.status).toBe('failed');
        expect(report.mismatches.some(item => item.message === finding && item.path.endsWith(`inputs.${field}`)), field).toBe(true);
      }
      expect(baseline.mismatches.some(item => item.message === finding)).toBe(false);
    });

    // contract_id: contract.ci-preset-assurance.verification
    // flow_id: consumer-release-publication-drift
    test('public preflight reports an owner-adapter supplemental selection that names an installer declaration', (t) => {
      const finding = 'supplemental implementation, enabled selection, owner contract and declaration path must agree';
      // Arrange
      const preflight = consumerReleasePreflight(t);
      const baseline = preflight();
      // Act
      const report = preflight(({ caller }) => { caller.jobs.publish.with.supplemental_release_asset_config_path = '.ci/installer/assembly.json'; });
      // Assert
      expect(report.status).toBe('failed');
      expect(report.mismatches.some(item => item.message === finding)).toBe(true);
      expect(baseline.mismatches.some(item => item.message === finding)).toBe(false);
    });
  });
});

describe("contract.ci-preset-assurance.verification", () => {
  describe("publication-concurrency-drift", () => {
    // evidence_role: supplemental
    // The compared concurrency values are an implementation of the drift detection; the contract guarantees only the failed status.
    // integration_id: publication-concurrency-drift
    test.each(['release', 'asset-release', 'package'])('%s publication concurrency drift is reported by the preflight check', (kind) => {
      // Arrange
      const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
      const publication = parse(fs.readFileSync(path.join(repository, `.github/workflows/ci-${kind}-publication.yml`), 'utf8'));
      const virtualPath = `.github/workflows/${kind}-publication.yml`;
      const findings = (concurrency) => {
        const report = createReport();
        validatePublicationConcurrency(new Map([[virtualPath, { ...publication, concurrency }]]), report);
        return report.mismatches.map(item => item.path);
      };
      const declared = publication.concurrency;
      // Assert
      expect(findings(declared)).toStrictEqual([]);
      for (const [key, value] of [
        ['queue', 'single'],
        ['cancel-in-progress', true],
        ['group', `${declared.group}-\${{ github.run_number }}`],
        ['group', '${{ github.workflow }}'],
        ['group', undefined],
      ]) expect(findings({ ...declared, [key]: value }), `${key}: ${value}`).toStrictEqual([`${virtualPath}:concurrency.${key}`]);
    });

    // evidence_role: supplemental
    // The provider owns the compared workflow, so the drift needs a provider copy; the contract guarantees only the failed status.
    // integration_id: publication-concurrency-drift
    const calleePreflight = (t) => {
      const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
      fs.mkdirSync(path.join(repository, 'tmp'), { recursive: true });
      const root = fs.mkdtempSync(path.join(repository, 'tmp', 'publication-concurrency-'));
      t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
      const runtimeRoot = providerWithActionStatus(root, {});
      const callee = path.join(root, 'provider/.github/workflows/ci-release-publication.yml');
      const consumer = path.join(root, 'consumer');
      fs.mkdirSync(path.join(consumer, '.github/workflows'), { recursive: true });
      for (const asset of loadRegistry(createReport()).presets.find(item => item.id === 'release-publication').workflowAssets) {
        fs.copyFileSync(path.join(repository, asset.source), path.join(consumer, asset.destination));
      }
      return (mutate = () => {}) => {
        const provider = parse(fs.readFileSync(callee, 'utf8'));
        mutate(provider);
        fs.writeFileSync(callee, stringify(provider));
        return validateCiPresetCli({ repoRoot: consumer, presets: ['release-publication'], runtimeRoot });
      };
    };

    test('public preflight applies the publication concurrency check to the selected callee', (t) => {
      // Arrange
      const finding = 'publication concurrency group must bind the logical target without run identity';
      const preflight = calleePreflight(t);
      // Act
      const baseline = preflight();
      const report = preflight((provider) => { provider.concurrency.group = '${{ github.run_id }}'; });
      // Assert
      expect(baseline.mismatches.some(item => item.message === finding)).toBe(false);
      expect(report.status).toBe('failed');
      expect(report.mismatches.some(item => item.message === finding)).toBe(true);
    });

    test('public preflight locates common callee findings at the caller publish call', (t) => {
      // Arrange
      const preflight = calleePreflight(t);
      const settingLocation = '.github/workflows/release-publication-caller.yml';
      const placeholder = 'workflow contains unresolved placeholders';
      // Act
      const report = preflight((provider) => {
        provider.jobs.quality.steps.push({ name: '<placeholder>', uses: 'actions/checkout@v4' });
        const adapter = provider.jobs.quality.steps.find(step => step.uses?.includes('/actions/ci-quality-adapter@'));
        adapter.uses = adapter.uses.replace(/@.*/, '@main');
      });
      // Assert
      expect(report.mismatches.filter(item => item.path.endsWith('uses.actions/checkout'))).toStrictEqual([
        { path: `${settingLocation}:jobs.publish.uses:provider.uses.actions/checkout`, message: 'external Action must use a full commit SHA', settingLocation },
      ]);
      expect(report.mismatches.filter(item => item.path.endsWith('/actions/ci-quality-adapter')).map(({ path: location, message }) => ({ location, message })).sort((left, right) => left.message.localeCompare(right.message))).toStrictEqual(
        ['a3 Action ref does not match the registry', 'external Action must use a full commit SHA'].map(message => (
          { location: `${settingLocation}:jobs.publish.uses:provider.uses.a3-suite/a3-ci-github/actions/ci-quality-adapter`, message })));
      expect(report.missingSettings).toContainEqual({ path: `${settingLocation}:jobs.publish.uses:provider`, message: placeholder, settingLocation });
    });
  });
});

describe("contract.ci-preset-assurance.verification", () => {
  describe("asset-release-publication-preset", () => {
    // contract_id: contract.ci-preset-assurance.verification
    // flow_id: asset-release-publication-preset
    test.each([
      ['release-publication', 'CI_LANGUAGE_PROFILE', 'language-profile'],
      ['asset-release-publication', 'CI_LANGUAGE_PROFILE', 'language-profile'],
      ['package-publication', 'CI_GH_VERSION', 'gh-version'],
    ])('%s locates callee findings at the caller input or publish call', (presetId, envKey, input) => {
      // Arrange
      const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
      const registry = loadRegistry(createReport());
      const preset = registry.presets.find(item => item.id === presetId);
      const asset = preset.workflowAssets.find(item => item.id === `${presetId}-caller`);
      fs.mkdirSync(path.join(repository, 'tmp'), { recursive: true });
      const root = fs.mkdtempSync(path.join(repository, 'tmp', 'callee-location-'));
      try {
        fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
        fs.copyFileSync(path.join(repository, asset.source), path.join(root, asset.destination));
        const context = createInspectionContext(root, registry, createReport());
        inspectWorkflowAsset(context, preset, asset, new Set());
        const callee = `.github/workflows/${presetId}.yml`;
        context.report = createReport();
        context.report.missingSettings.push({ path: `${callee}:env.${envKey}`, settingLocation: callee, message: 'input' });
        context.report.mismatches.push({ path: `${callee}:jobs.quality.needs`, settingLocation: callee, message: 'callee job' });
        // Act
        remapPublicationDiagnostics(context);
        // Assert
        expect(context.report.missingSettings).toStrictEqual([{ path: `${asset.destination}:jobs.publish.with.${input}`, settingLocation: asset.destination, message: 'input' }]);
        expect(context.report.mismatches).toStrictEqual([{ path: `${asset.destination}:jobs.publish.uses:provider.jobs.quality.needs`, settingLocation: asset.destination, message: 'callee job' }]);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    test.for(['asset-release-publication', 'release-publication'])('a project workflow at the %s callee path is inspected as itself', (id, t) => {
      // Arrange
      const preflight = consumerReleasePreflight(t);
      const local = `.github/workflows/${id}.yml`;
      const script = '.ci/scripts/ci-release-supplemental-asset.sh';
      // Act
      const report = preflight(({ root, caller }) => {
        fs.mkdirSync(path.join(root, '.ci/scripts'), { recursive: true });
        fs.writeFileSync(path.join(root, script), '#!/bin/sh\n');
        fs.writeFileSync(path.join(root, local), stringify({ on: { workflow_call: {} }, permissions: {}, jobs: { local: { 'runs-on': 'ubuntu-24.04', steps: [{ uses: 'actions/checkout@v4' }, { run: `sh ${script}` }] } } }));
        caller.jobs.local = { uses: `./${local}` };
      });
      // Assert
      const findings = [...report.mismatches, ...report.missingSettings];
      expect(findings.filter(item => item.path.startsWith(local))).toStrictEqual([
        { path: `${local}:uses.actions/checkout`, message: 'external Action must use a full commit SHA', settingLocation: local },
      ]);
      expect(findings.filter(item => item.path.includes('uses:provider.jobs.local') || item.path.includes(':jobs.local.'))).toStrictEqual([]);
      expect(report.semanticCandidates.filter(item => item.path === script)).toStrictEqual([]);
    });

    test('a project workflow that is not a regular file is reported instead of failing the preflight', (t) => {
      // Arrange
      const local = '.github/workflows/release-publication.yml';
      // Act
      const report = consumerReleasePreflight(t)(({ root, caller }) => {
        fs.mkdirSync(path.join(root, local));
        caller.jobs.local = { uses: `./${local}` };
      });
      // Assert
      expect(report.mismatches.filter(item => item.path === local)).toStrictEqual([
        { path: local, message: 'local reusable workflow must be a regular file inside the project root', settingLocation: local },
      ]);
    });

    test('a missing project workflow at the selected callee path keeps its own location', (t) => {
      // Arrange
      const local = '.github/workflows/release-publication.yml';
      // Act
      const report = consumerReleasePreflight(t)(({ caller }) => { caller.jobs.local = { uses: `./${local}` }; });
      // Assert
      expect(report.missingSettings.filter(item => item.message === 'local reusable workflow is missing')).toStrictEqual([
        { path: local, message: 'local reusable workflow is missing', settingLocation: '.github/workflows/release-publication-caller.yml' },
      ]);
    });

    test('a callee source that is not a regular file is reported instead of failing the preflight', () => {
      // Arrange
      const registry = loadRegistry(createReport());
      const binding = { ...registry.releasePublicationReusableWorkflow, source: 'workflows' };
      const caller = { jobs: { publish: { uses: `${registry.actionRepository}/workflows@${'a'.repeat(40)}` } } };
      const report = createReport();
      // Act
      const execution = resolvePublicationWorkflow(caller, { ...registry, releasePublicationReusableWorkflow: binding }, report);
      // Assert
      expect(execution).toBe(caller);
      expect(report.mismatches).toStrictEqual([{ path: 'workflows', message: 'fixed publication reusable workflow source is missing or outside the provider root' }]);
    });

    test('asset release preset owns its caller, validates the asset callee and excludes the release preset', (t) => {
      // Arrange
      const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
      fs.mkdirSync(path.join(repository, 'tmp'), { recursive: true });
      const root = fs.mkdtempSync(path.join(repository, 'tmp', 'asset-release-'));
      t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
      const registry = loadRegistry(createReport());
      const preset = registry.presets.find(item => item.id === 'asset-release-publication');
      const callerAsset = preset.workflowAssets.find(item => item.id === 'asset-release-publication-caller');
      const requestAsset = preset.workflowAssets.find(item => item.id === 'release-publication-request');
      const caller = parse(fs.readFileSync(path.join(repository, callerAsset.source), 'utf8'));
      Object.assign(caller.jobs.publish.with, {
        runner: 'ubuntu-24.04', 'jq-version': '', 'language-profile': '', 'toolchain-version': '', 'uv-version': '', 'cargo-audit-version': '',
        'cargo-manifest-path': '', 'cargo-lock-path': '', 'cargo-deny-version': '', 'cargo-deny-config-path': '', 'standard-bundle-id': '', 'adapter-descriptor': '',
        supplemental_release_asset_enabled: true, supplemental_release_asset_owner_contract: 'owner.prompt-assets', release_skills_config_path: '.ci/release-skills.yml',
      });
      fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
      fs.mkdirSync(path.join(root, '.ci/scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, '.ci/scripts/ci-release-supplemental-asset.sh'), '#!/bin/sh\n', { mode: 0o755 });
      fs.copyFileSync(path.join(repository, requestAsset.source), path.join(root, requestAsset.destination));
      fs.writeFileSync(path.join(root, callerAsset.destination), stringify(caller));
      const execution = resolvePublicationWorkflow(caller, registry);
      const flow = (publication) => {
        const report = createReport();
        validateReleasePublicationFlow(new Map([
          [requestAsset.destination, parse(fs.readFileSync(path.join(root, requestAsset.destination), 'utf8'))],
          [callerAsset.destination, caller],
          ['.github/workflows/asset-release-publication.yml', publication],
        ]), report);
        return report.mismatches;
      };
      // Act
      const detected = validateCiPresetCli({ repoRoot: root });
      const both = validateCiPresetCli({ repoRoot: root, presets: ['release-publication', 'asset-release-publication'] });
      // Assert
      expect(detected.inspectedPresets).toContain('asset-release-publication');
      expect(detected.inspectedPresets).not.toContain('release-publication');
      expect([...detected.mismatches, ...detected.missingSettings].filter(item => /asset-release-publication\.yml:|canonical drift|conditional extension/.test(`${item.path} ${item.message}`))).toStrictEqual([]);
      expect(detected.missingSettings.some(item => item.message.includes('publication reusable workflow is pending-release'))).toBe(true);
      expect(both.status).toBe('failed');
      expect(both.mismatches.some(item => item.path === callerAsset.destination && item.message === 'selected presets install different workflows at the same destination')).toBe(true);
      expect(detected.mismatches.some(item => item.message === 'selected presets install different workflows at the same destination')).toBe(false);
      expect(supplementalOwnerAdapterEntrypoint(execution)).toBe('.ci/scripts/ci-release-supplemental-asset.sh');
      expect(flow(execution)).toStrictEqual([]);
      for (const mutate of [
        value => { value.jobs.build = { 'runs-on': 'ubuntu-24.04', steps: [] }; },
        value => { delete value.jobs.quality.if; },
        value => { value.jobs.assemble.needs = ['authority', 'quality']; },
        value => { value.jobs.assemble.if = value.jobs.assemble.if.replace("needs.authority.result == 'success' &&", "needs.authority.result == 'success' ||"); },
        value => { value.jobs['supplemental-asset'].if = value.jobs['supplemental-asset'].if.replace("needs.authority.result == 'success' &&", "needs.authority.result == 'success' ||"); },
        value => { value.jobs.authority.steps.find(step => step.id === 'config').with['sources-json'] = value.jobs.authority.steps.find(step => step.id === 'config').with['sources-json'].replace('"CI_SUPPLEMENTAL_RELEASE_ASSET_IMPLEMENTATION":"owner-adapter"', '"CI_SUPPLEMENTAL_RELEASE_ASSET_IMPLEMENTATION":"standard-installer"'); },
      ]) {
        const changed = structuredClone(execution); mutate(changed);
        expect(flow(changed).length, String(mutate)).toBeGreaterThan(0);
      }
      const toolVersionFindings = (report) => report.mismatches.filter(item => item.path === `${callerAsset.destination}:jobs.publish.with.jq-version`);
      expect(toolVersionFindings(detected)).toStrictEqual([]);
      const inexact = structuredClone(caller);
      inexact.jobs.publish.with['jq-version'] = 'latest';
      fs.writeFileSync(path.join(root, callerAsset.destination), stringify(inexact));
      expect(toolVersionFindings(validateCiPresetCli({ repoRoot: root }))).toHaveLength(1);
      const qualityFindings = (report) => [...report.mismatches, ...report.missingSettings].filter(item => /quality adapter|CI_UV_VERSION|standard bundle/.test(item.message));
      expect(qualityFindings(detected)).toStrictEqual([]);
      caller.jobs.publish.with['language-profile'] = 'python';
      fs.writeFileSync(path.join(root, callerAsset.destination), stringify(caller));
      const profiled = validateCiPresetCli({ repoRoot: root });
      const inputLocation = (message) => {
        const { path: location, settingLocation } = profiled.missingSettings.find(item => item.message === message) ?? {};
        return { location, settingLocation };
      };
      expect(inputLocation('CI_UV_VERSION is required for the selected language profile')).toStrictEqual({ location: `${callerAsset.destination}:jobs.publish.with.uv-version`, settingLocation: callerAsset.destination });
      expect(inputLocation('quality adapter descriptor is missing')).toStrictEqual({ location: `${callerAsset.destination}:jobs.publish.with.adapter-descriptor`, settingLocation: callerAsset.destination });
      const release = parse(fs.readFileSync(path.join(repository, 'workflows/release/release-publication-caller.yml'), 'utf8'));
      fs.writeFileSync(path.join(root, callerAsset.destination), stringify(release));
      const switched = validateCiPresetCli({ repoRoot: root });
      expect(switched.inspectedPresets).toContain('release-publication');
      expect(switched.inspectedPresets).not.toContain('asset-release-publication');
    });
  });
});
