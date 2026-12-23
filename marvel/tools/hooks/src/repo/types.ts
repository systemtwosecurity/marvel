/** The code a repository can add to the engine, registered in `extensions.ts`. */

import type { RunTool, ToolOptions, ToolResult } from '../verify/tool';

export interface EditContext {
  toolName: string;
  toolInput: Record<string, unknown>;
  projectRoot: string;
  /** Resolves relative paths; absent means the project root. */
  cwd?: string;
  runDir: string | null;
  sessionId?: string;
}

/** Denies an edit before it runs. The model reads `reason`. */
export type EditGate = (edit: EditContext) => { gate: string; reason: string } | null;

/** Adds a warning to an edit without stopping it. */
export type EditNudge = (edit: EditContext) => string | null;

export interface AntiPatternWarning {
  line: number;
  pattern: string;
  message: string;
}

/** Reads a file after an edit. `editedText` is what the Edit or Write put in it. */
export type EditScan = (filePath: string, content: string, editedText?: string) => AntiPatternWarning[];

export type TaskScope = 'changed files' | 'selected tests' | 'whole project';

export interface PlannedTask {
  project: string;
  target: string;
  scope: TaskScope;
  requested: string[];
  executed: string[];
}

export interface CoverageContext {
  root: string;
  /** Removed when verify ends. */
  scratch: string;
  /** Starts a process without printing it. */
  runTool: RunTool;
}

export interface PlanContext extends CoverageContext {
  base: string;
  /** A commit of the files on disk, made on first use. */
  head: () => string;
  /** Runs a command that only helps the plan, and prints it like a task. */
  runSelector: (requested: string[], executed: string[], options: ToolOptions) => Promise<ToolResult>;
  note: (line: string) => void;
}

export interface CheckPlan {
  tasks: PlannedTask[];
  /** The names the receipt covers. */
  projects: string[];
  /** `<name>:<kind>` for each check that has nothing to run. */
  skipped: string[];
  /** What each test target ran. */
  selection: Record<string, string>;
}

export interface VerifyPlanner {
  usage: string;
  /** `files` is every path the change adds, modifies or deletes; `named` is what the caller asked for by name. */
  plan(context: PlanContext, files: string[], named: string[]): CheckPlan | Promise<CheckPlan>;
  /** The names a receipt must cover for these files. */
  coverage(context: CoverageContext, files: string[]): string[] | Promise<string[]>;
}

export interface RepoExtensions {
  editGates: EditGate[];
  editNudges: EditNudge[];
  editScans: EditScan[];
  /** Without one, verify runs `verify.commands` from `marvel/repo.json`. */
  verifyPlanner?: VerifyPlanner;
}
