/**
 * Modals: status overview, add device, pending device/folder prompts,
 * "already synced" guard and conflict resolution.
 */
import { App, ButtonComponent, Modal, Notice, Setting, TFile, setIcon } from "obsidian";
import type EmbeddedSyncthingPlugin from "../main";
import { t } from "../i18n";
import type { PendingDevice, PendingFolderOffer } from "../syncthing/client";
import { formatBytes } from "../sync/status";
import { normalizeDeviceId, shortDeviceId } from "../util/deviceId";

/**
 * Run an async UI action and surface failures as a Notice.
 * @param fn Action.
 * @returns Whether it succeeded.
 */
async function attempt(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    new Notice(e instanceof Error ? e.message : String(e), 8000);
    return false;
  }
}

/** Live overview: this device, peers, progress and quick actions. */
export class StatusModal extends Modal {
  private unsubscribe: (() => void) | null = null;
  private qrUrl = "";

  /**
   * @param plugin Plugin instance.
   */
  constructor(private readonly plugin: EmbeddedSyncthingPlugin) {
    super(plugin.app);
  }

  /** Render and subscribe to changes. */
  onOpen(): void {
    this.modalEl.addClass("est-status-modal");
    this.titleEl.setText(t("status.title"));
    this.unsubscribe = this.plugin.onChange(() => this.render());
    this.render();
    const ctl = this.plugin.ctl;
    if (ctl?.myId) {
      void ctl.client
        .qrDataUrl(ctl.myId)
        .then((u) => {
          this.qrUrl = u;
          this.render();
        })
        .catch(() => undefined); // QR is optional (e.g. external GUI behind auth).
    }
  }

  /** Unsubscribe. */
  onClose(): void {
    this.unsubscribe?.();
    this.contentEl.empty();
  }

  /** Build the modal content from the latest snapshot. */
  private render(): void {
    const { contentEl } = this;
    const s = this.plugin.snapshot;
    const ctl = this.plugin.ctl;
    contentEl.empty();

    const head = contentEl.createDiv({ cls: "est-phase", attr: { "data-phase": s.phase } });
    head.createSpan({ text: t(`phase.${s.phase}`, { progress: s.progress ?? 0 }) });
    if (s.phase === "syncing" && s.progress !== null) {
      const bar = contentEl.createDiv({ cls: "est-progress" });
      bar.createDiv({ cls: "est-progress-fill" }).style.width = `${s.progress}%`;
    }
    for (const err of s.errors.slice(0, 5)) contentEl.createDiv({ cls: "est-error", text: err });

    if (!ctl) {
      new Setting(contentEl).addButton((b) =>
        b
          .setButtonText(t("settings.restart"))
          .setCta()
          .onClick(() => void this.plugin.startSync()),
      );
      return;
    }

    // This device
    contentEl.createEl("h4", { text: t("status.thisDevice") });
    const me = contentEl.createDiv({ cls: "est-me" });
    if (this.qrUrl) me.createEl("img", { cls: "est-qr", attr: { src: this.qrUrl, alt: "QR" } });
    const meText = me.createDiv();
    meText.createEl("code", { cls: "est-device-id", text: ctl.myId });
    meText.createDiv({ cls: "setting-item-description", text: t("status.qrHint") });
    new ButtonComponent(meText).setButtonText(t("status.copy")).onClick(() => void attempt(() => this.plugin.copyDeviceId()));

    // Peers
    const devHeader = contentEl.createDiv({ cls: "est-section-header" });
    devHeader.createEl("h4", { text: t("status.devices") });
    new ButtonComponent(devHeader)
      .setButtonText(t("status.addDevice"))
      .setCta()
      .onClick(() => this.plugin.openAddDevice());

    if (!s.peers.length) contentEl.createDiv({ cls: "est-empty", text: t("status.noDevices") });
    for (const p of s.peers) {
      const row = contentEl.createDiv({ cls: "est-peer" });
      const icon = row.createSpan({ cls: "est-peer-icon" });
      setIcon(icon, p.connected ? "monitor-check" : "monitor-off");
      const info = row.createDiv({ cls: "est-peer-info" });
      info.createDiv({ cls: "est-peer-name", text: `${p.name} (${shortDeviceId(p.id)})` });
      let detail = p.connected ? t("status.connected") : t("status.disconnected");
      if (p.connected) {
        if (p.remoteState === "notSharing") detail += ` · ${t("status.notSharing")}`;
        else if (p.completion !== null && p.completion < 100) {
          detail += ` · ${t("status.needs", { pct: Math.floor(p.completion), bytes: formatBytes(p.needBytes) })}`;
        } else if (p.completion !== null) detail += ` · ${t("status.upToDate")}`;
        if (p.address) detail += ` · ${p.address}`;
      }
      info.createDiv({ cls: "setting-item-description", text: detail });
    }

    // Vault folder
    contentEl.createEl("h4", { text: t("status.local") });
    const local = contentEl.createDiv({ cls: "setting-item-description" });
    local.setText(`${t("status.folder")}: ${s.folderId} · ${s.globalFiles} files · ${formatBytes(s.globalBytes)}`);
    if (s.localNeedItems > 0) {
      contentEl.createDiv({
        cls: "setting-item-description",
        text: t("status.localNeed", { items: s.localNeedItems, bytes: formatBytes(s.localNeedBytes) }),
      });
    }

    const actions = new Setting(contentEl);
    actions.addButton((b) =>
      b.setButtonText(s.phase === "paused" ? t("status.resume") : t("status.pause")).onClick(() => void attempt(() => this.plugin.togglePause())),
    );
    actions.addButton((b) => b.setButtonText(t("status.rescan")).onClick(() => void attempt(() => ctl.scan())));
    const conflicts = this.plugin.conflicts().length;
    if (conflicts) {
      actions.addButton((b) =>
        b
          .setButtonText(t("status.conflicts", { n: conflicts }))
          .setWarning()
          .onClick(() => new ConflictsModal(this.plugin).open()),
      );
    }
  }
}

