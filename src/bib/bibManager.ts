import { EditorView } from '@codemirror/view';
import CSL from 'citeproc';
import ReferenceList from 'src/main';
import { PartialCSLEntry } from './types';
import Fuse from 'fuse.js';
import { wikilinkLinktext } from './wikilink';
import {
  frontmatterBibliographyValues,
  parseBibliographyPaths,
} from './bibPaths';
import { expandTransclusions } from 'src/transclusions';
import { embeddedMarkdownFiles } from 'src/embeds';
import {
  bibToCSL,
  getBibPath,
  getCSLLocale,
  getCSLStyle,
  getZBib,
  readBibliographyFile,
  refreshZBib,
} from './helpers';
import { parseBibTeXFilePaths } from './bibFilePdfLinks';
import {
  PromiseCapability,
  absolutePathToVaultRelative,
  copyElToClipboard,
  getVaultRoot,
} from 'src/helpers';
import { openPdfForPlugin } from 'src/readers/openDocument';
import {
  RenderedCitation,
  getCitationSegments,
  getCitations,
} from 'src/parser/parser';
import LRUCache from 'lru-cache';
import { Keymap, MarkdownView, TFile, setIcon } from 'obsidian';
import { cite } from 'src/parser/citeproc';
import { setCiteKeyCache } from 'src/editorExtension';
import equal from 'fast-deep-equal';
import { t } from 'src/lang/helpers';
import { getPath, getFs, isDesktop } from 'src/platformAdapter';
import {
  getLinkedFilePathFromAttachmentData,
  normalizeWebHref,
} from 'src/zoteroApi/attachmentLinks';
import { zoteroUriForStorageKey } from 'src/zoteroApi/zoteroMerge';
import { zoteroItemToCsl } from 'src/zoteroApi/zoteroToCsl';

const fuseSettings = {
  includeMatches: true,
  threshold: 0.35,
  minMatchCharLength: 2,
  keys: [
    { name: 'id', weight: 0.7 },
    { name: 'title', weight: 0.3 },
  ],
};

interface ScopedSettings {
  style?: string;
  lang?: string;
  /** Fichiers `bibliography` résolus (frontmatter, un ou plusieurs). */
  bibliography?: string[];
}

export interface FileCache {
  keys: Set<string>;
  resolvedKeys: Set<string>;
  unresolvedKeys: Set<string>;
  bib: HTMLElement;
  citations: RenderedCitation[];
  citeBibMap: Map<string, string>;

  settings: ScopedSettings | null;
  /** Signature du contexte (bibliographie propre + bibliographies des notes transcluses). */
  contextSignature?: string;
  /** Signature des tags de surlignage au moment du calcul. */
  highlightSignature?: string;

  source: {
    /** Cache global (fichier `pathToBibliography` ou bibliothèque Zotero). */
    bibCache?: Map<string, PartialCSLEntry>;
    /** Fichier `bibliography` de la note (mode fusion). */
    scopedBibCache?: Map<string, PartialCSLEntry>;
    fuse?: Fuse<PartialCSLEntry>;
    /** Fuse du fichier `bibliography` de la note (mode fusion). */
    scopedFuse?: Fuse<PartialCSLEntry>;
    engine?: any;
  };
}

/** Fichier `bibliography` de frontmatter analysé (cache par chemin résolu + mtime). */
interface ScopedBibCacheEntry {
  bibCache: Map<string, PartialCSLEntry>;
  fuse: Fuse<PartialCSLEntry>;
  mtime: number | null;
}

export function getScopedSettings(file: TFile): ScopedSettings {
  const metadata = app.metadataCache.getFileCache(file);
  const output: ScopedSettings = {};

  if (!metadata?.frontmatter) {
    return null;
  }

  const { frontmatter } = metadata;

  const rawBibs = frontmatterBibliographyValues(frontmatter.bibliography);
  output.style =
    frontmatter.csl?.trim() ||
    frontmatter['citation-style']?.trim() ||
    undefined;
  output.lang =
    frontmatter.lang?.trim() ||
    frontmatter['citation-language']?.trim() ||
    undefined;

  const hasBib = rawBibs.length > 0;
  if (!hasBib && !output.style && !output.lang) {
    return null;
  }

  const pathApi = getPath();
  const root = getVaultRoot();

  if (hasBib) {
    const resolved: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawBibs) {
      let value = raw;
      // Wikilink Obsidian (`[[chemin/vers/fichier.json]]`) : résolu via l'index des
      // liens (comme l'autocomplétion de l'éditeur) vers un chemin vault-relative
      // canonique — on évite alors la résolution « à côté de la note » ci-dessous.
      const link = wikilinkLinktext(raw);
      if (link) {
        try {
          const dest = app.metadataCache.getFirstLinkpathDest(link, file.path);
          if (dest instanceof TFile && dest.path) value = dest.path;
        } catch {
          // cible introuvable : on garde la valeur (erreur au chargement)
        }
      } else if (!pathApi.isAbsolute(value)) {
        // Chemin relatif : fichier à côté de la note si présent, résolu en chemin
        // absolu sur bureau et en chemin vault-relative sur mobile (adapter.read).
        const noteRelative = pathApi
          .join(pathApi.dirname(file.path), value)
          .replace(/\\/g, '/');
        if (app.vault.getAbstractFileByPath(noteRelative)) {
          value = root ? pathApi.join(root, noteRelative) : noteRelative;
        }
      }
      if (!seen.has(value)) {
        seen.add(value);
        resolved.push(value);
      }
    }
    output.bibliography = resolved;
  }

  return output;
}

/**
 * Valeurs `bibliography` (frontmatter) des notes markdown transcluses dans `file`,
 * récursivement et sans revisiter un fichier déjà parcouru (anti-cycle).
 */
function embeddedBibliographyPaths(root: TFile): string[] {
  const out: string[] = [];
  const seen = new Set<string>([root.path]);
  const visit = (file: TFile): void => {
    for (const dest of embeddedMarkdownFiles(app, file)) {
      if (seen.has(dest.path)) continue;
      seen.add(dest.path);
      const s = getScopedSettings(dest);
      if (s?.bibliography?.length) out.push(...s.bibliography);
      visit(dest);
    }
  };
  visit(root);
  return out;
}

