import { BATTERY_ICON_WIDTH, batteryDeviceIcon, drawBattery } from "../../../graphics/battery";
import { renderIcon } from "../../../graphics/icons";
import { type GrayImage, type UiFont } from "../../../graphics/image";
import { truncateText } from "../../../graphics/textwrap";
import { hasCalendarPermission } from "../../../native/calendar-permissions";
import { onCalendarChanged, readUpcomingEvents } from "../../../native/calendar";
import { hasLocationPermission } from "../../../native/location-permissions";
import { mediaControllerBridge, type MediaControllerState } from "../../../native/media-controller";
import { onAndroidNotificationsChanged, readActiveNotificationIcons } from "../../../native/notification-icons";
import { notificationIconSize } from "../../../native/notification-icon-size";
import { weatherBridge } from "../../../native/weather";
import { formatClockDate, formatClockTime } from "../../../ui/clock-format";
import { shell } from "../../../ui/shell/shell";
import { noteStaleDataUsed, renderPassAllowsStaleData } from "../../../util/render-freshness";
import { formatEventTime } from "../../calendar/calendar";
import { formatTemperature } from "../../weather/temperature-format";
import { renderWeatherIcon, weatherReading } from "../../weather/weather-icons";
import { glanceFont } from "../glance-font";
import { type GlanceCard, type GlanceWidget, type HudPlacement } from "../widget";
import { formatMediaTime } from "./music-widget";
import { collectBatteryItems } from "./system-card";

const DEFAULT_PLACEMENT: HudPlacement = { horizontal: "left", vertical: "top" };
const MINUTE_MS = 60_000;
const VISUAL_INSET = 2;
const PROGRESS_GAP = 6;
const MIN_INLINE_RAIL_WIDTH = 24;

function alignedLeft(image: GrayImage, placement: HudPlacement, width: number): number {
  const free = image.width - width;
  return placement.horizontal === "left" ? 0 : placement.horizontal === "right" ? free : Math.floor(free / 2);
}

function top(image: GrayImage, placement: HudPlacement, height: number): number {
  return placement.vertical === "top" ? 0 : image.height - height;
}

/** Art and weather share a square aligned to the slot's horizontal anchor. */
function visualFrameSize(image: GrayImage): number {
  return Math.min(image.width, image.height) - 2 * VISUAL_INSET;
}

function centeredTop(image: GrayImage, height: number): number {
  return Math.floor((image.height - height) / 2);
}

function text(image: GrayImage, placement: HudPlacement, font: UiFont, y: number, label: string, tone: number): void {
  const fitted = truncateText(font, label, image.width);
  image.drawText(font, alignedLeft(image, placement, Math.ceil(font.measureText(fitted))), y, fitted, tone);
}

export class HudClockWidget implements GlanceWidget {
  private minuteTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;

  start(requestRender: () => void): void {
    const scheduleMinute = () => {
      this.minuteTimer = setTimeout(() => {
        requestRender();
        scheduleMinute();
      }, MINUTE_MS - Date.now() % MINUTE_MS + 30);
    };
    scheduleMinute();
    this.unsubscribe = onAndroidNotificationsChanged(requestRender);
  }

  stop(): void {
    if (this.minuteTimer !== null) clearTimeout(this.minuteTimer);
    this.minuteTimer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  paint(image: GrayImage, { placement = DEFAULT_PLACEMENT }: GlanceCard): void {
    const large = glanceFont.large();
    const small = glanceFont.small();
    const now = new Date();
    const clock = formatClockTime(now);
    const clockFont = large.measureText(clock) <= image.width ? large : glanceFont.medium();
    const gap = 4;
    const iconSize = notificationIconSize();
    const maxIcons = Math.floor((image.width + gap) / (iconSize + gap));
    const { icons, stale } = readActiveNotificationIcons(maxIcons, renderPassAllowsStaleData());
    if (stale) noteStaleDataUsed();
    const dateOffset = clockFont.lineHeight + 3;
    const iconsOffset = dateOffset + small.lineHeight + 7;
    const y = top(image, placement, icons.length ? iconsOffset + iconSize : dateOffset + small.lineHeight);
    text(image, placement, clockFont, y, clock, 250);
    text(image, placement, small, y + dateOffset, formatClockDate(now), 180);
    const iconsWidth = icons.length * (iconSize + gap) - gap;
    const x = alignedLeft(image, placement, Math.max(0, iconsWidth));
    icons.forEach((icon, index) => image.drawImage(icon, x + index * (iconSize + gap), y + iconsOffset));
  }
}

export class HudBatteriesWidget implements GlanceWidget {
  private unsubscribe: (() => void) | null = null;
  private phoneTick: ReturnType<typeof setInterval> | null = null;

