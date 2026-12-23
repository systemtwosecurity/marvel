import { execFileSync } from 'child_process';
import {
  parseVerdictSummary,
  SourceBudgetExhausted,
  type CheckRun,
  type CiRun,
  type CommentRevision,
  type FixRoundSource,
  type PullDetail,
  type VerdictCheck,
} from './fix-rounds';
import { repoConfig } from '../repo/config';

export type GhExec = (args: string[], stdin?: string) => string;

const ATTEMPTS = 4;
const RETRY_DELAY_MS = 3000;
const SEARCH_PAGE = 50;
const RUNS_PAGE = 100;
const GRAPHQL_FLOOR = 300;
const REST_FLOOR = 200;
const REST_CALLS_BETWEEN_CHECKS = 25;
// GitHub returns at most 1,000 results for one search or one filtered run listing, and ends the paging
// there as if the list were complete: the run page after the 1,000th is empty and search clears hasNextPage.
const GITHUB_RESULT_CAP = 1000;

const SEARCH_QUERY = `query($q:String!,$after:String){
  search(query:$q,type:ISSUE,first:${SEARCH_PAGE},after:$after){
    pageInfo{hasNextPage endCursor}
    nodes{... on PullRequest{number mergedAt}}
  }
  rateLimit{remaining}
}`;

const PULL_FIELDS = `number createdAt mergedAt headRefName headRefOid
  author{login __typename}
  commits(first:100){nodes{commit{oid committedDate}}}
  reviews(first:50){nodes{state submittedAt author{__typename}}}
  comments(first:50){nodes{id createdAt body author{login}}}`;

const CHECK_RUNS_QUERY = `query($ids:[ID!]!){
  nodes(ids:$ids){... on CheckSuite{id checkRuns(first:100){nodes{name conclusion}}}}
  rateLimit{remaining}
}`;

const REVISIONS_QUERY = `query($ids:[ID!]!){
  nodes(ids:$ids){... on IssueComment{id userContentEdits(first:100){nodes{editedAt diff}}}}
  rateLimit{remaining}
}`;

interface RawPull {
  number: number;
  createdAt: string;
  mergedAt: string;
  headRefName: string;
  headRefOid: string;
  author: { login: string; __typename: string } | null;
  commits: { nodes: { commit: { oid: string; committedDate: string } }[] };
  reviews: {
    nodes: { state: string; submittedAt: string | null; author: { __typename: string } | null }[];
  };
  comments: {
    nodes: { id: string; createdAt: string; body: string; author: { login: string } | null }[];
  };
}

// A check posted with a workflow's GITHUB_TOKEN belongs to this app; another app's check of that name is not the bot's.
const VERDICT_APP_SLUG = 'github-actions';
const VERDICT_COMMIT_FIELDS = `... on Commit{oid
  checkSuites(first:100){nodes{app{slug} checkRuns(first:10,filterBy:{checkName:$check}){nodes{completedAt summary}}}}}`;

interface RawVerdictCommit {
  oid?: string;
  checkSuites?: {
    nodes: {
      app: { slug: string } | null;
      checkRuns: { nodes: { completedAt: string | null; summary: string | null }[] };
    }[];
  } | null;
}

interface RawRun {
  head_branch: string | null;
  head_sha: string;
  conclusion: string | null;
  created_at: string;
  check_suite_node_id: string;
}