function extractRawLocales(style: string, localeName?: string) {
  const locales = ['en-US'];
  if (localeName) {
    locales.push(localeName);
  }
  if (style) {
    const matches = style.match(/locale="[^"]+"/g);
    if (matches) {
      for (const match of matches) {
        const vals = match.slice(0, -1).slice(8).split(/\s+/);
        for (const val of vals) {
          locales.push(val);
        }
      }
    }
  }
  return normalizeLocales(locales);
}

function normalizeLocales(locales: string[]) {
  const obj: Record<string, boolean> = {};
  for (let locale of locales) {
    locale = locale.split('-').slice(0, 2).join('-');
    if (CSL.LANGS[locale]) {
      obj[locale] = true;
    } else {
      locale = locale.split('-')[0];
      if (CSL.LANG_BASES[locale]) {
        locale = CSL.LANG_BASES[locale].split('_').join('-');
        obj[locale] = true;
      }
    }
  }
  return Object.keys(obj);
}

export class BibManager {
  plugin: ReferenceList;
  fileCache: LRUCache<TFile, FileCache>;
  initPromise: PromiseCapability<void>;

  langCache: Map<string, string> = new Map();
  styleCache: Map<string, string> = new Map();

  bibCache: Map<string, PartialCSLEntry> = new Map();
  /** Clé API Zotero (8 car.) → id CSL / citekey (ne pas indexer dans bibCache). */
  citekeyAliases: Map<string, string> = new Map();
  /** Bibliographies scoped (frontmatter) analysées, indexées par chemin résolu du fichier. */
  scopedBibFiles: Map<string, ScopedBibCacheEntry> = new Map();
  fuse: Fuse<PartialCSLEntry>;
  engine: any;

  zCitekeyToLinks: Map<string, string> = new Map();
  zCitekeyToPDFLinks: Map<string, string[]> = new Map();
  /** Liens http(s) sur pièces jointes `linked_url` — infobulles / actions rapides */
  zCitekeyToWebLinks: Map<string, string[]> = new Map();

  watcherCache: Map<string, { close: () => void }> = new Map();

  constructor(plugin: ReferenceList) {
    this.plugin = plugin;
    this.initPromise = new PromiseCapability();
    this.fileCache = new LRUCache({
      max: 10,
      noDisposeOnSet: true,
      dispose: (cache) => {
        for (const bibPath of cache.settings?.bibliography ?? []) {
          this.clearWatcher(bibPath);
        }
      },
    });
  }

  destroy() {
    this.fileCache.clear();

    for (const watcher of this.watcherCache.values()) {
      watcher.close();
    }

    this.watcherCache.clear();
    this.langCache.clear();
    this.styleCache.clear();
    this.bibCache.clear();
    this.citekeyAliases.clear();
    this.scopedBibFiles.clear();
    this.fuse = null;
    this.engine = null;
    this.plugin = null;
  }

  /** Clé canonique citeproc pour une clé de citation ou un alias Zotero. */
  resolveBibliographyId(
    key: string,
    bibCache: Map<string, PartialCSLEntry> = this.bibCache
  ): string | undefined {
    const k = key?.trim();
    if (!k) return undefined;
    const direct = bibCache.get(k);
    if (direct?.id) return direct.id;
    const alias = this.citekeyAliases.get(k);
    if (alias && bibCache.has(alias)) return alias;
    return undefined;
  }

  hasBibliographyEntry(
    key: string,
    bibCache: Map<string, PartialCSLEntry> = this.bibCache
  ): boolean {
    return !!this.resolveBibliographyId(key, bibCache);
  }

  /** Vrai si le fichier déclare une bibliographie (clé `bibliography`) en frontmatter. */
  hasFrontmatterBibliography(file: TFile): boolean {
    return (getScopedSettings(file)?.bibliography?.length ?? 0) > 0;
  }

  /** Vrai si la note — ou, en mode fusion, une note transcluse — apporte une bibliographie. */
  hasContextBibliography(file: TFile): boolean {
    if (this.hasFrontmatterBibliography(file)) return true;
    if (!this.plugin.settings.mergeScopedBibliography) return false;
    try {
      return embeddedBibliographyPaths(file).length > 0;
    } catch {
      return false;
    }
  }

  registerBibliographyEntry(
    entry: PartialCSLEntry,
    aliasKey?: string
  ): void {
    if (!entry?.id) return;
    this.bibCache.set(entry.id, entry);
    const alias = aliasKey?.trim();
    if (alias && alias !== entry.id) {
      this.citekeyAliases.set(alias, entry.id);
    }
  }

  clearWatcher(path: string) {
    if (this.watcherCache.has(path)) {
      this.watcherCache.get(path).close();
      this.watcherCache.delete(path);
    }
  }

  /** Ferme tous les watchers (bibliothèques globales et scoped). */
  clearAllWatchers(): void {
    for (const watcher of this.watcherCache.values()) {
      watcher.close();
    }
    this.watcherCache.clear();
  }

  async reinit(clearCache: boolean) {
    this.initPromise = new PromiseCapability();
    this.fileCache.clear();
    try {
      if (clearCache) {
        this.bibCache.clear();
        this.citekeyAliases.clear();
      }

      if (this.plugin.settings.pullFromZoteroApi) {
        await this.loadGlobalZoteroApi();
      } else {
        await this.loadGlobalBibFile(true);
      }

      // Les bibliothèques scoped sont re-parsées à la prochaine ouverture de note
      // (invalidées par mtime) : on vide simplement le cache pour un rechargement propre.
      this.scopedBibFiles.clear();

      if (!this.engine && this.bibCache.size > 0) {
        await this.ensureGlobalEngine();
      }

      this.fileCache.clear();
    } finally {
      // Toujours résoudre : une erreur de chargement ne doit pas bloquer le plugin.
      this.initPromise.resolve();
    }
  }

  /** Reconstruit citeproc si le cache bibliographie est prêt mais pas le moteur. */
  async ensureGlobalEngine(): Promise<boolean> {
    if (this.engine) return true;
    const { settings } = this.plugin;
    const style =
      settings.cslStylePath ||
      settings.cslStyleURL ||
      'https://raw.githubusercontent.com/citation-style-language/styles/master/apa.csl';
    const lang = settings.cslLang || 'en-US';
    const styleKey = settings.cslStylePath || style;

    await this.getLangAndStyle(lang, {
      id: style,
      explicitPath: settings.cslStylePath,
    });
    if (!this.styleCache.has(styleKey) || this.bibCache.size === 0) {
      return false;
    }
    try {
      this.engine = this.buildEngine(
        lang,
        this.langCache,
        styleKey,
        this.styleCache,
        this.bibCache
      );
      return !!this.engine;
    } catch (e) {
      console.error('[PandoCit] ensureGlobalEngine', e);
      return false;
    }
  }

