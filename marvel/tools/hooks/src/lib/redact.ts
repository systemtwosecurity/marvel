/**
 * Secrets scrubber: the one place hook text is cleaned before it is logged, traced or sent anywhere.
 *
 * Every pattern must stay linear-time, because it runs on text an outside party can control. The
 * rules that keep it so: a pattern that starts with a literal and then repeats a character class
 * carries a lookbehind (or `\b`) so it is tried once per run of that class, not once per character;
 * a repetition that must be followed by something else is bounded; whitespace is bounded.
 */

export interface ScrubResult {
  text: string;
  /** How many secrets were replaced. Safe to record: it carries nothing of the secret. */
  replacements: number;
}

/** The name of what a rule replaces. Safe to record beside a count: it is never part of the text. */
export const SCRUB_KINDS = [
  "private_key",
  "connection_string",
  "jwt",
  "aws_key",
  "aws_secret",
  "authorization_header",
  "bearer_token",
  "api_key",
  "gh_token",
  "slack_token",
  "linear_key",
  "posthog_key",
  "stripe_key",
  "gcp_key",
  "npm_token",
  "sendgrid_key",
  "twilio_key",
  "mailchimp_key",
  "cli_flag",
  "named_value",
] as const;

export type ScrubKind = (typeof SCRUB_KINDS)[number];

export interface KindedScrubResult extends ScrubResult {
  kinds: Partial<Record<ScrubKind, number>>;
}

