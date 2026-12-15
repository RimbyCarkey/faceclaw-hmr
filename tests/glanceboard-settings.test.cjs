const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const layout = require('../.test-build/app/apps/glanceboard/layout.js');

function load(file, dependencies) {
  const context = { exports: {}, console, require: (name) => {
    assert.ok(name in dependencies, name);
    return dependencies[name];
  } };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  return context.exports;
}

function harness() {
  const values = new Map();
  const listeners = new Set();
  const live = new Set();
  const lifecycle = [], writes = [], paints = new Map();
  const glasses = { haveCompass: true, rayNeoIo: false };
  // Installed EvenHub apps with a dashboard card, as the card slot's picker lists them.
  const cards = [];
  // What each painted widget was told about its card, by widget id.
  const painted = new Map();
  class Setting {
    constructor(options) { Object.assign(this, options); }
    get() {
      const value = values.get(this.storageKey) ?? this.defaultValue;
      return this.normalize ? this.normalize(value) : value;
    }
    set(value) { values.set(this.storageKey, value); }
  }
  const config = {
    ConfigSettingBoolean: Setting, ConfigSettingEnum: Setting,
    glassesHaveCompass: () => glasses.haveCompass,
    onAnySettingChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const widgets = {
    glanceWidgetSpans: (choice) => choice === 'calendar' || choice === 'terminal',
    findGlanceWidget: (choice) => ({ create: () => ({
      start() { live.add(choice); lifecycle.push(`start:${choice}`); },
      stop() { live.delete(choice); lifecycle.push(`stop:${choice}`); },
      paint(image, card) {
        painted.set(choice, { width: image.width, height: image.height, ...card });
        paints.set(choice, [image.width, image.height, card.placement?.horizontal, card.placement?.vertical]);
        image.fillRect(0, 0, image.width, image.height, 180);
      },
    }) }),
  };
  const store = {
    getStringSetting: (key, fallback) => values.get(key) ?? fallback,
    setStringSetting: (key, value) => { values.set(key, value); writes.push([key, value]); },
    getBooleanSetting: (key, fallback) => values.get(key) ?? fallback,
  };
  const configuration = load('app/apps/glanceboard/configuration.ts', {
    '../../graphics/screen-size': { isRayNeoIoConfigured: () => glasses.rayNeoIo },
    '../../native/settings-store': store, './layout': layout,
  });
  const settings = load('app/apps/glanceboard/glanceboard-settings.ts', {
    '../../graphics/screen-size': { isRayNeoIoConfigured: () => glasses.rayNeoIo },
    '../../ui/dashboard-settings': config, './layout': layout, './widgets': widgets,
    '../evenhub/widget/cards': { installedEvenCards: () => cards },
    './configuration': configuration, '../../native/settings-store': store,
  });
  const { GrayImage } = require('../.test-build/app/graphics/image.js');
  const { GlanceBoard } = load('app/apps/glanceboard/board.ts', {
    '../../graphics/image': { GrayImage, grayToNibble: require('../.test-build/app/graphics/image.js').grayToNibble },
    '../../ui/dashboard-settings': config,
    '../evenhub/widget/view-size': require('../.test-build/app/apps/evenhub/widget/view-size.js'),
    './divider-list': require('../.test-build/app/apps/glanceboard/divider-list.js'),
    './glanceboard-settings': settings, './layout': layout, './widgets': widgets,
  });
  return { settings, configuration, lifecycle, writes, paints, GlanceBoard, values, listeners, live, glasses, painted, cards, notify: () => [...listeners].forEach((listener) => listener()) };
}

test('layout defaults to 2x2; expanding preserves stored slots and remembers the extra row', () => {
  const { settings: s, values } = harness();
  values.set('glanceboard.quadrants.slot.0', 'compass');
  assert.equal(s.glanceLayoutSetting.get(), '2x2');
  assert.equal(s.glanceLayout(), layout.QUADRANT_LAYOUT);
  s.glanceLayoutSetting.set('2x3');
  assert.equal(s.glanceLayout(), layout.SIX_SLOT_LAYOUT);
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()),
    ['compass', 'calendar', 'music', 'calendar', 'none', 'none']);
  s.glanceSlotSettings()[5].set('nightscout');
  s.glanceLayoutSetting.set('2x2');
  assert.equal(s.glanceSlotSettings().length, 4);
  s.glanceLayoutSetting.set('2x3');
  assert.equal(s.glanceSlotSettings()[5].get(), 'nightscout');
});