  /**
   * Remplit `zCitekeyToPDFLinks` depuis les champs `file` d'un `.bib` (export BBT, etc.).
   * La résolution coffre se fait à l'ouverture (même logique que Zotero).
   */
  async mergePdfLinksFromBibliographyFile(
    bibPath: string | undefined,
    opts?: { replace?: boolean }
  ): Promise<void> {
    const trimmed = bibPath?.trim();
    if (!trimmed) return;

    try {
      const ext = getPath().extname(trimmed).toLowerCase();
      if (ext !== '.bib' && ext !== '.bibtex') return;

      const contents = await readBibliographyFile(trimmed, getVaultRoot);
      const parsed = parseBibTeXFilePaths(contents);

      if (opts?.replace) {
        this.zCitekeyToPDFLinks.clear();
      }

      const pushPath = (citekey: string, filePath: string) => {
        const arr = this.zCitekeyToPDFLinks.get(citekey) ?? [];
        if (!arr.includes(filePath)) arr.push(filePath);
        this.zCitekeyToPDFLinks.set(citekey, arr);
      };

      for (const [citekey, paths] of parsed) {
        for (const filePath of paths) {
          pushPath(citekey, filePath);
          const csl = this.bibCache.get(citekey);
          if (csl?.id && csl.id !== citekey) {
            pushPath(csl.id, filePath);
          }
        }
      }
    } catch (e) {
      console.warn('[PandoCit] Could not read bibliography file= paths', e);
    }
  }

  setFuse(data: PartialCSLEntry[] = []) {
    if (!this.fuse) {
      this.fuse = new Fuse(data, fuseSettings);
    } else {
      this.fuse.setCollection(data);
    }
  }

  updateFuse(data: Map<string, PartialCSLEntry>) {
    if (!this.fuse) return;

    this.fuse.remove((doc) => {
      return data.has(doc.id);
    });

    for (const doc of data.values()) {
      this.fuse.add(doc);
    }
  }

  /** Chemin canonique d'un fichier `bibliography` de frontmatter (clé du cache). */
  private resolveScopedBibPath(bibPath: string): string {
    try {
      return getBibPath(bibPath, getVaultRoot);
    } catch {
      return bibPath;
    }
  }

  private scopedBibFileMtime(path: string): number | null {
    try {
      const file =
        app.vault.getAbstractFileByPath(path) ??
        app.vault.getAbstractFileByPath(
          absolutePathToVaultRelative(path) ?? ''
        );
      if (file instanceof TFile) return file.stat?.mtime ?? null;
    } catch {
      // ignore
    }
    return null;
  }

  /** Analyse (et met en cache par chemin + mtime) le fichier `bibliography` d'un frontmatter. */
  async getScopedBib(
    resolvedPath: string
  ): Promise<ScopedBibCacheEntry | null> {
    const cached = this.scopedBibFiles.get(resolvedPath);
    const mtime = this.scopedBibFileMtime(resolvedPath);
    if (cached && (mtime == null || cached.mtime === mtime)) {
      return cached;
    }
    const bib = await bibToCSL(resolvedPath, getVaultRoot);
    const bibCache = new Map<string, PartialCSLEntry>();
    for (const entry of bib) {
      bibCache.set(entry.id, entry);
    }
    const entry: ScopedBibCacheEntry = {
      bibCache,
      fuse: new Fuse(bib, fuseSettings),
      mtime,
    };
    this.scopedBibFiles.set(resolvedPath, entry);
    return entry;
  }

  /** Vide le cache des bibliothèques scoped (re-parsées au prochain accès). */
  clearScopedBibCache(): void {
    this.scopedBibFiles.clear();
  }

  /**
   * Entrées du contexte scoped du fichier : sa bibliographie + celles des notes
   * transcluses (mode fusion), avec la même priorité que le moteur. Null si aucune.
   */
  async getScopedEntriesForFile(
    file: TFile
  ): Promise<PartialCSLEntry[] | null> {
    try {
      const ctx = await this.resolveScopedContext(getScopedSettings(file), file);
      return ctx ? Array.from(ctx.bibCache.values()) : null;
    } catch (e) {
      console.error('[PandoCit] cannot load scoped bibliography', e);
      return null;
    }
  }

  /**
   * Construit la couche scoped du contexte d'une note : sa propre bibliographie puis
   * celles des notes transcluses (mode fusion). Ordre d'insertion = priorité : la note
   * courante l'emporte, puis la première transclusion rencontrée. Sans transclusion,
   * renvoie le cache par chemin tel quel (zéro copie).
   */
  private async resolveScopedContext(
    settings: ScopedSettings | null,
    contextFile?: TFile,
    includeEmbeds: boolean = this.plugin.settings.mergeScopedBibliography
  ): Promise<{
    bibCache: Map<string, PartialCSLEntry>;
    fuse: Fuse<PartialCSLEntry>;
  } | null> {
    const merge = includeEmbeds;
    const layers: ScopedBibCacheEntry[] = [];
    const seenBib = new Set<string>();

    // Bibliographies propres à la note (une ou plusieurs), dans l'ordre déclaré :
    // la première l'emporte sur les suivantes.
    for (const bibPath of settings?.bibliography ?? []) {
      const resolved = this.resolveScopedBibPath(bibPath);
      if (seenBib.has(resolved)) continue;
      seenBib.add(resolved);
      // Peut lever : la note courante doit rester en échec visible (fallback global).
      const own = await this.getScopedBib(resolved);
      if (own) layers.push(own);
    }

    if (merge && contextFile) {
      for (const bibPath of embeddedBibliographyPaths(contextFile)) {
        const rp = this.resolveScopedBibPath(bibPath);
        if (seenBib.has(rp)) continue;
        seenBib.add(rp);
        try {
          const layer = await this.getScopedBib(rp);
          if (layer) layers.push(layer);
        } catch (e) {
          // Une transclusion en échec ne bloque pas la note courante.
          console.error('[PandoCit] cannot load embedded bibliography', rp, e);
        }
      }
    }

    if (!layers.length) return null;
    if (layers.length === 1) {
      return { bibCache: layers[0].bibCache, fuse: layers[0].fuse };
    }
    const bibCache = new Map<string, PartialCSLEntry>();
    for (const layer of layers) {
      for (const [id, entry] of layer.bibCache) {
        if (!bibCache.has(id)) bibCache.set(id, entry);
      }
    }
    return {
      bibCache,
      fuse: new Fuse(Array.from(bibCache.values()), fuseSettings),
    };
  }

