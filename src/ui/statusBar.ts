/**
 * Status bar indicator, modelled after Obsidian Sync's icon.
 */
import { setIcon, setTooltip } from "obsidian";
import { t } from "../i18n";
import { formatBytes, SyncSnapshot } from "../sync/status";

const ICONS: Record<SyncSnapshot["phase"], string> = {
  stopped: "circle-off",
  starting: "loader",
  error: "alert-circle",
  unconfigured: "circle-dashed",
  paused: "pause-circle",
  offline: "cloud-off",
  waiting: "hourglass",
  scanning: "search",
  syncing: "refresh-cw",
  synced: "check-circle",
};

/** Clickable status bar item. */
export class StatusBar {
  private readonly iconEl: HTMLElement;
  private readonly textEl: HTMLElement;

  /**
   * @param el Element returned by addStatusBarItem().
   * @param onClick Called when the user clicks the item.
   */
  constructor(
    private readonly el: HTMLElement,
    onClick: () => void,
  ) {
    el.addClass("est-statusbar", "mod-clickable");
    this.iconEl = el.createSpan({ cls: "est-statusbar-icon" });
    this.textEl = el.createSpan({ cls: "est-statusbar-text" });
    el.addEventListener("click", onClick);
  }

  /**
   * Show or hide the item.
   * @param visible Desired visibility.
   */
  setVisible(visible: boolean): void {
    this.el.toggleClass("est-hidden", !visible);
  }

  /**
   * Render a snapshot.
   * @param s Current status.
   */
  update(s: SyncSnapshot): void {
    setIcon(this.iconEl, ICONS[s.phase]);
    this.el.dataset.phase = s.phase;
    const label = t(`phase.${s.phase}`, { progress: s.progress ?? 0 });
    // Keep the bar compact: text only for states that need attention or progress.
    this.textEl.setText(s.phase === "synced" || s.phase === "stopped" ? "" : label);
    const lines = [label];
    if (s.phase === "syncing" && s.localNeedBytes > 0) {
      lines.push(t("status.localNeed", { items: s.localNeedItems, bytes: formatBytes(s.localNeedBytes) }));
    }
    const connected = s.peers.filter((p) => p.connected).map((p) => p.name);
    if (connected.length) lines.push(`${t("status.connected")}: ${connected.join(", ")}`);
    if (s.errors.length) lines.push(s.errors[0]);
    setTooltip(this.el, lines.join("\n"), { placement: "top" });
  }
}
