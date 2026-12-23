/**
 * UserPromptExpansion Hook Handler
 *
 * Blocks a typed command that the project flow gate holds back; the Skill tool path is gated in
 * pre-tool-use.
 */

import type { SyncHookJSONOutput, UserPromptExpansionHookInput } from '../sdk-types';
import { buildHookContext, logDebug } from '../lib/logger';
import { projectFlowBlockReason } from '../lib/project-flow-gate';

export function handleUserPromptExpansion(
  input: UserPromptExpansionHookInput,
): SyncHookJSONOutput {
  const fields = {
    expansionType: input.expansion_type,
    commandName: input.command_name,
    commandSource: input.command_source,
  };
  logDebug('[user-prompt-expansion]', {
    ...buildHookContext('user-prompt-expansion', input),
    ...fields,
  });

  const reason = projectFlowBlockReason(input.transcript_path, input.command_name);
  return reason ? { decision: 'block', reason } : {};
}