  /**
   * Données de l'onglet « non utilisées » : entrées candidates du scope local de la
   * note et ensemble des citekeys citées dans le document (transclusions incluses le
   * cas échéant).
   *
   * @param opts.countTransclusions  comptabiliser aussi les citations des notes
   *   transcluses (défaut : réglage `unusedCountTransclusions`).
   * @param opts.mergeTranscludedBibs  inclure les bibliographies des notes transcluses
   *   dans les entrées candidates (défaut : réglage `unusedMergeTranscludedBibs`).
   *
   * Retourne null si aucune bibliographie locale n'est disponible.
   */
  async getScopedUnusedDataForFile(
    file: TFile,
    opts?: {
      countTransclusions?: boolean;
      mergeTranscludedBibs?: boolean;
    }
  ): Promise<{
    entries: PartialCSLEntry[];
    cited: Set<string>;
  } | null> {
    const settings = getScopedSettings(file);
    const countTransclusions =
      opts?.countTransclusions ??
      this.plugin.settings.unusedCountTransclusions ??
      true;
    const mergeTranscludedBibs =
      opts?.mergeTranscludedBibs ??
      this.plugin.settings.unusedMergeTranscludedBibs ??
      false;

    if (!settings?.bibliography?.length && !mergeTranscludedBibs) return null;

    // Entrées candidates : les bibliographies de la note (une ou plusieurs),
    // éventuellement complétées par celles des notes transcluses.
    const ctx = await this.resolveScopedContext(
      settings,
      file,
      mergeTranscludedBibs
    );
    const pool = ctx?.bibCache ?? null;
    if (!pool) return null;

    // Usage : texte enregistré de la note, éventuellement enrichi du contenu transclus.
    const raw = await this.plugin.app.vault.cachedRead(file);
    const content = countTransclusions
      ? await expandTransclusions(this.plugin.app, file, raw)
      : raw;

    const cited = new Set<string>();
    const groups = getCitationSegments(
      content,
      !this.plugin.settings.renderLinkCitations
    );
    for (const segs of groups) {
      const group = getCitations(segs);
      for (const c of group.citations) {
        const id = c.id?.trim();
        if (id) cited.add(id);
      }
    }

    return {
      entries: Array.from(pool.values()),
      cited,
    };
  }

  /**
   * Entrée bibliographique d'une citekey dans le contexte d'une note (bibliographie
   * locale fusionnée, puis bibliothèque globale). Sert au surlignage des citations.
   */
  getEntryForCitekey(
    filePath: string | undefined,
    key: string
  ): PartialCSLEntry | undefined {
    const k = key?.trim();
    if (!k) return undefined;
    let source: FileCache['source'] | undefined;
    if (filePath) {
      const file = app.vault.getAbstractFileByPath(filePath);
      if (file instanceof TFile) source = this.fileCache.get(file)?.source;
    }

    const scoped = source?.scopedBibCache;
    if (scoped) {
      const direct = scoped.get(k);
      if (direct) return direct;
      const canonical = this.resolveBibliographyId(k, scoped);
      if (canonical) {
        const found = scoped.get(canonical);
        if (found) return found;
      }
    }

    const map = source?.bibCache ?? this.bibCache;
    const canonical = this.resolveBibliographyId(k, map);
    if (canonical) {
      const found = map.get(canonical);
      if (found) return found;
    }
    return map.get(k);
  }

  /** Résolution dans la source scoped + globale (fichier de la note, puis bibliothèque globale). */
  private sourceHasEntry(key: string, source: FileCache['source']): boolean {
    return !!this.resolveSourceId(key, source);
  }

  private resolveSourceId(
    key: string,
    source: FileCache['source']
  ): string | undefined {
    const k = key?.trim();
    if (!k) return undefined;
    const scoped = source?.scopedBibCache?.get(k);
    if (scoped?.id) return scoped.id;
    return this.resolveBibliographyId(k, source?.bibCache ?? this.bibCache);
  }

  async loadScopedEngine(settings: ScopedSettings, contextFile?: TFile) {
    const mergeContext =
      this.plugin.settings.mergeScopedBibliography && !!contextFile;
    const scopedSettings = settings ?? ({} as ScopedSettings);
    if (!settings && !mergeContext) return this;

    const pluginSettings = this.plugin.settings;
    let style =
      pluginSettings.cslStylePath ||
      pluginSettings.cslStyleURL ||
      'https://raw.githubusercontent.com/citation-style-language/styles/master/apa.csl';
    let lang = pluginSettings.cslLang ?? 'en-US';
    let bibCache = this.bibCache;
    let fuse = this.fuse;
    let scopedCache: Map<string, PartialCSLEntry> | null = null;
    let scopedFuse: Fuse<PartialCSLEntry> | null = null;
    let langs = [scopedSettings.lang];

    if (scopedSettings.style) {
      try {
        const isURL = /^http/.test(scopedSettings.style);
        const styleObj = isURL
          ? { id: scopedSettings.style }
          : { id: scopedSettings.style, explicitPath: scopedSettings.style };
        const styles = await this.loadStyles([styleObj]);
        for (const styleStr of styles) {
          langs = extractRawLocales(styleStr, scopedSettings.lang);
        }
        style = scopedSettings.style;
      } catch (e) {
        console.error(e);
        return this;
      }
    }

    if (scopedSettings.lang) {
      try {
        await this.loadLangs(langs);
        lang = scopedSettings.lang;
      } catch (e) {
        console.error(e);
        return this;
      }
    }

    if (scopedSettings.bibliography?.length || mergeContext) {
      try {
        if (this.plugin.settings.mergeScopedBibliography) {
          // Couche « contexte de la note » (bibliographies propres + notes transcluses)
          // par-dessus la bibliothèque globale/Zotero : recherche par couche dans le
          // moteur, aucune copie du cache global.
          const ctx = await this.resolveScopedContext(settings, contextFile);
          if (ctx) {
            scopedCache = ctx.bibCache;
            scopedFuse = ctx.fuse;
          }
        } else {
          // Comportement historique : seule(s) la/les bibliographie(s) de la note
          // est/sont utilisée(s) (union si plusieurs fichiers).
          const ctx = await this.resolveScopedContext(settings, contextFile, false);
          if (ctx) {
            bibCache = ctx.bibCache;
            fuse = ctx.fuse;
          }
        }

        for (const bibPath of scopedSettings.bibliography ?? []) {
          await this.mergePdfLinksFromBibliographyFile(bibPath, {
            replace: false,
          });
        }
      } catch (e) {
        console.error(e);
        return this;
      }
    }

    const styleKey = pluginSettings.cslStylePath || style;
    if (!this.styleCache.has(styleKey)) {
      await this.getLangAndStyle(lang, {
        id: style,
        explicitPath: pluginSettings.cslStylePath,
      });
    }

    try {
      if (!this.styleCache.has(styleKey)) {
        return this;
      }
      const engine = this.buildEngine(
        lang,
        this.langCache,
        styleKey,
        this.styleCache,
        bibCache,
        scopedCache ?? undefined
      );

      return {
        bibCache,
        scopedBibCache: scopedCache ?? undefined,
        fuse,
        scopedFuse: scopedFuse ?? undefined,
        engine,
      };
    } catch (e) {
      console.error(e);
      return this;
    }
  }

