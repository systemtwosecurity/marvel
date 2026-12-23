import { contentKeywords, isContentRelevant, CONTENT_MATCH_MIN_TOKENS } from './edit-content-match';

const match = (edit: string, lessonText: string): boolean =>
  isContentRelevant(contentKeywords(edit), lessonText);

describe('contentKeywords', () => {
  it('keeps a dotted call chain as one token so it can match a lesson naming it', () => {
    expect(contentKeywords('results = await asyncio.gather(*tasks)')).toContain('asyncio.gather');
  });

  it('also emits chain segments, because lessons name members as separate words', () => {
    // Code: `this.scheduler.refresh()`. Lesson: "scheduler refresh must not…".
    const keywords = contentKeywords('await this.scheduler.refresh()');
    expect(keywords).toContain('scheduler');
    expect(keywords).toContain('refresh');
  });

  it('matches a token that ends a sentence in lesson prose', () => {
    // Lessons are prose: 'use asyncio.gather.' must tokenize the same as code.
    expect(contentKeywords('Prefer asyncio.gather.')).toContain('asyncio.gather');
  });

  it('drops language syntax that appears in every diff', () => {
    const keywords = contentKeywords(
      'export const reconnect = async () => { try { return null; } catch (e) {} }',
    );
    for (const syntax of ['export', 'const', 'async', 'return', 'null', 'catch']) {
      expect(keywords).not.toContain(syntax);
    }
    expect(keywords).toContain('reconnect');
  });

  it('drops tokens too short to distinguish anything', () => {
    // Including dotted ones: `cfg.id` clears the length bar only by counting
    // its dot, and neither half says what the edit is about.
    expect(contentKeywords('cfg.id = row.pk')).toEqual(new Set());
  });

  it('splits a camelCase identifier into its parts, keeping the joined form too', () => {
    // Both spellings occur in the corpus — a lesson may name the class or
    // describe it in words — so neither form may be traded for the other.
    const keywords = contentKeywords('inject(OrderCacheClient)', { splitIdentifiers: true });
    expect(keywords).toContain('ordercacheclient');
    expect(keywords).toContain('order');
    expect(keywords).toContain('cache');
    expect(keywords).toContain('client');
  });

  it('splits an acronym run from the word it prefixes', () => {
    // The lowercase-to-uppercase rule alone leaves `HTTPSProxy` welded: there is
    // no lowercase character at the seam for it to match on.
    const keywords = contentKeywords('new HTTPSProxyAgent(url)', { splitIdentifiers: true });
    expect(keywords).toContain('https');
    expect(keywords).toContain('proxy');
    expect(keywords).toContain('agent');
  });

  it('does not split a lowercase run that merely contains a shorter word', () => {
    // Splitting is driven by case boundaries, not by dictionary lookup, so
    // `rediscovery` must not yield `order`.
    expect(contentKeywords('rediscovery pass', { splitIdentifiers: true })).not.toContain('order');
  });

  it('leaves identifiers joined unless splitting is asked for', () => {
    // The default is what the injection gate gets. Splitting is opt-in because
    // it changes what the gate's two-token floor counts, not merely how much it
    // matches — see the isContentRelevant test below.
    const keywords = contentKeywords('inject(OrderCacheClient)');
    expect(keywords).toContain('ordercacheclient');
    expect(keywords).not.toContain('order');
  });

  it('never invents a dotted chain the source did not contain', () => {
    // The split inserts a separator INSIDE `this.scheduler.refreshRate`, so a
    // split pass that also emitted chains would produce `this.scheduler.refresh`
    // — which then matches a lesson naming `scheduler.refresh` exactly.
    const keywords = contentKeywords('await this.scheduler.refreshRate', {
      splitIdentifiers: true,
    });
    expect(keywords).toContain('refresh');
    expect(keywords).toContain('rate');
    expect(keywords).not.toContain('this.scheduler.refresh');
  });
});

describe('isContentRelevant', () => {
  it('surfaces the lesson about the API the edit actually uses', () => {
    expect(
      match(
        '<Modal isOpen={isOpen} onClose={close}>{children}</Modal>',
        'Modal focus must return to the element that opened it as soon as isOpen turns false',
      ),
    ).toBe(true);
  });

  it('stays silent on a diff that shares only generic language with a lesson', () => {
    expect(
      match(
        'try { const r = await this.doThing(); } catch (e) { return null; }',
        'Never swallow a failed write: no try/catch that hides the failure and returns null to the caller',
      ),
    ).toBe(false);
  });

  it('needs more than one shared token, because one is a coincidence', () => {
    // 'scheduler' is the only overlap; 'update' is on both sides but too generic
    // to be worth a slot on its own.
    expect(match('await this.scheduler.refresh()', 'Scheduler configs must be versioned')).toBe(
      false,
    );
    expect(
      match(
        'await this.scheduler.refresh()',
        'Scheduler refresh must not drop jobs that are already queued',
      ),
    ).toBe(true);
  });

  it('reports no match for an empty edit rather than matching everything', () => {
    expect(isContentRelevant(new Set(), 'anything at all about anything')).toBe(false);
  });

  it('does not let two coincidental numeric literals stand in for shared vocabulary', () => {
    // Bare numbers clear the length bar and are not stop-words, so before this
    // was closed a diff and a lesson quoting the same two constants matched —
    // and content relevance outranks file relevance, so the coincidence
    // displaced the lesson that actually names the edited file.
    expect(
      match(
        'setTimeout(fn, 1000); const maxBytes = 4096;',
        'Cap uploads at 4096 bytes and retry after 1000 ms',
      ),
    ).toBe(false);
    // The words around the numbers still carry a match on their own.
    expect(
      match(
        'setTimeout(fn, 1000); const maxBytes = 4096;',
        'setTimeout callbacks must respect maxBytes',
      ),
    ).toBe(true);
  });

  it('does not let the two halves of ONE identifier satisfy the two-token floor', () => {
    // The floor means two INDEPENDENT signals. The parts of a single identifier
    // are not independent, and they are ordinary English nouns — `package`,
    // `version`, `config`, `service` — so a split gate would reach the floor on
    // one identifier. Here the edit is a config read and the lesson is about
    // releases, and splitting `packageVersion` alone would match them.
    expect(
      match(
        "const packageVersion = this.configService.get('x')",
        'Publish a package only after its version is tagged and the changelog names it',
      ),
    ).toBe(false);
  });

  it('counts distinct tokens, not repetitions of one', () => {
    const repeated = 'scheduler scheduler scheduler scheduler';
    expect(CONTENT_MATCH_MIN_TOKENS).toBeGreaterThan(1);
    expect(match(repeated, 'Scheduler setup')).toBe(false);
  });
});
