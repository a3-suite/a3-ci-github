import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_ROOT, parseYaml } from './preset-registry.ts';
import { add, createReport } from './validation-report.ts';
import { map, strings } from './preset-model.ts';
import type { ValueMap } from './preset-model.ts';
import type { Report } from './validation-report.ts';
import { effectivePermissions, on, permissionRank, uses } from './workflow-validation.ts';

const CI_SCRIPT_CONTRACT_PATH = path.resolve(
  SOURCE_ROOT,
  'skills/ci-github/references/ci-script-contracts.reference.yml',
);

const supplementalAdapterInputs = (
  phaseName: string,
  argumentValues: Record<string, string>,
  report: Report,
): ValueMap | undefined => {
  if (!fs.existsSync(CI_SCRIPT_CONTRACT_PATH)) {
    add(report.missingSettings, {
      path: CI_SCRIPT_CONTRACT_PATH,
      message: 'CI script contract is missing',
    });
    return undefined;
  }
  const definitions = map(parseYaml(
    fs.readFileSync(CI_SCRIPT_CONTRACT_PATH, 'utf8'),
    CI_SCRIPT_CONTRACT_PATH,
    report,
  ));
  const contract = (Array.isArray(definitions.contracts) ? definitions.contracts : [])
    .map(map)
    .find((item) => item.id === 'release-supplemental-asset-build-scripts');
  const phase = map(map(map(contract?.adapterInterface).phases)[phaseName]);
  const subcommand = phase.subcommand;
  const argumentsFromContract = strings(phase.arguments);
  const resolvedArguments = argumentsFromContract.map((argument) => argumentValues[argument]);
  if (typeof subcommand !== 'string' || subcommand === ''
    || argumentsFromContract.length === 0
    || resolvedArguments.some((argument) => argument === undefined)) {
    add(report.mismatches, {
      path: CI_SCRIPT_CONTRACT_PATH,
      message: `supplemental asset adapter phase ${phaseName} is invalid`,
    });
    return undefined;
  }
  const inputMapping: Record<string, string> = {
    'authority-context-path': 'authority-path', 'config-snapshot-path': 'snapshot-path',
    'standard-platform-build-directory': 'standard-build-root', 'standard-platform-build-root': 'standard-build-root',
    'supplemental-platform-build-root': 'supplemental-build-root',
    'supplemental-platform-output-directory': 'output-directory', 'output-directory': 'output-directory',
  };
  if (argumentsFromContract.some((argument) => !inputMapping[argument])) {
    add(report.mismatches, { path: CI_SCRIPT_CONTRACT_PATH, message: 'supplemental adapter arguments have no GitHub Action mapping' });
    return undefined;
  }
  return { operation: subcommand, ...Object.fromEntries(argumentsFromContract.map((argument, index) => [inputMapping[argument], resolvedArguments[index]])) };
};

const supplementalActionMatches = (step: ValueMap | undefined, inputs: ValueMap | undefined): boolean => Boolean(
  step && inputs && typeof step.uses === 'string'
  && step.uses.startsWith('a3-suite/a3-ci-github/actions/ci-release-supplemental-asset@')
  && map(step.env).A3_INSTALLER_PROVIDER_REVISION === step.uses.split('@').at(-1)
  && step.run === undefined && step.shell === undefined
  && (step['continue-on-error'] === undefined || step['continue-on-error'] === false)
  && JSON.stringify(Object.entries(map(step.with)).sort()) === JSON.stringify(Object.entries(inputs).sort()),
);

const workflowCallRequired = (workflow: ValueMap): { inputs: string[]; secrets: string[] } => {
  const call = map(on(workflow).workflow_call);
  const required = (value: unknown): string[] => Object.entries(map(value))
    .filter(([, config]) => map(config).required === true)
    .map(([name]) => name);
  return { inputs: required(call.inputs), secrets: required(call.secrets) };
};

