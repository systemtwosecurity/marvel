import {
  REVIEW_ROUND_DEFINITION,
  type BotVerdict,
  type FixRoundFigures,
  type FixRoundReport,
  type Tally,
} from './fix-rounds';

function tallyLine(label: string, tally: Tally): string {
  return `  ${label.padEnd(18)}${String(tally.count).padStart(5)}  (${(tally.share * 100).toFixed(1)}%)`;
}

function numbersLine(label: string, numbers: number[]): string {
  const list = numbers.length ? `  ${numbers.map((number) => `#${number}`).join(' ')}` : '';
  return `  ${label}: ${numbers.length}${list}`;
}

function figureLines(title: string, figures: FixRoundFigures): string[] {
  return [
    `${title}: N=${figures.n}`,
    tallyLine('ci_fix', figures.ciFix),
    tallyLine('review_fix_human', figures.reviewFixHuman),
    tallyLine('review_fix_bot', figures.reviewFixBot),
    tallyLine('either', figures.either),
    tallyLine('neither', figures.neither),
    numbersLine('merged with CI failed on the final commit', figures.mergedWithCiFailedOnFinal),
    numbersLine('merged with the bot verdict still blocking', figures.mergedWithVerdictBlocking),
  ];
}

export function renderFixRoundReport(report: FixRoundReport): string {
  const merged = report.mergedRange
    ? `merged ${report.mergedRange.earliest} to ${report.mergedRange.latest}`
    : 'no merged pull requests';
  const truncation = report.truncated
    ? `Truncated: kept the ${report.limit} most recently merged; the window holds more.`
    : 'Not truncated: every merged pull request in the window is counted.';

  return [
    `Merged pull requests that needed a fix round: ${report.repository}`,
    `Window: ${report.window.from} to ${report.window.to} (UTC, inclusive); ${merged}`,
    truncation,
    ...report.partial.map((reason) => `PARTIAL RESULT: ${reason}`),
    '',
    ...figureLines('All pull requests', report.all),
    '',
    ...figureLines(`Excluding ${report.botAuthored} bot-authored`, report.excludingBots),
    '',
    'ci_fix by failing job (pull requests, top 15):',
    ...(report.ciFixByJob.length
      ? report.ciFixByJob.map(({ job, pulls }) => `  ${String(pulls).padStart(5)}  ${job}`)
      : ['  none']),
    '',
    'Known approximations:',
    ...report.approximations.map((approximation) => `  - ${approximation}`),
    '',
    ...verdictSourceLines(report),
    ...convergenceLines(report),
    ...comparisonLines(report),
    ...descriptionCheckLines(report),
  ].join('\n');
}

function convergenceLines({ convergence }: FixRoundReport): string[] {
  if (!convergence) return [];
  const { reviewed, unreviewed, meanRoundsToPass } = convergence;
  const passed = reviewed - convergence.neverPassed.count;
  return [
    `Review convergence: N=${reviewed} merged pull requests with a review verdict check (${unreviewed} without one left out)`,
    tallyLine('passed in round 1', convergence.passedFirstRound),
    tallyLine('needed 5+ rounds', convergence.fiveOrMoreRounds),
    tallyLine('never passed', convergence.neverPassed),
    `  mean rounds to pass: ${meanRoundsToPass === null ? 'none passed' : `${meanRoundsToPass.toFixed(2)} over the ${passed} that passed`}`,
    `  ${REVIEW_ROUND_DEFINITION}`,
    '',
  ];
}

function descriptionCheckLines({ descriptionCheck }: FixRoundReport): string[] {
  if (!descriptionCheck) return [];
  const { check, n, failed, failedPulls } = descriptionCheck;
  const list = failedPulls.length ? `  ${failedPulls.map((number) => `#${number}`).join(' ')}` : '';
  return [
    `"${check}" failed at least once: ${failed.count} of ${n} pull requests (${(failed.share * 100).toFixed(1)}%)${list}`,
    '',
  ];
}

function verdictSourceLines({ verdictSources }: FixRoundReport): string[] {
  if (!verdictSources) return [];
  return [
    `Bot verdict read from: verdict check ${verdictSources.check}, summary comment ${verdictSources.comment}`,
    '',
  ];
}

function comparisonLines({ verdictComparison }: FixRoundReport): string[] {
  if (!verdictComparison) return [];
  const flag = (verdict: BotVerdict): string =>
    `review_fix_bot=${verdict.reviewFixBot} merged_blocking=${verdict.mergedWithVerdictBlocking}`;
  return [
    `Verdict check vs summary comment: ${verdictComparison.compared} pull requests have both; ${verdictComparison.disagreements.length} disagree`,
    ...verdictComparison.disagreements.map(
      ({ number, check, comment }) => `  #${number}  check: ${flag(check)}  comment: ${flag(comment)}`,
    ),
    '',
  ];
}