/** Form to add a peer device by ID. */
export class AddDeviceModal extends Modal {
  /**
   * @param plugin Plugin instance.
   * @param presetId Optional ID to pre-fill.
   */
  constructor(
    private readonly plugin: EmbeddedSyncthingPlugin,
    private readonly presetId = "",
  ) {
    super(plugin.app);
  }

  /** Render the form. */
  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText(t("add.title"));
    contentEl.createEl("p", { cls: "setting-item-description", text: t("add.desc") });
    let id = this.presetId;
    let name = "";
    let introducer = false;
    const error = contentEl.createDiv({ cls: "est-error est-hidden" });

    new Setting(contentEl).setName(t("add.id")).addTextArea((ta) => {
      ta.setPlaceholder("XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX-XXXXXXX")
        .setValue(id)
        .onChange((v) => {
          id = v;
          error.addClass("est-hidden");
        });
      ta.inputEl.rows = 2;
      ta.inputEl.addClass("est-id-input");
    });
    new Setting(contentEl).setName(t("add.name")).addText((tx) => tx.setPlaceholder(t("add.namePlaceholder")).onChange((v) => (name = v)));
    new Setting(contentEl)
      .setName(t("add.introducer"))
      .setDesc(t("add.introducerDesc"))
      .addToggle((tg) => tg.setValue(false).onChange((v) => (introducer = v)));
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(t("add.submit"))
        .setCta()
        .onClick(async () => {
          if (!normalizeDeviceId(id)) {
            error.setText(t("add.invalid"));
            error.removeClass("est-hidden");
            return;
          }
          const ok = await attempt(async () => {
            const canonical = await this.plugin.requireCtl().addDevice(id, name, { introducer });
            new Notice(t("notice.deviceAdded", { name: name || shortDeviceId(canonical) }));
          });
          if (ok) this.close();
        }),
    );
  }

  /** Clean up. */
  onClose(): void {
    this.contentEl.empty();
  }
}

