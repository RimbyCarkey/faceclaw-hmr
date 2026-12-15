import { type GrayImage } from "../../../graphics/image";
import { hasLocationPermission } from "../../../native/location-permissions";
import { addCompassListener, COMPASS_CHANGED, setCompassEnabled, type CompassDiagnostics } from "../../../native/compass";
import { isCompassCalibrated, needsCalibrationTurn, normalizeHeading } from "../../compass/calibration";
import {
  cardinalDirection,
  createCompassBackground,
  drawCompassRose,
  layoutCompassRose,
  magneticAccuracyDots,
  TICK_HEIGHT,
} from "../../compass/compass-rose";
import { getDeclinationAvailability, onDeclinationChanged, refreshDeclination } from "../../compass/declination";
import { getNorthReference, resolveHeading } from "../../compass/heading";
import { glanceFont } from "../glance-font";
import { type GlanceCard, type GlanceWidget, type HudPlacement } from "../widget";

/** Owner token for the refcounted magnetometer, distinct from the Compass app's. */
let nextCompassOwner = 0;
const HUD_UPDATE_MS = 200;
/**
 * Room above the readout and under the rose: less than the card's padding at
 * its sides, since neither the centred text nor the rose's rim runs along an
 * edge. The calibration dots, top right, sit as far down.
 */
const TOP_PAD = 4;
const BOTTOM_PAD = 4;
const MAX_ROSE_RADIUS = 60;

/**
 * The Compass app's rose at card size: heading readout above, tilted rose
 * below. Turns the magnetometer on for as long as the board shows it (the
 * Compass app keeps its own hold, so the two never switch each other off).
 * Never prompts for location: true north is used when a declination is
 * already known, otherwise the readout says it is magnetic. The firmware's
 * magnetometer calibration shows as the Compass app's dots, without a label.
 */
export class CompassWidget implements GlanceWidget {
  private rawHeading: number | null = null;
  private diagnostics: CompassDiagnostics | null = null;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeDeclination: (() => void) | null = null;
  private enabled = false;
  private readonly owner = `glanceboard:${nextCompassOwner++}`;
  private redrawTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRedraw = -Infinity;

  private background: { key: string; image: GrayImage } | null = null;

  constructor(private readonly compact = false) {}

  start(requestRender: () => void): void {
    const redraw = () => {
      const elapsed = Date.now() - this.lastRedraw;
      if (!this.compact || elapsed >= HUD_UPDATE_MS) {
        if (this.redrawTimer !== null) clearTimeout(this.redrawTimer);
        this.redrawTimer = null;
        this.lastRedraw = Date.now();
        requestRender();
      } else if (this.redrawTimer === null) {
        this.redrawTimer = setTimeout(() => {
          this.redrawTimer = null;
          this.lastRedraw = Date.now();
          requestRender();
        }, HUD_UPDATE_MS - elapsed);
      }
    };
    this.unsubscribe = addCompassListener((event) => {
      if (event.command === COMPASS_CHANGED && event.headingDegrees >= 0) {
        this.rawHeading = normalizeHeading(event.headingDegrees);
        this.diagnostics = event.diagnostics ?? null;
        redraw();
      }
    });
    this.unsubscribeDeclination = onDeclinationChanged(redraw);
    if (!this.enabled) {
      this.enabled = true;
      setCompassEnabled(true, this.owner);
    }
    if (getNorthReference() === "true" && hasLocationPermission()) refreshDeclination();
  }

  stop(): void {
    if (this.redrawTimer !== null) clearTimeout(this.redrawTimer);
    this.redrawTimer = null;
    this.lastRedraw = -Infinity;
    this.rawHeading = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeDeclination?.();
    this.unsubscribeDeclination = null;
    if (this.enabled) {
      this.enabled = false;
      setCompassEnabled(false, this.owner);
    }
  }

  private statusText(): string | null {
    if (this.rawHeading === null) return "Waiting for compass";
    if (!isCompassCalibrated() || needsCalibrationTurn(this.diagnostics)) return "Uncalibrated";
    if (getNorthReference() === "true" && getDeclinationAvailability() !== "available") return "Magnetic";
    return null;
  }