interface ScrubRule {
  kind: ScrubKind;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const REDACTED = "[REDACTED]";
const PRIVATE_KEY_MARKER = "[REDACTED_PRIVATE_KEY]";

// A value that is already a marker is left alone so a second scrub changes nothing, and PostHog
// project keys (phc_) are public ingest keys.
const KEPT_VALUE = /^(?:\\?["'])?(?:\[REDACTED|phc_)/;

const QUOTE = `(?:\\\\?["'])?`;
const GAP = `[ \\t]{0,8}`;
const BARE_VALUE = `[^\\s"'\\\\]+`;

const marker =
  (label: string) =>
  (): string =>
    `[REDACTED_${label}]`;

function keepHead(markerText: string): ScrubRule["replace"] {
  return (match, head, value) => (KEPT_VALUE.test(value) ? match : head + markerText);
}

const MIN_NAMED_SECRET_LENGTH = 8;
const NON_SECRET_LITERAL = /^(?:-?\d+(?:\.\d+)?|true|false|null|none|undefined)$/i;

// A name such as `max_tokens` or a key such as `key` says little on its own, so a value under it
// that is a number, a boolean, a null or too short to be a credential is left readable.
const QUOTES = `"'`;
const TRAILING_PUNCTUATION = ",;)}]";

// Trimmed by walking back from the end, not with a `[...]+$` pattern: that pattern retries its
// run from every position of a long value that ends in anything else, which is quadratic.
function cannotBeSecret(value: string): boolean {
  const start = /^\\?["']/.exec(value)?.[0].length ?? 0;
  let end = value.length;
  if (end > start && QUOTES.includes(value[end - 1])) {
    end--;
    if (end > start && value[end - 1] === "\\") end--;
  }
  while (end > start && TRAILING_PUNCTUATION.includes(value[end - 1])) end--;
  const bare = value.slice(start, end);
  return bare.length < MIN_NAMED_SECRET_LENGTH || NON_SECRET_LITERAL.test(bare);
}

function replaceNamedValue(match: string, head: string, value: string): string {
  if (KEPT_VALUE.test(value) || cannotBeSecret(value)) return match;
  const open = /^\\?["']/.exec(value)?.[0] ?? "";
  return head + open + REDACTED + open;
}

const SECRET_NAME_WORDS =
  "SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|ACCOUNT[_-]?KEY";

const RULES: ScrubRule[] = [
  {
    kind: "connection_string",
    // The password run is bounded: unbounded, every `scheme://user:` in a long line would scan to
    // the end of the line looking for its `@`.
    pattern:
      /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:@/]{0,128}:)([^\s@/]{1,256})(?=@)/gi,
    replace: keepHead(REDACTED),
  },
  {
    kind: "jwt",
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replace: marker("JWT"),
  },
  {
    kind: "aws_key",
    pattern: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g,
    replace: marker("AWS_KEY"),
  },
  {
    kind: "aws_secret",
    pattern: new RegExp(
      `((?:aws_?)?secret_?access_?key${QUOTE}${GAP}[:=]${GAP}${QUOTE})([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])`,
      "gi",
    ),
    replace: keepHead("[REDACTED_AWS_SECRET]"),
  },
  {
    kind: "authorization_header",
    pattern: new RegExp(
      `(Authorization${QUOTE}${GAP}[:=]${GAP}${QUOTE}(?:Bearer|Basic|Token)[ \\t]{1,8})(${BARE_VALUE})`,
      "gi",
    ),
    replace: keepHead(REDACTED),
  },
  {
    kind: "bearer_token",
    pattern: /\b(Bearer[ \t]{1,8})([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: keepHead(REDACTED),
  },
  {
    kind: "api_key",
    pattern: /(?<![A-Za-z0-9_-])[sp]k-[A-Za-z0-9_-]{20,}/g,
    replace: marker("API_KEY"),
  },
  {
    kind: "gh_token",
    pattern: /(?<![A-Za-z0-9_])(?:gh[oprsu]_|github_pat_)[A-Za-z0-9_]{20,}/g,
    replace: marker("GH_TOKEN"),
  },
  {
    kind: "slack_token",
    pattern: /(?<![A-Za-z0-9-])xox[abprs]-[A-Za-z0-9-]{10,}/g,
    replace: marker("SLACK_TOKEN"),
  },
  {
    kind: "linear_key",
    pattern: /(?<![A-Za-z0-9_])lin_(?:api|oauth)_[A-Za-z0-9]{20,}/g,
    replace: marker("LINEAR_KEY"),
  },
  {
    kind: "posthog_key",
    pattern: /(?<![A-Za-z0-9_-])phx_[A-Za-z0-9_-]{20,}/g,
    replace: marker("POSTHOG_KEY"),
  },
  {
    kind: "stripe_key",
    pattern: /(?<![A-Za-z0-9_])[prs]k_(?:live|test)_[A-Za-z0-9]{8,}/g,
    replace: marker("STRIPE_KEY"),
  },
  {
    kind: "gcp_key",
    pattern: /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}/g,
    replace: marker("GCP_KEY"),
  },
  {
    kind: "npm_token",
    pattern: /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36}/g,
    replace: marker("NPM_TOKEN"),
  },
  {
    kind: "sendgrid_key",
    pattern: /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
    replace: marker("SENDGRID_KEY"),
  },
  {
    kind: "twilio_key",
    pattern: /\bSK[a-f0-9]{32}\b/g,
    replace: marker("TWILIO_KEY"),
  },
  {
    kind: "mailchimp_key",
    pattern: /\b[a-f0-9]{32}-us\d{1,3}\b/g,
    replace: marker("MAILCHIMP_KEY"),
  },
  {
    kind: "cli_flag",
    pattern: new RegExp(
      `(--(?:token|password|secret|api-key|apikey|access-key)(?:=|[ \\t]{1,8}))(${BARE_VALUE})`,
      "gi",
    ),
    replace: replaceNamedValue,
  },
  {
    kind: "named_value",
    // The lookbehind lets the unbounded name prefix start once per name. The suffix after the
    // secret word is bounded: unbounded, a name made of repeated secret words would rescan its
    // tail from every one of them. A quoted value runs past an escaped quote, so the plausibility
    // test sees all of it. The plain single-quoted form stays as a fallback: a shell single-quoted
    // value has no escapes and may end in a backslash.
    pattern: new RegExp(
      `(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:${SECRET_NAME_WORDS})[A-Za-z0-9_.-]{0,64}${QUOTE}${GAP}[:=]${GAP})` +
        `("(?:[^"\\\\\\n]|\\\\.){0,4096}"|'(?:[^'\\\\\\n]|\\\\.){0,4096}'|'[^'\\n]{0,4096}'|\\\\"[^"\\\\\\n]{0,4096}\\\\"|${BARE_VALUE})`,
      "gi",
    ),
    replace: replaceNamedValue,
  },
];

const PRIVATE_KEY_BEGIN = "-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----";
const PRIVATE_KEY_END = "-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----";

// A loop, not one `BEGIN[\s\S]*?END` pattern: that pattern rescans to the end of the text from
// every BEGIN that has no END. Here the first BEGIN without an END ends the search, and everything
// from it to the end of the text is removed: a key pasted without its last line is still a key.
function scrubPrivateKeyBlocks(text: string): ScrubResult {
  const begin = new RegExp(PRIVATE_KEY_BEGIN, "g");
  const end = new RegExp(PRIVATE_KEY_END, "g");
  let scrubbed = "";
  let cursor = 0;
  let replacements = 0;
  for (;;) {
    begin.lastIndex = cursor;
    const opening = begin.exec(text);
    if (!opening) break;
    end.lastIndex = opening.index + opening[0].length;
    const closing = end.exec(text);
    scrubbed += text.slice(cursor, opening.index) + PRIVATE_KEY_MARKER;
    cursor = closing ? closing.index + closing[0].length : text.length;
    replacements++;
    if (!closing) break;
  }
  return replacements === 0
    ? { text, replacements }
    : { text: scrubbed + text.slice(cursor), replacements };
}

export function scrubSecretsByKind(content: string): KindedScrubResult {
  let { text, replacements } = scrubPrivateKeyBlocks(content);
  const kinds: KindedScrubResult["kinds"] = {};
  if (replacements > 0) kinds.private_key = replacements;
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      const groups = rest.slice(0, -2) as string[];
      const replaced = rule.replace(match, ...groups);
      if (replaced !== match) {
        replacements++;
        kinds[rule.kind] = (kinds[rule.kind] ?? 0) + 1;
      }
      return replaced;
    });
  }
  return { text, replacements, kinds };
}

