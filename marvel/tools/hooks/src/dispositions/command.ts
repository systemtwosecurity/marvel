import { isRepoName } from '../events/contract';
import { emitReviewDispositions, settleTelemetry, type EmitDeps, type ReviewDispositionInput } from '../events/emit';
import { retroWindowStart, toDispositionRows } from '../lib/retro-collector';
import { buildDispositionSection, parseDisposition, type DispositionRow } from '../lib/retro-dispositions';
import { collectReviews, runGh, type GhRunner } from '../lib/retro-github';
import { isDay, MAX_WINDOW_DAYS } from '../metric/command';

export const DISPOSITIONS_USAGE =
  'Usage: cli.cjs dispositions [--from YYYY-MM-DD --to YYYY-MM-DD] [--repo owner/name] [--emit]';

/** The weekly retro's window: the seven days before now, counted from the day they start. */
const DEFAULT_WINDOW_DAYS = 7;

export interface DispositionsOptions {
  from: string;
  to: string;
  repo?: string;
  emit: boolean;
}

export interface DispositionsDeps {
  gh?: GhRunner;
  emit?: EmitDeps;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}

export function parseDispositionsArgs(args: string[], now: Date): DispositionsOptions {
  let from: string | undefined;
  let to: string | undefined;
  let repo: string | undefined;
  let emit = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--emit') {
      emit = true;
    } else if (flag === '--from') {
      from = args[(index += 1)];
    } else if (flag === '--to') {
      to = args[(index += 1)];
    } else if (flag === '--repo') {
      repo = args[(index += 1)];
      if (!isRepoName(repo ?? '')) throw new Error('--repo needs owner/name');
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if ((from === undefined) !== (to === undefined)) throw new Error('Give both --from and --to, or neither');
  const window =
    from === undefined || to === undefined
      ? { from: retroWindowStart(now.toISOString(), DEFAULT_WINDOW_DAYS), to: now.toISOString().slice(0, 10) }
      : { from, to };
  if (!isDay(window.from) || !isDay(window.to)) throw new Error('--from and --to each need a YYYY-MM-DD date');
  if (window.from > window.to) throw new Error('--from must not be after --to');
  const windowDays = (Date.parse(window.to) - Date.parse(window.from)) / 86_400_000 + 1;
  if (windowDays > MAX_WINDOW_DAYS) {
    throw new Error(`The window is ${windowDays} days; the longest allowed is ${MAX_WINDOW_DAYS} days`);
  }
  return { ...window, emit, ...(repo ? { repo } : {}) };
}

function toEventInput(repo: string, row: DispositionRow): ReviewDispositionInput[] {
  const { reply } = row;
  if (!reply?.id || !reply.createdAt || row.findingId === undefined) return [];
  const { disposition, reason, fromMarker } = parseDisposition(reply.body);
  return [
    {
      repo,
      pr: row.pr,
      findingCommentId: row.findingId,
      replyCommentId: reply.id,
      bot: row.bot ?? 'unknown',
      severity: row.severity ?? 'unknown',
      disposition,
      ...(reason ? { reason } : {}),
      replier: reply.author,
      fromMarker,
      repliedAt: reply.createdAt,
    },
  ];
}

function resolveRepo(options: DispositionsOptions, gh: GhRunner, env: NodeJS.ProcessEnv): string {
  if (options.repo) return options.repo;
  const found =
    env.GITHUB_REPOSITORY || gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  if (!isRepoName(found)) throw new Error(`The repository "${found}" is not owner/name; pass --repo owner/name`);
  return found;
}

export interface DispositionsResult {
  output: string;
  /** Endpoints whose read failed: the report is missing their findings. */
  skippedEndpoints: string[];
}

/**
 * Reads GitHub only. With `--emit` it also queues one event per replied finding; the caller waits for
 * `settleTelemetry` before it exits.
 */
export function runDispositions(args: string[], deps: DispositionsDeps = {}): DispositionsResult {
  const now = (deps.now ?? (() => new Date()))();
  const options = parseDispositionsArgs(args, now);
  const gh = deps.gh ?? runGh;
  const repo = resolveRepo(options, gh, deps.env ?? process.env);
  const { findings, skippedEndpoints } = collectReviews(repo, { start: options.from, end: options.to }, gh, deps.warn);
  const rows = toDispositionRows(findings);
  const lines = [
    `# Review dispositions: ${repo}, PRs merged ${options.from} to ${options.to}`,
    '',
    ...(skippedEndpoints.length > 0 ? [`PARTIAL RESULT: could not read ${skippedEndpoints.join(', ')}`, ''] : []),
    ...(rows.length > 0 ? buildDispositionSection(rows) : ['No inline review findings on PRs merged in the window.', '']),
  ];
  if (options.emit) {
    const queued = emitReviewDispositions(
      rows.flatMap((row) => toEventInput(repo, row)),
      deps.emit,
    );
    lines.push(`Queued ${queued} marvel_review_disposition events.`, '');
  }
  return { output: lines.join('\n'), skippedEndpoints };
}

export interface DispositionsCommandRun {
  stdout: string;
  stderr: string;
  exitCode: 0 | 1;
}

/**
 * The `dispositions` command as the CLI runs it: the report, then a wait for its events to reach PostHog. A report
 * missing an endpoint, or events PostHog may not have received, exits 1 so a scheduled run shows the gap.
 */
export async function dispositionsCommand(
  args: string[],
  deps: DispositionsDeps = {},
): Promise<DispositionsCommandRun> {
  let stdout = '';
  const problems: string[] = [];
  try {
    const result = runDispositions(args, deps);
    stdout = result.output;
    if (result.skippedEndpoints.length > 0) {
      problems.push(
        `Could not read ${result.skippedEndpoints.length} GitHub endpoint(s), so the report is incomplete: ${result.skippedEndpoints.join(', ')}`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    problems.push(`${message}\n${DISPOSITIONS_USAGE}`);
  }
  if (!(await settleTelemetry())) {
    problems.push('The marvel_review_disposition events did not all reach PostHog before the wait ended; run it again.');
  }
  return {
    stdout,
    stderr: problems.map((problem) => `${problem}\n`).join(''),
    exitCode: problems.length > 0 ? 1 : 0,
  };
}
