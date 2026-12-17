import type { PartialCSLEntry } from '../bib/types';
import {
  buildFindingNoteContent,
  buildFindingNoteIndex,
  findingNoteCitekeyInFolder,
  findingNoteLinkName,
  nextFindingNoteIndex,
  noteBaseName,
  noteLinkPath,
  notePrefix,
  normalizeNoteName,
} from './findingNotes';

const entry = {
  id: 'grieve1971',
  title: 'A Modern Herbal',
  type: 'book',
  author: [{ family: 'Grieve', given: 'Maud' }],
  issued: { 'date-parts': [[1971]] },
  publisher: 'Hafner',
  URL: 'https://example.org/herbal',
  DOI: '10.1000/xyz',
  abstract: 'A very long abstract that must be included.',
} as unknown as PartialCSLEntry;

describe('buildFindingNoteContent', () => {
  const out = buildFindingNoteContent(entry);

  it('writes the expected frontmatter keys', () => {
    expect(out).toContain('citekey: "grieve1971"');
    expect(out).toContain('title: "A Modern Herbal"');
    expect(out).toContain('author:');
    expect(out).toContain('  - "Grieve, Maud"');
    expect(out).toContain('issued: 1971');
    expect(out).toContain('type: "book"');
    expect(out).toContain('publisher: "Hafner"');
    expect(out).toContain('doi: "10.1000/xyz"');
    expect(out).toContain('url: "https://example.org/herbal"');
  });

  it('includes the abstract in the body and has a valid frontmatter block', () => {
    expect(out.startsWith('---\n')).toBe(true);
    expect(out).toContain('\n---\n');
    const body = out.split('\n---\n')[1] ?? '';
    expect(body).not.toContain('abstract:');
    expect(body).toContain('## Abstract for A Modern Herbal');
    expect(body).toContain('A very long abstract that must be included.');
  });

  it('appends the abstract after the summary prompt', () => {
    const prompt = '==Create a summary for @grieve1971, A Modern Herbal==';
    expect(out).toContain(prompt);
    expect(out.indexOf(prompt)).toBeLessThan(out.indexOf('A very long abstract'));
  });

  it('falls back to a plain Abstract heading when there is no title', () => {
    const bare = buildFindingNoteContent({
      id: 'x1999',
      title: '',
      abstract: 'Some abstract',
    } as PartialCSLEntry);
    expect(bare).toContain('## Abstract\n\nSome abstract');
  });

  it('handles a missing title', () => {
    const bare = buildFindingNoteContent({ id: 'x1999', title: '' } as PartialCSLEntry);
    expect(bare).toContain('==Create a summary for @x1999==');
    expect(bare.trimEnd().endsWith('==Create a summary for @x1999==')).toBe(true);
    expect(bare).not.toContain('## Abstract');
  });
});

describe('note naming', () => {
  it('sanitizes unsafe characters', () => {
    expect(notePrefix('a/b:c')).toBe('a-b-c');
  });

  it('builds file and link names', () => {
    expect(findingNoteLinkName('smith-2020', 1)).toBe('smith-2020-1');
  });

  it('builds full embed link paths (folder + name, no extension)', () => {
    expect(noteLinkPath('_notes/grieve1971-0.md')).toBe('_notes/grieve1971-0');
    expect(noteLinkPath('grieve1971-0.md')).toBe('grieve1971-0');
    expect(noteBaseName('_notes/sub/grieve1971-0.md')).toBe('grieve1971-0');
  });

  it('normalizes link names', () => {
    expect(normalizeNoteName('ABC-0')).toBe('abc-0');
  });
});

describe('buildFindingNoteIndex', () => {
  const files = [
    { path: '_notes/grieve1971-0.md', name: 'grieve1971-0' },
    { path: '_notes/grieve1971-1.md', name: 'grieve1971-1' },
    { path: '_notes/smith-2020-0.md', name: 'smith-2020-0' },
    { path: '_notes/sub/deep-2.md', name: 'deep-2' },
    { path: 'other/elsewhere-0.md', name: 'elsewhere-0' },
    { path: '_notes/notindexed.md', name: 'notindexed' },
  ];

  it('indexes only the configured folder (subfolders included)', () => {
    const idx = buildFindingNoteIndex(files, '_notes');
    expect(idx.get('grieve1971')?.map((n) => n.index)).toEqual([0, 1]);
    expect(idx.get('smith-2020')?.[0]?.index).toBe(0);
    expect(idx.get('deep')?.[0]?.index).toBe(2);
    expect(idx.has('elsewhere')).toBe(false);
    expect(idx.has('notindexed')).toBe(false);
  });

  it('treats a blank folder as the whole vault', () => {
    const idx = buildFindingNoteIndex(files, '');
    expect(idx.has('elsewhere')).toBe(true);
  });

  it('allocates the next free index', () => {
    const idx = buildFindingNoteIndex(files, '_notes');
    expect(nextFindingNoteIndex(idx.get('grieve1971') ?? [])).toBe(2);
    expect(nextFindingNoteIndex(idx.get('smith-2020') ?? [])).toBe(1);
    expect(nextFindingNoteIndex([])).toBe(0);
  });
});

describe('findingNoteCitekeyInFolder', () => {
  it('extracts the citekey of a finding note within the folder', () => {
    expect(findingNoteCitekeyInFolder('_notes/grieve1971-0.md', '_notes')).toBe(
      'grieve1971'
    );
    expect(findingNoteCitekeyInFolder('_notes/smith-2020-1.md', '_notes')).toBe(
      'smith-2020'
    );
    // subfolders included
    expect(findingNoteCitekeyInFolder('_notes/sub/deep-2.md', '_notes')).toBe('deep');
  });

  it('returns null outside the folder or without an index suffix', () => {
    expect(findingNoteCitekeyInFolder('other/elsewhere-0.md', '_notes')).toBeNull();
    expect(findingNoteCitekeyInFolder('_notes/notindexed.md', '_notes')).toBeNull();
    expect(findingNoteCitekeyInFolder('_notes/-0.md', '_notes')).toBeNull();
  });

  it('treats a blank folder as the whole vault', () => {
    expect(findingNoteCitekeyInFolder('other/elsewhere-0.md', '')).toBe('elsewhere');
  });
});