export function scrubSecrets(content: string): ScrubResult {
  const { text, replacements } = scrubSecretsByKind(content);
  return { text, replacements };
}

export function redactSensitive(content: string): string {
  return scrubSecrets(content).text;
}

const SENSITIVE_KEY = /secret|password|passwd|token|api[_-]?key|private[_-]?key|authorization/i;

function scrubValue(value: unknown, maxStringLength: number): unknown {
  if (typeof value === "string") return redactSensitive(value.slice(0, maxStringLength));
  if (Array.isArray(value)) return value.map((item: unknown) => scrubValue(item, maxStringLength));
  if (typeof value === "object" && value !== null) {
    return scrubRecord(value as Record<string, unknown>, maxStringLength);
  }
  return value;
}

function scrubRecord(
  obj: Record<string, unknown>,
  maxStringLength: number,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    result[key] =
      typeof value === "string" && SENSITIVE_KEY.test(key) && !cannotBeSecret(value)
        ? REDACTED
        : scrubValue(value, maxStringLength);
  }
  return result;
}

/** Scrubs every string value, and replaces outright a credential-sized string held under a secret-looking key. */
export function redactObject(obj: Record<string, unknown>): Record<string, unknown> {
  return scrubRecord(obj, Infinity);
}

const SUMMARY_SCRUB_WINDOW = 16_384;

/**
 * Scrubs a value that is about to be cut down to a short summary. The scrub has to come first: a
 * secret cut off by the summary limit no longer matches its pattern, and its head would be kept.
 * Only the head of each string is scrubbed and returned, since only the head can reach a summary.
 */
export function scrubForSummary(value: unknown): unknown {
  return scrubValue(value, SUMMARY_SCRUB_WINDOW);
}

export function truncateForTrace(content: string, maxBytes: number = 10240): string {
  const bytes = new TextEncoder().encode(content);
  if (bytes.length <= maxBytes) return content;
  const truncateAt = Math.floor(maxBytes / 2);
  return `${content.substring(0, truncateAt)}... [TRUNCATED - ${bytes.length} bytes total]`;
}

export function truncateObject(
  obj: Record<string, unknown>,
  maxBytes: number = 10240,
): Record<string, unknown> {
  const truncateValue = (value: unknown): unknown => {
    if (typeof value === "string") return truncateForTrace(value, maxBytes);
    if (Array.isArray(value)) return value.map(truncateValue);
    if (typeof value === "object" && value !== null) {
      return truncateObject(value as Record<string, unknown>, maxBytes);
    }
    return value;
  };
  return Object.fromEntries(Object.entries(obj).map(([key, value]) => [key, truncateValue(value)]));
}
