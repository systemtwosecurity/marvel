/**
 * Timeout Command Detection
 *
 * Checks whether GNU `timeout` (or `gtimeout` on macOS) is available.
 * Used to warn macOS users who lack timeout protection for stdin reads.
 */

import { spawnSync } from "child_process";

export interface TimeoutCommandStatus {
  available: boolean;
}

/**
 * Check if a timeout command (timeout or gtimeout) is available on macOS.
 *
 * Only meaningful on darwin — returns `{ available: true }` on other platforms
 * since Linux ships with GNU coreutils by default.
 */
export function checkTimeoutCommand(): TimeoutCommandStatus {
  if (process.platform !== "darwin") {
    return { available: true };
  }

  for (const cmd of ["timeout", "gtimeout"]) {
    const result = spawnSync("which", [cmd], {
      stdio: "pipe",
      timeout: 2000,
    });
    if (result.status === 0) {
      return { available: true };
    }
  }

  return { available: false };
}