/** Prompt shown when an unknown device tries to connect. */
export class PendingDeviceModal extends Modal {
  /**
   * @param plugin Plugin instance.
   * @param deviceId Pending device ID.
   * @param info Pending device details.
   */
  constructor(
    private readonly plugin: EmbeddedSyncthingPlugin,
    private readonly deviceId: string,
    private readonly info: PendingDevice,
  ) {
    super(plugin.app);
  }

  /** Render prompt. */
  onOpen(): void {
    this.titleEl.setText(t("pending.title"));
    this.contentEl.createEl("p", {
      text: t("pending.desc", { name: this.info.name || "?", id: shortDeviceId(this.deviceId), address: this.info.address || "?" }),
    });
    this.contentEl.createEl("code", { cls: "est-device-id", text: this.deviceId });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t("pending.later")).onClick(() => this.close()))
      .addButton((b) =>
        b.setButtonText(t("pending.dismiss")).onClick(async () => {
          await attempt(() => this.plugin.requireCtl().dismissPendingDevice(this.deviceId));
          this.close();
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(t("pending.accept"))
          .setCta()
          .onClick(async () => {
            const ok = await attempt(async () => {
              await this.plugin.requireCtl().acceptPendingDevice(this.deviceId, this.info.name);
              new Notice(t("notice.deviceAdded", { name: this.info.name || shortDeviceId(this.deviceId) }));
            });
            if (ok) this.close();
          }),
      );
  }

  /** Clean up. */
  onClose(): void {
    this.contentEl.empty();
  }
}

/** Prompt shown when a peer shares the vault under a different folder ID. */
export class PendingFolderModal extends Modal {
  /**
   * @param plugin Plugin instance.
   * @param folderId Offered folder ID.
   * @param deviceId Offering device.
   * @param offer Offer details.
   */
  constructor(
    private readonly plugin: EmbeddedSyncthingPlugin,
    private readonly folderId: string,
    private readonly deviceId: string,
    private readonly offer: PendingFolderOffer,
  ) {
    super(plugin.app);
  }

  /** Render prompt. */
  onOpen(): void {
    const peerName = this.plugin.snapshot.peers.find((p) => p.id === this.deviceId)?.name || shortDeviceId(this.deviceId);
    this.titleEl.setText(t("pfolder.title"));
    this.contentEl.createEl("p", {
      text: t("pfolder.desc", {
        device: peerName,
        label: this.offer.label || this.folderId,
        folder: this.folderId,
        own: this.plugin.effectiveFolderId(),
      }),
    });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText(t("pfolder.dismiss")).onClick(async () => {
          await attempt(() => this.plugin.requireCtl().client.dismissPendingFolder(this.folderId, this.deviceId));
          this.close();
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(t("pfolder.accept"))
          .setCta()
          .onClick(async () => {
            const ok = await attempt(async () => {
              // Another prompt (or the peer) may have resolved this already.
              const offers = await this.plugin.requireCtl().foreignFolderOffers();
              if (!offers.some((o) => o.folderId === this.folderId)) return;
              await this.plugin.requireCtl().adoptFolderId(this.folderId);
              new Notice(t("notice.folderAdopted", { id: this.folderId }));
            });
            if (ok) this.close();
          }),
      );
  }

  /** Clean up. */
  onClose(): void {
    this.contentEl.empty();
  }
}

/** Asks what to do when the vault already contains a Syncthing marker. */
export class ForeignFolderModal extends Modal {
  private resolve: ((c: "external" | "anyway" | "cancel") => void) | null = null;

  /**
   * @param app Obsidian app.
   */
  constructor(app: App) {
    super(app);
  }

