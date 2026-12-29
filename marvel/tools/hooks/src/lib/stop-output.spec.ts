/**
 * Stop Output Helper Contract Tests
 *
 * Pins the wire shape MARVEL emits for the Stop hook against the SDK type.
 * Stop is the one event with no `StopHookSpecificOutput` in
 * @anthropic-ai/claude-agent-sdk 0.2.116, so we lean on top-level
 * SyncHookJSONOutput fields. If a future SDK adds a Stop-specific output
 * type, these tests should fail (the typed return won't accept the new
 * required field) — that's the signal to update lib/stop-output.ts.
 */

import type { SyncHookJSONOutput } from '../sdk-types';
import { nudgeStop, quietStop, STOP_OUTPUT_SDK_VERIFIED } from './stop-output';

describe('stop-output helpers', () => {
  // Top-level keys that SyncHookJSONOutput permits (per
  // @anthropic-ai/claude-agent-sdk 0.2.116). If a Stop helper return
  // grows a key not in this list, the SDK won't recognize it and
  // Claude Code will silently ignore the field.
  const SYNC_HOOK_OUTPUT_KEYS = new Set([
    'continue',
    'suppressOutput',
    'stopReason',
    'decision',
    'systemMessage',
    'reason',
    'hookSpecificOutput',
  ]);

  describe('nudgeStop', () => {
    it('returns systemMessage only — Claude stops, user sees the line', () => {
      const out: SyncHookJSONOutput = nudgeStop('Run /marvel-reflect for 3 pending corrections.');
      expect(out.systemMessage).toBe('Run /marvel-reflect for 3 pending corrections.');
      expect(out.decision).toBeUndefined();
      expect(out.reason).toBeUndefined();
      expect(out.stopReason).toBeUndefined();
      for (const key of Object.keys(out)) {
        expect(SYNC_HOOK_OUTPUT_KEYS).toContain(key);
      }
    });
  });

  describe('quietStop', () => {
    it('returns an empty SyncHookJSONOutput (Claude stops, no surface)', () => {
      const out: SyncHookJSONOutput = quietStop();
      expect(out).toEqual({});
    });
  });

  describe('SDK version pin', () => {
    it('documents the SDK version the helpers were verified against', () => {
      // If you bump @anthropic-ai/claude-agent-sdk past this, re-check
      // sdk.d.ts for `StopHookInput` / `SyncHookJSONOutput` / a possible
      // new `StopHookSpecificOutput`. Update this constant once you
      // confirm the helpers still match the contract.
      expect(STOP_OUTPUT_SDK_VERIFIED).toBe('0.2.116');
    });
  });
});