const validateCaller = (
  callerPath: string,
  caller: ValueMap,
  workflows: Map<string, ValueMap>,
  report: Report,
): void => {
  for (const [jobName, jobValue] of Object.entries(map(caller.jobs))) {
    const job = map(jobValue);
    if (typeof job.uses !== 'string') continue;
    const remote = job.uses.match(/^a3-suite\/a3-ci-github\/\.github\/workflows\/ci-(release|asset-release|package)-publication\.yml@/);
    if (!remote && !job.uses.startsWith('./.github/workflows/')) continue;
    const targetPath = remote ? `.github/workflows/${remote[1]}-publication.yml` : job.uses.slice(2);
    const target = workflows.get(targetPath);
    if (!target) continue;
    const required = workflowCallRequired(target);
    for (const input of required.inputs) {
      if (!(input in map(job.with))) add(report.missingSettings, {
        path: `${callerPath}:jobs.${jobName}.with.${input}`,
        message: `required reusable workflow input ${input} is missing`,
        settingLocation: callerPath,
      });
    }
    for (const secret of required.secrets) {
      if (!(secret in map(job.secrets))) add(report.missingSettings, {
        path: `${callerPath}:jobs.${jobName}.secrets.${secret}`,
        message: `required reusable workflow secret ${secret} is missing`,
        settingLocation: callerPath,
      });
    }
    const definitions = map(map(map(target.on).workflow_call).inputs);
    for (const [name, value] of Object.entries(map(job.with))) {
      if (!(name in definitions) || !(typeof value === map(definitions[name]).type
        || typeof value === 'string' && /^\$\{\{.*\}\}$/.test(value))) add(report.mismatches, {
        path: `${callerPath}:jobs.${jobName}.with.${name}`, message: 'reusable workflow input is undeclared or has the wrong type', settingLocation: callerPath,
      });
    }
    const secretDefinitions = map(map(map(target.on).workflow_call).secrets);
    for (const name of Object.keys(map(job.secrets))) if (!(name in secretDefinitions)) add(report.mismatches, {
      path: `${callerPath}:jobs.${jobName}.secrets.${name}`, message: 'reusable workflow secret is undeclared', settingLocation: callerPath,
    });
    const callerPermissions = effectivePermissions(caller, job);
    for (const targetJob of Object.values(map(target.jobs)).map(map)) {
      for (const [permission, level] of Object.entries(effectivePermissions(target, targetJob))) {
        if (permissionRank(callerPermissions[permission]) < permissionRank(level)) add(report.mismatches, {
          path: `${callerPath}:jobs.${jobName}.permissions.${permission}`,
          message: `caller permission is below reusable workflow requirement ${String(level)}`,
          settingLocation: callerPath,
        });
      }
    }
  }
};

