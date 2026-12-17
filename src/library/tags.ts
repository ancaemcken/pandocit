/** Correspondance de tags de bibliographie (CSL JSON / Zotero) avec des motifs. */

export interface TagPattern {
  /** Libellé tel que saisi. */
  raw: string;
  /** Valeur normalisée (minuscules) : texte exact ou fragment à contenir. */
  value: string;
  /** true = correspondance exacte ; false = contient la valeur (motif en `*`). */
  exact: boolean;
}

/**
 * Analyse une liste de motifs (une ligne par motif). Un `*` final transforme le motif en
 * filtre « contient » : `Monograph: *` correspond à tous les tags contenant
 * `Monograph:`. Les doublons et lignes vides sont ignorés ; comparaison insensible à la casse.
 */
export function parseTagPatterns(input: string | undefined): TagPattern[] {
  const lines = (input ?? '').split(/[\r\n,]+/);
  const out: TagPattern[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const raw = line.trim();
    if (!raw) continue;
    const wildcard = raw.endsWith('*');
    const value = (wildcard ? raw.slice(0, -1) : raw).trim().toLowerCase();
    if (!value) continue;
    const key = `${wildcard ? 'p' : 'e'}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ raw, value, exact: !wildcard });
  }
  return out;
}

/** Libellé affiché pour un motif (sans la syntaxe `*`). */
export function tagPatternLabel(pattern: TagPattern): string {
  return pattern.exact ? pattern.raw : pattern.raw.replace(/\s*\*$/, '').trim();
}

/** Tags distincts présents dans une liste d'entrées, triés (insensible à la casse). */
export function collectEntryTags(entries: unknown[]): string[] {
  const byKey = new Map<string, string>();
  for (const entry of entries) {
    for (const tag of entryTags(entry)) {
      const key = tag.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, tag);
    }
  }
  return Array.from(byKey.values()).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );
}

export interface TagFilterOption {
  /** Tag réel présent dans les données. */
  tag: string;
  /** Motif configuré qui l'a sélectionné. */
  pattern: TagPattern;
}

/**
 * Développe les motifs configurés en tags réels présents dans les données
 * (`Monograph: *` → les tags `Monograph: …` effectivement rencontrés).
 */
export function buildTagFilterOptions(
  patterns: TagPattern[],
  availableTags: string[]
): TagFilterOption[] {
  const out: TagFilterOption[] = [];
  const seen = new Set<string>();
  const sorted = availableTags
    .slice()
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  for (const pattern of patterns) {
    for (const tag of sorted) {
      if (!matchesTagPattern(tag, pattern)) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ tag, pattern });
    }
  }
  return out;
}

/**
 * Tags portés par une entrée : entrée CSL JSON (`tags`, `keyword`, `keywords`) ou
 * données d'item Zotero (`tags: [{ tag }]`). Retourne des chaînes uniques.
 */
export function entryTags(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object') return [];
  const rec = entry as Record<string, unknown>;
  const out: string[] = [];
  const seen = new Set<string>();

  const addTag = (value: unknown) => {
    if (typeof value !== 'string') return;
    const tag = value.trim();
    if (!tag) return;
    const key = tag.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(tag);
  };
  const addList = (value: unknown) => {
    if (typeof value !== 'string') return;
    for (const part of value.split(/[;,]/)) addTag(part);
  };

  const rawTags = rec.tags;
  if (Array.isArray(rawTags)) {
    for (const item of rawTags) {
      if (typeof item === 'string') addTag(item);
      else if (item && typeof item === 'object') {
        const r = item as Record<string, unknown>;
        if (typeof r.tag === 'string') addTag(r.tag);
        else if (typeof r.name === 'string') addTag(r.name);
      }
    }
  } else if (typeof rawTags === 'string') {
    addList(rawTags);
  }

  for (const key of ['keywords', 'keyword']) {
    const value = rec[key];
    if (typeof value === 'string') addList(value);
    else if (Array.isArray(value)) {
      for (const item of value) addTag(item);
    }
  }

  return out;
}

export function matchesTagPattern(tag: string, pattern: TagPattern): boolean {
  const value = tag.trim().toLowerCase();
  if (!value) return false;
  return pattern.exact
    ? value === pattern.value
    : value.includes(pattern.value);
}

/** Tags de l'entrée correspondant à au moins un motif. */
export function matchingTags(entry: unknown, patterns: TagPattern[]): string[] {
  if (!patterns.length) return [];
  return entryTags(entry).filter((tag) =>
    patterns.some((pattern) => matchesTagPattern(tag, pattern))
  );
}

/** Vrai si l'entrée porte au moins un tag correspondant (liste de motifs vide = tout). */
export function entryMatchesPatterns(
  entry: unknown,
  patterns: TagPattern[]
): boolean {
  if (!patterns.length) return true;
  return entryTags(entry).some((tag) =>
    patterns.some((pattern) => matchesTagPattern(tag, pattern))
  );
}
