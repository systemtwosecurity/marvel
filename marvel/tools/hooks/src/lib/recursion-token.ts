import { randomUUID } from 'crypto';

/**
 * Per-process random token issued at module load. The LLM race gate places
 * this exact token into the spawned `claude -p` child env so its inner
 * MARVEL hooks short-circuit instead of looping. An external process
 * exporting `MARVEL_SECURITY_EVAL=1` (or any other guess) WILL NOT match,
 * so they cannot disable the gate.
 */
export const MARVEL_RECURSION_TOKEN = `mr_${randomUUID()}`;
