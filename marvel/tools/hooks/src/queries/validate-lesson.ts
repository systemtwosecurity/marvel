/**
 * `marvel validate <pack> <lesson>` — bump last_validated_at on a lesson so
 * the relevance scorer stops decaying it.
 */

import * as fs from "fs";
import * as path from "path";
import { findMarvelRoot } from "../lib/paths";

/**
 * Atomic write: stage to a tmp file in the same directory, fsync, then rename.
 * Guarantees readers either see the old content or the new content, never a
 * partial write — important because callers may interrupt validateLesson mid-write.
 */
function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  // Use a tmp suffix in the same filesystem to keep rename atomic.
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

interface LessonRow {
  timestamp?: string;
  title?: string;
  last_validated_at?: string;
  [key: string]: unknown;
}

function readLessons(file: string): LessonRow[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as LessonRow;
      } catch {
        return { __malformed: line };
      }
    });
}

function writeLessons(file: string, rows: LessonRow[]): void {
  const out = rows
    .map((r) => {
      if ((r as { __malformed?: string }).__malformed) {
        return (r as { __malformed: string }).__malformed;
      }
      return JSON.stringify(r);
    })
    .join("\n");
  atomicWriteFile(file, out + (rows.length > 0 ? "\n" : ""));
}

function findLessonIndex(rows: LessonRow[], selector: string): number {
  // Try 1-based index first
  const asIdx = Number.parseInt(selector, 10);
  if (Number.isFinite(asIdx) && asIdx >= 1 && asIdx <= rows.length) {
    return asIdx - 1;
  }
  // Otherwise case-insensitive substring match against title
  const needle = selector.toLowerCase();
  const matches: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const title = (rows[i].title ?? "").toLowerCase();
    if (title.includes(needle)) matches.push(i);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return -2; // ambiguous
  return -1; // not found
}

export interface ValidateResult {
  ok: boolean;
  message: string;
  validatedAt?: string;
  lessonTitle?: string;
}

export function validateLesson(packName: string, selector: string, now: Date = new Date()): ValidateResult {
  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) {
    return { ok: false, message: "MARVEL root not found." };
  }
  if (!packName) {
    return { ok: false, message: "Usage: marvel validate <pack> <lesson-title-or-index>" };
  }

  const lessonsPath = path.join(marvelRoot, "packs", packName, "lessons.jsonl");
  if (!fs.existsSync(lessonsPath)) {
    return { ok: false, message: `Pack \`${packName}\` has no lessons.jsonl.` };
  }

  const rows = readLessons(lessonsPath);
  const liveRows = rows.filter((r) => !(r as { __malformed?: string }).__malformed);
  if (liveRows.length === 0) {
    return { ok: false, message: `Pack \`${packName}\` has no lessons to validate.` };
  }

  if (!selector) {
    const list = liveRows
      .slice(0, 20)
      .map((r, i) => `  ${i + 1}. ${r.title ?? "_(untitled)_"}`)
      .join("\n");
    const more = liveRows.length > 20 ? `\n  …and ${liveRows.length - 20} more` : "";
    return {
      ok: false,
      message: `Specify a lesson by index or title substring. Lessons in \`${packName}\`:\n${list}${more}`,
    };
  }

  const idx = findLessonIndex(liveRows, selector);
  if (idx === -1) {
    return { ok: false, message: `No lesson in \`${packName}\` matches "${selector}".` };
  }
  if (idx === -2) {
    return { ok: false, message: `Multiple lessons in \`${packName}\` match "${selector}". Be more specific or pass an index.` };
  }

  const target = liveRows[idx];
  const validatedAt = now.toISOString();
  target.last_validated_at = validatedAt;

  // Splice back into rows array preserving any malformed lines.
  let liveSeen = 0;
  for (let i = 0; i < rows.length; i++) {
    if ((rows[i] as { __malformed?: string }).__malformed) continue;
    if (liveSeen === idx) {
      rows[i] = target;
      break;
    }
    liveSeen++;
  }

  writeLessons(lessonsPath, rows);

  return {
    ok: true,
    message: `Validated lesson "${target.title ?? "_(untitled)_"}" in pack \`${packName}\`. last_validated_at = ${validatedAt}.`,
    validatedAt,
    lessonTitle: target.title,
  };
}
