/**
 * Settings tab: status and devices first (the only thing most users need),
 * then what to sync, then advanced instance/network options.
 */
import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type EmbeddedSyncthingPlugin from "../main";
import { t } from "../i18n";
import type { RunMode, VersioningType } from "../settings";
import { detectLocalSyncthing } from "../syncthing/detect";
import { instancePaths } from "../syncthing/paths";
import { validateFolderId } from "../sync/folderId";
import { shortDeviceId } from "../util/deviceId";
import { TextPromptModal } from "./modals";

export class EmbeddedSyncthingSettingTab extends PluginSettingTab {
  private unsubscribe: (() => void) | null = null;
  private renderQueued = false;

  /**
   * @param app Obsidian app.
   * @param plugin Plugin instance.
   */
  constructor(
    app: App,
    private readonly plugin: EmbeddedSyncthingPlugin,
  ) {
    super(app, plugin);
  }

  /** Render and keep the status section live. */
  display(): void {
    this.unsubscribe?.();
    this.unsubscribe = this.plugin.onChange(() => this.queueStatusRender());
    this.render();
  }

  /** Stop live updates. */
  hide(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private statusEl: HTMLElement | null = null;

  /** Coalesce frequent status updates into one repaint of the status block only. */
  private queueStatusRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    window.setTimeout(() => {
      this.renderQueued = false;
      if (this.statusEl) this.renderStatus(this.statusEl);
    }, 200);
  }

  /**
   * Save settings and optionally run a follow-up.
   * @param after Optional action (e.g. re-apply ignores).
   */
  private async save(after?: () => Promise<unknown>): Promise<void> {
    await this.plugin.saveSettings();
    if (after && this.plugin.ctl) {
      try {
        await after();
      } catch (e) {
        new Notice(e instanceof Error ? e.message : String(e), 8000);
      }
    }
  }

  /** Full render. */
  private render(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    containerEl.addClass("est-settings");

    // ---- Status & devices
    new Setting(containerEl).setName(t("settings.status")).setHeading();
    this.statusEl = containerEl.createDiv();
    this.renderStatus(this.statusEl);

    new Setting(containerEl)
      .setName(t("settings.enabled"))
      .setDesc(t("settings.enabledDesc"))
      .addToggle((tg) =>
        tg.setValue(s.enabled).onChange(async (v) => {
          s.enabled = v;
          await this.save();
          if (v) await this.plugin.startSync();
          else await this.plugin.stopSync();
        }),
      );

    new Setting(containerEl)
      .setName(t("settings.deviceName"))
      .setDesc(t("settings.deviceNameDesc"))
      .addText((tx) =>
        tx.setValue(s.deviceName).onChange(async (v) => {
          s.deviceName = v;
          await this.save();
        }),
      )
      .addButton((b) =>
        b.setButtonText(t("settings.apply")).onClick(async () => {
          const ctl = this.plugin.ctl;
          if (ctl && this.plugin.settings.mode === "embedded") {
            await this.save(() => ctl.init());
          }
        }),
      );

    // ---- What to sync
    new Setting(containerEl).setName(t("settings.sync")).setHeading();
    new Setting(containerEl)
      .setName(t("settings.syncConfig"))
      .setDesc(t("settings.syncConfigDesc", { dir: this.app.vault.configDir }))
      .addToggle((tg) =>
        tg.setValue(s.syncConfigDir).onChange(async (v) => {
          s.syncConfigDir = v;
          await this.save(() => this.plugin.ctl!.ensureIgnores());
        }),
      );
    new Setting(containerEl)
      .setName(t("settings.extraIgnores"))
      .setDesc(t("settings.extraIgnoresDesc"))
      .addTextArea((ta) => {
        ta.setValue(s.extraIgnores).onChange((v) => (s.extraIgnores = v));
        ta.inputEl.rows = 4;
        ta.inputEl.addEventListener("blur", () => void this.save(() => this.plugin.ctl!.ensureIgnores()));
      });
    new Setting(containerEl)
      .setName(t("settings.versioning"))
      .setDesc(t("settings.versioningDesc"))
      .addDropdown((dd) =>
        dd
          .addOptions({
            none: t("settings.v.none"),
            trashcan: t("settings.v.trashcan"),
            simple: t("settings.v.simple"),
            staggered: t("settings.v.staggered"),
          })
          .setValue(s.versioning)
          .onChange(async (v) => {
            s.versioning = v as VersioningType;
            await this.save(() => this.plugin.ctl!.applyVersioning());
          }),
      );
    new Setting(containerEl)
      .setName(t("settings.versioningDays"))
      .setDesc(t("settings.versioningDaysDesc"))
      .addText((tx) => {
        tx.inputEl.type = "number";
        tx.setValue(String(s.versioningDays)).onChange(async (v) => {
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) return;
          s.versioningDays = Math.floor(n);
          await this.save(() => this.plugin.ctl!.applyVersioning());
        });
      });
    new Setting(containerEl)
      .setName(t("settings.scanOnChange"))
      .setDesc(t("settings.scanOnChangeDesc"))
      .addToggle((tg) =>
        tg.setValue(s.scanOnChange).onChange(async (v) => {
          s.scanOnChange = v;
          await this.save();
        }),
      );
    new Setting(containerEl).setName(t("settings.statusBar")).addToggle((tg) =>
      tg.setValue(s.showStatusBar).onChange(async (v) => {
        s.showStatusBar = v;
        await this.save();
      }),
    );
    new Setting(containerEl)
      .setName(t("settings.prompt"))
      .setDesc(t("settings.promptDesc"))
      .addToggle((tg) =>
        tg.setValue(s.promptForPendingDevices).onChange(async (v) => {
          s.promptForPendingDevices = v;
          await this.save();
        }),
      );