test('a spanning widget in the middle row keeps only one adjacent partner', () => {
  const { settings: s } = harness();
  s.glanceLayoutSetting.set('2x3');
  const slots = s.glanceSlotSettings();
  for (const index of [0, 2, 4]) slots[index].set('terminal');
  s.clearConflictingSlots(s.glanceLayout(), 2, 'terminal');
  assert.deepEqual(Array.from(slots, (slot) => slot.get()),
    ['terminal', 'calendar', 'terminal', 'calendar', 'none', 'none']);
  slots[4].set('terminal');
  s.clearConflictingSlots(s.glanceLayout(), 4, 'terminal');
  assert.equal(slots[0].get(), 'none');
  assert.equal(slots[2].get(), 'terminal');
});

test('an active empty board resizes and requests a frame when the layout changes', () => {
  const h = harness();
  for (const slot of h.settings.glanceSlotSettings(layout.SIX_SLOT_LAYOUT)) slot.set('none');
  let renders = 0;
  const board = new h.GlanceBoard(() => renders++);
  board.start();
  assert.equal(board.paint().height, 288);
  h.settings.glanceLayoutSetting.set('2x3');
  h.notify();
  assert.equal(board.paint().width, 576);
  assert.equal(board.paint().height, 432);
  assert.equal(renders, 1);
  h.settings.glanceLayoutSetting.set('2x2');
  h.notify();
  assert.equal(board.paint().height, 288);
  assert.equal(renders, 2);
  board.stop();
  assert.equal(h.listeners.size, 0);
});

test('glasses without a compass: no compass in the picker, and a stored one reads as Empty until a G2 returns', () => {
  const h = harness();
  h.values.set('glanceboard.quadrants.slot.0', 'compass');
  assert.ok(h.settings.glanceSlotSettings()[0].values.includes('compass'));
  assert.equal(h.settings.glanceSlotSettings()[0].get(), 'compass');

  h.glasses.haveCompass = false;
  const [slot] = h.settings.glanceSlotSettings();
  assert.ok(!slot.values.includes('compass'));
  // Empty, not the slot's default: System card may already be elsewhere on the board.
  assert.equal(slot.get(), 'none');
  assert.equal(h.values.get('glanceboard.quadrants.slot.0'), 'compass');

  h.glasses.haveCompass = true;
  assert.equal(h.settings.glanceSlotSettings()[0].get(), 'compass');
});

test('an unknown stored slot value still falls back to the slot default', () => {
  const { settings: s, values } = harness();
  values.set('glanceboard.quadrants.slot.0', 'removed-widget');
  assert.equal(s.glanceSlotSettings()[0].get(), 'system-card');
});

test('a live board drops the compass widget when the paired glasses have no compass', () => {
  const h = harness();
  h.values.set('glanceboard.quadrants.slot.0', 'compass');
  const board = new h.GlanceBoard(() => {});
  board.start();
  assert.ok(h.live.has('compass'));
  h.glasses.haveCompass = false;
  h.notify();
  assert.ok(!h.live.has('compass'));
  board.stop();
});