  async loadGlobalBibFile(fromCache?: boolean) {
    const { settings } = this.plugin;
    const paths = parseBibliographyPaths(settings.pathToBibliography);

    if (!paths.length) return;

    /** Avec l’API Zotero, le .bib ne remplace pas bibCache (sinon les tooltips perdent les clés). */
    if (settings.pullFromZoteroApi) {
      for (const p of paths) {
        await this.mergePdfLinksFromBibliographyFile(p, { replace: false });
      }
      return;
    }

    if (!fromCache || this.bibCache.size === 0) {
      this.bibCache = new Map();

      for (const p of paths) {
        const bib = await bibToCSL(p, getVaultRoot);
        // Le premier fichier l'emporte sur les collisions d'identifiant.
        for (const entry of bib) {
          if (entry?.id && !this.bibCache.has(entry.id)) {
            this.bibCache.set(entry.id, entry);
          }
        }

        const bibPath = getBibPath(p, getVaultRoot);
        if (isDesktop() && bibPath && !this.watcherCache.has(bibPath)) {
          const fsApi = getFs();
          let dbTimer = 0;
          this.watcherCache.set(
            bibPath,
            fsApi.watch(bibPath, (evt) => {
              if (evt === 'change') {
                window.clearTimeout(dbTimer);
                dbTimer = (typeof activeWindow !== 'undefined' ? activeWindow : window).setTimeout(() => {
                  this.loadGlobalBibFile().then(() => {
                    this.fileCache.clear();
                    this.plugin.processReferences();
                  });
                }, 100);
              } else {
                this.clearWatcher(bibPath);
              }
            })
          );
        }
      }

      this.setFuse(Array.from(this.bibCache.values()));
    }

    for (const p of paths) {
      await this.mergePdfLinksFromBibliographyFile(p, {
        replace: !this.plugin.settings.pullFromZoteroApi,
      });
    }

    const style =
      settings.cslStylePath ||
      settings.cslStyleURL ||
      'https://raw.githubusercontent.com/citation-style-language/styles/master/apa.csl';
    const lang = settings.cslLang || 'en-US';

    await this.getLangAndStyle(lang, {
      id: style,
      explicitPath: settings.cslStylePath,
    });
    const styleKey = settings.cslStylePath || style;
    if (!this.styleCache.has(styleKey)) return;

    try {
      this.engine = this.buildEngine(
        lang,
        this.langCache,
        styleKey,
        this.styleCache,
        this.bibCache
      );
    } catch (e) {
      console.error(e);
    }
  }

  async loadAndRefreshGlobalZBib() {
    await this.loadGlobalZBib(true);
    await this.refreshGlobalZBib();
  }

  async loadGlobalZoteroApi() {
    const sync = this.plugin.zoteroSync;
    if (!sync) return;

    const snap = await sync.loadSnapshot();
    const settings = this.plugin.settings;
    const groupID =
      settings.zoteroApiLibraryType === 'group'
        ? settings.zoteroApiGroupId ?? undefined
        : undefined;

    const bib: PartialCSLEntry[] = [];
    this.zCitekeyToLinks.clear();
    this.zCitekeyToPDFLinks.clear();
    this.zCitekeyToWebLinks.clear();
    this.citekeyAliases.clear();

    this.bibCache = new Map();

    for (const st of Object.values(snap.items)) {
      const csl = zoteroItemToCsl(st, groupID);
      if (csl) {
        bib.push(csl);
        this.registerBibliographyEntry(csl, st.key);
      }
      const link = zoteroUriForStorageKey(st.key, settings);
      if (link) {
        const resolvedCk = csl?.id ?? st.key;
        this.zCitekeyToLinks.set(resolvedCk, link);
        if (csl && st.key !== csl.id) this.zCitekeyToLinks.set(st.key, link);
      }
    }

    for (const st of Object.values(snap.items)) {
      const d = st.data as Record<string, unknown>;
      if (String(d.itemType ?? '') !== 'attachment') continue;
      const parentKey =
        typeof d.parentItem === 'string' ? d.parentItem.trim() : '';
      if (!parentKey) continue;

      const parentSt = snap.items[parentKey];
      if (!parentSt) continue;

      const csl = zoteroItemToCsl(parentSt, groupID);
      if (!csl?.id) continue;

      const pushWeb = (href: string, k: string) => {
        const arr = this.zCitekeyToWebLinks.get(k) ?? [];
        if (!arr.includes(href)) arr.push(href);
        this.zCitekeyToWebLinks.set(k, arr);
      };
      const rawUrl = typeof d.url === 'string' ? d.url.trim() : '';
      const webHref = normalizeWebHref(rawUrl);
      if (/^https?:\/\//i.test(webHref)) {
        pushWeb(webHref, csl.id);
        if (parentSt.key && parentSt.key !== csl.id)
          pushWeb(webHref, parentSt.key);
      }

      const mime = String(d.contentType ?? '');
      const fn = String(d.filename ?? '');
      const pathStr = String(d.path ?? '');
      const isPdf =
        mime.toLowerCase().includes('pdf') ||
        /\.pdf(\b|$)/i.test(fn) ||
        /\.pdf(\b|$)/i.test(pathStr);
      if (!isPdf) continue;

      const local = getLinkedFilePathFromAttachmentData(d);
      if (!local) continue;

      const pushPdf = (k: string) => {
        const arr = this.zCitekeyToPDFLinks.get(k) ?? [];
        if (!arr.includes(local)) arr.push(local);
        this.zCitekeyToPDFLinks.set(k, arr);
      };
      pushPdf(csl.id);
      if (parentSt.key && parentSt.key !== csl.id) pushPdf(parentSt.key);
    }

    for (const p of parseBibliographyPaths(
      this.plugin.settings.pathToBibliography
    )) {
      await this.mergePdfLinksFromBibliographyFile(p, { replace: false });
    }

    this.setFuse(bib);

    const style =
      settings.cslStylePath ||
      settings.cslStyleURL ||
      'https://raw.githubusercontent.com/citation-style-language/styles/master/apa.csl';
    const lang = settings.cslLang || 'en-US';

    await this.getLangAndStyle(lang, {
      id: style,
      explicitPath: settings.cslStylePath,
    });
    const styleKey = settings.cslStylePath || style;
    if (!this.styleCache.has(styleKey)) return;

    try {
      this.engine = this.buildEngine(
        lang,
        this.langCache,
        styleKey,
        this.styleCache,
        this.bibCache
      );
    } catch (e) {
      console.error(e);
    }
  }

