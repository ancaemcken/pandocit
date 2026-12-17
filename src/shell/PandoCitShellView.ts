import { ItemView, WorkspaceLeaf, setIcon } from 'obsidian';

import { t } from '../lang/helpers';
import type ReferenceList from '../main';
import { ZoteroLibraryPanel } from '../zoteroLibraryView';
import { ReferenceListPanel } from './ReferenceListPanel';
import { DocumentAnnotationsPanel } from './DocumentAnnotationsPanel';
import { UnusedReferencesPanel } from './UnusedReferencesPanel';
import { shellViewType } from './types';
import type { ShellTab } from './types';
import { parseBibliographyPaths } from '../bib/bibPaths';

export { shellViewType };

const SHELL_TABS: ShellTab[] = [
  'references',
  'zotero',
  'unused',
  'document-annotations',
];

/** Onglets affichés en mode bibliothèque locale (sans API Zotero). */
const LOCAL_SHELL_TABS: ShellTab[] = [
  'references',
  'zotero',
  'document-annotations',
];

/** Largeur du panneau (px) en dessous de laquelle seules les icônes des onglets sont affichées. */
const NARROW_SHELL_WIDTH = 230;

const SHELL_TAB_ICONS: Record<ShellTab, string> = {
  references: 'quote-glyph',
  zotero: 'library',
  unused: 'lucide-filter',
  'document-annotations': 'highlighter',
};

export class PandoCitShellView extends ItemView {
  plugin: ReferenceList;
  activeTab: ShellTab = 'references';
  private tabsEl: HTMLElement;
  private panelsEl: HTMLElement;
  private panelHosts = new Map<ShellTab, HTMLElement>();
  private narrowObserver: ResizeObserver | null = null;
  refsPanel: ReferenceListPanel;
  zoteroPanel: ZoteroLibraryPanel | null = null;
  docPanel: DocumentAnnotationsPanel | null = null;
  unusedPanel: UnusedReferencesPanel | null = null;
  /** Panneau « Références non utilisées » utilisé comme onglet Bibliothèque (mode local). */
  private libraryLocalPanel: UnusedReferencesPanel | null = null;
  private libraryMode: 'zotero' | 'local' = 'zotero';

