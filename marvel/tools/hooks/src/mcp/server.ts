#!/usr/bin/env node
/**
 * MARVEL lesson search, exposed over stdio MCP.
 *
 * One tool, deliberately. An MCP tool definition is resident in context for
 * every session AND every subagent, so each additional tool is a standing tax
 * paid by work that never calls it. `marvel_search_lessons` returns the lesson
 * text inline (an actionable is a sentence or two), which is what lets a single
 * tool replace the usual search-then-fetch pair.
 *
 * The same binary serves Claude Code (`.mcp.json`) and Codex
 * (`[mcp_servers.marvel]` in `.codex/config.toml`) — both speak stdio MCP, so
 * portability costs nothing beyond two registrations.
 *
 * STDOUT IS THE PROTOCOL. Anything written to stdout that is not JSON-RPC
 * corrupts the stream and the client drops the server, so diagnostics here go
 * to stderr, always.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SEARCH_QUERY_MAX_LENGTH, type McpStopReason } from '../events/contract';
import { SEARCH_LIMITS, searchLessons } from './lesson-search';
import { createMcpTelemetry, readLaunchReport, type McpTelemetry } from './telemetry';
import { repoConfig, type ParamSpec, type RepoConfig } from '../repo/config';

const TOOL_NAME = 'marvel_search_lessons';

/**
 * Written as onboarding for a new teammate, not as a parameter list: the model
 * only pulls when it knows pulling is warranted, so naming the trigger moments
 * is most of what makes this tool work at all.
 */
const toolDescription = (usage?: string): string => `Search MARVEL — this repository's accumulated engineering rules, written from real corrections made in past sessions. Returns ranked lessons with their actionable rule text.

MARVEL normally pushes lessons to you automatically, but mainly in the moment before an Edit or Write. That leaves gaps this tool exists to fill. Search when:
- you are exploring or reading code — no lessons are injected during Read/Grep/Glob;
- you are reviewing a diff you did not write;
- you are about to choose between two designs, name a convention, pick a library, or add a dependency: check whether a rule already exists before inventing one;
- a lesson was shown earlier in this session and has scrolled out of your context;
- a line of the session context's "Situation triggers" list matches what you are about to do: pass the code that ends the line as \`id\`, with no \`query\`, to read that rule before you act;
- you are working in an area whose pack was not selected for the file you last edited${usage === undefined ? '.' : `;\n- ${usage}`}

Prefer several narrow searches over one broad one. Query the domain nouns ("database index naming", "pytest fixture scope", "retry backoff policy"), not whole sentences. Pass \`path\` when you have a specific file in view: lessons that gate onto that file rank first, and each hit reports \`appliesToPath\`. Unlike injection, which drops non-applicable lessons outright, they are ranked below rather than hidden — so a hit with \`appliesToPath: false\` is a real rule that gates somewhere else, not a rule for your file.

A lesson returned here is a repo rule, not a suggestion: treat it as binding, and say so explicitly if you decide to deviate. An empty result means no rule was recorded for that topic — it does NOT mean the topic is unconstrained. The exception is a result carrying \`inconclusive: true\`: the search never reached the corpus (no searchable terms in your query, an unknown \`pack\`, or a corpus that failed to load), so it tells you nothing either way — read \`note\` and search again rather than concluding anything.`;

/**
 * Length ceilings on the model-supplied strings. Ordinary boundary hygiene
 * — a repo-relative path, a noun-phrase query and a pack name have no legitimate
 * reason to approach these — and nothing more than that.
 *
 * In particular `PATH` does not bound the cost of `matchGlob`: that depends on
 * the pattern a pack supplies, so any limit on it belongs where the pattern is
 * compiled.
 */
const INPUT_LIMITS = {
  QUERY: SEARCH_QUERY_MAX_LENGTH,
  ID: 300,
  PATH: 400,
  PACK: 64,
  SURFACE_ID: 12,
} as const;

/** An id filter this repository names in `lessonSearch`. */
const idParam = ({ pattern, description }: ParamSpec) =>
  z.string().max(INPUT_LIMITS.SURFACE_ID).regex(new RegExp(pattern, 'i')).optional().describe(description);

