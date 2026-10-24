import { Notice, Plugin } from "obsidian";
import { RevealEngine } from "./reveal-engine";
import { DEFAULT_SETTINGS, normalizeSettings, UnhiddenSettings } from "./settings";
import { UnhiddenSettingTab } from "./settings-tab";
import { FolderPickModal } from "./folder-pick-modal";
import type { AppInternals } from "./vault-internals";
import { logDebug, logWarn, setVerboseLogging } from "./log";

/** View revealed files open in when Obsidian claims no view of its own. */
const TEXT_VIEW_TYPE = "markdown";

export default class UnhiddenPlugin extends Plugin {
  settings: UnhiddenSettings = { ...DEFAULT_SETTINGS };
  engine!: RevealEngine;
  /** Extensions currently mapped to a view by us, so we release only our own. */
  private claimedExtensions: string[] = [];

  async onload(): Promise<void> {
    this.settings = normalizeSettings(await this.loadData());
    this.engine = new RevealEngine(this.app);
    this.pushFiltersToEngine();

    this.addSettingTab(new UnhiddenSettingTab(this.app, this));

    this.addCommand({
      id: "rescan",
      name: "Rescan revealed folders",
      callback: () => {
        new Notice("Unhidden: rebuilding the index of revealed folders…");
        void this.rebuildIndex();
      },
    });

    this.addCommand({
      id: "reveal-folder",
      name: "Reveal a hidden folder",
      callback: () => void this.pickFolderToReveal(),
    });

    this.addCommand({
      id: "hide-folder",
      name: "Hide a revealed folder",
      callback: () => this.pickFolderToHide(),
    });

    this.engine.watchForNewHiddenRootEntries((path) => {
      new Notice(
        `Unhidden: found a new hidden path "${path}" at the vault root. Open Settings → Unhidden to reveal it.`,
        8000,
      );
    });

    this.app.workspace.onLayoutReady(() => {
      void this.engine.sync(this.settings.revealedFolders);
    });
  }

  onunload(): void {
    this.engine.stopWatchingForNewHiddenRootEntries();
    this.releaseFileTypes();
    void this.engine.teardown();
  }

  async setFolderRevealed(folder: string, revealed: boolean): Promise<void> {
    const folders = new Set(this.settings.revealedFolders);
    if (revealed) folders.add(folder);
    else folders.delete(folder);
    this.settings.revealedFolders = [...folders].sort();
    await this.saveData(this.settings);
    try {
      if (revealed) await this.engine.reveal(folder);
      else await this.engine.conceal(folder);
    } catch (error) {
      new Notice(
        `Unhidden: could not ${revealed ? "reveal" : "hide"} "${folder}". See the developer console for details.`,
      );
      throw error;
    }
  }

  /** Persists settings and applies filter changes to the live index. */
  async applyFilterChanges(): Promise<void> {
    await this.saveData(this.settings);
    this.pushFiltersToEngine();
    await this.rebuildIndex();
  }

  /**
   * Persists a display-only change, re-applies the extension claims, then forces
   * a full re-reveal: the file explorer creates a row for a file when it enters
   * the index, so already-indexed files need to pass through it again before a
   * newly claimed extension shows up in the sidebar.
   */
  async applyDisplayChanges(): Promise<void> {
    await this.saveData(this.settings);
    this.pushFiltersToEngine();
    await this.engine.refreshAll();
  }

  /** Persists settings without rebuilding (for changes that don't affect the index). */
  async persistSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.pushFiltersToEngine();
  }

  async rebuildIndex(): Promise<void> {
    await this.engine.reconcileAll();
  }

  private pushFiltersToEngine(): void {
    setVerboseLogging(this.settings.debugLogging);
    this.engine.configureFilters({
      mode: this.settings.extensionMode,
      allowlist: this.settings.extensionAllowlist,
      excludedFolderNames: this.settings.excludedFolderNames,
    });
    this.syncFileTypes();
  }

  private viewRegistry(): AppInternals["viewRegistry"] {
    return (this.app as unknown as AppInternals).viewRegistry;
  }

  /**
   * Indexing a file is not enough for it to show up: the file explorer only
   * draws a row for an extension that maps to a view. Claim the allowlisted
   * extensions Obsidian itself does not handle so revealed `.env`, `.gitignore`
   * and `.ts` files appear and open as text. Extensions Obsidian already owns
   * (`md`, `pdf`, images, audio, video) are left alone — remapping those would
   * break their real viewers and, worse, drop the mapping entirely on unload.
   */
  private syncFileTypes(): void {
    this.releaseFileTypes();
    if (!this.settings.showRevealedFileTypes) return;
    const registry = this.viewRegistry();
    if (!registry?.typeByExtension) {
      logWarn("Obsidian's view registry is unavailable — revealed file types will not be shown");
      return;
    }
    const wanted = [...this.settings.extensionAllowlist];
    // "" is how Obsidian reads a name with no usable extension — `.env` and
    // `.gitignore` as much as `LICENSE`. Claiming it is the only way to show
    // those, and it necessarily applies to every such file in the vault.
    if (this.settings.showExtensionlessFiles) wanted.push("");
    const claimable = wanted.filter(
      (extension) => registry.typeByExtension[extension] === undefined,
    );
    if (claimable.length === 0) return;
    try {
      // Plugin.registerExtensions is the documented entry point; the registry
      // itself is only consulted to see what Obsidian already owns and to hand
      // extensions back when the allowlist changes mid-session.
      this.registerExtensions(claimable, TEXT_VIEW_TYPE);
      this.claimedExtensions = claimable;
      logDebug(`Showing ${claimable.length} file type(s) as text: ${claimable.join(", ")}`);
    } catch (error) {
      logWarn("Could not register revealed file types for display", error);
    }
  }

  /** Hands back every extension we claimed, leaving Obsidian's own untouched. */
  private releaseFileTypes(): void {
    if (this.claimedExtensions.length === 0) return;
    try {
      this.viewRegistry()?.unregisterExtensions(this.claimedExtensions);
      logDebug(`Released ${this.claimedExtensions.length} file type(s)`);
    } catch (error) {
      logWarn("Could not release registered file types", error);
    }
    this.claimedExtensions = [];
  }

  private async pickFolderToReveal(): Promise<void> {
    const hidden = await this.engine.listHiddenRootEntries();
    const candidates = hidden.filter((folder) => !this.settings.revealedFolders.includes(folder));
    if (candidates.length === 0) {
      new Notice("Unhidden: no hidden paths left to reveal.");
      return;
    }
    new FolderPickModal(this.app, candidates, "Reveal which path?", async (folder) => {
      try {
        await this.setFolderRevealed(folder, true);
        new Notice(`Unhidden: revealed "${folder}".`);
      } catch {
        // Failure notice already shown by setFolderRevealed.
      }
    }).open();
  }

  private pickFolderToHide(): void {
    if (this.settings.revealedFolders.length === 0) {
      new Notice("Unhidden: no folders are currently revealed.");
      return;
    }
    new FolderPickModal(this.app, [...this.settings.revealedFolders], "Hide which folder?", async (folder) => {
      try {
        await this.setFolderRevealed(folder, false);
        new Notice(`Unhidden: "${folder}" is hidden again.`);
      } catch {
        // Failure notice already shown by setFolderRevealed.
      }
    }).open();
  }
}