  async loadGlobalZBib(fromCache?: boolean) {
    const { settings, cacheDir } = this.plugin;
    if (!settings.zoteroGroups?.length) return;

    const bib: PartialCSLEntry[] = [];
    for (const group of settings.zoteroGroups) {
      try {
        const list = await getZBib(
          settings.zoteroPort,
          cacheDir,
          group.id,
          fromCache
        );
        if (list?.length) {
          bib.push(...list);
          group.lastUpdate = Date.now();
        }
      } catch (e) {
        console.error('Error fetching bibliography from Zotero', e);
        continue;
      }
    }

    this.plugin.saveSettings();

    this.bibCache = new Map();
    for (const entry of bib) {
      this.bibCache.set(entry.id, entry);
    }

    this.setFuse(bib);

    const style =
      settings.cslStylePath ||
      settings.cslStyleURL ||
      'https://raw.githubusercontent.com/citation-style-language/styles/master/apa.csl';
    const lang = settings.cslLang || 'en-US';

    await this.getLangAndStyle(lang, {
      id: style,
      explicitPath: settings.cslStylePath,
    });
    const styleKey = settings.cslStylePath || style;
    if (!this.styleCache.has(styleKey)) return;

    try {
      this.engine = this.buildEngine(
        lang,
        this.langCache,
        styleKey,
        this.styleCache,
        this.bibCache
      );
    } catch (e) {
      console.error(e);
    }
  }

  async refreshGlobalZBib() {
    const { settings, cacheDir } = this.plugin;
    if (!settings.zoteroGroups?.length) return;

    const bib: PartialCSLEntry[] = [];
    const modifiedEntries: Map<string, PartialCSLEntry> = new Map();

    for (const group of settings.zoteroGroups) {
      try {
        const res = await refreshZBib(
          settings.zoteroPort,
          cacheDir,
          group.id,
          group.lastUpdate
        );
        if (!res) continue;
        if (res.list?.length) {
          bib.push(...res.list);
          group.lastUpdate = Date.now();
        }

        for (const [k, v] of res.modified.entries()) {
          modifiedEntries.set(k, v);
          this.bibCache.set(k, v);
        }
      } catch (e) {
        console.error('Error fetching bibliography from Zotero', e);
        continue;
      }
    }

    this.plugin.saveSettings();
    this.updateFuse(modifiedEntries);
    this.fileCache.clear();
    this.plugin.processReferences();
  }

  buildEngine(
    lang: string,
    langCache: Map<string, string>,
    style: string,
    styleCache: Map<string, string>,
    bibCache: Map<string, PartialCSLEntry>,
    scopedCache?: Map<string, PartialCSLEntry>
  ) {
    const styleXML = styleCache.get(style);
    if (!styleXML) {
      throw new Error(
        'attempting to build citproc engine with empty CSL style'
      );
    }
    if (!langCache.get(lang)) {
      throw new Error(
        'attempting to build citproc engine with empty CSL locale'
      );
    }
    const engine = new CSL.Engine(
      {
        retrieveLocale: (id: string) => {
          return langCache.get(id);
        },
        retrieveItem: (id: string) => {
          // Mode fusion : le fichier `bibliography` de la note prime, puis la
          // bibliothèque globale/Zotero. Recherche par couche, aucune copie.
          if (scopedCache) {
            const scoped = scopedCache.get(id);
            if (scoped?.id) return { ...scoped, system_id: scoped.id };
          }
          const canonical = this.resolveBibliographyId(id, bibCache);
          const entry = canonical ? bibCache.get(canonical) : undefined;
          if (!entry) return undefined;
          return { ...entry, system_id: entry.id ?? canonical };
        },
        wrapCitationEntry: (str: string, itemId: string) =>
          `<span class="pandoc-citation-item" data-citekey="${String(
            itemId ?? ''
          ).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}">${str}</span>`,
      },
      styleXML,
      lang
    );
    engine.opt.development_extensions.wrap_url_and_doi = true;
    engine.opt.development_extensions.apply_citation_wrapper = true;
    return engine;
  }

  async getLangAndStyle(
    lang: string,
    style: { id: string; explicitPath?: string }
  ) {
    let styles: string[] = [];
    if (!this.styleCache.has(style.id)) {
      try {
        styles = await this.loadStyles([style]);
      } catch (e) {
        console.error('Error loading style', style, e);
        this.initPromise.resolve();
        return;
      }
    }

    let locales = [lang];
    for (const styleStr of styles) {
      locales = extractRawLocales(styleStr, lang);
    }

    try {
      await this.loadLangs(locales);
    } catch (e) {
      console.error('Error loading lang', lang, e);
      this.initPromise.resolve();
      return;
    }
  }

  async loadLangs(langs: string[]) {
    for (const lang of langs) {
      if (!lang) continue;
      if (!this.langCache.has(lang)) {
        await getCSLLocale(this.langCache, this.plugin.cacheDir, lang);
      }
    }
  }

  async loadStyles(styles: { id?: string; explicitPath?: string }[]) {
    const res: string[] = [];
    for (const style of styles) {
      if (!style.id && !style.explicitPath) continue;
      if (!this.styleCache.has(style.explicitPath ?? style.id)) {
        res.push(
          await getCSLStyle(
            this.styleCache,
            this.plugin.cacheDir,
            style.id,
            style.explicitPath
          )
        );
      }
    }
    return res;
  }

