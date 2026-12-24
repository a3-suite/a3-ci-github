import type { ActionTarget, Finding, RegistryData, ValueMap } from './preset-model.ts';

type Status = 'success' | 'failed';

type SemanticCandidate = {
  kind: 'unmanaged-workflow' | 'unreachable-asset' | 'unclassified-directory-asset'
    | 'action-local-overlap';
  path: string;
  relatedPaths: string[];
  message: string;
};

type InspectionContext = {
  root: string;
  registry: RegistryData;
  actionByPath: Map<string, ActionTarget>;
  parsed: Map<string, ValueMap>;
  // Publication callers whose fixed callee was resolved; only their findings map back to the caller inputs.
  publicationCallees: Array<{ callerPath: string; executionPath: string; envInputs: Map<string, string> }>;
  report: Report;
};

type Report = {
  schemaVersion: '1';
  phase: 'provider-preflight';
  status: Status;
  inspectedPresets: string[];
  excludedPresets: string[];
  inspectedWorkflows: string[];
  excludedWorkflows: string[];
  missingSettings: Finding[];
  mismatches: Finding[];
  evidence: string[];
  semanticReviewRequired: boolean;
  semanticCandidates: SemanticCandidate[];
};

export const add = (findings: Finding[], finding: Finding): void => {
  if (!findings.some((item) => item.path === finding.path && item.message === finding.message)) {
    findings.push(finding);
  }
};

export const createReport = (): Report => ({
  schemaVersion: '1',
  phase: 'provider-preflight',
  status: 'success',
  inspectedPresets: [],
  excludedPresets: [],
  inspectedWorkflows: [],
  excludedWorkflows: [],
  missingSettings: [],
  mismatches: [],
  evidence: [],
  semanticReviewRequired: false,
  semanticCandidates: [],
});

export const createInspectionContext = (root: string, registry: RegistryData, report: Report): InspectionContext => ({
  root,
  registry,
  actionByPath: new Map(registry.actionTargets.map((target) =>
    [`${registry.actionRepository}/${target.actionPath}`, target])),
  parsed: new Map(),
  publicationCallees: [],
  report,
});

export type { SemanticCandidate, InspectionContext, Report };
