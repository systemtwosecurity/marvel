/**
 * Setup Hook Handler
 *
 * Runs during MARVEL initialization (triggered by `claude --init`).
 * Creates run directory, initializes session state, validates packs.
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import { SetupHookInput, SetupHookOutput, setupContext } from '../types/claude-code-2.1';
import { validatePacks, loadAllPacks, computePackHash } from '../guardrails/pack-loader';
import { RunState, generateBranchSafeRunId } from '../types/implicit-marvel';
import { INIT_FAILURE_CONTEXT, PACK_VALIDATION_CONTEXT } from './session-start';

/**
 * Get the project root directory
 */
function getProjectRoot(): string {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/**
 * Initialize MARVEL hook
 *
 * Creates run directory, initializes session state, validates packs.
 * This enables the implicit MARVEL system to work transparently.
 */
export async function initMarvel(input: SetupHookInput): Promise<SetupHookOutput> {
  const trigger = input.trigger || 'init';
  const projectRoot = getProjectRoot();
  const marvelRoot = path.join(projectRoot, 'marvel');

  try {
    // Generate run ID with branch name
    const { runId } = generateBranchSafeRunId();
    const runDir = path.join(marvelRoot, 'runs', runId);

    // Create run directory
    await fs.mkdir(runDir, { recursive: true });

    // Validate packs
    const validation = await validatePacks();

    // Load all packs to get summary
    const { packs } = await loadAllPacks();

    // Compute pack versions
    const packVersions: Record<string, string> = {};
    for (const pack of packs) {
      const packDir = path.join(marvelRoot, 'packs', pack.name);
      packVersions[pack.name] = pack.metadata.version || (await computePackHash(packDir));
    }

    // Initialize run state
    const runState: RunState = {
      runId,
      startedAt: new Date().toISOString(),
      activePacks: packs.map((p) => p.name),
      packVersions,
      toolCallCount: 0,
      correctionCount: 0,
      pendingLessons: 0,
      recentActivity: [],
      packInjectionCounts: {},
    };

    // Write run state
    await fs.writeFile(path.join(runDir, 'run.json'), JSON.stringify(runState, null, 2), 'utf-8');

    // Initialize empty guidance file
    await fs.writeFile(path.join(runDir, 'guidance.jsonl'), '', 'utf-8');

    // Set environment variable for other hooks to use
    process.env.MARVEL_RUN_ID = runId;
    process.env.MARVEL_RUN_DIR = runDir;

    // Matches session-start.ts: the model gets the run id and a fixed sentence, and the
    // validation issues go to the user, because a parser message can quote file content.
    const heading = `## MARVEL Active (${trigger}) — run \`${runId}\``;
    if (validation.valid && validation.warnings.length === 0) return setupContext(heading);

    const issues = [...validation.errors, ...validation.warnings];
    const notes =
      issues.length <= 3
        ? issues
        : [`Pack validation reported ${issues.length} issues — run \`/marvel-status\`.`];
    return {
      systemMessage: [heading, '', '**Notes**:', ...notes.map((note) => `- ${note}`)].join('\n'),
      ...setupContext(`${heading}\n\n${PACK_VALIDATION_CONTEXT}`),
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    return {
      systemMessage: `## MARVEL Initialization Warning\n\nFailed to fully initialize: ${errorMessage}\n\nMARVEL will work with reduced functionality.`,
      ...setupContext(INIT_FAILURE_CONTEXT),
    };
  }
}

/**
 * Maintenance hook
 *
 * Runs pack validation and cleanup.
 */
export async function maintenance(_input: SetupHookInput): Promise<SetupHookOutput> {
  try {
    const validation = await validatePacks();
    const { packs } = await loadAllPacks();

    // Count total lessons
    const totalLessons = packs.reduce((sum, p) => sum + p.lessons.length, 0);

    const lines: string[] = [
      '## MARVEL Maintenance Report',
      '',
      `**Packs**: ${packs.length}`,
      `**Total Lessons**: ${totalLessons}`,
      `**Validation**: ${validation.valid ? 'PASSED' : 'FAILED'}`,
      '',
    ];

    if (!validation.valid) {
      lines.push('### Errors');
      for (const error of validation.errors) {
        lines.push(`- ${error}`);
      }
      lines.push('');
    }

    if (validation.warnings.length > 0) {
      lines.push('### Warnings');
      for (const warning of validation.warnings) {
        lines.push(`- ${warning}`);
      }
      lines.push('');
    }

    // Summarize lessons by category
    const lessonsByCategory = new Map<string, number>();
    for (const pack of packs) {
      for (const lesson of pack.lessons) {
        const count = lessonsByCategory.get(lesson.category) || 0;
        lessonsByCategory.set(lesson.category, count + 1);
      }
    }

    if (lessonsByCategory.size > 0) {
      lines.push('### Lessons by Category');
      for (const [category, count] of lessonsByCategory.entries()) {
        lines.push(`- ${category}: ${count}`);
      }
    }

    return setupContext(lines.join('\n'));
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return setupContext(`## MARVEL Maintenance Error\n\n${errorMessage}`);
  }
}

/**
 * Main CLI entry point for Setup hooks
 *
 * CRITICAL: This handler must NEVER throw.
 */
export async function handleSetup(hookName: string, input: SetupHookInput): Promise<SetupHookOutput> {
  try {
    switch (hookName) {
      case 'init-marvel':
        return await initMarvel(input);
      case 'maintenance':
        return await maintenance(input);
      default:
        console.error(`MARVEL: Unknown Setup hook: ${hookName}. Continuing.`);
        return {};
    }
  } catch (error) {
    console.error('MARVEL Setup handler error (non-blocking):', error instanceof Error ? error.message : error);
    return {};
  }
}