  /**
   * Show the modal and wait for a decision.
   * @returns The chosen action (`cancel` if closed).
   */
  choose(): Promise<"external" | "anyway" | "cancel"> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  /** Render choices. */
  onOpen(): void {
    this.titleEl.setText(t("foreign.title"));
    this.contentEl.createEl("p", { text: t("foreign.desc") });
    const pick = (c: "external" | "anyway" | "cancel") => () => {
      this.resolve?.(c);
      this.resolve = null;
      this.close();
    };
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t("foreign.cancel")).onClick(pick("cancel")))
      .addButton((b) => b.setButtonText(t("foreign.anyway")).setWarning().onClick(pick("anyway")))
      .addButton((b) => b.setButtonText(t("foreign.external")).setCta().onClick(pick("external")));
  }

  /** Treat dismissal as cancel. */
  onClose(): void {
    this.resolve?.("cancel");
    this.resolve = null;
    this.contentEl.empty();
  }
}

/** Lists `.sync-conflict` copies and resolves them. */
export class ConflictsModal extends Modal {
  /**
   * @param plugin Plugin instance.
   */
  constructor(private readonly plugin: EmbeddedSyncthingPlugin) {
    super(plugin.app);
  }

  /** Render. */
  onOpen(): void {
    this.titleEl.setText(t("conflicts.title"));
    this.render();
  }

  /** Build the list. */
  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("p", { cls: "setting-item-description", text: t("conflicts.desc") });
    const list = this.plugin.conflicts();
    if (!list.length) {
      contentEl.createDiv({ cls: "est-empty", text: t("conflicts.none") });
      return;
    }
    const vault = this.app.vault;
    for (const c of list) {
      const conflictFile = vault.getAbstractFileByPath(c.path);
      const originalFile = vault.getAbstractFileByPath(c.original);
      if (!(conflictFile instanceof TFile)) continue;
      const setting = new Setting(contentEl).setName(c.original).setDesc(`${c.date.toLocaleString()} · ${c.device}`);
      setting.addButton((b) =>
        b.setButtonText(t("conflicts.open")).onClick(async () => {
          if (originalFile instanceof TFile) await this.app.workspace.getLeaf("tab").openFile(originalFile);
          await this.app.workspace.getLeaf("split").openFile(conflictFile);
          this.close();
        }),
      );
      setting.addButton((b) =>
        b.setButtonText(t("conflicts.keepOriginal")).onClick(async () => {
          await attempt(() => this.app.fileManager.trashFile(conflictFile));
          this.render();
        }),
      );
      setting.addButton((b) =>
        b
          .setButtonText(t("conflicts.keepConflict"))
          .setWarning()
          .onClick(async () => {
            await attempt(async () => {
              const data = await vault.readBinary(conflictFile);
              if (originalFile instanceof TFile) await vault.modifyBinary(originalFile, data);
              else await vault.createBinary(c.original, data);
              await this.app.fileManager.trashFile(conflictFile);
            });
            this.render();
          }),
      );
    }
  }

  /** Clean up. */
  onClose(): void {
    this.contentEl.empty();
  }
}

/** Single-line text prompt (Electron does not support window.prompt). */
export class TextPromptModal extends Modal {
  /**
   * @param app Obsidian app.
   * @param title Modal title / field label.
   * @param initial Initial value.
   * @param onSubmit Called with the entered value.
   */
  constructor(
    app: App,
    private readonly title: string,
    private readonly initial: string,
    private readonly onSubmit: (value: string) => Promise<unknown>,
  ) {
    super(app);
  }

  /** Render the field. */
  onOpen(): void {
    this.titleEl.setText(this.title);
    let value = this.initial;
    const submit = async () => {
      if (await attempt(() => this.onSubmit(value))) this.close();
    };
    new Setting(this.contentEl).addText((tx) => {
      tx.setValue(value).onChange((v) => (value = v));
      tx.inputEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void submit();
      });
      window.setTimeout(() => tx.inputEl.focus(), 0);
    });
    new Setting(this.contentEl).addButton((b) => b.setButtonText("OK").setCta().onClick(() => void submit()));
  }

  /** Clean up. */
  onClose(): void {
    this.contentEl.empty();
  }
}