const inputSchema = (lessonSearch: RepoConfig['lessonSearch']) => ({
  query: z
    .string()
    .min(1)
    .max(INPUT_LIMITS.QUERY)
    .optional()
    .describe(
      'What you are about to do or decide, as domain nouns rather than a sentence. e.g. "database index naming", "jest mock policy". Required unless `id` is given.',
    ),
  id: z
    .string()
    .min(1)
    .max(INPUT_LIMITS.ID)
    .optional()
    .describe(
      'Fetch one lesson exactly, with no ranking: the code that ends a line of the session context\'s "Situation triggers" list (e.g. "3fa2c1d4"), or the `id` of an earlier hit. Returns the rule and why it exists. The other arguments are ignored.',
    ),
  path: z
    .string()
    // .min(1) so `path: ''` — a plausible fill for an optional string — cannot
    // reach the ranker, where it would read as "a path was supplied" and make
    // every hit report `appliesToPath: false` for a file never evaluated.
    .min(1)
    .max(INPUT_LIMITS.PATH)
    .optional()
    .describe(
      'Repo-relative file in view, if any. Lessons whose file gate matches it rank first; non-matching lessons are ranked below, not hidden.',
    ),
  pack: z
    .string()
    // No `.min(1)` counterpart to `path`'s: an empty pack is read as "no filter"
    // at `lesson-search.ts`'s two `options.pack ?` sites, which is the same
    // outcome as omitting it. Nothing to protect the ranker from here.
    .max(INPUT_LIMITS.PACK)
    .optional()
    .describe(
      'Restrict to one pack (e.g. "testing", "security"). Omit unless a previous search returned too many packs to be useful.',
    ),
  ...(lessonSearch
    ? { surface_pattern: idParam(lessonSearch.surfacePattern), job: idParam(lessonSearch.job) }
    : {}),
  detail: z
    .enum(['concise', 'full'])
    .optional()
    .describe(
      `concise (default) returns pack, title and the actionable rule. full adds provenance — scope, files affected, last validated date, age in days — for judging whether a lesson is still current. \`filesAffected\` is capped at ${SEARCH_LIMITS.MAX_FILES_AFFECTED} per lesson, with \`filesAffectedTotal\` giving the true count when it was truncated: read it as evidence of where a lesson was observed, never as the complete set of files it governs.`,
    ),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      `Maximum lessons to return. Default ${SEARCH_LIMITS.DEFAULT}, clamped to ${SEARCH_LIMITS.MAX}. Withheld matches are always reported rather than silently dropped.`,
    ),
});

export function createMarvelMcpServer(
  telemetry?: McpTelemetry,
  lessonSearch: RepoConfig['lessonSearch'] = repoConfig().lessonSearch,
): McpServer {
  const server = new McpServer({ name: 'marvel', version: '1.0.0' });

  server.registerTool(
    TOOL_NAME,
    {
      title: 'Search MARVEL lessons',
      description: toolDescription(lessonSearch?.usage),
      inputSchema: inputSchema(lessonSearch),
    },
    async ({ query, id, path, pack, surface_pattern, job, detail, limit }) => {
      const options = {
        query,
        id,
        path,
        pack,
        surfacePattern: surface_pattern,
        job,
        detail,
        limit,
      };
      const searchStarted = performance.now();
      const result = await searchLessons(options);
      telemetry?.searched(options, result, performance.now() - searchStarted);
      // JSON rather than markdown, and unindented: pretty-printing costs
      // more tokens for a reader that parses either form identically.
      //
      // JSON.stringify is NOT the anti-forgery guard. It escapes C0, `"` and
      // `\`, but passes U+0085, U+2028, U+2029 and U+007F through literally —
      // and those are exactly the characters `CONTROL_CHARS_RE` enumerates
      // because they "read as line breaks to many renderers but survive a
      // C0-only class". The guard is `sanitizeLessonText`, applied in
      // `lesson-search.ts` to every field the load path leaves raw.
      return {
        // A broken corpus is a tool failure, not an empty answer. Surfacing it
        // as a normal result would let "no lessons" read as "no rules apply".
        //
        // Only this one reason raises `isError` — an unusable query or an
        // unknown pack is a well-formed answer to a malformed call, and the
        // model should read the note and retry rather than see the tool fail.
        // They still carry `inconclusive`, which is what stops all three from
        // being mistaken for a genuine miss.
        isError: result.corpusUnavailable === true,
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      };
    },
  );

  return server;
}

function writeFatal(error: unknown): void {
  process.stderr.write(
    `[marvel-mcp] fatal: ${error instanceof Error ? error.stack : String(error)}\n`,
  );
}

interface Shutdown {
  reason: McpStopReason;
  code: number;
}

/** Settles on the first of: the client closing stdin, a signal, or an uncaught exception. */
function nextShutdown(): Promise<Shutdown> {
  return new Promise((resolve) => {
    process.stdin.once('end', () => resolve({ reason: 'stdin_closed', code: 0 }));
    process.once('SIGINT', () => resolve({ reason: 'sigint', code: 0 }));
    process.once('SIGTERM', () => resolve({ reason: 'sigterm', code: 0 }));
    process.once('uncaughtException', (error) => {
      writeFatal(error);
      resolve({ reason: 'fatal', code: 1 });
    });
  });
}

/**
 * Exits on its own when the client goes, rather than when the event loop drains: posthog-node's flush timer would
 * otherwise keep a server whose client has closed stdin running with nobody to answer.
 */
async function main(): Promise<number> {
  const telemetry = createMcpTelemetry(readLaunchReport(process.env));
  const shutdown = nextShutdown();
  try {
    await createMarvelMcpServer(telemetry).connect(new StdioServerTransport());
  } catch (error) {
    writeFatal(error);
    await telemetry.stopped('fatal');
    return 1;
  }
  telemetry.started(process.uptime() * 1000);
  process.stderr.write('[marvel-mcp] ready\n');

  const { reason, code } = await shutdown;
  await telemetry.stopped(reason);
  return code;
}

// Bundled to a single CJS entrypoint, so this is the entry condition rather
// than an import.meta.url check.
if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      writeFatal(error);
      process.exit(1);
    },
  );
}