// The triggering run must be verified before any of its artifacts is downloaded.
const verifiesTriggerFirst = (job: ValueMap, actionPath: string): boolean => {
  const steps = (Array.isArray(job.steps) ? job.steps as unknown[] : []).map(map);
  const trigger = steps.findIndex((step) => typeof step.uses === 'string' && step.uses.includes(`/${actionPath}@`) && map(step.with).operation === 'verify-trigger');
  const download = steps.findIndex((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/download-artifact@'));
  return trigger >= 0 && (download < 0 || trigger < download);
};

const workflowActionOperations = (workflow: ValueMap, actionPath: string): string[] =>
  Object.values(map(workflow.jobs))
    .flatMap((job) => Array.isArray(map(job).steps) ? map(job).steps as unknown[] : [])
    .map(map)
    .filter((step) => typeof step.uses === 'string' && step.uses.includes(`/${actionPath}@`))
    .map((step) => map(step.with).operation)
    .filter((operation): operation is string => typeof operation === 'string');

const validatePublicationConcurrency = (
  workflows: Map<string, ValueMap>,
  report: Report,
): void => {
  for (const publicationPath of [
    '.github/workflows/release-publication.yml',
    '.github/workflows/asset-release-publication.yml',
    '.github/workflows/package-publication.yml',
  ]) {
    const workflow = workflows.get(publicationPath);
    if (!workflow) continue;
    const concurrency = map(workflow.concurrency);
    if (concurrency['cancel-in-progress'] !== false) add(report.mismatches, {
      path: `${publicationPath}:concurrency.cancel-in-progress`,
      message: 'publication must not cancel a running run',
      settingLocation: publicationPath,
    });
    if (concurrency.queue !== 'max') add(report.mismatches, {
      path: `${publicationPath}:concurrency.queue`,
      message: 'publication must preserve pending runs within the provider queue limit',
      settingLocation: publicationPath,
    });
    const group = String(concurrency.group ?? '');
    const target = publicationPath.endsWith('package-publication.yml');
    const requiredGroupTokens = target
      ? ['github.workflow', 'github.repository', 'inputs.target_identity']
      : ['github.workflow', 'github.repository'];
    const forbiddenGroupTokens = ['github.run_id', 'github.sha'];
    if (requiredGroupTokens.some((token) => !group.includes(token))
      || forbiddenGroupTokens.some((token) => group.includes(token))) add(report.mismatches, {
      path: `${publicationPath}:concurrency.group`,
      message: 'publication concurrency group must bind the logical target without run identity',
      settingLocation: publicationPath,
    });
  }
};

const validatePackagePublicationFlow = (
  workflows: Map<string, ValueMap>,
  report: Report,
): void => {
  const requestPath = '.github/workflows/package-publication-request.yml';
  const callerPath = '.github/workflows/package-publication-caller.yml';
  const caller = workflows.get(callerPath);
  if (!workflows.get(requestPath) || !caller) return;
  const triggerWorkflows = strings(map(on(caller).workflow_run).workflows);
  if (triggerWorkflows.length !== 1 || triggerWorkflows[0] !== 'package-publication-request') add(report.mismatches, {
    path: `${callerPath}:on.workflow_run.workflows`,
    message: 'package publication caller must only accept package-publication-request',
    settingLocation: callerPath,
  });
  const validateJob = map(map(caller.jobs)['validate-request']);
  if (Object.prototype.hasOwnProperty.call(validateJob, 'if')) add(report.mismatches, {
    path: `${callerPath}:jobs.validate-request.if`,
    message: 'trigger conclusion must be validated as a failure, not skipped at job level',
    settingLocation: callerPath,
  });
  if (!verifiesTriggerFirst(validateJob, 'actions/ci-package-publication-request')) add(report.missingSettings, {
    path: `${callerPath}:jobs.validate-request.steps`,
    message: 'package publication caller must run verify-trigger before downloading the request artifact',
    settingLocation: callerPath,
  });
  if (!workflowActionOperations(caller, 'actions/ci-package-publication-request').includes('verify')) add(report.missingSettings, {
    path: `${callerPath}:jobs.validate-request.steps`,
    message: 'package publication caller is missing Action request verification',
    settingLocation: callerPath,
  });
};

const validateReleaseRequestWorkflow = (
  requestPath: string,
  request: ValueMap,
  report: Report,
): void => {
  const requestInputs = map(map(on(request).workflow_dispatch).inputs);
  const requestSteps = map(map(request.jobs).request).steps;
  const producer = Array.isArray(requestSteps)
    ? requestSteps.map(map).find((step) => map(step.with).operation === 'create-request') : undefined;
  for (const [field, input] of [['release_version', 'release-version'], ['target_identity', 'target-identity']]) {
    if (map(requestInputs[field]).required !== true
      || map(producer?.with)[input] !== '${{ inputs.' + field + ' }}') add(report.mismatches, {
      path: `${requestPath}:on.workflow_dispatch.inputs.${field}`,
      message: 'standard Release request must bind explicit owner version and target',
      settingLocation: requestPath,
    });
  }
  if (Object.prototype.hasOwnProperty.call(requestInputs, 'notes_handoff_run_id')) add(report.mismatches, {
    path: `${requestPath}:on.workflow_dispatch.inputs.notes_handoff_run_id`,
    message: 'release notes handoff run ID must not be supplied by the operator',
    settingLocation: requestPath,
  });
  if (!JSON.stringify(request).includes('"name":"release-notes-handoff"')) add(report.missingSettings, {
    path: `${requestPath}:jobs.request.steps`,
    message: 'release publication request must upload release-notes-handoff',
    settingLocation: requestPath,
  });
  if (!workflowActionOperations(request, 'actions/ci-release-publication-control').includes('create-request')) add(report.missingSettings, {
    path: `${requestPath}:jobs.request.steps`,
    message: 'release publication request is missing Action handoff binding: create-request',
    settingLocation: requestPath,
  });
};

const validateSupplementalOwnerContract = (
  callerPath: string,
  publishWith: ValueMap,
  report: Report,
): void => {
  const supplementalAssetEnabled = publishWith.supplemental_release_asset_enabled;
  const implementation = publishWith.supplemental_release_asset_implementation ?? 'owner-adapter';
  const configPath = publishWith.supplemental_release_asset_config_path ?? '__unset__';
  if (!['owner-adapter', 'standard-installer'].includes(String(implementation))
    || (implementation === 'standard-installer' && (supplementalAssetEnabled !== true
      || publishWith.supplemental_release_asset_owner_contract !== 'installer.asset-assembly-evidence-contract'
      || typeof configPath !== 'string' || !configPath || configPath === '__unset__' || /[\0\r\n]/.test(configPath)
      || configPath.startsWith('/') || configPath.includes('\\') || configPath.split('/').some(part => !part || part === '.' || part === '..')))
    || (implementation === 'owner-adapter' && configPath !== '__unset__')) add(report.mismatches, {
      path: `${callerPath}:jobs.publish.with.supplemental_release_asset_implementation`,
      message: 'supplemental implementation, enabled selection, owner contract and declaration path must agree',
      settingLocation: callerPath,
    });
  const skillsPath = publishWith.release_skills_config_path ?? '__unset__';
  if (skillsPath !== '__unset__' && (typeof skillsPath !== 'string' || !skillsPath || skillsPath.length > 512
    || !skillsPath.split('/').every(part => /^[A-Za-z0-9_.+-]+$/.test(part) && part !== '.' && part !== '..'
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) && !part.endsWith('.')))) add(report.mismatches, {
      path: `${callerPath}:jobs.publish.with.release_skills_config_path`,
      message: 'release skills require one static safe declaration path or __unset__',
      settingLocation: callerPath,
    });
  const supplementalAssetOwnerContract = publishWith.supplemental_release_asset_owner_contract;
  const ownerContractPath = `${callerPath}:jobs.publish.with.supplemental_release_asset_owner_contract`;
  if (supplementalAssetEnabled === true) {
    if (typeof supplementalAssetOwnerContract !== 'string'
      || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/.test(
        supplementalAssetOwnerContract,
      )) {
      add(report.mismatches, {
        path: ownerContractPath,
        message: 'enabled supplemental asset requires one static dot-separated owner contract ID',
        settingLocation: callerPath,
      });
    }
  } else if (supplementalAssetEnabled === false && supplementalAssetOwnerContract !== '__unset__') add(report.mismatches, {
    path: ownerContractPath,
    message: 'disabled supplemental asset must use the __unset__ owner contract sentinel',
    settingLocation: callerPath,
  });
};

const validateReleaseCallerWorkflow = (
  callerPath: string,
  caller: ValueMap,
  report: Report,
): ValueMap => {
  const triggerWorkflows = strings(map(on(caller).workflow_run).workflows);
  if (triggerWorkflows.length !== 1 || triggerWorkflows[0] !== 'release-publication-request') add(report.mismatches, {
    path: `${callerPath}:on.workflow_run.workflows`,
    message: 'release publication caller must only accept release-publication-request',
    settingLocation: callerPath,
  });
  const callerJobs = map(caller.jobs);
  const validateJob = map(callerJobs['validate-request']);
  if (Object.prototype.hasOwnProperty.call(validateJob, 'if')) add(report.mismatches, {
    path: `${callerPath}:jobs.validate-request.if`,
    message: 'trigger conclusion must be validated as a failure, not skipped at job level',
    settingLocation: callerPath,
  });
  if (!verifiesTriggerFirst(validateJob, 'actions/ci-release-publication-control')) add(report.missingSettings, {
    path: `${callerPath}:jobs.validate-request.steps`,
    message: 'release publication caller must run verify-trigger before downloading the request artifact',
    settingLocation: callerPath,
  });
  if (!workflowActionOperations(caller, 'actions/ci-release-publication-control').includes('verify-publication-request')) add(report.missingSettings, {
    path: `${callerPath}:jobs.validate-request.steps`,
    message: 'release publication caller is missing Action request verification',
    settingLocation: callerPath,
  });
  const publishWith = map(map(callerJobs.publish).with);
  if (publishWith.publication_request_run_id !== '${{ github.event.workflow_run.id }}') add(report.mismatches, {
    path: `${callerPath}:jobs.publish.with.publication_request_run_id`,
    message: 'publication request run ID must come from the triggering workflow_run',
    settingLocation: callerPath,
  });
  validateSupplementalOwnerContract(callerPath, publishWith, report);
  const summary = map(callerJobs.summary);
  if (summary.if !== 'always()' || !Array.isArray(summary.needs)) add(report.missingSettings, {
    path: `${callerPath}:jobs.summary`,
    message: 'caller must always report validation and publication results',
    settingLocation: callerPath,
  });
  return publishWith;
};

const expectedSupplementalAssetSnapshot: Record<string, string> = {
  CI_SUPPLEMENTAL_RELEASE_ASSET_ENABLED: '${{ inputs.supplemental_release_asset_enabled }}',
  CI_SUPPLEMENTAL_RELEASE_ASSET_CONTRACT:
    'ci.release-asset-publication-contract#supplementalAsset',
  CI_SUPPLEMENTAL_RELEASE_ASSET_OWNER_CONTRACT:
    '${{ inputs.supplemental_release_asset_owner_contract }}',
  CI_SUPPLEMENTAL_RELEASE_ASSET_ADAPTER: '.ci/scripts/ci-release-supplemental-asset.sh',
  CI_SUPPLEMENTAL_RELEASE_ASSET_IMPLEMENTATION: '${{ inputs.supplemental_release_asset_implementation }}',
  CI_SUPPLEMENTAL_RELEASE_ASSET_CONFIG_PATH: '${{ inputs.supplemental_release_asset_config_path }}',
};

// An asset release always runs the owner adapter, so the callee fixes the implementation instead of taking it from the caller.
const assetReleaseSupplementalSnapshot: Record<string, string> = {
  ...expectedSupplementalAssetSnapshot,
  CI_SUPPLEMENTAL_RELEASE_ASSET_IMPLEMENTATION: 'owner-adapter',
  CI_SUPPLEMENTAL_RELEASE_ASSET_CONFIG_PATH: '__unset__',
};

const supplementalSnapshotFor = (snapshotSources: ValueMap | undefined): Record<string, string> =>
  map(map(snapshotSources).runtime).CI_RELEASE_IMPLEMENTATION === 'asset-release'
    ? assetReleaseSupplementalSnapshot : expectedSupplementalAssetSnapshot;

const authoritySnapshotBinding = /^\$\{\{\s*(env|inputs)\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}$/;

const parseAuthoritySnapshotSources = (sourcesJson: unknown): ValueMap | undefined => {
  if (typeof sourcesJson !== 'string') return undefined;
  let json = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < sourcesJson.length; index += 1) {
    const character = sourcesJson[index];
    if (!inString && sourcesJson.startsWith('${{', index)) {
      // Preserve binding identity; GitHub evaluates the JSON encoding at execution time.
      const expression = /^\$\{\{\s*toJSON\(\s*((?:env|inputs)\.[A-Za-z][A-Za-z0-9_]*)\s*\)\s*\}\}/.exec(sourcesJson.slice(index));
      if (!expression || !json.trimEnd().endsWith(':')) return undefined;
      json += JSON.stringify(`\${{ ${expression[1]} }}`);
      index += expression[0].length - 1;
      continue;
    }
    json += character;
    if (inString && escaped) escaped = false;
    else if (inString && character === '\\') escaped = true;
    else if (character === '"') inString = !inString;
  }
  try {
    const sources: unknown = JSON.parse(json);
    if (!sources || typeof sources !== 'object' || Array.isArray(sources)) return undefined;
    for (const values of Object.values(sources)) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) return undefined;
      if (Object.values(values).some(value => typeof value === 'string'
        && value.includes('${{') && !authoritySnapshotBinding.test(value))) return undefined;
    }
    return map(sources);
  } catch {
    return undefined;
  }
};