test('a RayNeo iO has its own quadrants whatever the Layout setting says, over the same slot choices', () => {
  const h = harness();
  const s = h.settings;
  h.values.set('glanceboard.quadrants.slot.0', 'nightscout');
  s.glanceLayoutSetting.set('2x3');
  s.glanceSlotSettings()[5].set('health');
  assert.equal(s.glanceLayoutSelectable(), true);

  h.glasses.rayNeoIo = true;
  assert.equal(s.glanceLayoutSelectable(), false);
  assert.equal(s.glanceLayout(), layout.RAYNEO_IO_QUADRANT_LAYOUT);
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['nightscout', 'calendar', 'music', 'calendar']);
  // A choice made on the iO is the G2 board's too, and the hidden third row is remembered.
  s.glanceSlotSettings()[2].set('terminal');
  assert.equal(h.values.get('glanceboard.quadrants.slot.2'), 'terminal');
  h.glasses.rayNeoIo = false;
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()),
    ['nightscout', 'calendar', 'terminal', 'calendar', 'none', 'health']);
});

test('a RayNeo iO plays the board at depth 0 and hides the setting, keeping the stored depth for a G2', () => {
  const h = harness();
  const s = h.settings;
  s.glanceDepthSetting.set('-32');
  assert.equal(s.glanceDepthAdjustable(), true);
  assert.equal(s.glanceDepth(), -32);

  h.glasses.rayNeoIo = true;
  assert.equal(s.glanceDepthAdjustable(), false);
  assert.equal(s.glanceDepth(), 0);
  assert.equal(h.values.get('glanceboard.depth'), '-32');

  h.glasses.rayNeoIo = false;
  assert.equal(s.glanceDepth(), -32);
});

test('a board hands each widget its region\'s size and its layout\'s padding, and follows the glasses', () => {
  const h = harness();
  let renders = 0;
  const board = new h.GlanceBoard(() => renders++);
  board.start();
  const g2 = board.paint();
  assert.deepEqual([g2.width, g2.height], [576, 288]);
  assert.deepEqual(h.painted.get('system-card'), { width: 288, height: 144, padding: 8 });
  // Calendar fills both right slots: one double-height card.
  assert.deepEqual(h.painted.get('calendar'), { width: 288, height: 288, padding: 8 });

  // Pairing a RayNeo iO: the board is its screen's quarters, less the lines between them.
  h.glasses.rayNeoIo = true;
  const before = renders;
  h.notify();
  assert.equal(renders, before + 1);
  const io = board.paint();
  assert.deepEqual([io.width, io.height], [539, 219]);
  assert.deepEqual(h.painted.get('system-card'), { width: 269, height: 109, padding: 4 });
  assert.deepEqual(h.painted.get('music'), { width: 269, height: 109, padding: 4 });
  assert.deepEqual(h.painted.get('calendar'), { width: 269, height: 219, padding: 4 });
  board.stop();
});

test('the Even card layout keeps the quadrants\' left column and adds a slot for an installed EvenHub app\'s card', () => {
  const h = harness();
  const s = h.settings;
  s.glanceSlotSettings()[2].set('nightscout');
  s.glanceLayoutSetting.set('even-card');
  assert.equal(s.glanceLayout(), layout.EVEN_CARD_LAYOUT);
  assert.equal(s.glanceLayoutSetting.formatValue('even-card'), 'Even card');
  // Top left and bottom left are what 2x2 had there; the card slot starts empty.
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['system-card', 'nightscout', 'none']);
  assert.deepEqual(Array.from(s.glanceSlotSettings()[2].values), ['none']);

  // The card slot offers the cards of installed apps, by the app's name, and nothing else; a widget slot offers no cards.
  h.cards.push({ id: 'evenhub-card:com.example.parcels', name: 'Parcels' }, { id: 'evenhub-card:com.example.text', name: 'Daily Text' });
  const card = s.glanceSlotSettings()[2];
  assert.deepEqual(Array.from(card.values), ['none', 'evenhub-card:com.example.parcels', 'evenhub-card:com.example.text']);
  assert.equal(card.formatValue('evenhub-card:com.example.text'), 'Daily Text');
  assert.equal(card.formatValue('none'), 'Empty');
  assert.ok(Array.from(s.glanceSlotSettings()[0].values).every((value) => !value.startsWith('evenhub-card:')));
  // Which app is installed is not a setting to report.
  assert.equal(card.reportInAnalytics, false);
  assert.equal(s.glanceSlotSettings()[0].reportInAnalytics, undefined);

  card.set('evenhub-card:com.example.text');
  assert.equal(s.glanceSlotSettings()[2].get(), 'evenhub-card:com.example.text');
  // A widget chosen on the left leaves the card alone, and shows in 2x2's left column too.
  s.glanceSlotSettings()[0].set('music');
  assert.deepEqual(Array.from(s.clearConflictingSlots(s.glanceLayout(), 0, 'music')), []);
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['music', 'nightscout', 'evenhub-card:com.example.text']);
  s.glanceLayoutSetting.set('2x2');
  assert.deepEqual(Array.from(s.glanceSlotSettings(), (slot) => slot.get()), ['music', 'calendar', 'nightscout', 'calendar']);

  // Uninstalling the app empties the slot; installing it again brings the card back.
  s.glanceLayoutSetting.set('even-card');
  h.cards.length = 0;
  assert.equal(s.glanceSlotSettings()[2].get(), 'none');
  h.cards.push({ id: 'evenhub-card:com.example.text', name: 'Daily Text' });
  assert.equal(s.glanceSlotSettings()[2].get(), 'evenhub-card:com.example.text');
});

