import { repoConfig } from './config';

/** This repository's additions to the evaluator prompts' deny rule, each led by a comma. */
export function repoDenyNotes(): string {
  return repoConfig()
    .securityNotes.deny.map((note) => `, ${note}`)
    .join('');
}

/** This repository's worked DENY examples, one bullet line each. */
export function repoDenyExamples(): string {
  return repoConfig()
    .securityNotes.examples.map((example) => `- ${example}\n`)
    .join('');
}