const resolveAuthoritySnapshotValues = (
  publicationPath: string,
  callerPath: string,
  snapshotSources: ValueMap,
  publishWith: ValueMap,
  publicationEnv: ValueMap,
  report: Report,
): void => {
  for (const [source, values] of Object.entries(snapshotSources)) {
    for (const [key, value] of Object.entries(map(values))) {
      let resolved = value;
      let path = `${publicationPath}:jobs.authority.steps.config.with.sources-json.${source}.${key}`;
      let settingLocation = publicationPath;
      const binding = typeof value === 'string'
        ? authoritySnapshotBinding.exec(value)
        : undefined;
      if (binding?.[1] === 'env') {
        resolved = publicationEnv[binding[2]];
        path = `${publicationPath}:env.${binding[2]}`;
      } else if (binding?.[1] === 'inputs') {
        resolved = publishWith[binding[2]] ?? ({ supplemental_release_asset_implementation: 'owner-adapter', supplemental_release_asset_config_path: '__unset__', release_skills_config_path: '__unset__' } as Record<string, string>)[binding[2]];
        path = `${callerPath}:jobs.publish.with.${binding[2]}`;
        settingLocation = callerPath;
      }
      const runtimeValue = typeof resolved === 'string'
        ? resolved
        : typeof resolved === 'boolean' || typeof resolved === 'number' ? String(resolved) : undefined;
      if (runtimeValue !== undefined
        && runtimeValue.length > 0
        && !/[\0\r\n]/.test(runtimeValue)
        && !runtimeValue.includes('${{')) continue;
      add(report.mismatches, {
        path,
        message: 'ci-config-snapshot values must resolve from static non-empty strings without NUL or line breaks',
        settingLocation,
      });
    }
  }
};

