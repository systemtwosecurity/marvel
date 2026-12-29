/**
 * Atomic Write Tests
 *
 * Verifies writeFileAtomic / writeJsonAtomic write the full content and
 * leave no temp file behind. Torn-write resilience under crash is hard
 * to simulate deterministically; we cover the success path + cleanup.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { safeWriteJson, writeFileAtomic, writeJsonAtomic } from './file-ops';

describe('writeFileAtomic / writeJsonAtomic', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-atomic-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  describe('writeFileAtomic', () => {
    it('writes content and reports success', () => {
      const f = path.join(dir, 'a.txt');
      expect(writeFileAtomic(f, 'hello world')).toBe(true);
      expect(fs.readFileSync(f, 'utf8')).toBe('hello world');
    });

    it('overwrites an existing file', () => {
      const f = path.join(dir, 'b.txt');
      fs.writeFileSync(f, 'old');
      writeFileAtomic(f, 'new');
      expect(fs.readFileSync(f, 'utf8')).toBe('new');
    });

    it('does NOT leave behind a .tmp sibling on success', () => {
      const f = path.join(dir, 'c.txt');
      writeFileAtomic(f, 'x');
      const siblings = fs.readdirSync(dir);
      expect(siblings).toEqual(['c.txt']);
    });

    it('returns false when the target dir does not exist (no temp leak)', () => {
      const f = path.join(dir, 'missing-subdir', 'd.txt');
      expect(writeFileAtomic(f, 'x')).toBe(false);
      // Top-level dir untouched
      expect(fs.readdirSync(dir)).toEqual([]);
    });
  });

  describe('writeJsonAtomic', () => {
    it('serializes pretty-printed JSON by default', () => {
      const f = path.join(dir, 'a.json');
      writeJsonAtomic(f, { a: 1, b: [2, 3] });
      const content = fs.readFileSync(f, 'utf8');
      expect(content).toContain('\n  "a": 1');
      expect(JSON.parse(content)).toEqual({ a: 1, b: [2, 3] });
    });

    it('honors pretty=false for compact output', () => {
      const f = path.join(dir, 'b.json');
      writeJsonAtomic(f, { a: 1 }, false);
      expect(fs.readFileSync(f, 'utf8')).toBe('{"a":1}');
    });

    it('returns false on non-serializable input', () => {
      const f = path.join(dir, 'c.json');
      const cyclic: { self?: unknown } = {};
      cyclic.self = cyclic;
      expect(writeJsonAtomic(f, cyclic)).toBe(false);
      // No file written on serialize failure
      expect(fs.existsSync(f)).toBe(false);
    });
  });

  describe('safeWriteJson', () => {
    it('atomically replaces the target path instead of writing through it', () => {
      const backing = path.join(dir, 'backing.json');
      const f = path.join(dir, 'run.json');
      fs.writeFileSync(backing, JSON.stringify({ version: 'previous' }));
      fs.symlinkSync(backing, f);

      expect(safeWriteJson(f, { version: 'next' }, { hookType: 'test' })).toBe(true);
      expect(fs.lstatSync(f).isSymbolicLink()).toBe(false);
      expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ version: 'next' });
      expect(JSON.parse(fs.readFileSync(backing, 'utf8'))).toEqual({ version: 'previous' });
    });
  });
});
