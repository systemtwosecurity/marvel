import { repoExtensions } from '../repo/extensions';
import { scanContentForAntiPatterns } from './post-tool-use';

jest.mock('../repo/extensions', () => ({ repoExtensions: { editGates: [], editNudges: [], editScans: [] } }));

describe("a repository's edit scans", () => {
  it('keeps the warnings of the others when one throws', () => {
    const warning = { line: 1, pattern: 'probe', message: 'found' };
    repoExtensions.editScans.push(
      () => {
        throw new Error('scan broke');
      },
      () => [warning],
    );

    expect(scanContentForAntiPatterns('src/a.ts', 'const a = 1;')).toEqual([warning]);
  });
});