    // ---- Official clients
    new Setting(containerEl).setName(t("settings.officialClients")).setHeading();
    new Setting(containerEl)
      .setDesc(t("settings.officialClientsDesc", { label: this.app.vault.getName(), id: this.plugin.effectiveFolderId() }))
      .addButton((b) =>
        b.setButtonText(t("settings.copyIgnores")).onClick(async () => {
          await navigator.clipboard.writeText(this.plugin.managedIgnorePatterns().join("\n") + "\n");
          new Notice(t("notice.patternsCopied"));
        }),
      );

    // ---- Advanced
    new Setting(containerEl).setName(t("settings.advanced")).setHeading();
    new Setting(containerEl)
      .setName(t("settings.mode"))
      .setDesc(t("settings.modeDesc"))
      .addDropdown((dd) =>
        dd
          .addOptions({ embedded: t("settings.mode.embedded"), external: t("settings.mode.external") })
          .setValue(s.mode)
          .onChange(async (v) => {
            s.mode = v as RunMode;
            await this.save();
            if (this.plugin.running) await this.plugin.restartSync();
            this.render();
          }),
      );

    if (s.mode === "external") {
      new Setting(containerEl).setName(t("settings.externalUrl")).addText((tx) =>
        tx.setValue(s.externalUrl).onChange(async (v) => {
          s.externalUrl = v.trim();
          await this.save();
        }),
      );
      new Setting(containerEl)
        .setName(t("settings.externalKey"))
        .addText((tx) => {
          tx.inputEl.type = "password";
          tx.setValue(s.externalApiKey).onChange(async (v) => {
            s.externalApiKey = v.trim();
            await this.save();
          });
        })
        .addButton((b) =>
          b.setButtonText(t("settings.detect")).onClick(async () => {
            const found = detectLocalSyncthing();
            if (!found) {
              new Notice(t("settings.notDetected"));
              return;
            }
            s.externalUrl = found.url;
            s.externalApiKey = found.apiKey;
            await this.save();
            new Notice(t("settings.detected", { url: found.url }));
            this.render();
          }),
        );
    } else {
      const bin = this.plugin.binary;
      new Setting(containerEl)
        .setName(t("settings.binary"))
        .setDesc(
          t("settings.binaryDesc") + (bin ? "\n" + t("settings.binaryInUse", { path: bin.path, version: bin.version, source: bin.source }) : ""),
        )
        .addText((tx) =>
          tx
            .setPlaceholder("auto")
            .setValue(s.binaryPath)
            .onChange(async (v) => {
              s.binaryPath = v.trim();
              await this.save();
            }),
        );
      new Setting(containerEl)
        .setName(t("settings.allowDownload"))
        .setDesc(t("settings.allowDownloadDesc"))
        .addToggle((tg) =>
          tg.setValue(s.allowDownload).onChange(async (v) => {
            s.allowDownload = v;
            await this.save();
          }),
        )
        .addButton((b) =>
          b.setButtonText(t("settings.updateBinary")).onClick(async () => {
            try {
              const info = await this.plugin.downloadSyncthing();
              new Notice(`Syncthing ${info.version}`);
              if (!s.binaryPath && this.plugin.running) await this.plugin.restartSync();
              this.render();
            } catch (e) {
              new Notice(e instanceof Error ? e.message : String(e), 8000);
            }
          }),
        );

      new Setting(containerEl).setName(t("settings.network")).setHeading();
      const net = (key: "globalDiscovery" | "localDiscovery" | "relays" | "nat", name: string, desc?: string) => {
        const st = new Setting(containerEl).setName(name).addToggle((tg) =>
          tg.setValue(s[key]).onChange(async (v) => {
            s[key] = v;
            await this.save(() => this.plugin.ctl!.applyOptions());
          }),
        );
        if (desc) st.setDesc(desc);
      };
      net("globalDiscovery", t("settings.globalDiscovery"), t("settings.globalDiscoveryDesc"));
      net("localDiscovery", t("settings.localDiscovery"), t("settings.localDiscoveryDesc"));
      net("relays", t("settings.relays"), t("settings.relaysDesc"));
      net("nat", t("settings.nat"));
    }