test('on the Even card layout the board paints two 223-wide widgets and the card at its own 352x288', () => {
  const h = harness();
  h.cards.push({ id: 'evenhub-card:com.example.parcels', name: 'Parcels' });
  h.settings.glanceLayoutSetting.set('even-card');
  const slots = h.settings.glanceSlotSettings();
  slots[1].set('nightscout');
  slots[2].set('evenhub-card:com.example.parcels');
  const board = new h.GlanceBoard(() => {});
  board.start();
  const image = board.paint();
  assert.deepEqual([image.width, image.height], [576, 288]);
  assert.deepEqual(h.painted.get('system-card'), { width: 223, height: 144, padding: 8 });
  assert.deepEqual(h.painted.get('nightscout'), { width: 223, height: 144, padding: 8 });
  assert.deepEqual(h.painted.get('evenhub-card:com.example.parcels'), { width: 352, height: 288, padding: 8 });
  assert.ok(h.live.has('evenhub-card:com.example.parcels'));

  // A tall widget in both left slots is one 223x288 card.
  slots[0].set('calendar');
  slots[1].set('calendar');
  h.notify();
  board.paint();
  assert.deepEqual(h.painted.get('calendar'), { width: 223, height: 288, padding: 8 });
  board.stop();
  assert.equal(h.live.size, 0);
});

test('HUD swaps any two widgets in one write and keeps their live instances', () => {
  const h = harness();
  h.settings.glanceLayoutSetting.set('hud');
  const slots = h.settings.glanceSlotSettings();
  for (const slot of slots) assert.deepEqual(Array.from(slot.values), Array.from(slots[0].values));
  let renders = 0;
  const board = new h.GlanceBoard(() => renders++);
  board.start();
  h.lifecycle.length = 0;
  renders = 0;

  slots[1].set('hud-music');
  assert.equal(h.writes.length, 1);
  h.notify();
  assert.equal(renders, 1);
  assert.equal(board.paint().height, 480);
  assert.deepEqual(h.paints.get('hud-compass'), [248, 112, 'center', 'bottom']);
  assert.deepEqual(h.paints.get('hud-music'), [248, 112, 'center', 'top']);
  assert.deepEqual(h.paints.get('hud-art'), [128, 112, 'left', 'bottom']);
  assert.deepEqual(h.lifecycle, []);

  slots[5].set('hud-compass');
  h.notify();
  board.paint();
  assert.deepEqual(h.paints.get('hud-compass'), [128, 112, 'right', 'bottom']);
  assert.deepEqual(h.paints.get('hud-weather'), [248, 112, 'center', 'bottom']);
  assert.deepEqual(h.lifecycle, []);

  board.stop();
  const restarted = new h.GlanceBoard(() => {});
  restarted.start();
  restarted.paint();
  assert.deepEqual(h.paints.get('hud-compass'), [128, 112, 'right', 'bottom']);
  assert.deepEqual(h.paints.get('hud-music'), [248, 112, 'center', 'top']);
  restarted.stop();
  assert.equal(h.listeners.size, 0);
  assert.equal(h.live.size, 0);
});

