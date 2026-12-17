import {
  buildTagFilterOptions,
  collectEntryTags,
  entryMatchesPatterns,
  entryTags,
  matchingTags,
  matchesTagPattern,
  parseTagPatterns,
  tagPatternLabel,
} from './tags';

describe('parseTagPatterns', () => {
  it('parses exact and prefix (wildcard) patterns', () => {
    const patterns = parseTagPatterns('retracted\nMonograph: *\n  Monograph: *  \n\n');
    expect(patterns.map((p) => ({ value: p.value, exact: p.exact }))).toEqual([
      { value: 'retracted', exact: true },
      { value: 'monograph:', exact: false },
    ]);
  });

  it('splits patterns on commas as well as newlines', () => {
    expect(parseTagPatterns('Monograph: *, retracted\nOther').map((p) => p.raw)).toEqual(
      ['Monograph: *', 'retracted', 'Other']
    );
  });

  it('handles empty and blank input', () => {
    expect(parseTagPatterns('')).toEqual([]);
    expect(parseTagPatterns(undefined)).toEqual([]);
    expect(parseTagPatterns(' * ')).toEqual([]);
  });

  it('keeps the raw label for display', () => {
    expect(parseTagPatterns('Monograph: *')[0].raw).toBe('Monograph: *');
  });
});

describe('entryTags', () => {
  it('reads a CSL tags array of strings', () => {
    expect(entryTags({ id: 'a', tags: ['Monograph: study', 'Retracted'] })).toEqual([
      'Monograph: study',
      'Retracted',
    ]);
  });

  it('reads Zotero-style tags objects', () => {
    expect(entryTags({ tags: [{ tag: 'one' }, { tag: 'two' }] })).toEqual([
      'one',
      'two',
    ]);
  });

  it('splits string tags and keyword fields', () => {
    expect(entryTags({ tags: 'a; b, c' })).toEqual(['a', 'b', 'c']);
    expect(entryTags({ keyword: 'x; y' })).toEqual(['x', 'y']);
    expect(entryTags({ keywords: ['k1', 'k2'] })).toEqual(['k1', 'k2']);
  });

  it('dedupes case-insensitively and ignores junk', () => {
    expect(entryTags({ tags: ['Tag', 'tag', '', 42, null] })).toEqual(['Tag']);
    expect(entryTags(null)).toEqual([]);
    expect(entryTags('x')).toEqual([]);
  });
});

describe('tag matching', () => {
  const patterns = parseTagPatterns('retracted\nMonograph: *');

  it('matches exact tags case-insensitively', () => {
    expect(matchesTagPattern('Retracted', patterns[0])).toBe(true);
    expect(matchesTagPattern('retracted-2', patterns[0])).toBe(false);
  });

  it('matches the wildcard as a substring (contains)', () => {
    expect(matchesTagPattern('Monograph: Viola odorata', patterns[1])).toBe(true);
    expect(matchesTagPattern('Topic: Monograph: X', patterns[1])).toBe(true);
    expect(matchesTagPattern('Other', patterns[1])).toBe(false);
  });

  it('builds a clean display label without the wildcard', () => {
    expect(tagPatternLabel(patterns[0])).toBe('retracted');
    expect(tagPatternLabel(patterns[1])).toBe('Monograph:');
  });

  it('matches prefixes with the wildcard', () => {
    const entry = { tags: ['Monograph: Viola odorata', 'Other'] };
    expect(matchingTags(entry, patterns)).toEqual(['Monograph: Viola odorata']);
    expect(entryMatchesPatterns(entry, patterns)).toBe(true);
  });

  it('returns false when nothing matches', () => {
    expect(entryMatchesPatterns({ tags: ['Other'] }, patterns)).toBe(false);
    expect(entryMatchesPatterns({}, patterns)).toBe(false);
  });

  it('empty pattern list matches everything', () => {
    expect(entryMatchesPatterns({ tags: [] }, [])).toBe(true);
  });
});

describe('collectEntryTags', () => {
  it('collects deduped, sorted tags across entries', () => {
    const tags = collectEntryTags([
      { tags: ['b', 'A'] },
      { tags: [{ tag: 'c' }, { tag: 'a' }] },
      null,
    ]);
    expect(tags).toEqual(['A', 'b', 'c']);
  });
});

describe('buildTagFilterOptions', () => {
  it('expands configured patterns into the actual matching tags', () => {
    const patterns = parseTagPatterns('Monograph: *, retracted');
    const available = [
      'Monograph: Viola',
      'Topic: Monograph: X',
      'Other',
      'retracted',
    ];
    const opts = buildTagFilterOptions(patterns, available);
    expect(opts.map((o) => o.tag)).toEqual([
      'Monograph: Viola',
      'Topic: Monograph: X',
      'retracted',
    ]);
  });

  it('omits tags that match no pattern', () => {
    const patterns = parseTagPatterns('Monograph: *');
    expect(buildTagFilterOptions(patterns, ['Other'])).toEqual([]);
  });
});
