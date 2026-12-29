import type { RepoExtensions } from './types';

/** Add this repository's own edit gates, nudges, scans and verify planner here. See `types.ts` for each shape. */
export const repoExtensions: RepoExtensions = {
  editGates: [],
  editNudges: [],
  editScans: [],
};