  paint(image: GrayImage, card: GlanceCard): void {
    if (this.compact) {
      if (this.rawHeading === null) return;
      const heading = resolveHeading(this.rawHeading);
      drawCompassTape(image, card.placement ?? { horizontal: "center", vertical: "top" }, heading.displayDegrees, heading.frame === "magnetic");
      return;
    }
    const edgePad = card.padding;
    const medium = glanceFont.medium();
    const small = glanceFont.small();
    const { width, height } = image;
    const heading = this.rawHeading === null ? null : resolveHeading(this.rawHeading).displayDegrees;
    const headingText = heading === null ? "--°" : `${Math.round(heading)}° ${cardinalDirection(heading)}`;
    const status = this.statusText();
    const textHeight = medium.lineHeight + (status ? small.lineHeight + 2 : 0);
    const cx = width / 2;
    const { cy, radius, ringTop } = layoutCompassRose({
      width,
      height,
      cx,
      topClearance: TOP_PAD + textHeight + 4,
      bottomPad: BOTTOM_PAD,
      edgePad,
      maxRadius: MAX_ROSE_RADIUS,
      minRadius: 16,
    });
    const fade = heading === null ? 0.45 : 1;
    const y = Math.max(TOP_PAD, Math.round((ringTop - TICK_HEIGHT - textHeight) / 2));
    const clipY = y + textHeight + 4;
    const key = [width, height, cx, cy, radius, clipY, fade].join(",");
    if (this.background?.key !== key) {
      this.background = { key, image: createCompassBackground(width, height, cx, cy, radius, clipY, fade) };
    }
    // composeInto keeps the background's cached interior texture as a
    // deferred image draw, so the wire planner can restore it from cache.
    this.background.image.composeInto(image, 0, 0);
    drawCompassRose(image, cx, cy, radius, heading);
    image.drawText(medium, Math.round(cx - medium.measureText(headingText) / 2), y, headingText, heading === null ? 150 : 255);
    if (status) {
      image.drawText(small, Math.round(cx - small.measureText(status) / 2), y + medium.lineHeight + 2, status, 125);
    }
    const accuracyDots = magneticAccuracyDots(this.diagnostics);
    if (accuracyDots) {
      image.drawText(small, width - edgePad - small.measureText(accuracyDots), TOP_PAD, accuracyDots, 175);
    }
  }
}

/** Generate ticks from unwrapped angles so north scrolls naturally through 359° → 0°. */
export function compassTapeTicks(heading: number, width: number): { x: number; label: string | null }[] {
  const center = Math.floor(width / 2);
  const pixelsPerDegree = 2.2;
  const angleRange = (center - 4) / pixelsPerDegree;
  const ticks: { x: number; label: string | null }[] = [];
  for (let angle = Math.ceil((heading - angleRange) / 5) * 5; angle <= heading + angleRange; angle += 5) {
    const x = Math.round(center + (angle - heading) * pixelsPerDegree);
    const degrees = normalizeHeading(angle);
    const label = degrees % 45 === 0 ? cardinalDirection(degrees) : degrees % 15 === 0 ? String(degrees) : null;
    ticks.push({ x, label });
  }
  return ticks;
}

function drawCompassTape(image: GrayImage, placement: HudPlacement, heading: number, magnetic: boolean): void {
  const small = glanceFont.small();
  const center = Math.floor(image.width / 2);
  const height = small.lineHeight * 2 + 24;
  const top = placement.vertical === "top" ? 0 : image.height - height;
  const rail = top + small.lineHeight + 7;
  image.drawLine(0, rail, image.width - 1, rail, 95);
  let lastLabelEnd = -1;
  for (const { x, label } of compassTapeTicks(heading, image.width)) {
    image.drawLine(x, rail - (label ? 5 : 2), x, rail + (label ? 3 : 1), label ? 195 : 115);
    if (!label) continue;
    const width = Math.ceil(small.measureText(label));
    const left = x - Math.floor(width / 2);
    if (left < 0 || left + width > image.width || left <= lastLabelEnd + 3) continue;
    image.drawText(small, left, top, label, 165);
    lastLabelEnd = left + width;
  }
  image.drawLine(center - 4, rail + 11, center, rail + 6, 245);
  image.drawLine(center, rail + 6, center + 4, rail + 11, 245);
  const text = `${Math.round(heading) % 360}°${magnetic ? " M" : ""}`;
  image.drawText(small, Math.round(center - small.measureText(text) / 2), rail + 15, text, 245);
}
