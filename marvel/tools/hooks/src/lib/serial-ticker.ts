/**
 * Wraps recurring async work for a timer: a tick that finds the previous run still in flight
 * starts nothing, and a run that rejects goes to `onError` instead of surfacing as unhandled.
 */
export function serialTicker(
  run: () => Promise<void>,
  onError: (error: unknown) => void,
): () => void {
  let inFlight: Promise<void> | null = null;
  const runReporting = async (): Promise<void> => {
    try {
      await run();
    } catch (error) {
      onError(error);
    }
  };
  return () => {
    if (inFlight) return;
    inFlight = runReporting().finally(() => {
      inFlight = null;
    });
  };
}
