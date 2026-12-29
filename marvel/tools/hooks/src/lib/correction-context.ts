/**
 * What a correction was said to: the model that answered last, the skill that answer ran under, and the delivery
 * stage that skill is. Read from the session's transcript, which Claude Code writes and the agent does not.
 */

import * as fs from 'fs';
import * as path from 'path';
import { findMarvelRoot } from './paths';

export interface CorrectionContext {
  skill?: string;
  stage?: string;
  model?: string;
}

/** The last answer sits at the end of the transcript; a whole transcript can run to tens of megabytes. */
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const STAGES_MANIFEST = path.join('tools', 'agent-skills', 'stages.json');

interface AssistantLine {
  type?: string;
  isSidechain?: boolean;
  attributionSkill?: unknown;
  message?: { model?: unknown };
}

function readTail(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function lastAnswer(transcript: string): AssistantLine | undefined {
  const lines = transcript.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].includes('"assistant"')) continue;
    let entry: AssistantLine;
    try {
      entry = JSON.parse(lines[index]) as AssistantLine;
    } catch {
      continue;
    }
    // Claude Code writes `<synthetic>` as the model of a message it made up itself, such as an API error.
    const model = entry.message?.model;
    if (entry.type === 'assistant' && !entry.isSidechain && typeof model === 'string' && !model.startsWith('<')) {
      return entry;
    }
  }
  return undefined;
}

function stageOf(skill: string): string | undefined {
  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) return undefined;
  const manifest = JSON.parse(
    fs.readFileSync(path.join(path.dirname(marvelRoot), STAGES_MANIFEST), 'utf8'),
  ) as { stages?: { name: string; skill: string }[] };
  return manifest.stages?.find((stage) => stage.skill === skill)?.name;
}

/**
 * Reads the context from a Claude Code transcript. A field that cannot be read is left out: a Codex transcript, a
 * missing file or an answer given under no skill gives none of them. Never throws.
 */
export function readCorrectionContext(transcriptPath: string | undefined): CorrectionContext {
  if (!transcriptPath) return {};
  try {
    const answer = lastAnswer(readTail(transcriptPath));
    if (!answer) return {};
    const context: CorrectionContext = { model: answer.message?.model as string };
    const skill = answer.attributionSkill;
    if (typeof skill === 'string' && skill !== '') {
      context.skill = skill;
      try {
        const stage = stageOf(skill);
        if (stage) context.stage = stage;
      } catch {
        // An unreadable manifest loses the stage only.
      }
    }
    return context;
  } catch {
    return {};
  }
}
