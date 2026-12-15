import { isRayNeoIoConfigured } from "../../graphics/screen-size";
import { getBooleanSetting, getStringSetting } from "../../native/settings-store";
import { type EvenCardId } from "../evenhub/widget/cards";
import { type GlanceWidgetId } from "./widget";
import { HUD_LAYOUT, glanceLayoutFor } from "./layout";

export const HUD_SLOTS_KEY = "glanceboard.hud.slots";
const HUD_DEFAULTS = ["hud-clock", "hud-compass", "hud-batteries", "hud-art", "hud-music", "hud-weather"] as const;
export type GlanceWidgetChoice = GlanceWidgetId | "none";
export const SLOT_CHOICES: readonly GlanceWidgetChoice[] = [
  "none", "system-card", "calendar", "terminal", "t3code", "nightscout", "compass", "music", "health",
  ...HUD_DEFAULTS, "hud-event",
];

export type GlanceSlotChoice = GlanceWidgetChoice | EvenCardId;

/** One persisted value makes exchanging occupied slots atomic for UI and workers. */
export function hudAssignments(): GlanceSlotChoice[] {
  const saved = getStringSetting(HUD_SLOTS_KEY, HUD_DEFAULTS.join(",")).split(",");
  const used = new Set<GlanceSlotChoice>();
  return HUD_DEFAULTS.map((fallback, index) => {
    const value = saved[index] as GlanceSlotChoice | undefined;
    const choice = value && (value.startsWith("evenhub-card:") || SLOT_CHOICES.includes(value as GlanceWidgetChoice))
      ? value : fallback;
    if (used.has(choice)) return "none";
    if (choice !== "none") used.add(choice);
    return choice;
  });
}

/** Where the Enable Glanceboard setting is stored (glanceboard-settings.ts glanceboardEnabledSetting). */
export const GLANCEBOARD_ENABLED_KEY = "glanceboard.enabled";

/** Whether the Glanceboard is turned on; usable by workers and settings code without loading widget/UI modules. */
export function isGlanceboardEnabled(): boolean {
  return getBooleanSetting(GLANCEBOARD_ENABLED_KEY, false);
}

/**
 * The choices stored for the current layout's slots (configuration only,
 * enabled or not). None of the default slots needs a worker or background
 * work, so an absent key reads as empty and cannot retain any.
 */
function configuredGlanceChoices(): string[] {
  const layout = glanceLayoutFor(getStringSetting("glanceboard.layout", "2x2"), isRayNeoIoConfigured());
  if (layout === HUD_LAYOUT) return hudAssignments();
  return layout.slots.map((slot) => getStringSetting(slot.storageKey, "none"));
}

/** Whether the current layout has `widgetId` in any slot (configuration only, enabled or not). */
function isGlanceWidgetConfigured(widgetId: string): boolean {
  return configuredGlanceChoices().includes(widgetId);
}

/** What the board can show: the choices in its slots while the Glanceboard is enabled, none otherwise. */
export function glanceChoicesInUse(): string[] {
  return isGlanceboardEnabled() ? configuredGlanceChoices() : [];
}

/** Configuration-only query usable by workers without loading widget/UI modules. */
export function isTerminalWidgetConfigured(): boolean {
  return isGlanceWidgetConfigured("terminal");
}

/** Whether the system card can show: it is in a slot and the Glanceboard is enabled. */
export function isSystemCardWidgetInUse(): boolean {
  return isGlanceboardEnabled() && isGlanceWidgetConfigured("system-card");
}

/**
 * Whether the T3 Code widget can show: it is in a slot and the Glanceboard is
 * enabled (the T3 worker holds its server connections open only then).
 */
export function isT3CodeWidgetInUse(): boolean {
  return isGlanceboardEnabled() && isGlanceWidgetConfigured("t3code");
}
