/**
 * The linear-time check for code that matches text an agent or an author controls: the Bash
 * gate's rules and lesson trigger patterns. It times an adversarial input at a size and at a
 * multiple of it and compares medians: a linear matcher grows by about the multiple and a
 * quadratic one by its square, whatever the runner's speed.
 *
 * The clock is this thread's CPU time, not wall time: a loaded machine preempts calls, and a
 * preempted call would count time it never ran, more often on the longer call. On some Linux
 * machines that clock jumps by up to a scheduler tick at a time, so one short call can read 0 ms:
 * each timing keeps calling until the clock has passed 5 of its largest steps, which keeps the
 * rounding under 20%. The calls alternate two copies of the input that differ by a suffix,
 * because a matcher may keep the last input it parsed, and the same input twice in a row would
 * time that cache.
 */

// A loaded machine can give linear code a ratio of more than twice the ideal 4, so the limit sits
// well above 4 and below the quadratic 16.
export const LINEAR_GROWTH_LIMIT = 12;
// Where the matcher is a small share of a call, a quadratic rule can read under that limit at 4x.
// Those families compare a size with 16x it, where linear code gives about 16 and the quadratic
// share dominates the call. The limit keeps the factor of 3 over linear that 12 keeps over 4.
export const WIDE_MULTIPLE = 16;
export const WIDE_LINEAR_GROWTH_LIMIT = 4 * LINEAR_GROWTH_LIMIT;

const threadCpuMs = (): number => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

const largestClockStepMs = (): number => {
  let step = 0;
  for (let sample = 0; sample < 5; sample++) {
    const start = threadCpuMs();
    let now = start;
    while (now === start) now = threadCpuMs();
    step = Math.max(step, now - start);
  }
  return step;
};

/**
 * The call returned so fast that 100,000 of them did not move the clock past its floor. A gate
 * rule never does this; a regular expression that matches at the first character does.
 */
export class TooFastToTime extends Error {}

export const repeated =
  (unit: string) =>
  (size: number): string =>
    `${unit.repeat(Math.ceil(size / unit.length))}zzz`;

export type GrowthRatio = (
  build: (size: number) => string,
  size: number,
  multiple?: number,
) => number;

/** How much longer `call` takes on `build(multiple * size)` than on `build(size)`. */
export function growthRatioOf(call: (input: string) => void): GrowthRatio {
  const cpuFloorMs = Math.max(2, 5 * largestClockStepMs());
  const msPerCall = (input: string): number => {
    const copies = [`${input} a`, `${input} b`];
    const started = threadCpuMs();
    let calls = 0;
    let elapsed = 0;
    while (elapsed < cpuFloorMs) {
      if (calls === 100_000)
        throw new TooFastToTime(`thread CPU clock passed ${elapsed} ms in ${calls} calls`);
      call(copies[calls % 2]);
      calls++;
      elapsed = threadCpuMs() - started;
    }
    return elapsed / calls;
  };
  return (build, size, multiple = 4) => {
    const small = build(size);
    const large = build(multiple * size);
    call(small);
    call(large);
    const smallMs: number[] = [];
    const largeMs: number[] = [];
    for (let run = 0; run < 5; run++) {
      smallMs.push(msPerCall(small));
      largeMs.push(msPerCall(large));
    }
    const median = (ms: number[]): number => ms.sort((a, b) => a - b)[2];
    return median(largeMs) / median(smallMs);
  };
}
