import { DiagnosticError } from '../../../runtime/diagnostics/failure.mjs';
import { execFile } from 'node:child_process';
import { chmod, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  downloadVerifiedAsset,
  exportDirectoryToPath,
  installInTemporaryDirectory,
  type ProvisionRequest,
} from '../../../runtime/provisioner/provision-core.js';

export type { ProvisionRequest };

const FAILURE_PREFIX = 'gh-provision-failed';

export function selectAsset(version: string, runnerOs: string, runnerArch: string): string {
  const platforms: Record<string, Record<string, string>> = {
    Linux: { X64: 'linux_amd64', ARM64: 'linux_arm64' },
  };
  const platform = platforms[runnerOs]?.[runnerArch];
  if (!platform) throw new DiagnosticError(`${FAILURE_PREFIX}: unsupported runner ${runnerOs}/${runnerArch}`);
  return `gh_${version}_${platform}.tar.gz`;
}

function extractMember(archivePath: string, destination: string, member: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('tar', ['-xzf', archivePath, '-C', destination, '--strip-components=2', member], (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

const installGh = (archive: Buffer, asset: string, tempRoot: string): Promise<string> =>
  installInTemporaryDirectory(tempRoot, 'ci-gh-', FAILURE_PREFIX, async (directory) => {
    const archivePath = path.join(directory, 'gh-release.tar.gz');
    const installed = path.join(directory, 'gh');
    await writeFile(archivePath, archive, { mode: 0o600 });
    await extractMember(archivePath, directory, `${asset.replace(/\.tar\.gz$/, '')}/bin/gh`);
    await chmod(installed, 0o755);
    await unlink(archivePath);
    return installed;
  });

export async function provisionGh(request: ProvisionRequest): Promise<string> {
  const { version, runnerOs, runnerArch, tempRoot, fetchAsset } = request;
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new DiagnosticError(`${FAILURE_PREFIX}: invalid exact version`, { diagnostics: { stage: 'version-validation', field: 'version', expected: 'exact-numeric-version', observed: 'invalid exact version' } });
  }
  const asset = selectAsset(version, runnerOs, runnerArch);
  const releaseUrl = `https://github.com/cli/cli/releases/download/v${version}`;
  const archive = await downloadVerifiedAsset({
    fetchAsset,
    checksumUrl: `${releaseUrl}/gh_${version}_checksums.txt`,
    assetUrl: `${releaseUrl}/${asset}`,
    asset,
    failurePrefix: FAILURE_PREFIX,
  });

  return installGh(archive, asset, tempRoot);
}

export async function provisionGhOnPath(request: ProvisionRequest, githubPath: string): Promise<string> {
  const installed = await provisionGh(request);
  return exportDirectoryToPath(installed, githubPath, FAILURE_PREFIX);
}
