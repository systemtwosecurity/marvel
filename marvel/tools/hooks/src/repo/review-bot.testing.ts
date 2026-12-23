import type { RepoConfig } from './config';

/** What `marvel/repo.json` says in a repository whose pull requests a bot reviews, for specs that read its output. */
export const REVIEWED_REPO: Pick<RepoConfig, 'reviewBot' | 'ci'> = {
  reviewBot: {
    summaryMarker: 'review-bot-summary',
    findingsMarkers: ['review-bot-dependencies'],
    noticeMarkers: ['review-bot-notice'],
    sessionMarker: 'review-bot-session',
    lessonsMarker: 'review-bot-lessons',
    reviewedShaMarker: 'review-bot-reviewed-sha',
    verdictCheck: 'Review verdict',
    verdictKey: 'review_verdict',
    labels: { verdict: 'Outcome', reviewed: 'Commit', advisory: 'Minor' },
    verdictClear: '^Nothing to fix',
    verdictCount: '^(\\d+) to fix',
    findingFields: ['Place', 'Checked By'],
    overflow: '^\\d+ more minor points? left out\\b',
    headings: [],
  },
  ci: {
    workflowFile: 'ci.yml',
    requiredCheck: 'CI',
    descriptionCheck: { workflowFile: 'description-check.yml', name: 'Description check' },
    ignorablePending: null,
  },
};
