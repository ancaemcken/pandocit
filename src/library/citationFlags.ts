import type { BibManager } from '../bib/bibManager';
import { matchingTags, type TagPattern } from './tags';

/** Classe ajoutée aux citations / entrées correspondant à un tag de surlignage. */
export const CITATION_FLAG_CLASS = 'is-flagged';
/** Classe ajoutée aux transclusions de notes appartenant à un item signalé. */
export const EMBED_FLAG_CLASS = 'pwc-embed-flagged';

export function isCitekeyFlagged(
  bibManager: BibManager | undefined,
  sourcePath: string | undefined,
  citekey: string,
  patterns: TagPattern[],
  cache?: Map<string, boolean>
): boolean {
  if (!bibManager || !patterns.length || !citekey?.trim()) return false;
  const cacheKey = `${sourcePath ?? ''}\u0000${citekey}`;
  if (cache) {
    const hit = cache.get(cacheKey);
    if (hit !== undefined) return hit;
  }
  const entry = bibManager.getEntryForCitekey(sourcePath, citekey);
  const flag = !!(entry && matchingTags(entry, patterns).length > 0);
  cache?.set(cacheKey, flag);
  return flag;
}

export function flaggedKeysFor(
  bibManager: BibManager | undefined,
  sourcePath: string | undefined,
  citekeys: string[],
  patterns: TagPattern[],
  cache?: Map<string, boolean>
): string[] {
  return citekeys.filter((key) =>
    isCitekeyFlagged(bibManager, sourcePath, key, patterns, cache)
  );
}

/**
 * Applique `is-flagged` aux citations individuelles d'une citation rendue.
 * Si le rendu ne contient pas de sous-éléments par item (sortie citeproc simple),
 * la classe est posée sur le conteneur complet.
 */
export function decorateCitationFlags(
  root: HTMLElement,
  bibManager: BibManager | undefined,
  sourcePath: string | undefined,
  patterns: TagPattern[],
  fallbackKeys: string[],
  cache?: Map<string, boolean>
): boolean {
  const items = Array.from(
    root.querySelectorAll<HTMLElement>('[data-citekey]')
  );
  let anyFlagged = false;
  if (items.length) {
    for (const el of items) {
      const keys = (el.getAttribute('data-citekey') ?? '')
        .split('|')
        .filter(Boolean);
      const flagged = keys.some((key) =>
        isCitekeyFlagged(bibManager, sourcePath, key, patterns, cache)
      );
      el.classList.toggle(CITATION_FLAG_CLASS, flagged);
      if (flagged) anyFlagged = true;
    }
    root.classList.remove(CITATION_FLAG_CLASS);
  } else {
    anyFlagged = fallbackKeys.some((key) =>
      isCitekeyFlagged(bibManager, sourcePath, key, patterns, cache)
    );
    root.classList.toggle(CITATION_FLAG_CLASS, anyFlagged);
  }
  return anyFlagged;
}