const validatePublicationControlSurface = (
  publicationPath: string,
  publication: ValueMap,
  callerPath: string,
  publishWith: ValueMap,
  report: Report,
): void => {
  const requiredInputs = workflowCallRequired(publication).inputs.sort();
  const expectedInputs = [
    'publication_request_run_id',
    'request_run_id',
    'supplemental_release_asset_enabled',
    'supplemental_release_asset_owner_contract',
  ];
  if (expectedInputs.some((name) => !requiredInputs.includes(name))) add(report.mismatches, {
    path: `${publicationPath}:on.workflow_call.inputs`,
    message: 'trusted publication requires request run IDs and the supplemental asset selection',
    settingLocation: publicationPath,
  });
  if (!JSON.stringify(publication).includes('"name":"release-notes-handoff"')) add(report.missingSettings, {
    path: `${publicationPath}:jobs.authority.steps`,
    message: 'trusted publication must download release-notes-handoff',
    settingLocation: publicationPath,
  });
  const publicationControlOperations = workflowActionOperations(publication, 'actions/ci-release-publication-control');
  for (const operation of ['verify-approval']) {
    if (!publicationControlOperations.includes(operation)) add(report.missingSettings, {
      path: `${publicationPath}:jobs`,
      message: `trusted publication is missing Action control operation: ${operation}`,
      settingLocation: publicationPath,
    });
  }
  const publicationJobs = map(publication.jobs);
  const authorityJob = map(publicationJobs.authority);
  const authoritySteps = Array.isArray(authorityJob.steps) ? authorityJob.steps.map(map) : [];
  const standardAuthority = authoritySteps.find((step) => step.id === 'authority');
  const expectedAuthorityInputs = {
    'root-directory': '.',
    'snapshot-path': '${{ env.CI_CONFIG_SNAPSHOT_PATH }}',
    'output-directory': 'authority',
    'release-request-run-id': '${{ inputs.request_run_id }}',
    'publication-request-run-id': '${{ inputs.publication_request_run_id }}',
    'github-token': '${{ github.token }}',
  };
  if (!standardAuthority || typeof standardAuthority.uses !== 'string'
    || !/^a3-suite\/a3-ci-github\/actions\/ci-release-authority@[a-f0-9]{40}$/.test(standardAuthority.uses)
    || standardAuthority.if !== undefined
    || standardAuthority.run !== undefined || standardAuthority['continue-on-error'] !== undefined
    || Object.entries(expectedAuthorityInputs).some(([key, value]) => map(standardAuthority.with)[key] !== value)) add(report.mismatches, {
    path: `${publicationPath}:jobs.authority.steps.authority`,
    message: 'standard Release authority must use the common read-only Action with bound inputs',
    settingLocation: publicationPath,
  });
  const configSnapshotStep = authoritySteps.find((step) => step.id === 'config');
  const sourcesJson = map(configSnapshotStep?.with)['sources-json'];
  const snapshotSources = parseAuthoritySnapshotSources(sourcesJson);
  if (!snapshotSources) add(report.mismatches, {
    path: `${publicationPath}:jobs.authority.steps.config.with.sources-json`,
    message: 'ci-config-snapshot sources-json must be a JSON object with supported static env/input bindings',
    settingLocation: publicationPath,
  });
  const workflowSnapshot = map(snapshotSources?.workflow);
  resolveAuthoritySnapshotValues(
    publicationPath,
    callerPath,
    snapshotSources ?? {},
    publishWith,
    map(publication.env),
    report,
  );

  if ((publishWith.release_skills_config_path ?? '__unset__') !== '__unset__'
    && map(map(snapshotSources).workflow).CI_RELEASE_SKILLS_CONFIG_PATH !== '${{ inputs.release_skills_config_path }}') add(report.mismatches, {
      path: `${publicationPath}:jobs.authority.steps.config.with.sources-json.workflow.CI_RELEASE_SKILLS_CONFIG_PATH`,
      message: 'selected release skills must be bound into the authority snapshot from the trusted caller',
      settingLocation: publicationPath,
    });
  for (const [key, value] of Object.entries(supplementalSnapshotFor(snapshotSources))) {
    if (workflowSnapshot[key] !== value) add(report.mismatches, {
      path: `${publicationPath}:jobs.authority.steps.config.with.sources-json.workflow.${key}`,
      message: `supplemental asset selection must be recorded in the authority snapshot: ${key}`,
      settingLocation: publicationPath,
    });
  }
};