    let folderIdDraft = this.plugin.effectiveFolderId();
    new Setting(containerEl)
      .setName(t("settings.folderId"))
      .setDesc(t("settings.folderIdDesc"))
      .addText((tx) => tx.setValue(folderIdDraft).onChange((v) => (folderIdDraft = v)))
      .addButton((b) =>
        b.setButtonText(t("settings.apply")).onClick(async () => {
          const err = validateFolderId(folderIdDraft);
          if (err) {
            new Notice(err);
            return;
          }
          if (folderIdDraft === this.plugin.effectiveFolderId()) return;
          const ctl = this.plugin.ctl;
          try {
            if (ctl) {
              // Re-key the running folder so the change applies immediately.
              await ctl.adoptFolderId(folderIdDraft);
            } else {
              s.folderId = folderIdDraft;
              await this.save();
            }
            new Notice(t("notice.folderAdopted", { id: folderIdDraft }));
          } catch (e) {
            new Notice(e instanceof Error ? e.message : String(e), 8000);
          }
        }),
      );

    new Setting(containerEl)
      .setName(t("settings.log"))
      .setDesc(this.plugin.settings.mode === "embedded" ? t("settings.instanceDir", { dir: this.instanceDir() }) : "")
      .addButton((b) =>
        b.setButtonText(t("settings.showLog")).onClick(() => {
          const pre = logEl.querySelector("pre") ?? logEl.createEl("pre", { cls: "est-log" });
          pre.setText(this.plugin.logText(100));
          logEl.toggleClass("est-hidden", false);
        }),
      )
      .addButton((b) => b.setButtonText(t("settings.openGui")).onClick(() => this.plugin.openWebGui()))
      .addButton((b) =>
        b
          .setButtonText(t("settings.restart"))
          .setWarning()
          .onClick(() => void this.plugin.restartSync()),
      );
    const logEl = containerEl.createDiv({ cls: "est-hidden" });
  }

  /** @returns The instance data dir for this vault (embedded mode). */
  private instanceDir(): string {
    try {
      return instancePaths(this.plugin.vaultPath()).root;
    } catch {
      return "";
    }
  }

  /**
   * Render the live status block: phase, this device and peers.
   * @param el Container.
   */
  private renderStatus(el: HTMLElement): void {
    el.empty();
    const snap = this.plugin.snapshot;
    const ctl = this.plugin.ctl;
    const phase = new Setting(el).setName(t(`phase.${snap.phase}`, { progress: snap.progress ?? 0 }));
    if (snap.errors.length) phase.setDesc(snap.errors.slice(0, 3).join("\n"));
    phase.addButton((b) => b.setButtonText(t("cmd.status")).onClick(() => this.plugin.openStatus()));

    if (!ctl) return;
    new Setting(el)
      .setName(t("status.thisDevice"))
      .setDesc(ctl.myId)
      .addButton((b) => b.setButtonText(t("status.copy")).onClick(() => void this.plugin.copyDeviceId()));

    const devices = new Setting(el).setName(t("status.devices"));
    if (!snap.peers.length) devices.setDesc(t("status.noDevices"));
    devices.addButton((b) =>
      b
        .setButtonText(t("status.addDevice"))
        .setCta()
        .onClick(() => this.plugin.openAddDevice()),
    );
    for (const p of snap.peers) {
      const state = p.connected
        ? p.remoteState === "notSharing"
          ? t("status.notSharing")
          : `${t("status.connected")}${p.completion !== null ? ` · ${Math.floor(p.completion)}%` : ""}`
        : t("status.disconnected");
      new Setting(el)
        .setName(p.name || shortDeviceId(p.id))
        .setDesc(`${p.id}\n${state}`)
        .setClass("est-peer-setting")
        .addExtraButton((b) =>
          b
            .setIcon("pencil")
            .setTooltip("Rename")
            .onClick(() =>
              new TextPromptModal(this.app, t("add.name"), p.name, (name) => ctl.renameDevice(p.id, name)).open(),
            ),
        )
        .addExtraButton((b) =>
          b
            .setIcon("trash")
            .setTooltip("Remove")
            .onClick(async () => {
              try {
                await ctl.removeDevice(p.id);
                new Notice(t("notice.deviceRemoved"));
              } catch (e) {
                new Notice(e instanceof Error ? e.message : String(e), 8000);
              }
            }),
        );
    }
  }
}