test('HUD preserves an unavailable compass assignment when other slots change', () => {
  const h = harness();
  h.settings.glanceLayoutSetting.set('hud');
  h.glasses.haveCompass = false;
  let slots = h.settings.glanceSlotSettings();
  assert.equal(slots[1].get(), 'none');
  slots[0].set('hud-event');
  h.glasses.haveCompass = true;
  slots = h.settings.glanceSlotSettings();
  assert.equal(slots[0].get(), 'hud-event');
  assert.equal(slots[1].get(), 'hud-compass');
});

test('HUD compass tape crosses north continuously at both widths', () => {
  const { compassTapeTicks } = load('app/apps/glanceboard/widgets/compass-widget.ts', {
    '../../../native/location-permissions': {},
    '../../../native/compass': {},
    '../../compass/calibration': { normalizeHeading: angle => (angle % 360 + 360) % 360 },
    '../../compass/compass-rose': { cardinalDirection: angle => angle === 0 ? 'N' : 'dir' },
    '../../compass/declination': {},
    '../../compass/heading': {},
    '../glance-font': {},
  });
  for (const width of [128, 248]) {
    const nearNorth = heading => compassTapeTicks(heading, width).find(tick => tick.label === 'N').x;
    assert.deepEqual([nearNorth(359), nearNorth(0), nearNorth(1)], [width / 2 + 2, width / 2, width / 2 - 2]);
    assert.ok(compassTapeTicks(0, width).every(({ x }) => x >= 0 && x < width));
  }
});

