import { WIDGET_VIEW_SIZES } from "../evenhub/widget/view-size";
import { GrayImage, grayToNibble } from "../../graphics/image";
import { onAnySettingChanged } from "../../ui/dashboard-settings";
import { glanceLayout, glanceShowLinesSetting, glanceSlotSettings } from "./glanceboard-settings";
import { DEFAULT_DIVIDER_VALUE, dividerFadeList } from "./divider-list";
import { EVEN_CARD_LAYOUT, HUD_LAYOUT, dividerLines, resolveGlanceRegions, type GlanceLayout, type GlanceRegion } from "./layout";
import { type GlanceWidget, type HudPlacement } from "./widget";
import { findGlanceWidget, glanceWidgetSpans } from "./widgets";

type LiveRegion = { region: GlanceRegion; key: string; widget: GlanceWidget | null };

/** Identity of a region for diffing: which widget, in which slots. */
function regionKey(region: GlanceRegion): string {
  return `${region.choice}@${region.slots.join(",")}`;
}

/**
 * A board: the layout's slots filled with the widgets the settings choose,
 * painted as one image. A widget chosen for two vertically adjacent slots
 * (when it supports that) gets one double-height region with no divider
 * between the slots. Widgets are created and started when the board starts
 * and stopped when it stops; a settings change meanwhile restarts only the
 * regions that changed.
 */
export class GlanceBoard {
  private regions: LiveRegion[] = [];
  private started = false;
  private unsubscribeSettings: (() => void) | null = null;
  private currentLayout: GlanceLayout;

  constructor(
    private readonly requestRender: () => void,
    private readonly fixedLayout?: GlanceLayout,
  ) {
    this.currentLayout = fixedLayout ?? glanceLayout();
  }

  get layout(): GlanceLayout {
    return this.currentLayout;
  }

  get width(): number {
    return this.layout.width;
  }

  get height(): number {
    return this.layout.height;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.applySlotSettings();
    this.unsubscribeSettings = onAnySettingChanged(() => this.applySlotSettings());
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    for (const live of this.regions) live.widget?.stop();
    this.regions = [];
  }

  private currentRegions(): GlanceRegion[] {
    const choices = glanceSlotSettings(this.layout).map((setting) => setting.get());
    return resolveGlanceRegions(this.layout, choices, glanceWidgetSpans);
  }

  /** Rebuild the live regions from the settings, keeping widgets whose region is unchanged. */
  private applySlotSettings(): void {
    if (!this.started) return;
    const layout = this.fixedLayout ?? glanceLayout();
    const layoutChanged = layout !== this.currentLayout;
    this.currentLayout = layout;
    const previous = new Map(this.regions.map((live) => [live.key, live]));
    const next: LiveRegion[] = [];
    let changed = layoutChanged;
    for (const region of this.currentRegions()) {
      const key = layout === HUD_LAYOUT ? `hud:${region.choice}` : regionKey(region);
      const kept = previous.get(key);
      if (kept) {
        previous.delete(key);
        // Its slots may be elsewhere, or another size, in a new layout.
        changed ||= kept.region.slots[0] !== region.slots[0];
        kept.region = region;
        next.push(kept);
        continue;
      }
      const widget = findGlanceWidget(region.choice)?.create() ?? null;
      widget?.start(this.requestRender);
      next.push({ region, key, widget });
      changed = true;
    }
    for (const removed of previous.values()) {
      removed.widget?.stop();
      changed = true;
    }
    this.regions = next;
    if (changed) this.requestRender();
  }

  /** Paint the whole board (layout-sized). Widgets each get a fresh canvas of their region's size. */
  paint(dividerValue = DEFAULT_DIVIDER_VALUE): GrayImage {
    const image = new GrayImage(this.layout.width, this.layout.height, 0);
    for (const live of this.regions) {
      if (!live.widget) continue;
      const { rect } = live.region;
      const canvas = new GrayImage(rect.width, rect.height, 0);
      try {
        const card = { padding: this.layout.padding };
        if (this.layout === HUD_LAYOUT && !live.region.choice.startsWith("hud-")) {
          // Existing cards are designed for a grid. Preserve their proportions
          // and fit the complete card into a narrow corner or a wide center.
          const base = EVEN_CARD_LAYOUT.slots[0]!.rect;
          const size = live.region.choice.startsWith("evenhub-card:")
            ? WIDGET_VIEW_SIZES.card
            : { width: Math.max(base.width, rect.width), height: base.height };
          const source = new GrayImage(size.width, size.height, 0);
          live.widget.paint(source, { padding: EVEN_CARD_LAYOUT.padding });
          drawFittedHud(canvas, source);
        } else if (this.layout === HUD_LAYOUT) {
          live.widget.paint(canvas, { ...card, placement: hudPlacement(live.region.slots[0]!) });
        } else {
          live.widget.paint(canvas, card);
        }
      } catch (error) {
        console.warn(`glanceboard widget ${live.region.choice} paint failed`, error);
      }
      canvas.composeInto(image, rect.x, rect.y);
    }
    if (glanceShowLinesSetting.get()) {
      drawDividers(image, this.layout, this.regions.map((live) => live.region), dividerValue);
    }
    return image;
  }
}

function hudPlacement(index: number): HudPlacement {
  const horizontal = (["left", "center", "right"] as const)[index % 3]!;
  return { horizontal, vertical: index < 3 ? "top" : "bottom" };
}

/**
 * The hairlines between regions. They are drawn into the board's pixels, and
 * again by a display list that follows the screen's fade: as the board fades
 * in, each line grows out from the middle of the board to its full length,
 * and as it fades out they shrink back. The phone's mirror, which doesn't
 * fade, shows the lines whole.
 */
function drawDividers(image: GrayImage, layout: GlanceLayout, regions: readonly GlanceRegion[], dividerValue: number): void {
  const lines = dividerLines(layout, regions);
  if (!lines.length) return;
  for (const line of lines) {
    image.drawLine(line.x0, line.y0, line.x1, line.y1, dividerValue);
  }
  image.drawDisplayList(dividerFadeList(lines, grayToNibble(dividerValue)), 0, 0, layout.width, layout.height);
}

/** Preserve thin HUD strokes when fitting a card or a live preview. */
export function drawFittedHud(image: GrayImage, board: GrayImage): void {
  const scale = Math.min(1, image.width / board.width, image.height / board.height);
  if (scale <= 0) return;
  const width = Math.max(1, Math.floor(board.width * scale));
  const height = Math.max(1, Math.floor(board.height * scale));
  const left = Math.floor((image.width - width) / 2);
  const top = Math.floor((image.height - height) / 2);
  if (scale === 1) {
    board.composeInto(image, left, top);
    return;
  }
  const pixels = board.to8bppBuffer();
  for (let y = 0; y < height; y++) {
    const startY = Math.floor(y * board.height / height);
    const endY = Math.floor((y + 1) * board.height / height);
    for (let x = 0; x < width; x++) {
      const startX = Math.floor(x * board.width / width);
      const endX = Math.floor((x + 1) * board.width / width);
      let tone = 0;
      for (let sy = startY; sy < endY; sy++) {
        for (let sx = startX; sx < endX; sx++) tone = Math.max(tone, pixels[sy * board.width + sx]!);
      }
      if (tone) image.setPixel(left + x, top + y, tone);
    }
  }
}
