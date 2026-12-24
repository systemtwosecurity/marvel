import { isReviewSummary } from '../lib/retro-collector';
import { repoConfig, reviewBotLogin } from '../repo/config';

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT']);
const TOP_FAILING_JOBS = 15;

const PULL_DETAIL_BATCH = 20;
const CHECK_SUITE_BATCH = 40;
const COMMENT_REVISION_BATCH = 15;
const VERDICT_COMMIT_BATCH = 10;

export const KNOWN_APPROXIMATIONS: readonly string[] = [
  'A cancelled run hides a failure when the fix lands first (cancel-in-progress), so ci_fix undercounts.',
  'REST returns only the latest attempt of a rerun, so a failure that passed on rerun is not seen.',
  'A later head SHA may be a rebase rather than a fix.',
  'A blocking bot verdict followed by a push is counted without confirming the push addressed it, so review_fix_bot is an upper bound.',
  'Only the first 100 commits, 50 reviews and 50 comments of a pull request are read.',
  'CI runs are matched to a pull request by head branch name within its created-to-merged window.',
];

export interface PullDetail {
  number: number;
  createdAt: string;
  mergedAt: string;
  headRefName: string;
  headRefOid: string;
  author: { login: string; isBot: boolean } | null;
  commits: { oid: string; committedDate: string }[];
  reviews: { state: string; submittedAt: string | null; authorIsBot: boolean }[];
  comments: { id: string; authorLogin: string | null; createdAt: string; body: string }[];
}

/** Conclusions are upper case in both shapes (`FAILURE`, `TIMED_OUT`, `CANCELLED`, ...). */
export interface CiRun {
  headBranch: string;
  headSha: string;
  conclusion: string | null;
  createdAt: string;
  checkSuiteId: string;
}

export interface CheckRun {
  name: string;
  conclusion: string | null;
}

export interface CommentRevision {
  editedAt: string;
  /** Null when GitHub has pruned the revision's text. */
  body: string | null;
}

/** The latest verdict check on one commit. */
export interface VerdictCheck {
  blocking: number;
}

export type VerdictSource = 'check' | 'comment';

/** What one reading of the bot verdict says about a pull request. */
export interface BotVerdict {
  reviewFixBot: boolean;
  mergedWithVerdictBlocking: boolean;
}

/** The read-only GitHub boundary. `github.ts` is the real one; specs pass recorded data. */
export interface FixRoundSource {
  repository(): string;
  mergedPulls(day: string): { number: number; mergedAt: string }[];
  pullDetails(numbers: number[]): PullDetail[];
  ciRuns(day: string): CiRun[];
  checkRuns(checkSuiteIds: string[]): Record<string, CheckRun[]>;
  commentRevisions(commentIds: string[]): Record<string, CommentRevision[]>;
  /** The verdict check of each commit that has one, keyed by commit oid. A source without it reads comments only. */
  verdictChecks?(commitOids: string[]): Record<string, VerdictCheck>;
  /** The description check and its workflow's runs created that day. A source without it reports no description figures. */
  descriptionCheck?: { name: string; runs(day: string): CiRun[] };
  /** One sentence for each read so far that GitHub answered with fewer results than exist. */
  incompleteReads(): string[];
}

/** Thrown by a source that stops before its rate limit runs out. */
export class SourceBudgetExhausted extends Error {}

export interface PullEvidence {
  pull: PullDetail;
  runs: (CiRun & { jobs: CheckRun[] })[];
  summaryRevisions: { at: string; body: string }[];
  /** Keyed by commit oid; commits without a verdict check are absent. */
  verdictChecks?: Record<string, VerdictCheck>;
}

export interface PullClassification {
  number: number;
  botAuthored: boolean;
  ciFix: boolean;
  reviewFixHuman: boolean;
  reviewFixBot: boolean;
  mergedWithCiFailedOnFinal: boolean;
  mergedWithVerdictBlocking: boolean;
  /** Jobs that failed in a required-check failure on a head that was later replaced. */
  ciFixFailingJobs: string[];
}