  getNoteForNoteIndex(file: TFile, index: string) {
    if (!this.fileCache.has(file)) {
      return null;
    }

    const cache = this.fileCache.get(file);
    const noteIndex = parseInt(index);

    const cite = cache.citations.find((c) => c.noteIndex === noteIndex);

    if (!cite.note) {
      return null;
    }

    const doc = new DOMParser().parseFromString(cite.note, 'text/html');
    return Array.from(doc.body.childNodes);
  }

  getBibForCiteKey(file: TFile, key: string) {
    if (!this.fileCache.has(file)) {
      return null;
    }

    const cache = this.fileCache.get(file);
    if (!cache.keys.has(key)) {
      return null;
    }

    const html = cache.citeBibMap.get(key);
    if (!html) {
      return null;
    }

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const el = doc.body.firstElementChild as HTMLElement;
    if (el) {
      el.dataset.citekey = key;
      return this.prepBibHTML(el, file, true);
    }
    return el;
  }

  async getReferenceList(file: TFile, content: string) {
    await this.plugin.initPromise.promise;
    await this.initPromise.promise;

    const segs = getCitationSegments(
      content,
      !this.plugin.settings.renderLinkCitations
    );
    const processed = segs.map((s) => getCitations(s));

    if (!processed.length) return null;

    const citeKeys = new Set<string>();
    const unresolvedKeys = new Set<string>();
    const resolvedKeys = new Set<string>();
    const cachedDoc = this.fileCache.has(file)
      ? this.fileCache.get(file)
      : null;
    const citeBibMap = new Map<string, string>();
    const settings = getScopedSettings(file);
    // Invalide le cache source quand le contexte change : bibliographie propre et
    // bibliographies des notes transcluses (mode fusion).
    const ownBibs = settings?.bibliography ?? [];
    const contextSignature = this.plugin.settings.mergeScopedBibliography
      ? JSON.stringify([...ownBibs, ...embeddedBibliographyPaths(file)])
      : JSON.stringify(ownBibs);
    const highlightSignature = this.plugin.settings.highlightTags ?? '';

    processed.forEach((p) =>
      p.citations.forEach((c) => {
        if (c.id && !citeKeys.has(c.id)) {
          citeKeys.add(c.id);
        }
      })
    );

    const areSettingsEqual =
      JSON.stringify(settings?.bibliography ?? []) ===
        JSON.stringify(cachedDoc?.settings?.bibliography ?? []) &&
      settings?.style === cachedDoc?.settings?.style &&
      settings?.lang === cachedDoc?.settings?.lang &&
      contextSignature === cachedDoc?.contextSignature;

    if (!areSettingsEqual) {
      for (const bibPath of cachedDoc?.settings?.bibliography ?? []) {
        this.clearWatcher(bibPath);
      }
    }

    let source =
      cachedDoc?.source && areSettingsEqual
        ? cachedDoc.source
        : await this.loadScopedEngine(settings, file);

    // Un échec de chargement du fichier `bibliography` du frontmatter ne doit pas
    // rester bloqué sur la bibliographie globale : on ne mémorise pas ces settings,
    // le fichier local sera retenté au prochain passage.
    const scopedFailed = !!settings?.bibliography?.length && source === this;

    if (!source?.engine) {
      if (!this.engine) {
        await this.ensureGlobalEngine();
      }
      if (this.engine) {
        source = {
          bibCache: this.bibCache,
          fuse: this.fuse,
          engine: this.engine,
        };
      }
    }

    if (isDesktop()) {
      for (const bibFile of settings?.bibliography ?? []) {
        let bibPath: string | null = null;
        try {
          bibPath = getBibPath(bibFile, getVaultRoot);
        } catch (e) {
          console.error('[PandoCit] cannot watch bibliography file', e);
        }
        if (!bibPath || this.watcherCache.has(bibPath)) continue;
        const fsApi = getFs();
        let dbTimer = 0;
        this.watcherCache.set(
          bibPath,
          fsApi.watch(bibPath, (evt) => {
            if (evt === 'change') {
              window.clearTimeout(dbTimer);
              dbTimer = (typeof activeWindow !== 'undefined' ? activeWindow : window).setTimeout(() => {
                this.fileCache.delete(file);
                this.plugin.processReferences();
              }, 100);
            } else {
              this.clearWatcher(bibPath);
            }
          })
        );
      }
    }

    const setNull = (): null => {
      const result: FileCache = {
        keys: citeKeys,
        resolvedKeys,
        unresolvedKeys,
        bib: null,
        citations: [],
        citeBibMap,
        settings: null,
        contextSignature,
        highlightSignature,
        source,
      };

      this.fileCache.set(file, result);
      this.dispatchResult(file, result);

      return null;
    };

    if (!source?.engine) {
      return setNull();
    }

    citeKeys.forEach((k) => {
      if (this.sourceHasEntry(k, source)) {
        resolvedKeys.add(k);
      } else {
        unresolvedKeys.add(k);
      }
    });

    const filtered = processed.filter((s) =>
      s.citations.every((c) => {
        const resolved = this.sourceHasEntry(c.id, source);
        if (resolved) {
          resolvedKeys.add(c.id);
        } else {
          unresolvedKeys.add(c.id);
        }
        return resolved;
      })
    );

    const normalizedFiltered = filtered.map((seg) => ({
      ...seg,
      citations: seg.citations.map((c) => ({
        ...c,
        id: this.resolveSourceId(c.id, source) ?? c.id,
      })),
    }));

    let citations: ReturnType<typeof cite>;
    try {
      citations = cite(source.engine, normalizedFiltered);
    } catch (e) {
      console.error('[PandoCit] citeproc cite failed', e);
      return setNull();
    }

    if (
      cachedDoc &&
      equal(cachedDoc.citations, citations) &&
      areSettingsEqual
    ) {
      // Les tags de surlignage peuvent changer sans modifier les citations : il faut
      // alors rediffuser le cache pour rafraîchir les décorations (live preview/lecture).
      if (cachedDoc.highlightSignature !== highlightSignature) {
        cachedDoc.highlightSignature = highlightSignature;
        this.dispatchResult(file, cachedDoc);
      }
      return cachedDoc.bib;
    }

    let bib: ReturnType<typeof source.engine.makeBibliography>;
    try {
      bib = source.engine.makeBibliography();
    } catch (e) {
      console.error('[PandoCit] citeproc makeBibliography failed', e);
      return setNull();
    }

    if (!bib?.length) {
      return setNull();
    }

    const metadata = bib[0];
    const entries = bib[1];
    const htmlStr = [metadata.bibstart];

    metadata.entry_ids?.forEach((e: string, i: number) => {
      entries[i] = entries[i].replace(/>/, ` data-citekey="${e[0]}">`);
      citeBibMap.set(e[0], entries[i]);
    });

    for (const entry of entries) htmlStr.push(entry);

    htmlStr.push(metadata.bibend);
    let parsed = entries.length
      ? (new DOMParser().parseFromString(htmlStr.join(''), 'text/html').body
          .firstElementChild as HTMLElement)
      : null;

    if (parsed) {
      parsed = this.prepBibHTML(parsed, file);
    }

    const result: FileCache = {
      keys: citeKeys,
      resolvedKeys,
      unresolvedKeys,
      bib: parsed,
      citations,
      citeBibMap,
      settings: scopedFailed ? null : settings,
      contextSignature,
      highlightSignature,
      source,
    };

    this.fileCache.set(file, result);
    this.dispatchResult(file, result);

    return result.bib;
  }

