import { frontmatterField } from './frontmatter';

describe('frontmatterField', () => {
  it('reads a same-line value', () => {
    expect(frontmatterField('---\ndescription: "hi there"\nname: x\n---', 'description')).toBe(
      'hi there',
    );
  });

  it('reads a value placed on an indented continuation line (several marvel-* skills do this)', () => {
    expect(
      frontmatterField("---\ndescription:\n  'multi-line value here'\nname: x\n---", 'description'),
    ).toBe('multi-line value here');
  });

  it('returns empty (not the next key) when the value is genuinely absent', () => {
    expect(
      frontmatterField('---\ndescription:\nname: not-the-description\n---', 'description'),
    ).toBe('');
  });

  it('returns undefined when the field or frontmatter is missing', () => {
    expect(frontmatterField('---\nname: x\n---', 'description')).toBeUndefined();
    expect(frontmatterField('no frontmatter', 'description')).toBeUndefined();
  });
});
