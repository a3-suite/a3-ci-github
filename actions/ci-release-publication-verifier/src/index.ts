import { completeFailure, FailureContext } from '../../../runtime/diagnostics/failure.mjs';
import { GithubReadOnlyClient, observeBefore, verifyAfter, saveObservation } from '../../../runtime/release-publication/observation';
import { sha256, readBytes, fail, releaseErrorMessage } from '../../../runtime/release-publication/io';
import { actionInput, actionOutputPath, appendActionOutputs } from '../../../runtime/release-publication/action-io';

export const run = async (): Promise<void> => {
  const diagnostic = new FailureContext('ci-release-publication-verifier', 'release-publication-verifier');
  try {
    const outputPath = actionOutputPath();
    diagnostic.confirmed();
    diagnostic.at('authority-input', {"input": "authority-path-and-repository"});
    const options = { authorityPath: actionInput('authority-path'), repository: actionInput('repository'), handoffRoot: actionInput('handoff-root', { required: false }) };
    const client = new GithubReadOnlyClient(process.env.GH_TOKEN);
    const operation = actionInput('operation', { required: false });
    let outputs: Record<string, string>;
    if (operation === 'observe-before') {
      const filename = actionInput('observation-path');
    diagnostic.confirmed();
    diagnostic.at('remote-observe-before', {"input": "handoff-root"});
      const before = await observeBefore(options, client);
    diagnostic.confirmed();
    diagnostic.at('observation-write', {"output": "observation-path"});
    diagnostic.writeState = 'write-may-be-partial';
      saveObservation(filename, before);
      diagnostic.retainedEvidence = 'configured-observation-path';
      outputs = { status: 'success', 'observation-path': filename, 'observation-digest': sha256(readBytes(filename)) };
    } else if (operation === 'verify-after') {
    diagnostic.confirmed();
    diagnostic.at('remote-verify-after', {"input": "receipt-readback-and-pre-observation"});
      const result = await verifyAfter({ ...options, receiptPath: actionInput('receipt-path'), readbackPath: actionInput('readback-path'), beforePath: actionInput('observation-path') }, client);
      outputs = { status: 'success', 'release-remote-identity': result.receipt.release_id, 'publish-receipt': JSON.stringify(result.receipt), 'readback-evidence': JSON.stringify(result.evidence) };
    } else fail('operation-invalid');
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