const validateSupplementalBuildStep = (
  publicationPath: string,
  buildJob: ValueMap,
  report: Report,
): void => {
  const buildSteps = Array.isArray(buildJob.steps) ? buildJob.steps.map(map) : [];
  const supplementalPlatformVerification = buildSteps.find(
    (step) => step.name === 'Build and verify supplemental Release asset platform',
  );
  const supplementalPlatformInputs = supplementalAdapterInputs('buildPlatform', {
    'authority-context-path': 'authority/authority.json',
    'config-snapshot-path': 'authority/config-snapshot.json',
    'standard-platform-build-directory': 'build/${{ matrix.id }}',
    'supplemental-platform-output-directory': 'supplemental-build/${{ matrix.id }}',
  }, report);
  if (supplementalPlatformVerification?.if !== 'inputs.supplemental_release_asset_enabled'
    || !supplementalActionMatches(supplementalPlatformVerification, supplementalPlatformInputs)) add(report.mismatches, {
    path: `${publicationPath}:jobs.build.steps.Build and verify supplemental Release asset platform`,
    message: 'supplemental asset platform build must use the current adapter interface',
    settingLocation: publicationPath,
  });
};

const ownerAdapterJobCondition = (condition: unknown): boolean =>
  condition === "inputs.supplemental_release_asset_enabled && inputs.supplemental_release_asset_implementation == 'owner-adapter'";

// Folded YAML conditions differ only in whitespace; any other difference can change which prerequisite results admit the job.
const normalizedCondition = (condition: unknown): string => typeof condition === 'string' ? condition.replace(/\s+/g, ' ').trim() : '';
const assetReleaseQualityAdmitted = "(needs.quality.result == 'success' || (inputs.language-profile == '' && needs.quality.result == 'skipped'))";
const assetReleaseSupplementalCondition = `\${{ !cancelled() && inputs.supplemental_release_asset_enabled && needs.authority.result == 'success' && ${assetReleaseQualityAdmitted} }}`;
const assetReleaseAssembleCondition = `\${{ !cancelled() && needs.authority.result == 'success' && ${assetReleaseQualityAdmitted} && ((inputs.supplemental_release_asset_enabled && needs.supplemental-asset.result == 'success') || (!inputs.supplemental_release_asset_enabled && needs.supplemental-asset.result == 'skipped')) }}`;
const assetReleaseJobCondition = (condition: unknown): boolean => normalizedCondition(condition) === assetReleaseSupplementalCondition;

const validateSupplementalAssemblyStep = (
  publicationPath: string,
  supplementalAssetJob: ValueMap,
  report: Report,
  jobCondition: (condition: unknown) => boolean = ownerAdapterJobCondition,
): void => {
  const supplementalAssetSteps = Array.isArray(supplementalAssetJob.steps)
    ? supplementalAssetJob.steps.map(map) : [];
  const supplementalAssembly = supplementalAssetSteps.find(
    (step) => step.name === 'Build and verify supplemental Release asset',
  );
  const supplementalAssemblyInputs = supplementalAdapterInputs('assemble', {
    'authority-context-path': 'authority/authority.json',
    'config-snapshot-path': 'authority/config-snapshot.json',
    'standard-platform-build-root': 'build',
    'supplemental-platform-build-root': 'supplemental-build',
    'output-directory': 'supplemental-asset',
  }, report);
  if (!jobCondition(supplementalAssetJob.if)
    || supplementalAssembly?.if !== undefined
    || !supplementalActionMatches(supplementalAssembly, supplementalAssemblyInputs)) add(report.mismatches, {
    path: `${publicationPath}:jobs.supplemental-asset.steps.Build and verify supplemental Release asset`,
    message: 'supplemental asset assembly must use the current adapter interface',
    settingLocation: publicationPath,
  });
};

