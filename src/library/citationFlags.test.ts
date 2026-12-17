import type { BibManager } from '../bib/bibManager';
import {
  CITATION_FLAG_CLASS,
  decorateCitationFlags,
  flaggedKeysFor,
  isCitekeyFlagged,
} from './citationFlags';
import { parseTagPatterns } from './tags';

const patterns = parseTagPatterns('retracted');
const entries: Record<string, unknown> = {
  retracted: { id: 'retracted', tags: ['retracted'] },
  clean: { id: 'clean', tags: ['other'] },
};
const bibManager = {
  getEntryForCitekey: (_path: string | undefined, key: string) =>
    entries[key],
} as unknown as BibManager;

describe('citation flags', () => {
  it('detects flagged citekeys', () => {
    expect(isCitekeyFlagged(bibManager, 'note.md', 'retracted', patterns)).toBe(
      true
    );
    expect(isCitekeyFlagged(bibManager, 'note.md', 'clean', patterns)).toBe(
      false
    );
    expect(isCitekeyFlagged(bibManager, 'note.md', 'missing', patterns)).toBe(
      false
    );
    expect(isCitekeyFlagged(bibManager, 'note.md', 'retracted', [])).toBe(
      false
    );
  });

  it('returns only flagged keys for a citation', () => {
    expect(flaggedKeysFor(bibManager, 'note.md', ['clean', 'retracted'], patterns)).toEqual([
      'retracted',
    ]);
  });

  it('flags only the relevant item in a grouped citation', () => {
    const root = document.createElement('span');
    root.innerHTML =
      '<span class="pandoc-citation-item" data-citekey="clean">Clean</span>; ' +
      '<span class="pandoc-citation-item" data-citekey="retracted">Retracted</span>';
    const any = decorateCitationFlags(
      root,
      bibManager,
      'note.md',
      patterns,
      ['clean', 'retracted']
    );
    expect(any).toBe(true);
    const items = root.querySelectorAll<HTMLElement>('.pandoc-citation-item');
    expect(items[0].classList.contains(CITATION_FLAG_CLASS)).toBe(false);
    expect(items[1].classList.contains(CITATION_FLAG_CLASS)).toBe(true);
    expect(root.classList.contains(CITATION_FLAG_CLASS)).toBe(false);
  });

  it('falls back to the whole citation when there are no item elements', () => {
    const root = document.createElement('span');
    root.textContent = '(Clean, 2020)';
    expect(
      decorateCitationFlags(root, bibManager, 'note.md', patterns, ['clean'])
    ).toBe(false);
    expect(root.classList.contains(CITATION_FLAG_CLASS)).toBe(false);

    const flaggedRoot = document.createElement('span');
    flaggedRoot.textContent = '(Retracted, 2020)';
    expect(
      decorateCitationFlags(
        flaggedRoot,
        bibManager,
        'note.md',
        patterns,
        ['retracted']
      )
    ).toBe(true);
    expect(flaggedRoot.classList.contains(CITATION_FLAG_CLASS)).toBe(true);
  });
});
