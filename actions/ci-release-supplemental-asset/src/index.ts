import { completeFailure, FailureContext } from '../../../runtime/diagnostics/failure.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { runSupplemental } from '../../../runtime/release-publication/supplemental';
import { releaseErrorMessage } from '../../../runtime/release-publication/io';
import { actionInput, actionOutputPath, appendActionOutputs } from '../../../runtime/release-publication/action-io';

export const run = (): void => {
  const diagnostic = new FailureContext('ci-release-supplemental-asset', 'release-supplemental-asset');
  try {
    const outputPath = actionOutputPath();
    const outputDirectory = actionInput('output-directory');
    diagnostic.confirmed();
    diagnostic.at('supplemental-operation', {"input": "operation-authority-snapshot-and-builds"});
    runSupplemental({
      operation: actionInput('operation'), sourceRoot: actionInput('source-root', { required: false }) || '.',
      authorityPath: actionInput('authority-path'), snapshotPath: actionInput('snapshot-path'),
      standardBuildRoot: actionInput('standard-build-root'), supplementalBuildRoot: actionInput('supplemental-build-root', { required: false }),
      outputDirectory,
      installerRoot: fs.existsSync(path.join(import.meta.dirname, 'installer')) ? path.join(import.meta.dirname, 'installer') : path.resolve(import.meta.dirname, '../../../runtime/installer'),
    });
    diagnostic.confirmed();
    diagnostic.retainedEvidence = 'configured-output-directory';
    diagnostic.at('output-write', {"output": "GITHUB_OUTPUT"});
    diagnostic.writeState = 'write-may-be-partial';
    appendActionOutputs(outputPath, { status: 'success', 'output-directory': outputDirectory });
  } catch (error: unknown) {
    diagnostic.report(error);
    completeFailure(releaseErrorMessage(error), 1);
  }
};
if (process.env.GITHUB_ACTIONS === 'true') run();
