import { DiagnosticError } from '../../../runtime/diagnostics/failure.mjs';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  downloadVerifiedAsset,
  exportDirectoryToPath,
  installInTemporaryDirectory,
  type ProvisionRequest,
} from '../../../runtime/provisioner/provision-core.js';

export type { ProvisionRequest };

const FAILURE_PREFIX = 'jq-provision-failed';

export function selectAsset(runnerOs: string, runnerArch: string): string {
  const assets: Record<string, Record<string, string>> = {
    Linux: { X64: 'jq-linux-amd64', ARM64: 'jq-linux-arm64' },
    macOS: { X64: 'jq-macos-amd64', ARM64: 'jq-macos-arm64' },
    Windows: { X64: 'jq-windows-amd64.exe' },
  };
  const asset = assets[runnerOs]?.[runnerArch];
  if (!asset) throw new DiagnosticError(`${FAILURE_PREFIX}: unsupported runner ${runnerOs}/${runnerArch}`);
  return asset;
}

export async function provisionJq(request: ProvisionRequest): Promise<string> {
  const { version, runnerOs, runnerArch, tempRoot, fetchAsset } = request;
  if (!/^\d+\.\d+(?:\.\d+)?$/.test(version)) {
    throw new DiagnosticError(`${FAILURE_PREFIX}: invalid exact version`, { diagnostics: { stage: 'version-validation', field: 'version', expected: 'exact-numeric-version', observed: 'invalid exact version' } });
  }
  const asset = selectAsset(runnerOs, runnerArch);
  const releaseUrl = `https://github.com/jqlang/jq/releases/download/jq-${version}`;
  const binary = await downloadVerifiedAsset({
    fetchAsset,
    checksumUrl: `${releaseUrl}/sha256sum.txt`,
    assetUrl: `${releaseUrl}/${asset}`,
    asset,
    failurePrefix: FAILURE_PREFIX,
  });

  return installInTemporaryDirectory(tempRoot, 'ci-jq-', FAILURE_PREFIX, async (directory) => {
    const installed = path.join(directory, runnerOs === 'Windows' ? 'jq.exe' : 'jq');
    await writeFile(installed, binary, { mode: 0o700 });
    if (runnerOs !== 'Windows') await chmod(installed, 0o755);
    return installed;
  });
}

export async function provisionJqOnPath(request: ProvisionRequest, githubPath: string): Promise<string> {
  const installed = await provisionJq(request);
  return exportDirectoryToPath(installed, githubPath, FAILURE_PREFIX);
}
