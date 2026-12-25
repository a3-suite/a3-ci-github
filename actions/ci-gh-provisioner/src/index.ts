import { runProvisionAction } from '../../../runtime/provisioner/provision-action.js';
import { provisionGhOnPath } from './provision.js';

if (process.env.GITHUB_ACTIONS === 'true') runProvisionAction({ tool: 'gh', provisionOnPath: provisionGhOnPath });