test('HUD widgets fit all placements and leave missing data clear', () => {
  const { GrayImage } = require('../.test-build/app/graphics/image.js');
  const { truncateText } = require('../.test-build/app/graphics/textwrap.js');
  const imageOf = size => new GrayImage(size, size, 180);
  const textDraws = new WeakMap();
  const font = (lineHeight, advance) => ({
    lineHeight, measureText: text => text.length * advance, hasGlyph: () => true,
    drawText(image, x, y, text, value) {
      if (!text) return;
      assert.ok(x >= 0 && x + this.measureText(text) <= image.width, text);
      assert.ok(y >= 0 && y + lineHeight <= image.height, text);
      if (!textDraws.has(image)) textDraws.set(image, []);
      textDraws.get(image).push({ text, x, y });
      image.fillRect(x, y, this.measureText(text), lineHeight, value);
    },
  });
  const glanceFont = { small: () => font(21, 9), medium: () => font(29, 13), large: () => font(37, 17) };
  const state = { available: true, title: 'A long song name which needs truncating', artist: 'A long artist name',
    durationMs: 240000, positionMs: 60000, artVersion: 1, playbackState: 'paused' };
  let weatherAvailable = true, artAvailable = true;
  const widgets = load('app/apps/glanceboard/widgets/hud-widgets.ts', {
    '../../../graphics/battery': require('../.test-build/app/graphics/battery.js'),
    '../../../graphics/icons': { renderIcon: (_, size) => imageOf(size) },
    '../../../graphics/textwrap': { truncateText },
    '../../../native/calendar-permissions': { hasCalendarPermission: () => true },
    '../../../native/calendar': { readUpcomingEvents: () => [{ title: 'A long calendar event', startMs: Date.now(), endMs: Date.now() + 60000 }] },
    '../../../native/location-permissions': { hasLocationPermission: () => weatherAvailable },
    '../../../native/media-controller': { mediaControllerBridge: { snapshot: () => state, getAlbumArt: size => artAvailable ? imageOf(size) : null } },
    '../../../native/notification-icons': { readActiveNotificationIcons: count => ({ icons: Array.from({ length: count }, () => imageOf(25)), stale: false }) },
    '../../../native/notification-icon-size': { notificationIconSize: () => 25 },
    '../../../native/weather': { weatherBridge: { snapshot: () => ({ current: { temperatureF: 37 } }) } },
    '../../../ui/clock-format': { formatClockDate: () => 'Wed 18 Nov', formatClockTime: () => '12:42 PM' },
    '../../../ui/shell/shell': {},
    '../../../util/render-freshness': { renderPassAllowsStaleData: () => false },
    '../../calendar/calendar': { formatEventTime: () => '12:55' },
    '../../weather/temperature-format': { formatTemperature: () => '3°C' },
    '../../weather/weather-icons': {
      weatherReading: () => ({ condition: 'partly-cloudy', isDaytime: true }),
      renderWeatherIcon: (_, __, size) => imageOf(size),
    },
    '../glance-font': { glanceFont },
    './music-widget': { formatMediaTime: ms => {
      const seconds = Math.floor(ms / 1000);
      const minutes = Math.floor(seconds / 60);
      const suffix = String(seconds % 60).padStart(2, '0');
      return minutes < 60 ? `${minutes}:${suffix}`
        : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${suffix}`;
    } },
    './system-card': { collectBatteryItems: () => ['phone', 'watch', 'glasses', 'ring']
      .map(device => ({ device, percent: 100, charging: true })) },
  });
  const clock = new widgets.HudClockWidget(), battery = new widgets.HudBatteriesWidget();
  const art = new widgets.HudMediaWidget(true), track = new widgets.HudMediaWidget(false);
  const weather = new widgets.HudWeatherWidget(), event = new widgets.HudEventWidget();
  for (const [index, { rect }] of layout.HUD_LAYOUT.slots.entries()) {
    const placement = { horizontal: ['left', 'center', 'right'][index % 3], vertical: index < 3 ? 'top' : 'bottom' };
    for (const widget of [clock, battery, art, track, weather, event]) {
      const image = new GrayImage(rect.width, rect.height, 0);
      widget.paint(image, { placement });
      assert.ok(image.to8bppBuffer().some(Boolean));
    }
  }

  const placement = { horizontal: 'center', vertical: 'bottom' };
  const wideTrack = new GrayImage(248, 112, 0);
  track.paint(wideTrack, { placement });
  const [elapsed, duration] = textDraws.get(wideTrack).slice(-2);
  assert.deepEqual(elapsed, { text: '1:00', x: 0, y: duration.y });
  assert.deepEqual(duration, { text: '4:00', x: 248 - 4 * 9, y: elapsed.y });
  assert.equal(wideTrack.getPixel(0, elapsed.y + 10), 180);
  assert.equal(wideTrack.getPixel(124, elapsed.y + 10), 95);

  const artSlot = new GrayImage(128, 112, 0);
  const weatherSlot = new GrayImage(128, 112, 0);
  art.paint(artSlot, { placement: { ...placement, horizontal: 'left' } });
  weather.paint(weatherSlot, { placement: { ...placement, horizontal: 'right' } });
  const bounds = (image) => {
    const pixels = image.to8bppBuffer();
    const ys = [];
    for (let y = 0; y < image.height; y++) {
      if (pixels.subarray(y * image.width, (y + 1) * image.width).some(Boolean)) ys.push(y);
    }
    return [ys[0], ys.at(-1)];
  };
  assert.deepEqual(bounds(artSlot), [2, 109]);
  assert.deepEqual(bounds(weatherSlot), bounds(artSlot));

  const longTrack = new GrayImage(128, 112, 0);
  const { positionMs, durationMs } = state;
  state.positionMs = 4_000_000;
  state.durationMs = 8_000_000;
  track.paint(longTrack, { placement });
  const [longElapsed, longTotal] = textDraws.get(longTrack).slice(-2);
  assert.equal(longElapsed.text, '1:06:40');
  assert.equal(longTotal.text, '2:13:20');
  assert.ok(longElapsed.y < longTotal.y);
  assert.equal(longElapsed.x, 0);
  assert.equal(longTotal.x, 128 - 7 * 9);
  state.positionMs = positionMs;
  state.durationMs = durationMs;

  const liveTrack = new GrayImage(128, 112, 0);
  state.durationMs = -1;
  track.paint(liveTrack, { placement });
  assert.ok(!textDraws.get(liveTrack).some(({ text }) => /^\d+:/.test(text)));
  state.durationMs = durationMs;

  weatherAvailable = false;
  state.available = false;
  for (const widget of [art, track, weather]) {
    const image = new GrayImage(128, 112, 0);
    widget.paint(image, { placement });
    assert.ok(!image.to8bppBuffer().some(Boolean));
  }

  state.available = true;
  state.artVersion++;
  artAvailable = false;
  const fallback = new GrayImage(128, 112, 0);
  art.paint(fallback, { placement });
  assert.equal(fallback.to8bppBuffer().reduce((count, value) => count + (value !== 0), 0), 30 * 30);
});

test('all built-in choices move through every HUD slot and keep grid and worker settings independent', () => {
  const h = harness();
  h.settings.glanceLayoutSetting.set('hud');
  h.values.set('glanceboard.enabled', true);
  const slots = h.settings.glanceSlotSettings();
  const board = new h.GlanceBoard(() => {});
  board.start();
  assert.equal(slots[0].values.length, 16);
  for (const choice of slots[0].values) {
    for (const [index, slot] of slots.entries()) {
      slot.set(choice);
      h.settings.clearConflictingSlots(layout.HUD_LAYOUT, index, choice);
      h.notify();
      const selected = slots.map(item => item.get());
      assert.equal(selected[index], choice);
      assert.deepEqual([...h.configuration.glanceChoicesInUse()], [...selected]);
      if (choice !== 'none') assert.equal(selected.filter(value => value === choice).length, 1);
      const image = board.paint();
      const { rect } = layout.HUD_LAYOUT.slots[index];
      assert.equal(image.getPixel(rect.x + rect.width / 2, rect.y + rect.height / 2), choice === 'none' ? 0 : 180);
      assert.equal(image.getPixel(288, 240), 0);
    }
  }
  board.stop();
  assert.equal(h.live.size, 0);
  h.settings.glanceLayoutSetting.set('2x2');
  assert.deepEqual(Array.from(h.settings.glanceSlotSettings(), slot => slot.get()), ['system-card', 'calendar', 'music', 'calendar']);
});

test('installed EvenHub cards swap through the HUD at their native source size and recover after reinstall', () => {
  const h = harness();
  const card = { id: 'evenhub-card:com.example.parcels', name: 'Parcels' };
  h.cards.push(card);
  h.settings.glanceLayoutSetting.set('hud');
  const slots = h.settings.glanceSlotSettings();
  const board = new h.GlanceBoard(() => {});
  board.start();
  for (const [index, slot] of slots.entries()) {
    assert.ok(slot.values.includes(card.id));
    slot.set(card.id);
    h.notify();
    const image = board.paint();
    const { rect } = layout.HUD_LAYOUT.slots[index];
    assert.equal(image.getPixel(rect.x + rect.width / 2, rect.y + rect.height / 2), 180);
    assert.equal(h.painted.get(card.id).width, 352);
    assert.equal(h.painted.get(card.id).height, 288);
  }
  assert.equal(h.lifecycle.filter(event => event === 'start:' + card.id).length, 1);
  h.cards.length = 0;
  h.notify();
  assert.ok(!h.live.has(card.id));
  assert.equal(h.settings.glanceSlotSettings()[5].get(), 'none');
  h.cards.push(card);
  h.notify();
  assert.ok(h.live.has(card.id));
  board.stop();
});