export const supplementalOwnerAdapterEntrypoint = (publication: ValueMap): string | undefined => {
  const jobs = map(publication.jobs);
  const authority = map(jobs.authority);
  const authoritySteps = Array.isArray(authority.steps) ? authority.steps.map(map) : [];
  const config = authoritySteps.find(step => step.id === 'config');
  if (typeof config?.uses !== 'string'
    || !config.uses.startsWith('a3-suite/a3-ci-github/actions/ci-config-snapshot@')
    || config.if !== undefined || config.run !== undefined || config['continue-on-error'] !== undefined
    || map(config.with)['snapshot-path'] !== '${{ env.CI_CONFIG_SNAPSHOT_PATH }}') return undefined;
  const sources = parseAuthoritySnapshotSources(map(config.with)['sources-json']);
  const snapshot = map(sources?.workflow);
  const expected = supplementalSnapshotFor(sources);
  if (Object.entries(expected).some(([key, value]) => snapshot[key] !== value)) return undefined;
  // Reachability follows the selected Action inputs, not incidental snapshot text.
  const report = createReport();
  if (expected === assetReleaseSupplementalSnapshot) {
    validateSupplementalAssemblyStep('publication', map(jobs['supplemental-asset']), report, assetReleaseJobCondition);
  } else {
    validateSupplementalBuildStep('publication', map(jobs.build), report);
    validateSupplementalAssemblyStep('publication', map(jobs['supplemental-asset']), report);
  }
  if (report.mismatches.length || report.missingSettings.length) return undefined;
  return expectedSupplementalAssetSnapshot.CI_SUPPLEMENTAL_RELEASE_ASSET_ADAPTER;
};

const validateReleaseJobGraph = (
  publicationPath: string,
  publication: ValueMap,
  report: Report,
): void => {
  const publicationJobs = map(publication.jobs);
  const qualityJob = map(publicationJobs.quality);
  const buildJob = map(publicationJobs.build);
  const assembleJob = map(publicationJobs.assemble);
  const summaryJob = map(publicationJobs.summary);
  if (Object.keys(qualityJob).length === 0) add(report.missingSettings, {
    path: `${publicationPath}:jobs.quality`,
    message: 'release publication quality job is missing',
    settingLocation: publicationPath,
  });
  if (!JSON.stringify(qualityJob).includes('/actions/ci-quality-adapter@')) add(report.missingSettings, {
    path: `${publicationPath}:jobs.quality.steps`,
    message: 'release publication quality adapter invocation is missing',
    settingLocation: publicationPath,
  });
  for (const prerequisite of ['authority', 'source-gate']) {
    if (!strings(buildJob.needs).includes(prerequisite)) add(report.mismatches, {
      path: `${publicationPath}:jobs.build.needs`,
      message: `release build must wait for the ${prerequisite} result`,
      settingLocation: publicationPath,
    });
  }
  validateSupplementalBuildStep(publicationPath, buildJob, report);
  validateSupplementalAssemblyStep(publicationPath, map(publicationJobs['supplemental-asset']), report);
  const standardInstaller = (Array.isArray(assembleJob.steps) ? assembleJob.steps.map(map) : [])
    .find(step => step.name === 'Assemble standard installer');
  if (standardInstaller?.if !== "inputs.supplemental_release_asset_enabled && inputs.supplemental_release_asset_implementation == 'standard-installer'"
    || !supplementalActionMatches(standardInstaller, {
      operation: 'assemble', 'source-root': 'release-source',
      'authority-path': 'authority/authority.json', 'snapshot-path': 'authority/config-snapshot.json',
      'standard-build-root': 'build', 'supplemental-build-root': 'supplemental-build',
      'output-directory': 'supplemental-asset',
    })) add(report.mismatches, {
    path: `${publicationPath}:jobs.assemble.steps.Assemble standard installer`,
    message: 'standard installer assembly must use the fixed source checkout and standard adapter interface',
    settingLocation: publicationPath,
  });
  const assembleCondition = typeof assembleJob.if === 'string' ? assembleJob.if : '';
  for (const token of [
    '!cancelled()',
    "needs.authority.result == 'success'",
    "needs.source-gate.result == 'success'",
    "needs.quality.result == 'success'",
    "needs.build.result == 'success'",
    "inputs.supplemental_release_asset_implementation == 'owner-adapter'",
    "inputs.supplemental_release_asset_implementation == 'standard-installer'",
    "needs.supplemental-asset.result == 'success'",
    "needs.supplemental-asset.result == 'skipped'",
  ]) {
    if (!assembleCondition.includes(token)) add(report.mismatches, {
      path: `${publicationPath}:jobs.assemble.if`,
      message: `release assembly condition is missing: ${token}`,
      settingLocation: publicationPath,
    });
  }
  if (!strings(assembleJob.needs).includes('supplemental-asset')) add(report.mismatches, {
    path: `${publicationPath}:jobs.assemble.needs`,
    message: 'release assembly must wait for the supplemental asset selection result',
    settingLocation: publicationPath,
  });
  for (const prerequisite of ['authority', 'source-gate', 'quality', 'build']) {
    if (!strings(assembleJob.needs).includes(prerequisite)) add(report.mismatches, {
      path: `${publicationPath}:jobs.assemble.needs`,
      message: `release assembly must wait for the ${prerequisite} result`,
      settingLocation: publicationPath,
    });
  }
  if (!strings(summaryJob.needs).includes('quality')
    || !strings(summaryJob.needs).includes('supplemental-asset')
    || summaryJob.if !== 'always()') add(report.mismatches, {
    path: `${publicationPath}:jobs.summary`,
    message: 'release summary must always collect quality and supplemental asset results',
    settingLocation: publicationPath,
  });
};

