import { collectFixRounds, type FixRoundOptions, type FixRoundSource } from './fix-rounds';
import { createGhSource } from './github';
import { renderFixRoundReport } from './report';

export const METRIC_USAGE =
  'Usage: cli.cjs metric --from YYYY-MM-DD --to YYYY-MM-DD [--limit N] [--json] [--compare-verdict-sources]';

export const MAX_WINDOW_DAYS = 92;

export function isDay(value: string | undefined): value is string {
  if (value === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function parseMetricArgs(args: string[]): FixRoundOptions & { json: boolean } {
  let from: string | undefined;
  let to: string | undefined;
  let limit: number | undefined;
  let json = false;
  let compareVerdictSources = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--json') {
      json = true;
    } else if (flag === '--compare-verdict-sources') {
      compareVerdictSources = true;
    } else if (flag === '--from') {
      from = args[(index += 1)];
    } else if (flag === '--to') {
      to = args[(index += 1)];
    } else if (flag === '--limit') {
      const value = args[(index += 1)] ?? '';
      if (!/^[1-9]\d*$/.test(value)) throw new Error(`--limit needs a positive whole number`);
      limit = Number(value);
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!isDay(from) || !isDay(to)) throw new Error('--from and --to each need a YYYY-MM-DD date');
  if (from > to) throw new Error('--from must not be after --to');
  const windowDays = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  if (windowDays > MAX_WINDOW_DAYS) {
    throw new Error(
      `The window ${from} to ${to} is ${windowDays} days; the longest allowed is ${MAX_WINDOW_DAYS} days`,
    );
  }
  return { from, to, limit, json, ...(compareVerdictSources ? { compareVerdictSources } : {}) };
}

/** Read-only: every GitHub call is a query. */
export function runMetric(args: string[], source: FixRoundSource = createGhSource()): string {
  const { json, ...options } = parseMetricArgs(args);
  const report = collectFixRounds(options, source);
  return json ? `${JSON.stringify(report, null, 2)}\n` : renderFixRoundReport(report);
}
