import * as fs from 'fs';
import { buildProposals, renderSummary } from './group';
import { createPostHogReader, type HttpFetch, type QuerySource } from './posthog';
import { REPO_CONFIG_FILE, repoConfig, type TelemetryConfig } from '../repo/config';

export const PROPOSALS_USAGE = 'Usage: cli.cjs proposals [--out <evidence.json>]';

const WEEK_MS = 7 * 86_400_000;

export interface ProposalsDeps {
  env: NodeJS.ProcessEnv;
  /** Defaults to `telemetry` in `marvel/repo.json`. */
  project?: TelemetryConfig | null;
  fetch?: HttpFetch;
  now?: () => Date;
}

function querySource(project: TelemetryConfig | null): QuerySource {
  if (project?.queryHost === undefined || project.projectId === undefined) {
    throw new Error(`no PostHog project to read: set telemetry.queryHost and telemetry.projectId in ${REPO_CONFIG_FILE}`);
  }
  return { queryHost: project.queryHost, projectId: project.projectId };
}

function parseProposalsArgs(args: string[]): { out?: string } {
  let out: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag !== '--out') throw new Error(`Unknown argument: ${flag}`);
    out = args[(index += 1)];
    if (!out) throw new Error('--out needs a file path');
  }
  return { out };
}

/**
 * Reads the past seven days of stops and pack changes. With `--out` the grouped evidence goes to that
 * file and the summary is returned; without it the evidence itself is returned.
 */
export async function runProposals(args: string[], deps: ProposalsDeps): Promise<string> {
  const { out } = parseProposalsArgs(args);
  const source = querySource(deps.project === undefined ? repoConfig().telemetry : deps.project);
  const apiKey = deps.env.POSTHOG_MARVEL_API_KEY;
  if (!apiKey) throw new Error('POSTHOG_MARVEL_API_KEY is not set');

  const to = (deps.now ?? (() => new Date()))();
  const window = { from: new Date(to.getTime() - WEEK_MS).toISOString(), to: to.toISOString() };
  const reader = createPostHogReader({ ...source, apiKey, fetch: deps.fetch ?? fetch });
  const result = buildProposals(await reader.readWeek(window), window);

  const evidence = `${JSON.stringify(result, null, 2)}\n`;
  if (out === undefined) return evidence;
  fs.writeFileSync(out, evidence);
  return renderSummary(result);
}