const validateAssetReleaseJobGraph = (
  publicationPath: string,
  publication: ValueMap,
  report: Report,
): void => {
  const publicationJobs = map(publication.jobs);
  const qualityJob = map(publicationJobs.quality);
  const assembleJob = map(publicationJobs.assemble);
  const summaryJob = map(publicationJobs.summary);
  for (const productJob of ['source-gate', 'build']) {
    if (productJob in publicationJobs) add(report.mismatches, {
      path: `${publicationPath}:jobs.${productJob}`,
      message: 'asset release publication must not run a product build job',
      settingLocation: publicationPath,
    });
  }
  if (qualityJob.if !== "inputs.language-profile != ''"
    || !JSON.stringify(qualityJob).includes('/actions/ci-quality-adapter@')) add(report.mismatches, {
    path: `${publicationPath}:jobs.quality`,
    message: 'asset release quality must run the quality adapter only when a language profile is selected',
    settingLocation: publicationPath,
  });
  validateSupplementalAssemblyStep(publicationPath, map(publicationJobs['supplemental-asset']), report, assetReleaseJobCondition);
  if (normalizedCondition(assembleJob.if) !== assetReleaseAssembleCondition) add(report.mismatches, {
    path: `${publicationPath}:jobs.assemble.if`,
    message: 'asset release assembly must run only after authority, an admitted quality result and the selected supplemental asset result succeed',
    settingLocation: publicationPath,
  });
  for (const prerequisite of ['authority', 'quality', 'supplemental-asset']) {
    if (!strings(assembleJob.needs).includes(prerequisite)) add(report.mismatches, {
      path: `${publicationPath}:jobs.assemble.needs`,
      message: `asset release assembly must wait for the ${prerequisite} result`,
      settingLocation: publicationPath,
    });
  }
  if (!strings(summaryJob.needs).includes('quality')
    || !strings(summaryJob.needs).includes('supplemental-asset')
    || summaryJob.if !== 'always()') add(report.mismatches, {
    path: `${publicationPath}:jobs.summary`,
    message: 'asset release summary must always collect quality and supplemental asset results',
    settingLocation: publicationPath,
  });
};

const validateReleasePublicationFlow = (
  workflows: Map<string, ValueMap>,
  report: Report,
): void => {
  const requestPath = '.github/workflows/release-publication-request.yml';
  const callerPath = '.github/workflows/release-publication-caller.yml';
  const request = workflows.get(requestPath);
  const caller = workflows.get(callerPath);
  // The caller resolves to exactly one virtual callee path, which selects the release or asset release graph.
  for (const [publicationPath, validateJobGraph] of [
    ['.github/workflows/release-publication.yml', validateReleaseJobGraph],
    ['.github/workflows/asset-release-publication.yml', validateAssetReleaseJobGraph],
  ] as const) {
    const publication = workflows.get(publicationPath);
    if (!request || !caller || !publication) continue;
    validateReleaseRequestWorkflow(requestPath, request, report);
    const publishWith = validateReleaseCallerWorkflow(callerPath, caller, report);
    validatePublicationControlSurface(publicationPath, publication, callerPath, publishWith, report);
    validateJobGraph(publicationPath, publication, report);
  }
};

const validatePublicationRequest = (
  displayPath: string,
  workflow: ValueMap,
  requiredInputs: string[],
  report: Report,
): void => {
  const releaseRequest = displayPath.endsWith('release-publication-request.yml');
  validateDispatchInputs(
    displayPath,
    workflow,
    requiredInputs,
    report,
  );
  if (!releaseRequest && uses(workflow).some((value) => value.startsWith('actions/checkout@'))) add(report.mismatches, {
    path: `${displayPath}:uses.actions/checkout`,
    message: 'request workflow must not check out source',
    settingLocation: displayPath,
  });
  if (releaseRequest) {
    for (const [permission, level] of Object.entries(map(workflow.permissions))) {
      if (level === 'write') add(report.mismatches, {
        path: `${displayPath}:permissions.${permission}`,
        message: 'request workflow must not declare write permission',
        settingLocation: displayPath,
      });
    }
  }
  for (const [jobName, jobValue] of Object.entries(map(workflow.jobs))) {
    const job = map(jobValue);
    const permissions = effectivePermissions(workflow, job);
    const entries = releaseRequest
      ? Object.entries(map(job.permissions))
      : ['contents', 'packages'].map((permission) => [permission, permissions[permission]]);
    for (const [permission, level] of entries) {
      if (level === 'write') add(report.mismatches, {
        path: `${displayPath}:jobs.${jobName}.permissions.${permission}`,
        message: releaseRequest
          ? 'request workflow must not have write permission'
          : 'request workflow must not have publication permission',
        settingLocation: displayPath,
      });
    }
  }
};

const validateDispatchInputs = (
  displayPath: string,
  workflow: ValueMap,
  names: string[],
  report: Report,
): void => {
  const inputs = map(map(on(workflow).workflow_dispatch).inputs);
  for (const name of names) {
    if (map(inputs[name]).required !== true) add(report.missingSettings, {
      path: `${displayPath}:on.workflow_dispatch.inputs.${name}`,
      message: `required request input ${name} is missing`,
      settingLocation: displayPath,
    });
  }
};

export { validateCaller, validatePackagePublicationFlow, validatePublicationConcurrency, validatePublicationRequest, validateReleasePublicationFlow };