  start(requestRender: () => void): void {
    this.unsubscribe = shell.onBatteryLevelsChanged(requestRender);
    this.phoneTick = setInterval(requestRender, 10_000);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.phoneTick !== null) clearInterval(this.phoneTick);
    this.phoneTick = null;
  }

  paint(image: GrayImage, { placement = DEFAULT_PLACEMENT }: GlanceCard): void {
    const items = collectBatteryItems();
    if (!items.length) return;
    const font = glanceFont.small();
    const rowHeight = Math.max(16, font.lineHeight + 1);
    const deviceWidth = Math.max(...items.map(({ device }) => batteryDeviceIcon(device).width));
    const percentWidth = Math.ceil(Math.max(...items.map(({ percent }) => font.measureText(`${percent}%`))));
    const width = deviceWidth + BATTERY_ICON_WIDTH + percentWidth + 12;
    const x = alignedLeft(image, placement, width);
    const y = top(image, placement, rowHeight * items.length);
    items.forEach(({ device, percent, charging }, index) => {
      const icon = batteryDeviceIcon(device);
      const gauge = drawBattery(percent, charging);
      const row = y + index * rowHeight;
      image.drawImage(icon, x + Math.floor((deviceWidth - icon.width) / 2), row + Math.floor((rowHeight - icon.height) / 2));
      image.drawImage(gauge, x + deviceWidth + 6, row + Math.floor((rowHeight - gauge.height) / 2));
      const label = `${percent}%`;
      image.drawText(font, x + width - Math.ceil(font.measureText(label)), row, label, 230);
    });
  }
}

export class HudMediaWidget implements GlanceWidget {
  private unsubscribe: (() => void) | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private art: GrayImage | null = null;
  private artVersion: number | null = null;
  private artSize = 0;

  constructor(private readonly artwork: boolean) {}

