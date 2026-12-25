import { completeFailure, FailureContext } from '../../../runtime/diagnostics/failure.mjs';
import { decodePlatformManifest } from './platform-manifest-decoder';
import { assembleRelease } from '../../../runtime/release-publication/assembly';
import { releaseErrorMessage } from '../../../runtime/release-publication/io';
import { actionInput, actionOutputPath, appendActionOutputs } from '../../../runtime/release-publication/action-io';

export const run = async (): Promise<void> => {
  const diagnostic = new FailureContext('ci-release-assembly', 'release-assembly');
  try {
    const outputPath = actionOutputPath();
    const outputRoot = actionInput('output-directory');
    diagnostic.confirmed();
    diagnostic.at('assembly-validation', {"input": "authority-snapshot-platform-build-and-supplemental"});
    const assembly = assembleRelease({
      repository: actionInput('repository'), authorityPath: actionInput('authority-path'), snapshotPath: actionInput('snapshot-path'),
      platformManifestPath: actionInput('platform-manifest-path', { required: false }), platformMatrix: actionInput('platform-matrix', { required: false, singleLine: false }),
      buildRoot: actionInput('build-root', { required: false }), supplementalRoot: actionInput('supplemental-root', { required: false }), skillsSourceRoot: actionInput('skills-source-root', { required: false }), outputRoot,
    }, decodePlatformManifest);
    diagnostic.retainedEvidence = 'configured-output-directory/assembly.json';
    const outputs = { status: 'success', 'release-handoff': outputRoot, 'asset-digest': assembly.asset_digest };
    diagnostic.confirmed();
    diagnostic.at('output-write', {"output": "GITHUB_OUTPUT"});
    diagnostic.writeState = 'write-may-be-partial';
    appendActionOutputs(outputPath, outputs);
  } catch (error: unknown) {
    diagnostic.report(error);
    completeFailure(releaseErrorMessage(error), 1);
  }
};
if (process.env.GITHUB_ACTIONS === 'true') void run();