function runGh(args: string[], stdin?: string): string {
  return execFileSync('gh', args, {
    input: stdin,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function toPullDetail(raw: RawPull): PullDetail {
  return {
    number: raw.number,
    createdAt: raw.createdAt,
    mergedAt: raw.mergedAt,
    headRefName: raw.headRefName,
    headRefOid: raw.headRefOid,
    author: raw.author && { login: raw.author.login, isBot: raw.author.__typename === 'Bot' },
    commits: raw.commits.nodes.map((node) => node.commit),
    reviews: raw.reviews.nodes.map((review) => ({
      state: review.state,
      submittedAt: review.submittedAt,
      authorIsBot: review.author?.__typename === 'Bot',
    })),
    comments: raw.comments.nodes.map((comment) => ({
      id: comment.id,
      authorLogin: comment.author?.login ?? null,
      createdAt: comment.createdAt,
      body: comment.body,
    })),
  };
}

export function createGhSource(exec: GhExec = runGh, retryDelayMs = RETRY_DELAY_MS): FixRoundSource {
  let nameWithOwner: string | undefined;
  let graphqlRemaining = Number.POSITIVE_INFINITY;
  let restCallsUntilCheck = 0;
  const incompleteReads: string[] = [];
  const { descriptionCheck } = repoConfig().ci;

  const retrying = (args: string[], stdin?: string): string => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return exec(args, stdin);
      } catch (error) {
        if (attempt === ATTEMPTS) throw error;
        pause(retryDelayMs);
      }
    }
  };

  const repository = (): string => {
    nameWithOwner ??= (
      JSON.parse(retrying(['repo', 'view', '--json', 'nameWithOwner'])) as { nameWithOwner: string }
    ).nameWithOwner;
    return nameWithOwner;
  };

  // The query goes on stdin: it holds one alias per pull request or commit, and an argument list has a size limit.
  const graphql = <T>(query: string, variables: Record<string, unknown> = {}): T => {
    if (graphqlRemaining < GRAPHQL_FLOOR) {
      throw new SourceBudgetExhausted(
        `GitHub GraphQL rate limit is down to ${graphqlRemaining} points`,
      );
    }
    const response = JSON.parse(
      retrying(['api', 'graphql', '--input', '-'], JSON.stringify({ query, variables })),
    ) as { data: T & { rateLimit: { remaining: number } } };
    graphqlRemaining = response.data.rateLimit.remaining;
    return response.data;
  };

  const rest = <T>(path: string): T => {
    if (restCallsUntilCheck === 0) {
      const limits = JSON.parse(retrying(['api', 'rate_limit'])) as {
        resources: { core: { remaining: number } };
      };
      const remaining = limits.resources.core.remaining;
      if (remaining < REST_FLOOR) {
        throw new SourceBudgetExhausted(`GitHub REST rate limit is down to ${remaining} requests`);
      }
      restCallsUntilCheck = REST_CALLS_BETWEEN_CHECKS;
    }
    restCallsUntilCheck -= 1;
    return JSON.parse(retrying(['api', path])) as T;
  };

  const pullRequestRuns = (
    workflowFile: string,
    day: string,
    incomplete: { label: string; undercounted: string },
  ): CiRun[] => {
    const runs: CiRun[] = [];
    let listed = 0;
    let total = 0;
    for (let page = 1; ; page += 1) {
      const body = rest<{ total_count: number; workflow_runs: RawRun[] }>(
        `repos/${repository()}/actions/workflows/${workflowFile}/runs?event=pull_request&created=${day}&per_page=${RUNS_PAGE}&page=${page}`,
      );
      listed += body.workflow_runs.length;
      total = Math.max(total, body.total_count);
      for (const run of body.workflow_runs) {
        if (run.head_branch === null) continue;
        runs.push({
          headBranch: run.head_branch,
          headSha: run.head_sha,
          conclusion: run.conclusion?.toUpperCase() ?? null,
          createdAt: run.created_at,
          checkSuiteId: run.check_suite_node_id,
        });
      }
      if (body.workflow_runs.length < RUNS_PAGE) break;
    }
    if (listed < total || listed >= GITHUB_RESULT_CAP) {
      incompleteReads.push(
        `${incomplete.label} for ${day}: GitHub listed ${listed} of ${total}, so ${incomplete.undercounted} may be undercounted`,
      );
    }
    return runs;
  };

  return {
    repository,

    mergedPulls(day) {
      const pulls: { number: number; mergedAt: string }[] = [];
      let after: string | null = null;
      let results = 0;
      do {
        const page: {
          search: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: { number?: number; mergedAt?: string }[];
          };
        } = graphql(SEARCH_QUERY, {
          q: `repo:${repository()} is:pr is:merged base:${repoConfig().baseBranch} merged:${day}`,
          after,
        });
        results += page.search.nodes.length;
        for (const node of page.search.nodes) {
          if (node.number !== undefined && node.mergedAt !== undefined) {
            pulls.push({ number: node.number, mergedAt: node.mergedAt });
          }
        }
        after = page.search.pageInfo.hasNextPage ? page.search.pageInfo.endCursor : null;
      } while (after !== null);
      if (results >= GITHUB_RESULT_CAP) {
        incompleteReads.push(
          `Merged pull requests for ${day}: the search returned ${results}, the most GitHub gives for one query, so the population may be incomplete`,
        );
      }
      return pulls;
    },

    pullDetails(numbers) {
      if (numbers.length === 0) return [];
      const [owner, name] = repository().split('/');
      const aliases = numbers
        .map((number) => `p${number}:pullRequest(number:${number}){${PULL_FIELDS}}`)
        .join('\n');
      const data = graphql<{ repository: Record<string, RawPull | null> }>(
        `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${aliases}} rateLimit{remaining}}`,
        { owner, name },
      );
      return Object.values(data.repository).flatMap((raw) => (raw ? [toPullDetail(raw)] : []));
    },

    ciRuns: (day) =>
      pullRequestRuns(repoConfig().ci.workflowFile, day, { label: 'CI runs', undercounted: 'ci_fix' }),

    ...(descriptionCheck && {
      descriptionCheck: {
        name: descriptionCheck.name,
        runs: (day: string) =>
          pullRequestRuns(descriptionCheck.workflowFile, day, {
            label: 'Description check runs',
            undercounted: 'the description check failure count',
          }),
      },
    }),

    checkRuns(checkSuiteIds) {
      if (checkSuiteIds.length === 0) return {};
      const data = graphql<{
        nodes: ({ id?: string; checkRuns?: { nodes: CheckRun[] } } | null)[];
      }>(CHECK_RUNS_QUERY, { ids: checkSuiteIds });
      return Object.fromEntries(
        data.nodes.flatMap((node) => (node?.id && node.checkRuns ? [[node.id, node.checkRuns.nodes]] : [])),
      );
    },

    commentRevisions(commentIds) {
      if (commentIds.length === 0) return {};
      const data = graphql<{
        nodes: ({
          id?: string;
          userContentEdits?: { nodes: { editedAt: string; diff: string | null }[] } | null;
        } | null)[];
      }>(REVISIONS_QUERY, { ids: commentIds });
      return Object.fromEntries(
        data.nodes.flatMap((node): [string, CommentRevision[]][] =>
          node?.id
            ? [
                [
                  node.id,
                  (node.userContentEdits?.nodes ?? []).map((edit) => ({
                    editedAt: edit.editedAt,
                    body: edit.diff,
                  })),
                ],
              ]
            : [],
        ),
      );
    },

    verdictChecks(commitOids) {
      const oids = commitOids.filter((oid) => /^[0-9a-f]{40}$/.test(oid));
      const check = repoConfig().reviewBot?.verdictCheck;
      if (check === undefined || oids.length === 0) return {};
      const [owner, name] = repository().split('/');
      const aliases = oids
        .map((oid, index) => `c${index}:object(oid:"${oid}"){${VERDICT_COMMIT_FIELDS}}`)
        .join('\n');
      const data = graphql<{ repository: Record<string, RawVerdictCommit | null> }>(
        `query($owner:String!,$name:String!,$check:String!){repository(owner:$owner,name:$name){${aliases}} rateLimit{remaining}}`,
        { owner, name, check },
      );
      return Object.fromEntries(
        Object.values(data.repository).flatMap((commit): [string, VerdictCheck][] => {
          if (!commit?.oid) return [];
          const latest = (commit.checkSuites?.nodes ?? [])
            .filter((suite) => suite.app?.slug === VERDICT_APP_SLUG)
            .flatMap((suite) => suite.checkRuns.nodes)
            .toSorted((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''))
            .map((checkRun) => parseVerdictSummary(checkRun.summary))
            .find((verdict) => verdict !== null);
          return latest ? [[commit.oid, latest]] : [];
        }),
      );
    },

    incompleteReads: () => [...incompleteReads],
  };
}