/** A classification plus the verdict readings it chose between. */
export interface ClassifiedPull extends PullClassification {
  verdictSource: VerdictSource;
  /** Null when the pull request has no verdict check on any of its commits. */
  checkVerdict: BotVerdict | null;
  /** Null when the pull request has no review summary comment. */
  commentVerdict: BotVerdict | null;
}

export interface Tally {
  count: number;
  share: number;
}

export interface FixRoundFigures {
  n: number;
  ciFix: Tally;
  reviewFixHuman: Tally;
  reviewFixBot: Tally;
  either: Tally;
  neither: Tally;
  mergedWithCiFailedOnFinal: number[];
  mergedWithVerdictBlocking: number[];
}

export interface FixRoundOptions {
  from: string;
  to: string;
  limit?: number;
  compareVerdictSources?: boolean;
}

export interface VerdictSourceTotals {
  check: number;
  comment: number;
  byPull: { number: number; source: VerdictSource }[];
}

export interface VerdictComparison {
  /** Pull requests with both a verdict check and a summary comment. */
  compared: number;
  disagreements: { number: number; check: BotVerdict; comment: BotVerdict }[];
}

export interface FixRoundReport {
  repository: string;
  window: { from: string; to: string };
  limit: number | null;
  truncated: boolean;
  mergedRange: { earliest: string; latest: string } | null;
  all: FixRoundFigures;
  excludingBots: FixRoundFigures;
  botAuthored: number;
  ciFixByJob: { job: string; pulls: number }[];
  partial: string[];
  approximations: readonly string[];
  /** Present only once some pull request has a verdict check, so earlier reports keep their exact shape. */
  verdictSources?: VerdictSourceTotals;
  /** Present only with `compareVerdictSources`. */
  verdictComparison?: VerdictComparison;
  /** Present only when the source lists the description check's runs. */
  descriptionCheck?: DescriptionCheckFigures;
  /** Present only once some pull request has a verdict check. */
  convergence?: ConvergenceFigures;
}

export const REVIEW_ROUND_DEFINITION =
  'A review round is one review-bot verdict check on a commit of the pull request; it passed in the first round whose verdict had no blocking finding.';
const MANY_ROUNDS = 5;

/** How many review rounds merged pull requests took to pass, counted over those with a verdict check. */
export interface ConvergenceFigures {
  reviewed: number;
  unreviewed: number;
  passedFirstRound: Tally;
  /** Passed in round five or later, or had five or more rounds and never passed. */
  fiveOrMoreRounds: Tally;
  neverPassed: Tally;
  /** Over the pull requests that passed; null when none did. */
  meanRoundsToPass: number | null;
}

/** Merged pull requests whose description check failed on some head or some edit of the description. */
export interface DescriptionCheckFigures {
  check: string;
  n: number;
  failed: Tally;
  failedPulls: number[];
}

const time = (iso: string): number => Date.parse(iso);

export function blockingFindings(commentBody: string): number {
  const bot = repoConfig().reviewBot;
  if (bot === null) return 0;
  const verdict = new RegExp(String.raw`\*\*${bot.labels.verdict}\*\*: ([^\n]*)`).exec(commentBody)?.[1] ?? '';
  return Number(new RegExp(bot.verdictCount).exec(verdict)?.[1] ?? 0);
}

function requiredCheckFailed(run: PullEvidence['runs'][number]): boolean {
  const { requiredCheck } = repoConfig().ci;
  return (
    FAILED_CONCLUSIONS.has(run.conclusion ?? '') &&
    run.jobs.some((job) => job.name === requiredCheck && FAILED_CONCLUSIONS.has(job.conclusion ?? ''))
  );
}

