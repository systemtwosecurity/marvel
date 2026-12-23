/**
 * Stop Hook Output Helpers
 *
 * Centralizes the wire shape MARVEL emits for the Stop hook. Stop is the one
 * SDK event that has NO `StopHookSpecificOutput` (verified against
 * @anthropic-ai/claude-agent-sdk 0.2.116 — see `sdk.d.ts` near
 * `StopHookInput`). The SDK's `SyncHookJSONOutput` only exposes top-level
 * fields for Stop:
 *
 *   - `decision?: 'approve' | 'block'` (legacy union — controls whether
 *     Claude actually stops or is re-prompted)
 *   - `reason?: string`              — primary text shown to the model
 *   - `stopReason?: string`          — Stop-specific alias for `reason`
 *   - `systemMessage?: string`       — text shown to the user
 *   - `continue?: boolean`           — global halt for the entire turn
 *
 * Why both `reason` and `stopReason`:
 *   The official hooks reference treats `stopReason` as the Stop-specific
 *   surface for the same string. Setting both is forward-compatible if the
 *   SDK ever introduces a `StopHookSpecificOutput` that prefers
 *   `stopReason`, or deprecates `reason` for non-Stop events. The cost is
 *   one extra string in the JSON; the benefit is that we don't go silent
 *   after an SDK upgrade we didn't notice.
 *
 * When the SDK *does* add a Stop-specific output type, update this file in
 * one place and every Stop handler picks it up.
 */

import type { SyncHookJSONOutput } from '../sdk-types';

/**
 * SDK version we last verified the Stop output contract against. If you bump
 * @anthropic-ai/claude-agent-sdk past this, re-check `StopHookInput` /
 * `SyncHookJSONOutput` and update this constant + the helpers below if a
 * Stop-specific output type has shipped.
 */
export const STOP_OUTPUT_SDK_VERIFIED = '0.2.116' as const;

/**
 * Build a Stop hook response that lets Claude stop normally but surfaces a
 * status line to the user (visible in transcript / UI, not in the model's
 * context).
 *
 * Use for the "nudge" tier where the run is done but we want the user to
 * notice something (e.g. "N pending corrections, run /marvel-reflect").
 */
export function nudgeStop(systemMessage: string): SyncHookJSONOutput {
  return { systemMessage };
}

/**
 * Build an empty Stop response — Claude stops, no message surfaced.
 * Equivalent to returning `{}` directly; exists as a named export so
 * intent is explicit at call sites.
 */
export function quietStop(): SyncHookJSONOutput {
  return {};
}
