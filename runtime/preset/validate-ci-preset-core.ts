import fs from 'node:fs';
import path from 'node:path';
import { add } from './validation-report.ts';
import { loadRegistry, parseYaml } from './preset-registry.ts';
import { managedAssets, selectPresets } from './ci-preset-assets.ts';
import { map } from './preset-model.ts';
import type { ValueMap } from './preset-model.ts';
import type { Report } from './validation-report.ts';
import { createInspectionContext, createReport } from './validation-report.ts';
import { realPathIsInside } from './workflow-assets.ts';
import { collectSemanticCandidates } from './semantic-candidates.ts';
import { inspectWorkflowAsset, remapPublicationDiagnostics, localWorkflows, validateAssetLock, validateCommon, validateCopiedAssetContent, validateNoProjectRuntime, validateProviderActionPinCompanion } from './workflow-validation.ts';
import { validateCaller, validatePackagePublicationFlow, validatePublicationConcurrency, validatePublicationRequest, validateReleasePublicationFlow } from './publication-validation.ts';
import { validateActionCoverage, validateConditionalExtensions, validatePlatformManifest, validateQualityPlatformSelection, validateQualityPreset, validateStandardImplementation } from './quality-validation.ts';

const validateCiPresetInternal = (options: {
  repoRoot: string;
  skillCollectionRoot?: string;
  presets?: string[];
}, requireAssetLock: boolean): Report => {
  const report: Report = createReport();
  const root = path.resolve(options.repoRoot);
  const registry = loadRegistry(report);
  registry.skillCollectionRoot = options.skillCollectionRoot === undefined
    ? undefined
    : path.resolve(options.skillCollectionRoot);
  const definitions = registry.presets;
  const requested = [...new Set(options.presets ?? [])];
  const selected = selectPresets(root, definitions, requested, report, registry);
  report.inspectedPresets = selected.map((preset) => preset.id);
  report.excludedPresets = definitions.map((preset) => preset.id)
    .filter((id) => !report.inspectedPresets.includes(id));

  const allCanonical = definitions.flatMap((preset) =>
    preset.workflowAssets.map((asset) => asset.destination));
  const context = createInspectionContext(root, registry, report);
  const { parsed } = context;
  for (const preset of selected) {
    const observedActions = new Set<string>();
    let assets = preset.workflowAssets;
    if (preset.id === 'release-request') {
      assets = assets.filter((asset) => fs.existsSync(path.join(root, asset.destination)));
    }
    for (const asset of preset.optionalWorkflowAssets ?? []) {
      const companions = asset.companionPaths ?? [];
      const workflowExists = fs.existsSync(path.join(root, asset.destination));
      const allCompanionsExist = companions.length > 0
        && companions.every((companion) => fs.existsSync(path.join(root, companion)));
      if (workflowExists && !allCompanionsExist) add(report.mismatches, {
        path: asset.destination,
        message: 'optional workflow asset requires its companion assets',
        settingLocation: asset.destination,
      });
      if (workflowExists) assets = [...assets, asset];
    }
    if (assets.length === 0) add(report.missingSettings, {
      path: preset.id,
      message: 'selected preset has no installed trigger variant',
    });
    for (const asset of assets) {
      inspectWorkflowAsset(
        context,
        preset,
        asset,
        observedActions,
      );
    }
    validateQualityPreset(context, preset);
    validatePlatformManifest(context, preset);
    validateQualityPlatformSelection(context, preset);
    validateStandardImplementation(context, preset);
    validateConditionalExtensions(context, preset);
    validateActionCoverage(context, preset, assets, observedActions);
  }
  report.inspectedWorkflows = [...new Set(report.inspectedWorkflows)].sort();
  report.excludedWorkflows = allCanonical
    .filter((workflow) => !report.inspectedWorkflows.includes(workflow))
    .sort();

  for (const [displayPath, workflow] of parsed) {
    if (displayPath.endsWith('package-publication-request.yml')) {
      validatePublicationRequest(
        displayPath,
        workflow,
        ['source_sha', 'version', 'target_identity', 'language_profile', 'toolchain'],
        report,
      );
    }
    if (displayPath.endsWith('release-publication-request.yml')) {
      validatePublicationRequest(
        displayPath,
        workflow,
        ['request_run_id', 'release_identity', 'release_notes', 'approval_expires_at'],
        report,
      );
    }
  }
  validateReleasePublicationFlow(parsed, report);
  validatePackagePublicationFlow(parsed, report);
  validatePublicationConcurrency(parsed, report);
  // A project workflow may sit at a callee path, so callee findings are located before project files are followed.
  remapPublicationDiagnostics(context);

  const calleePaths = new Set(context.publicationCallees.map(({ executionPath }) => executionPath));
  const followed = new Map<string, ValueMap>();
  const projectWorkflow = (workflowPath: string): ValueMap | undefined =>
    followed.get(workflowPath) ?? (calleePaths.has(workflowPath) ? undefined : parsed.get(workflowPath));
  for (const workflow of parsed.values()) {
    for (const local of localWorkflows(workflow)) {
      const absolute = path.join(root, local);
      if (projectWorkflow(local) || !fs.existsSync(absolute)) continue;
      if (!realPathIsInside(root, absolute) || !fs.statSync(absolute).isFile()) {
        add(report.mismatches, {
          path: local, message: 'local reusable workflow must be a regular file inside the project root', settingLocation: local,
        });
        continue;
      }
      const text = fs.readFileSync(absolute, 'utf8');
      const target = map(parseYaml(text, local, report));
      followed.set(local, target);
      validateCommon(root, local, text, target, report, registry);
    }
  }
  for (const callerPath of [
    '.github/workflows/release-publication-caller.yml',
    '.github/workflows/package-publication-caller.yml',
  ]) {
    const caller = parsed.get(callerPath);
    if (caller) validateCaller(callerPath, caller, parsed, projectWorkflow, report);
  }

  validateNoProjectRuntime(root, report);
  validateProviderActionPinCompanion(root, [...parsed.values(), ...followed.values()], registry, report);
  collectSemanticCandidates(root, definitions, selected, parsed, [...followed.values()], registry, report);
  report.semanticReviewRequired = selected.length > 0;

  const integrityAssets = managedAssets(root, registry, selected);
  validateCopiedAssetContent(root, integrityAssets, report);
  if (requireAssetLock) validateAssetLock(
    root,
    registry,
    integrityAssets,
    report,
    requested.length > 0,
  );

  report.evidence.unshift(...report.inspectedWorkflows.map((workflow) => `${workflow}: inspected`));
  if (report.missingSettings.length > 0 || report.mismatches.length > 0) report.status = 'failed';
  return report;
};

const validateCiPreset = (options: {
  repoRoot: string;
  skillCollectionRoot?: string;
  presets?: string[];
}): Report => validateCiPresetInternal(options, true);

export { validateCiPreset, validateCiPresetInternal };
