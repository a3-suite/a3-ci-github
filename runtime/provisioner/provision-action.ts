import { completeFailure, DiagnosticError, FailureContext, safeErrorReason } from '../diagnostics/failure.mjs';
import { publicRequestId } from '../diagnostics/request-id.js';
import { provisionWriteState, type ProvisionRequest } from './provision-core.js';

export type ProvisionActionTool = {
  tool: string;
  provisionOnPath: (request: ProvisionRequest, githubPath: string) => Promise<string>;
};

const provision = async ({ tool, provisionOnPath }: ProvisionActionTool, diagnostic: FailureContext): Promise<void> => {
  const version = process.env[`INPUT_${tool.toUpperCase()}-VERSION`] ?? '';
  const runnerOs = process.env.RUNNER_OS ?? '';
  const runnerArch = process.env.RUNNER_ARCH ?? '';
  const tempRoot = process.env.RUNNER_TEMP ?? '';
  const githubPath = process.env.GITHUB_PATH ?? '';
  if (!tempRoot || !githubPath) throw new DiagnosticError(`${tool}-provision-failed: runner paths unavailable`, { diagnosticCode: `${tool}-provision-failed-runner-paths-unavailable` });

  diagnostic.confirmed();
  diagnostic.at('download-verify-install', { input: 'exact-version', tool });
  await provisionOnPath({
    version, runnerOs, runnerArch, tempRoot,
    fetchAsset: async (url) => {
      diagnostic.at('asset-download', { input: 'provider-release-asset' });
      const response = await fetch(url);
      if (!response.ok) throw new DiagnosticError('provider-download-failed', { diagnostics: { 'http-status': response.status, method: 'GET', 'request-id': publicRequestId(response.headers.get('x-github-request-id')) } });
      return Buffer.from(await response.arrayBuffer());
    },
  }, githubPath);
};

export const runProvisionAction = (tool: ProvisionActionTool): void => {
  const diagnostic = new FailureContext(`ci-${tool.tool}-provisioner`, 'provision');
  provision(tool, diagnostic).catch((error: unknown) => {
    diagnostic.writeState = provisionWriteState(error);
    diagnostic.report(error);
    completeFailure(safeErrorReason(error), 1);
  });
};
