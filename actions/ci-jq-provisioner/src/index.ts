import { runProvisionAction } from '../../../runtime/provisioner/provision-action.js';
import { provisionJqOnPath } from './provision.js';

if (process.env.GITHUB_ACTIONS === 'true') runProvisionAction({ tool: 'jq', provisionOnPath: provisionJqOnPath });