  constructor(leaf: WorkspaceLeaf, plugin: ReferenceList) {
    super(leaf);
    this.plugin = plugin;
    this.contentEl.addClass('pwc-shell');
    this.tabsEl = this.contentEl.createDiv({ cls: 'pwc-shell__tabs' });
    this.panelsEl = this.contentEl.createDiv({ cls: 'pwc-shell__panels' });

    for (const tab of SHELL_TABS) {
      const host = this.panelsEl.createDiv({
        cls: `pwc-shell__panel pwc-shell__panel--${tab}`,
      });
      this.panelHosts.set(tab, host);
    }

    this.refsPanel = new ReferenceListPanel(
      this.panelHosts.get('references')!,
      plugin
    );
    this.libraryMode = this.currentLibraryMode();
    this.buildTabs();
    const pending = plugin.pendingShellTab;
    const visible = this.visibleTabs();
    const initial =
      pending && SHELL_TABS.includes(pending)
        ? visible.includes(pending)
          ? pending
          : 'zotero'
        : 'references';
    this.switchTab(initial);
    plugin.pendingShellTab = undefined;

    if (typeof ResizeObserver !== 'undefined') {
      this.narrowObserver = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? this.contentEl.clientWidth;
        this.contentEl.toggleClass('pwc-shell--narrow', width < NARROW_SHELL_WIDTH);
      });
      this.narrowObserver.observe(this.contentEl);
    }
  }

  getViewType(): string {
    return shellViewType;
  }

  getDisplayText(): string {
    return 'PandoCit';
  }

  getIcon(): string {
    return 'quote-glyph';
  }

  private tabLabel(tab: ShellTab): string {
    switch (tab) {
      case 'references':
        return t('References');
      case 'zotero':
        return t('Library');
      case 'unused':
        return t('Unused references');
      case 'document-annotations':
        return t('Annotations');
    }
  }

  private currentLibraryMode(): 'zotero' | 'local' {
    return this.plugin.settings.pullFromZoteroApi ? 'zotero' : 'local';
  }

  private visibleTabs(): ShellTab[] {
    return this.currentLibraryMode() === 'local' ? LOCAL_SHELL_TABS : SHELL_TABS;
  }

  /**
   * Reconfigure les onglets quand le réglage « Utiliser l'API web Zotero » change :
   * sans API Zotero, l'onglet Bibliothèque affiche le panneau des références locales
   * (et l'onglet « Références non utilisées » devient redondant).
   */
  syncLibraryMode(): void {
    const mode = this.currentLibraryMode();
    if (mode === this.libraryMode) return;
    this.libraryMode = mode;

    this.zoteroPanel = null;
    this.unusedPanel?.destroy();
    this.unusedPanel = null;
    this.libraryLocalPanel?.destroy();
    this.libraryLocalPanel = null;

    for (const id of ['zotero', 'unused'] as const) {
      this.panelHosts.get(id)?.empty();
    }
    this.buildTabs();

    const visible = this.visibleTabs();
    const next = visible.includes(this.activeTab) ? this.activeTab : 'zotero';
    this.switchTab(next);
  }

  private buildTabs(): void {
    this.tabsEl.empty();
    for (const tab of this.visibleTabs()) {
      const label = this.tabLabel(tab);
      const btn = this.tabsEl.createEl('button', {
        cls: 'pwc-shell__tab',
        attr: {
          type: 'button',
          'data-tab': tab,
          'aria-label': label,
          title: label,
        },
      });
      const iconEl = btn.createSpan({
        cls: 'pwc-shell__tab-icon',
        attr: { 'aria-hidden': 'true' },
      });
      setIcon(iconEl, SHELL_TAB_ICONS[tab]);
      btn.createSpan({ cls: 'pwc-shell__tab-label', text: label });
      btn.addEventListener('click', () => this.switchTab(tab));
    }
  }

  switchTab(tab: ShellTab): void {
    if (this.currentLibraryMode() !== this.libraryMode) {
      this.syncLibraryMode();
      return;
    }
    this.activeTab = tab;
    this.tabsEl.findAll('.pwc-shell__tab').forEach((el) => {
      el.toggleClass('is-active', el.getAttribute('data-tab') === tab);
    });
    for (const [id, host] of this.panelHosts) {
      host.toggleClass('is-active', id === tab);
    }
    if (tab === 'zotero') {
      if (this.libraryMode === 'local') {
        if (!this.libraryLocalPanel) {
          this.libraryLocalPanel = new UnusedReferencesPanel(
            this.panelHosts.get('zotero')!,
            this.plugin,
            { mode: 'library' }
          );
        }
      } else if (!this.zoteroPanel) {
        const hasLibrary =
          !!this.plugin.settings.pullFromZoteroApi ||
          parseBibliographyPaths(this.plugin.settings.pathToBibliography).length >
            0 ||
          this.plugin.bibManager.bibCache.size > 0;
        const host = this.panelHosts.get('zotero')!;
        if (!hasLibrary) {
          host.empty();
          host.createDiv({
            cls: 'pane-empty',
            text: t(
              'Set a bibliography file path or enable Zotero Web API in plugin settings'
            ),
          });
        } else {
          this.zoteroPanel = new ZoteroLibraryPanel(host, this.plugin);
        }
      }
    }
    if (tab === 'document-annotations' && !this.docPanel) {
      this.docPanel = new DocumentAnnotationsPanel(
        this.panelHosts.get('document-annotations')!,
        this.plugin
      );
    }
    if (tab === 'unused' && !this.unusedPanel) {
      this.unusedPanel = new UnusedReferencesPanel(
        this.panelHosts.get('unused')!,
        this.plugin
      );
    }
    if (tab === 'zotero') {
      if (this.libraryMode === 'local') void this.libraryLocalPanel?.refresh();
      else void this.zoteroPanel?.refreshList();
    }
    if (tab === 'document-annotations') this.docPanel?.render();
    if (tab === 'unused') void this.unusedPanel?.refresh();
  }

  async onOpen(): Promise<void> {
    if (this.activeTab === 'zotero') {
      if (this.libraryMode === 'local') void this.libraryLocalPanel?.refresh();
      else await this.zoteroPanel?.refreshList();
    }
    if (this.activeTab === 'unused') void this.unusedPanel?.refresh();
  }

  async onClose(): Promise<void> {
    this.narrowObserver?.disconnect();
    this.narrowObserver = null;
    this.unusedPanel?.destroy();
    this.libraryLocalPanel?.destroy();
  }
}