  prepBibHTML(parsed: HTMLElement, file: TFile, inTooltip?: boolean) {
    if (this.plugin.settings.hideLinks) {
      parsed?.findAll('a').forEach((l) => {
        l.setAttribute('aria-label', l.innerText);
      });
    }

    if (parsed?.hasClass('csl-entry')) {
      const entry = parsed;
      parsed = createDiv();
      parsed.append(entry);
    }

    parsed?.findAll('.csl-entry').forEach((e) => {
      if (!inTooltip) {
        e.setAttribute('aria-label', t('Click to copy'));
        e.onClickEvent(() => copyElToClipboard(e));
      }

      const div = createDiv({ cls: 'csl-entry-wrapper' });
      e.parentElement.insertBefore(div, e);
      div.append(e);

      if (e.dataset.citekey && !inTooltip) {
        const zLink = this.zCitekeyToLinks.get(e.dataset.citekey);
        const zPDFLinks = this.zCitekeyToPDFLinks.get(e.dataset.citekey);
        const zWebLinks =
          this.zCitekeyToWebLinks.get(e.dataset.citekey) ?? [];
        let linkText = '@' + e.dataset.citekey;
        let linkDest = app.metadataCache.getFirstLinkpathDest(
          linkText,
          file.path
        );
        if (!linkDest) {
          linkText = e.dataset.citekey;
          linkDest = app.metadataCache.getFirstLinkpathDest(
            linkText,
            file.path
          );
        }

        if (!linkDest && !zLink && !zPDFLinks?.length && !zWebLinks.length)
          return;

        div.createDiv({ cls: 'pwc-entry-btns' }, (div) => {
          if (linkDest) {
            div.createDiv('clickable-icon', (div) => {
              setIcon(div, 'sticky-note');
              div.setAttr('aria-label', t('Open literature note'));
              div.onClickEvent((e) => {
                const newPane = Keymap.isModEvent(e);
                app.workspace.openLinkText(linkText, file.path, newPane);
              });
            });
          }
          if (zLink) {
            div.createDiv('clickable-icon', (div) => {
              setIcon(div, 'lucide-external-link');
              div.setAttr('aria-label', t('Open in Zotero'));
              div.onClickEvent(() => {
                activeWindow.open(zLink, '_blank');
              });
            });
          }
          if (zPDFLinks) {
            zPDFLinks.forEach((link) => {
              div.createDiv('clickable-icon', (div) => {
                setIcon(div, 'lucide-file-text');
                div.setAttr('aria-label', getPath().parse(link).base);
                div.onClickEvent(() => {
                  void openPdfForPlugin(
                    this.plugin,
                    link,
                    file.path,
                    undefined,
                    this.plugin.settings.openPdfLinksInNewTab === false
                      ? false
                      : 'tab'
                  );
                });
              });
            });
          }
          zWebLinks.forEach((url) => {
            div.createDiv('clickable-icon', (div) => {
              setIcon(div, 'globe');
              div.setAttr('aria-label', url);
              div.onClickEvent(() => {
                activeWindow.open(url, '_blank');
              });
            });
          });
        });
      }
    });

    return parsed;
  }

  dispatchResult(file: TFile, result: FileCache) {
    app.workspace.getLeavesOfType('markdown').forEach((l) => {
      const view = l.view as MarkdownView;
      if (view.file === file) {
        const renderer = (view.previewMode as any).renderer;
        if (renderer) {
          renderer.lastText = null;
          for (const section of renderer.sections) {
            if (
              !section.el.hasClass('mod-header') &&
              !section.el.hasClass('mod-footer')
            ) {
              section.rendered = false;
              section.el.empty();
            }
          }
          renderer.queueRender();
        }

        const cm = (view.editor as any).cm as EditorView;
        if (cm.dispatch) {
          cm.dispatch({
            effects: [setCiteKeyCache.of(result)],
          });
        }
      }
    });
  }

  getCacheForPath(filePath: string) {
    const file = app.vault.getAbstractFileByPath(filePath);
    if (file && file instanceof TFile && this.fileCache.has(file)) {
      const cache = this.fileCache.get(file);
      return cache;
    }

    return null;
  }

  getResolution(filePath: string, key: string) {
    const file = app.vault.getAbstractFileByPath(filePath);
    if (file && file instanceof TFile && this.fileCache.has(file)) {
      const cache = this.fileCache.get(file);
      return {
        isResolved: cache.resolvedKeys.has(key),
        isUnresolved: cache.unresolvedKeys.has(key),
      };
    }

    return {
      isResolved: false,
      isUnresolved: false,
    };
  }

  getCitationsForSection(filePath: string, lineStart: number, lineEnd: number) {
    const file = app.vault.getAbstractFileByPath(filePath);
    if (file && file instanceof TFile && this.fileCache.has(file)) {
      const cache = this.fileCache.get(file);
      const mCache = app.metadataCache.getCache(filePath);

      const section = mCache.sections?.find(
        (s) =>
          s.position.start.line === lineStart && s.position.end.line === lineEnd
      );

      if (!section) return [];

      const startOffset = section.position.start.offset;
      const endOffset = section.position.end.offset;

      const cites = cache.citations.filter(
        (c) => c.from >= startOffset && c.to <= endOffset
      );
      return cites;
    }

    return [];
  }
}