  start(requestRender: () => void): void {
    this.unsubscribe = mediaControllerBridge.onStateChange((state) => {
      if (!this.artwork && state.available && state.playbackState === "playing" && state.durationMs > 0 && state.positionMs >= 0) {
        this.tick ??= setInterval(requestRender, 1_000);
      } else {
        this.stopTick();
      }
      requestRender();
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.stopTick();
  }

  private stopTick(): void {
    if (this.tick !== null) clearInterval(this.tick);
    this.tick = null;
  }

  paint(image: GrayImage, { placement = DEFAULT_PLACEMENT }: GlanceCard): void {
    const state = mediaControllerBridge.snapshot();
    if (!state.available || (!state.title && !state.artist)) return;
    if (this.artwork) {
      const size = visualFrameSize(image);
      if (state.artVersion !== this.artVersion || size !== this.artSize) {
        this.artVersion = state.artVersion;
        this.artSize = size;
        this.art = mediaControllerBridge.getAlbumArt(size);
      }
      const art = this.art ?? renderIcon("music", 30);
      if (!art) return;
      const x = alignedLeft(image, placement, size) + Math.floor((size - art.width) / 2);
      image.drawImage(art, x, centeredTop(image, art.height));
      return;
    }
    this.paintTrack(image, placement, state);
  }

  private paintTrack(image: GrayImage, placement: HudPlacement, state: MediaControllerState): void {
    const medium = glanceFont.medium();
    const small = glanceFont.small();
    const hasProgress = Number.isFinite(state.durationMs) && Number.isFinite(state.positionMs)
      && state.durationMs > 0 && state.positionMs >= 0;
    const title = state.title || state.artist;
    const detail = [state.title ? state.artist : "", state.playbackState === "paused" ? "Paused" : ""].filter(Boolean).join(" · ");
    const detailOffset = medium.lineHeight + 3;
    const metadataHeight = detail ? detailOffset + small.lineHeight : medium.lineHeight;

    const progressTop = metadataHeight + 8;
    const progressRow = hasProgress ? playbackRow(image.width, small, state) : null;
    const height = progressRow ? progressTop + progressRow.height : metadataHeight;
    const y = centeredTop(image, height);
    text(image, placement, medium, y, title, 245);
    if (detail) text(image, placement, small, y + detailOffset, detail, 160);
    if (!progressRow) return;

    const rowY = y + progressTop;
    image.drawText(small, 0, rowY, progressRow.elapsed, 180);
    image.drawText(small, image.width - Math.ceil(small.measureText(progressRow.total)), rowY + progressRow.totalY, progressRow.total, 180);
    drawPlaybackRail(image, progressRow.left, progressRow.right, rowY + progressRow.railY, state.positionMs / state.durationMs);
  }
}

function playbackRow(width: number, font: UiFont, state: MediaControllerState) {
  const duration = formatMediaTime(state.durationMs);
  const total = truncateText(font, duration, width);
  const elapsed = truncateText(font, formatMediaTime(Math.min(state.positionMs, state.durationMs)), width);

  // Reserve the width of the widest possible timestamp so the rail stays
  // stationary when digits or the number of elapsed minutes change.
  const widestDigit = Array.from("0123456789").reduce(
    (widest, digit) => font.measureText(digit) > font.measureText(widest) ? digit : widest,
    "0",
  );
  const timestampWidth = Math.ceil(Math.max(
    font.measureText(duration.replace(/\d/g, widestDigit)),
    font.measureText(total),
    font.measureText(elapsed),
  ));
  const inset = timestampWidth + PROGRESS_GAP;
  if (width - 2 * inset >= MIN_INLINE_RAIL_WIDTH) {
    return {
      elapsed, total, left: inset, right: width - 1 - inset,
      totalY: 0, railY: Math.floor(font.lineHeight / 2), height: font.lineHeight,
    };
  }
  // A narrow slot gives the rail its own row. Very long timestamps can
  // straddle that row so neither ever collides with the other.
  const separate = font.measureText(elapsed) + font.measureText(total) + PROGRESS_GAP > width;
  const totalY = separate ? font.lineHeight + 8 : 0;
  return {
    elapsed, total, left: 0, right: width - 1,
    totalY, railY: font.lineHeight + 4, height: font.lineHeight + (separate ? totalY : 7),
  };
}

function drawPlaybackRail(image: GrayImage, left: number, right: number, y: number, fraction: number): void {
  const marker = left + Math.round((right - left) * Math.min(1, fraction));
  image.drawLine(left, y, right, y, 95);
  image.drawLine(left, y, marker, y, 230);
  const markerLeft = Math.max(left, marker - 2);
  const markerRight = Math.min(right, marker + 2);
  image.fillRect(markerLeft, y - 2, markerRight - markerLeft + 1, 5, 250);
}

let lastWeatherRequestMs = -Infinity;

export class HudWeatherWidget implements GlanceWidget {
  private unsubscribe: (() => void) | null = null;

  start(requestRender: () => void): void {
    this.unsubscribe = weatherBridge.onStateChange(requestRender);
    const now = Date.now();
    const updated = weatherBridge.snapshot().lastUpdatedMs;
    if (hasLocationPermission() && (updated === null || now - updated >= 30 * MINUTE_MS) && now - lastWeatherRequestMs >= MINUTE_MS) {
      lastWeatherRequestMs = now;
      void weatherBridge.refreshNow().catch((error) => console.warn(`HUD weather refresh failed: ${error}`));
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  paint(image: GrayImage, { placement = DEFAULT_PLACEMENT }: GlanceCard): void {
    if (!hasLocationPermission()) return;
    const state = weatherBridge.snapshot();
    const reading = weatherReading(state, Date.now());
    if (!reading || !state.current) return;
    const font = glanceFont.large();
    const temperature = state.current.temperatureF;
    const label = temperature === null ? "" : formatTemperature(temperature);
    const size = visualFrameSize(image);
    const labelHeight = label ? font.lineHeight : 0;
    const iconSize = Math.min(74, size - labelHeight - (label ? 5 : 0));
    const icon = reading.condition ? renderWeatherIcon(reading.condition, reading.isDaytime, iconSize) : null;
    if (!icon && !label) return;
    const width = Math.max(size, Math.ceil(font.measureText(label)));
    const height = (icon?.height ?? 0) + (icon && label ? 5 : 0) + labelHeight;
    const x = alignedLeft(image, placement, width);
    const y = centeredTop(image, height);
    if (icon) image.drawImage(icon, x + Math.floor((width - icon.width) / 2), y);
    if (label) image.drawText(font, x + Math.floor((width - font.measureText(label)) / 2), y + height - labelHeight, label, 240);
  }
}

export class HudEventWidget implements GlanceWidget {
  private unsubscribe: (() => void) | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;

  start(requestRender: () => void): void {
    this.unsubscribe = onCalendarChanged(requestRender);
    this.tick = setInterval(requestRender, MINUTE_MS);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.tick !== null) clearInterval(this.tick);
    this.tick = null;
  }

  paint(image: GrayImage, { placement = DEFAULT_PLACEMENT }: GlanceCard): void {
    if (!hasCalendarPermission()) return;
    const now = Date.now();
    const event = readUpcomingEvents().find(({ endMs }) => endMs > now);
    if (!event) return;
    const small = glanceFont.small();
    const medium = glanceFont.medium();
    const y = top(image, placement, medium.lineHeight + 3 + small.lineHeight);
    const when = event.allDay ? "All day" : formatEventTime(event.startMs);
    const date = new Date(event.startMs).toDateString() === new Date(now).toDateString()
      ? "" : `${formatClockDate(new Date(event.startMs))} · `;
    text(image, placement, medium, y, event.title || "(untitled)", 230);
    text(image, placement, small, y + medium.lineHeight + 3, date + when, 165);
  }
}