/** Reads the JSON block of a verdict check's `output.summary`; null for any other text. */
export function parseVerdictSummary(summary: string | null): VerdictCheck | null {
  const block = /```json\n([^\n]+)\n```/.exec(summary ?? '')?.[1];
  if (block === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(block);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const { blocking } = record;
  const key = repoConfig().reviewBot?.verdictKey;
  if (key === undefined || record[key] !== 1 || typeof blocking !== 'number') return null;
  return Number.isInteger(blocking) && blocking >= 0 ? { blocking } : null;
}

/** The pull request's commits that carry a verdict check, oldest first. */
function checkedCommits(pull: PullDetail, checks: Record<string, VerdictCheck>): string[] {
  const oids = [...new Set([...pull.commits.map((commit) => commit.oid), pull.headRefOid])];
  return oids.filter((oid) => checks[oid] !== undefined);
}

/** A blocking check on a head that a later head replaced is a fix round; one on the final head merged blocking. */
function readChecks(pull: PullDetail, checks: Record<string, VerdictCheck>): BotVerdict | null {
  const checked = checkedCommits(pull, checks);
  if (checked.length === 0) return null;
  const blocking = (oid: string): boolean => (checks[oid]?.blocking ?? 0) > 0;
  return {
    reviewFixBot: checked.some((oid) => oid !== pull.headRefOid && blocking(oid)),
    mergedWithVerdictBlocking: blocking(pull.headRefOid),
  };
}

export function classifyPull({
  pull,
  runs,
  summaryRevisions,
  verdictChecks = {},
}: PullEvidence): ClassifiedPull {
  const finalHead = pull.headRefOid;
  const failedRuns = runs.filter(requiredCheckFailed);
  const replacedFailures = failedRuns.filter((run) => run.headSha !== finalHead);

  const finalHeadRunTimes = runs
    .filter((run) => run.headSha === finalHead)
    .map((run) => time(run.createdAt));
  const finalHeadAt = finalHeadRunTimes.length
    ? Math.min(...finalHeadRunTimes)
    : time(pull.commits.at(-1)?.committedDate ?? pull.mergedAt);

  const revisions = summaryRevisions.toSorted((a, b) => time(a.at) - time(b.at));
  const lastRevision = revisions.at(-1);
  const fromComments: BotVerdict = {
    reviewFixBot: revisions.some(
      (revision) => blockingFindings(revision.body) > 0 && time(revision.at) < finalHeadAt,
    ),
    mergedWithVerdictBlocking: lastRevision !== undefined && blockingFindings(lastRevision.body) > 0,
  };
  const fromChecks = readChecks(pull, verdictChecks);
  // A reviewed head can lack a check: a force-push drops it from the pull request's commits, and
  // the publish step may fail. Its blocking verdict then survives only in the comment history.
  const verdict: BotVerdict = fromChecks
    ? {
        reviewFixBot: fromChecks.reviewFixBot || fromComments.reviewFixBot,
        mergedWithVerdictBlocking:
          verdictChecks[finalHead] === undefined
            ? fromComments.mergedWithVerdictBlocking
            : fromChecks.mergedWithVerdictBlocking,
      }
    : fromComments;

  return {
    number: pull.number,
    botAuthored: pull.author?.isBot ?? false,
    ciFix: replacedFailures.length > 0,
    reviewFixHuman: pull.reviews.some(
      (review) =>
        review.state === 'CHANGES_REQUESTED' &&
        !review.authorIsBot &&
        review.submittedAt !== null &&
        time(review.submittedAt) < finalHeadAt,
    ),
    reviewFixBot: verdict.reviewFixBot,
    mergedWithCiFailedOnFinal: failedRuns.some((run) => run.headSha === finalHead),
    mergedWithVerdictBlocking: verdict.mergedWithVerdictBlocking,
    verdictSource: fromChecks ? 'check' : 'comment',
    checkVerdict: fromChecks,
    commentVerdict: revisions.length > 0 ? fromComments : null,
    ciFixFailingJobs: [
      ...new Set(
        replacedFailures.flatMap((run) =>
          run.jobs
            .filter((job) => job.name !== repoConfig().ci.requiredCheck && FAILED_CONCLUSIONS.has(job.conclusion ?? ''))
            .map((job) => job.name),
        ),
      ),
    ],
  };
}

export function figuresFor(rows: PullClassification[]): FixRoundFigures {
  const tally = (matches: (row: PullClassification) => boolean): Tally => {
    const count = rows.filter(matches).length;
    return { count, share: rows.length ? count / rows.length : 0 };
  };
  const either = (row: PullClassification): boolean =>
    row.ciFix || row.reviewFixHuman || row.reviewFixBot;
  const numbersWhere = (matches: (row: PullClassification) => boolean): number[] =>
    rows.filter(matches).map((row) => row.number);

  return {
    n: rows.length,
    ciFix: tally((row) => row.ciFix),
    reviewFixHuman: tally((row) => row.reviewFixHuman),
    reviewFixBot: tally((row) => row.reviewFixBot),
    either: tally(either),
    neither: tally((row) => !either(row)),
    mergedWithCiFailedOnFinal: numbersWhere((row) => row.mergedWithCiFailedOnFinal),
    mergedWithVerdictBlocking: numbersWhere((row) => row.mergedWithVerdictBlocking),
  };
}

export function convergenceFor(
  pulls: PullDetail[],
  checks: Record<string, VerdictCheck>,
): ConvergenceFigures {
  const rounds = pulls
    .map((pull) => checkedCommits(pull, checks))
    .filter((checked) => checked.length > 0)
    .map((checked) => {
      const passedAt = checked.findIndex((oid) => (checks[oid]?.blocking ?? 0) === 0);
      return { total: checked.length, toPass: passedAt === -1 ? null : passedAt + 1 };
    });
  const tally = (matches: (pull: (typeof rounds)[number]) => boolean): Tally => {
    const count = rounds.filter(matches).length;
    return { count, share: rounds.length ? count / rounds.length : 0 };
  };
  const passed = rounds.flatMap(({ toPass }) => (toPass === null ? [] : [toPass]));
  return {
    reviewed: rounds.length,
    unreviewed: pulls.length - rounds.length,
    passedFirstRound: tally(({ toPass }) => toPass === 1),
    fiveOrMoreRounds: tally(({ total, toPass }) => (toPass ?? total) >= MANY_ROUNDS),
    neverPassed: tally(({ toPass }) => toPass === null),
    meanRoundsToPass: passed.length ? passed.reduce((sum, n) => sum + n, 0) / passed.length : null,
  };
}

export function topCiFixJobs(rows: PullClassification[]): { job: string; pulls: number }[] {
  const pullsByJob = new Map<string, number>();
  for (const row of rows) {
    if (!row.ciFix) continue;
    for (const job of row.ciFixFailingJobs) pullsByJob.set(job, (pullsByJob.get(job) ?? 0) + 1);
  }
  return [...pullsByJob]
    .map(([job, pulls]) => ({ job, pulls }))
    .toSorted((a, b) => b.pulls - a.pulls || a.job.localeCompare(b.job))
    .slice(0, TOP_FAILING_JOBS);
}

function daysInclusive(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = time(`${from}T00:00:00Z`); day <= time(`${to}T00:00:00Z`); day += 86_400_000) {
    days.push(new Date(day).toISOString().slice(0, 10));
  }
  return days;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

function summaryComments(pull: PullDetail): PullDetail['comments'] {
  const bot = repoConfig().reviewBot;
  if (bot === null) return [];
  // GitHub's GraphQL API leaves `[bot]` off an app's login, and its REST API does not.
  const app = reviewBotLogin(bot).replace('[bot]', '');
  return pull.comments.filter(
    (comment) => comment.authorLogin?.replace('[bot]', '') === app && isReviewSummary(comment.body),
  );
}

export function collectFixRounds(options: FixRoundOptions, source: FixRoundSource): FixRoundReport {
  const partial: string[] = [];
  const stage = (label: string, read: () => void): void => {
    try {
      read();
    } catch (error) {
      if (!(error instanceof SourceBudgetExhausted)) throw error;
      partial.push(`${label}: ${error.message}`);
    }
  };

  const windowStart = time(`${options.from}T00:00:00Z`);
  const windowEnd = time(`${options.to}T00:00:00Z`) + 86_400_000;
  const listed = new Map<number, string>();
  let daysLeftUnlisted = false;
  stage('Listing stopped early, so the population is incomplete', () => {
    const newestFirst = daysInclusive(options.from, options.to).toReversed();
    for (const [index, day] of newestFirst.entries()) {
      for (const pull of source.mergedPulls(day)) {
        const mergedAt = time(pull.mergedAt);
        if (mergedAt >= windowStart && mergedAt < windowEnd) listed.set(pull.number, pull.mergedAt);
      }
      if (options.limit !== undefined && listed.size >= options.limit) {
        daysLeftUnlisted = index < newestFirst.length - 1;
        break;
      }
    }
  });

  const newestFirst = [...listed].toSorted(([, a], [, b]) => time(b) - time(a)).map(([number]) => number);
  const kept = options.limit === undefined ? newestFirst : newestFirst.slice(0, options.limit);
  const truncated = kept.length < newestFirst.length || daysLeftUnlisted;

  const pulls: PullDetail[] = [];
  stage('Pull request detail stopped early, so N is smaller than the population', () => {
    for (const batch of chunks(kept, PULL_DETAIL_BATCH)) pulls.push(...source.pullDetails(batch));
  });

  const runDays = (): string[] => {
    if (pulls.length === 0) return [];
    const firstDay = pulls.map((pull) => pull.createdAt.slice(0, 10)).toSorted()[0];
    const lastDay = pulls.map((pull) => pull.mergedAt.slice(0, 10)).toSorted().at(-1);
    return daysInclusive(firstDay ?? options.from, lastDay ?? options.to);
  };
  const byBranch = (listRuns: (day: string) => CiRun[]): Map<string, CiRun[]> => {
    const runs = new Map<string, CiRun[]>();
    for (const day of runDays()) {
      for (const run of listRuns(day)) runs.set(run.headBranch, [...(runs.get(run.headBranch) ?? []), run]);
    }
    return runs;
  };
  const during = (pull: PullDetail, runs: Map<string, CiRun[]>): CiRun[] =>
    (runs.get(pull.headRefName) ?? []).filter(
      (run) => time(run.createdAt) >= time(pull.createdAt) && time(run.createdAt) <= time(pull.mergedAt),
    );

  let runsByBranch = new Map<string, CiRun[]>();
  stage('CI runs stopped early, so ci_fix is undercounted', () => {
    runsByBranch = byBranch((day) => source.ciRuns(day));
  });
  const runsOf = (pull: PullDetail): CiRun[] => during(pull, runsByBranch);

  let descriptionRunsByBranch = new Map<string, CiRun[]>();
  stage('Description check runs stopped early, so its failure count is too low', () => {
    const { descriptionCheck } = source;
    if (descriptionCheck) descriptionRunsByBranch = byBranch((day) => descriptionCheck.runs(day));
  });

  const jobsBySuite: Record<string, CheckRun[]> = {};
  stage('Job results stopped early, so ci_fix is undercounted', () => {
    const failedSuites = new Set(
      pulls
        .flatMap(runsOf)
        .filter((run) => FAILED_CONCLUSIONS.has(run.conclusion ?? ''))
        .map((run) => run.checkSuiteId),
    );
    for (const batch of chunks([...failedSuites], CHECK_SUITE_BATCH)) {
      Object.assign(jobsBySuite, source.checkRuns(batch));
    }
  });

  const revisionsByComment: Record<string, CommentRevision[]> = {};
  stage('Review bot comment history stopped early, so review_fix_bot is undercounted', () => {
    const commentIds = pulls.flatMap((pull) => summaryComments(pull).map((comment) => comment.id));
    for (const batch of chunks(commentIds, COMMENT_REVISION_BATCH)) {
      Object.assign(revisionsByComment, source.commentRevisions(batch));
    }
  });

  const verdictChecks: Record<string, VerdictCheck> = {};
  stage('Verdict checks stopped early, so some pull requests fell back to the summary comment', () => {
    if (!source.verdictChecks) return;
    const oids = [
      ...new Set(pulls.flatMap((pull) => [...pull.commits.map((commit) => commit.oid), pull.headRefOid])),
    ];
    for (const batch of chunks(oids, VERDICT_COMMIT_BATCH)) {
      Object.assign(verdictChecks, source.verdictChecks(batch));
    }
  });

  const rows = pulls.map((pull) =>
    classifyPull({
      pull,
      verdictChecks,
      runs: runsOf(pull).map((run) => ({ ...run, jobs: jobsBySuite[run.checkSuiteId] ?? [] })),
      summaryRevisions: summaryComments(pull).flatMap((comment) => {
        const revisions = (revisionsByComment[comment.id] ?? []).flatMap((revision) =>
          revision.body === null ? [] : [{ at: revision.editedAt, body: revision.body }],
        );
        return revisions.length ? revisions : [{ at: comment.createdAt, body: comment.body }];
      }),
    }),
  );

  const mergedTimes = pulls.map((pull) => pull.mergedAt).toSorted();
  const earliest = mergedTimes[0];
  const latest = mergedTimes.at(-1);
  return {
    repository: source.repository(),
    window: { from: options.from, to: options.to },
    limit: options.limit ?? null,
    truncated,
    mergedRange: earliest !== undefined && latest !== undefined ? { earliest, latest } : null,
    all: figuresFor(rows),
    excludingBots: figuresFor(rows.filter((row) => !row.botAuthored)),
    botAuthored: rows.filter((row) => row.botAuthored).length,
    ciFixByJob: topCiFixJobs(rows),
    partial: [...partial, ...source.incompleteReads()],
    approximations: KNOWN_APPROXIMATIONS,
    ...(rows.some((row) => row.verdictSource === 'check')
      ? { verdictSources: verdictSourceTotals(rows), convergence: convergenceFor(pulls, verdictChecks) }
      : {}),
    ...(options.compareVerdictSources ? { verdictComparison: compareVerdictSources(rows) } : {}),
    ...(source.descriptionCheck
      ? {
          descriptionCheck: descriptionCheckFigures(source.descriptionCheck.name, pulls, (pull) =>
            during(pull, descriptionRunsByBranch),
          ),
        }
      : {}),
  };
}

function descriptionCheckFigures(
  check: string,
  pulls: PullDetail[],
  runsOf: (pull: PullDetail) => CiRun[],
): DescriptionCheckFigures {
  const failedPulls = pulls
    .filter((pull) => runsOf(pull).some((run) => run.conclusion === 'FAILURE'))
    .map((pull) => pull.number);
  return {
    check,
    n: pulls.length,
    failed: { count: failedPulls.length, share: pulls.length ? failedPulls.length / pulls.length : 0 },
    failedPulls,
  };
}

function verdictSourceTotals(rows: ClassifiedPull[]): VerdictSourceTotals {
  return {
    check: rows.filter((row) => row.verdictSource === 'check').length,
    comment: rows.filter((row) => row.verdictSource === 'comment').length,
    byPull: rows.map((row) => ({ number: row.number, source: row.verdictSource })),
  };
}

export function compareVerdictSources(rows: ClassifiedPull[]): VerdictComparison {
  const both = rows.flatMap((row) =>
    row.checkVerdict && row.commentVerdict
      ? [{ number: row.number, check: row.checkVerdict, comment: row.commentVerdict }]
      : [],
  );
  return {
    compared: both.length,
    disagreements: both.filter(
      ({ check, comment }) =>
        check.reviewFixBot !== comment.reviewFixBot ||
        check.mergedWithVerdictBlocking !== comment.mergedWithVerdictBlocking,
    ),
  };
}
