import {
  redactObject,
  redactSensitive,
  scrubForSummary,
  scrubSecrets,
  scrubSecretsByKind,
} from './redact';

const fake = (prefix: string, length: number, filler = 'X'): string =>
  prefix + filler.repeat(length);

const AWS_KEY_ID = fake('AKIA', 16);
const AWS_SESSION_KEY_ID = fake('ASIA', 16, 'Q');
const AWS_SECRET = 'fake/Secret+' + 'Z'.repeat(28);
const JWT = ['eyJ' + 'a'.repeat(12), 'eyJ' + 'b'.repeat(12), 'c'.repeat(12)].join('.');
const PRIVATE_KEY_BODY = 'FAKEKEYBODY' + 'M'.repeat(40);
const DB_PASSWORD = 'fake' + '-pass' + '-word';

function privateKeyBlock(label: string): string {
  const dashes = '-'.repeat(5);
  return [
    `${dashes}BEGIN ${label}PRIVATE KEY${dashes}`,
    PRIVATE_KEY_BODY,
    `${dashes}END ${label}PRIVATE KEY${dashes}`,
  ].join('\n');
}

describe('scrubSecrets', () => {
  it.each([
    ['AWS access key id', 'AWS_KEY', AWS_KEY_ID],
    ['AWS temporary access key id', 'AWS_KEY', AWS_SESSION_KEY_ID],
    ['Anthropic key', 'API_KEY', fake('sk-' + 'ant-api03-', 30)],
    ['OpenAI-style key', 'API_KEY', fake('sk-', 30)],
    ['GitHub personal token', 'GH_TOKEN', fake('ghp' + '_', 36)],
    ['GitHub OAuth token', 'GH_TOKEN', fake('gho' + '_', 36)],
    ['GitHub server token', 'GH_TOKEN', fake('ghs' + '_', 36)],
    ['GitHub fine-grained token', 'GH_TOKEN', fake('github' + '_pat_', 40)],
    ['Slack bot token', 'SLACK_TOKEN', fake('xoxb' + '-', 24, '0')],
    ['Slack user token', 'SLACK_TOKEN', fake('xoxp' + '-', 24, '0')],
    ['Linear API key', 'LINEAR_KEY', fake('lin' + '_api_', 30)],
    ['PostHog personal key', 'POSTHOG_KEY', fake('phx' + '_', 30)],
    ['JSON Web Token', 'JWT', JWT],
    ['Stripe key', 'STRIPE_KEY', fake('sk' + '_test_', 24)],
    ['Google Cloud key', 'GCP_KEY', fake('AI' + 'za', 35)],
    ['npm token', 'NPM_TOKEN', fake('npm' + '_', 36)],
    ['SendGrid key', 'SENDGRID_KEY', ['SG', 'X'.repeat(16), 'Y'.repeat(16)].join('.')],
    ['Twilio key', 'TWILIO_KEY', fake('SK', 32, 'a')],
    ['Mailchimp key', 'MAILCHIMP_KEY', fake('', 32, 'a') + '-us' + '12'],
  ])('replaces a %s and leaves the text around it', (_name, label, secret) => {
    expect(scrubSecrets(`before ${secret} after`)).toEqual({
      text: `before [REDACTED_${label}] after`,
      replacements: 1,
    });
  });

  it.each([
    ['a commit SHA', `commit ${'0a1b2c3d4e'.repeat(4)} landed`],
    ['a UUID', 'session 123e4567-e89b-42d3-a456-426614174000 started'],
    ['a SHA-256 digest', `digest ${'0a1b2c3d'.repeat(8)} matches`],
    ['a long identifier', 'call handlePostToolUseFailureRecordWriterForSession next'],
    ['an assignment with an ordinary name', `BUILD_ID=${'b'.repeat(20)} make`],
  ])('leaves %s alone', (_name, input) => {
    expect(scrubSecrets(input)).toEqual({ text: input, replacements: 0 });
  });

  it('replaces a secret access key that follows its name', () => {
    const { text } = scrubSecrets(`aws_secret_access_key = ${AWS_SECRET}\nregion = us-west-2`);

    expect(text).not.toContain(AWS_SECRET);
    expect(text).toBe('aws_secret_access_key = [REDACTED_AWS_SECRET]\nregion = us-west-2');
  });

  it('replaces the bearer token of an Authorization header', () => {
    const token = fake('fake.bearer-', 8);

    const { text } = scrubSecrets(`curl -H "Authorization: Bearer ${token}" https://example.test`);

    expect(text).toBe('curl -H "Authorization: Bearer [REDACTED]" https://example.test');
  });

  it.each(['', 'RSA ', 'EC ', 'OPENSSH '])('replaces a whole %sprivate key block', (label) => {
    const { text, replacements } = scrubSecrets(`key:\n${privateKeyBlock(label)}\ndone`);

    expect(text).toBe('key:\n[REDACTED_PRIVATE_KEY]\ndone');
    expect(replacements).toBe(1);
  });

  it.each(['postgres', 'postgresql', 'mysql', 'mongodb', 'redis', 'amqp'])(
    'replaces only the password of a %s connection string',
    (scheme) => {
      const { text } = scrubSecrets(`url ${scheme}://app:${DB_PASSWORD}@db.internal:5432/main ok`);

      expect(text).toBe(`url ${scheme}://app:[REDACTED]@db.internal:5432/main ok`);
    },
  );

  it.each([
    'CLIENT_SECRET',
    'SESSION_TOKEN',
    'DB_PASSWORD',
    'DB_PASSWD',
    'SERVICE_API_KEY',
    'SERVICE_APIKEY',
    'SIGNING_PRIVATE_KEY',
  ])('replaces the value of a %s assignment and keeps the name', (name) => {
    const { text } = scrubSecrets(`PORT=3000\n${name}=fakevalue1\nHOST=localhost`);

    expect(text).toBe(`PORT=3000\n${name}=[REDACTED]\nHOST=localhost`);
  });

  it.each([
    'max_tokens: 4096',
    'token_count=12',
    'use_token=true',
    'password=short',
    'api_key: null',
    'secret = undefined',
    '{"max_tokens":4096,"password":"abc"}',
    'run --token 1234567890',
  ])('leaves %s alone: the value cannot be a secret', (input) => {
    expect(scrubSecrets(input)).toEqual({ text: input, replacements: 0 });
  });

  it.each([
    ['PASSWORD=', 'fake' + 'pass' + '1234'],
    ['api_key: ', 'fake' + 'f'.repeat(16)],
    ['run --token ', 'fake' + 'word'],
  ])('still replaces a credential-sized value after %s', (head, value) => {
    expect(scrubSecrets(`${head}${value} next`)).toEqual({
      text: `${head}[REDACTED] next`,
      replacements: 1,
    });
  });

  it('replaces a bearer token that has no Authorization header', () => {
    const token = fake('fake.bearer-', 8);

    expect(scrubSecrets(`sent Bearer ${token} to the API`)).toEqual({
      text: 'sent Bearer [REDACTED] to the API',
      replacements: 1,
    });
  });

  it('replaces a single-quoted assignment value and keeps the quotes', () => {
    const value = 'fake' + ' value ' + 'twelve';

    expect(scrubSecrets(`PASSWORD='${value}' next`).text).toBe("PASSWORD='[REDACTED]' next");
  });

  it('replaces a value inside escaped JSON and keeps the escaped quotes', () => {
    const value = 'fake' + 'f'.repeat(16);

    expect(scrubSecrets(`{\\"api_key\\":\\"${value}\\"}`).text).toBe(
      '{\\"api_key\\":\\"[REDACTED]\\"}',
    );
  });

  it.each([',', ';', ')', '}', ']'])(
    'finishes quickly on a named value of 100,000 "%s" that ends in another character',
    (character) => {
      const input = `token=${character.repeat(100_000)}x`;

      const started = performance.now();
      const { text } = scrubSecrets(input);
      const elapsedMs = performance.now() - started;

      expect(text).toBe('token=[REDACTED]');
      expect(elapsedMs).toBeLessThan(1000);
    },
  );

  it('replaces a quoted assignment value that contains spaces', () => {
    const { text } = scrubSecrets(`DB_PASSWORD="fake value one" next`);

    expect(text).toBe('DB_PASSWORD="[REDACTED]" next');
  });

  it.each([
    ['a JSON value', '"', `"password":"ab\\"${'cdefghijkl'}"`, '"password":"[REDACTED]"'],
    ['a single-quoted value', "'", `PASSWORD='ab\\'${'cdefghijkl'}' next`, "PASSWORD='[REDACTED]' next"],
    ['a value ending in an escaped backslash', '"', `"password":"${'abcdefghij'}\\\\","user":"ada"`, '"password":"[REDACTED]","user":"ada"'],
  ])('replaces the whole of %s that holds an escaped %s', (_name, _quote, input, expected) => {
    expect(scrubSecrets(input)).toEqual({ text: expected, replacements: 1 });
  });

  it('still replaces a single-quoted shell value that ends in a backslash', () => {
    const value = 'fake' + 'value' + 'twelve';

    expect(scrubSecrets(`PASSWORD='${value}\\' next`).text).toBe("PASSWORD='[REDACTED]' next");
  });

  it.each([
    ['backslashes in a double-quoted value', `token="${'\\'.repeat(100_000)}`],
    ['backslashes in a single-quoted value', `token='${'\\'.repeat(100_001)}`],
    ['escaped quotes in a double-quoted value', `token="${'\\"'.repeat(50_000)}`],
    ['escaped quotes in a single-quoted value', `token='${"\\'".repeat(50_000)}`],
    ['double-quoted values that never close', 'token="a\\" '.repeat(10_000)],
    ['single-quoted values that never close', "token='a\\' ".repeat(10_000)],
  ])('finishes quickly on 100,000 characters of %s', (_name, input) => {
    const started = performance.now();
    const { text } = scrubSecrets(input);
    const elapsedMs = performance.now() - started;

    expect(typeof text).toBe('string');
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('counts each secret once in a string that holds several', () => {
    const input = [
      `id ${AWS_KEY_ID}`,
      `jwt ${JWT}`,
      `db postgres://app:${DB_PASSWORD}@db.internal/main`,
      'DB_PASSWORD=fakevalue1',
    ].join('\n');

    expect(scrubSecrets(input).replacements).toBe(4);
  });

  it('names the kind of each secret it replaced, with a count and nothing of the secret', () => {
    const input = [
      `id ${AWS_KEY_ID}`,
      `jwt ${JWT} and again ${JWT}`,
      `db postgres://app:${DB_PASSWORD}@db.internal/main`,
      `key:\n${privateKeyBlock('RSA ')}`,
      'DB_PASSWORD=fakevalue1',
    ].join('\n');

    const { kinds, replacements } = scrubSecretsByKind(input);

    expect(kinds).toEqual({
      aws_key: 1,
      jwt: 2,
      connection_string: 1,
      private_key: 1,
      named_value: 1,
    });
    expect(replacements).toBe(6);
    expect(scrubSecretsByKind('no secret here').kinds).toEqual({});
  });

  it('leaves a PostHog project key alone, bare or assigned', () => {
    const projectKey = fake('phc' + '_', 43);
    const input = `init ${projectKey}\nNEXT_PUBLIC_POSTHOG_KEY=${projectKey}\nPOSTHOG_API_KEY=${projectKey}`;

    expect(scrubSecrets(input)).toEqual({ text: input, replacements: 0 });
  });

  it('leaves ordinary prose and code alone', () => {
    const input = [
      'Fix the flaky test in services/api/src/parse/extractor.spec.ts, then run it again.',
      'The bearer of this note asked: why does redis://localhost:6379/0 time out at 10:30?',
      'const total = items.map((item) => item.count).reduce((a, b) => a + b, 0);',
    ].join('\n');

    expect(scrubSecrets(input)).toEqual({ text: input, replacements: 0 });
  });

  it('changes nothing when it scrubs its own output', () => {
    const input = [
      `id ${AWS_KEY_ID} aws_secret_access_key=${AWS_SECRET}`,
      `Authorization: Bearer ${JWT}`,
      `ANTHROPIC_API_KEY=${fake('sk-' + 'ant-api03-', 30)}`,
      `GH_TOKEN="${fake('ghp' + '_', 36)}" --token ${fake('xoxb' + '-', 24, '0')}`,
      `SSH_KEY=${privateKeyBlock('RSA ')}`,
      `DATABASE_URL=postgres://app:${DB_PASSWORD}@db.internal:5432/main`,
      `{"password":"fakevalue1","nested":"{\\"api_key\\":\\"fakevalue2\\"}"}`,
    ].join('\n');

    const once = scrubSecrets(input);

    expect(once.replacements).toBeGreaterThan(0);
    expect(scrubSecrets(once.text)).toEqual({ text: once.text, replacements: 0 });
  });

  it.each([
    ['a JWT prefix', 'eyJ'],
    ['a JWT that never closes', 'eyJab.'],
    ['a key prefix', 'sk-'],
    ['a connection string with no host', 'postgres://a:'],
    ['a secret name with no value', 'TOKEN'],
    ['an Authorization header with no token', 'Authorization: '],
    ['a quoted assignment that never closes', 'PASSWORD=\\"'],
    ['one long word', 'a'],
    ['dashes', '-'],
    ['a lone surrogate', '\uD800'],
  ])('finishes quickly on 100,000 characters of %s', (_name, unit) => {
    const input = unit.repeat(Math.ceil(100_000 / unit.length));

    const started = performance.now();
    const { text } = scrubSecrets(input);
    const elapsedMs = performance.now() - started;

    expect(typeof text).toBe('string');
    expect(elapsedMs).toBeLessThan(1000);
  });

  // Twenty times the size of the cases above: a header cannot be shorter than 22 characters, and
  // at 100,000 characters a lazy `BEGIN[\s\S]*?END` pattern rescanning from each one still
  // finishes in about a tenth of the bound.
  it('finishes quickly on 2,000,000 characters of private key headers with no end', () => {
    const dashes = '-'.repeat(5);
    const header = `${dashes}BEGIN PRIVATE KEY`;
    const input = header.repeat(Math.ceil(2_000_000 / header.length)) + dashes;

    const started = performance.now();
    const { text } = scrubSecrets(input);
    const elapsedMs = performance.now() - started;

    expect(text).not.toContain('BEGIN');
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('removes everything after a private key header that has no end line', () => {
    const dashes = '-'.repeat(5);
    const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAABlwAAAAdzc2gtcn';
    const input = `use this one\n${dashes}BEGIN OPENSSH PRIVATE KEY${dashes}\n${body}\n${body}\nand then restart`;

    const { text, replacements } = scrubSecrets(input);

    expect(text.startsWith('use this one\n')).toBe(true);
    expect(text).not.toContain(body);
    expect(text).not.toContain('and then restart');
    expect(replacements).toBe(1);
  });
});

describe('redactObject', () => {
  it('scrubs string values at every depth and leaves other values as they are', () => {
    const scrubbed = redactObject({
      command: `echo ${AWS_KEY_ID}`,
      count: 3,
      nested: { lines: [`jwt ${JWT}`, 7], note: 'plain' },
    });

    expect(scrubbed).toEqual({
      command: 'echo [REDACTED_AWS_KEY]',
      count: 3,
      nested: { lines: ['jwt [REDACTED_JWT]', 7], note: 'plain' },
    });
  });

  it('replaces a long string held under a secret-looking key whatever its shape', () => {
    expect(redactObject({ apiToken: 'plain words here', user: 'ada' })).toEqual({
      apiToken: '[REDACTED]',
      user: 'ada',
    });
  });

  it.each(['ABC-1', '4096', 'true', 'undefined'])(
    'leaves %s readable under a secret-looking key',
    (value) => {
      expect(redactObject({ apiToken: value })).toEqual({ apiToken: value });
    },
  );

  it.each([
    { key: 'x'.repeat(40) },
    { author: 'someone-with-a-long-name' },
    { authority: 'the-platform-team-lead' },
  ])('does not treat %j as a secret-named key', (input) => {
    expect(redactObject(input)).toEqual(input);
  });
});

describe('scrubForSummary', () => {
  it('scrubs a secret that a later 200-character cut would have split', () => {
    const command = `${'x'.repeat(190)} ${JWT}`;

    const scrubbed = scrubForSummary({ command }) as { command: string };

    expect(scrubbed.command.slice(0, 200)).not.toContain('eyJ');
    expect(scrubbed.command).toBe(`${'x'.repeat(190)} [REDACTED_JWT]`);
  });
});

describe('redactSensitive', () => {
  it('returns the scrubbed text', () => {
    expect(redactSensitive(`id ${AWS_KEY_ID}`)).toBe('id [REDACTED_AWS_KEY]');
  });
});
