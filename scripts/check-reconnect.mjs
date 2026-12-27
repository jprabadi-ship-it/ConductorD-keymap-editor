#!/usr/bin/env node
// Checks that the editor follows a device whose behavior ids were renumbered
// while it was away (settings_reset, firmware update), never deletes combos it
// could not convert, and never loses the editor's macros to a Read.
//
// Runs the real src/services/usbService.ts against a fake keyboard on
// navigator.serial (same framing and protobuf as the firmware). The only thing
// a scenario may do to provoke a renumbering is unplug the fake and plug it
// back in: clearing the service's tables by hand here would hide exactly the
// bug this script is for.
//
//   npm run check:reconnect
//
// Exit status 1 on any failure.
import { createServer } from 'vite';
import protobuf from 'protobufjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERBOSE = process.argv.includes('--verbose');

const protoJson = JSON.parse(readFileSync(`${ROOT}/src/data/zmk-studio-proto.json`, 'utf8'));
const protoRoot = protobuf.Root.fromJSON({ nested: protoJson.nested ?? protoJson });
const Request = protoRoot.lookupType('zmk.studio.Request');
const Response = protoRoot.lookupType('zmk.studio.Response');

const SOF = 171, ESC = 172, EOF = 173;
const KEY_COUNT = 42;
const J = 15, Z = 20; // R10, L20 in KEY_ORDER
const KP = 0x070000;

const BEHAVIORS = [
  'Key Press', 'Mod-Tap', 'Layer-Tap', 'Momentary Layer', 'Toggle Layer', 'None', 'Transparent',
  'Mouse Key Press', 'Bluetooth', 'mt_shift', 'lt6_j', 'mt_shift_z', 'm_dyn_0', 'm_dyn_1', 'm_dyn_2',
];

class FakeKeyboard {
  constructor() {
    this.names = [...BEHAVIORS];
    this.macros = {}; // slot name -> { name, steps }
    this.combos = [];
    this.gestures = {}; // endpoint * 4 + direction -> binding
    this.gesturesEnabled = false;
    this.keyRepeat = false;
    this.slot = 0; // output in use: USB 0-4, then BT 0-4
    this.usbSlot = 0;
    this.btProfile = 0;
    this.osProfile = true; // false = built without it, like the dongle
    this.btConnected = new Set([0, 1, 2, 3, 4]);
    this.pointing = Array.from({ length: 10 }, FakeKeyboard.factoryPointing);
    this.fail = new Set(); // RPCs answered with an error
    this.log = [];
    this.factoryKeymap();
    this.reader = null;
  }
  // One output's trackball settings, by the name of the RPC's payload.
  static factoryPointing() {
    return {
      Sensitivity: { cursor: { numerator: 1, denominator: 1 }, scroll: { numerator: 1, denominator: 1 }, cpi: 0 },
      PrecisionScale: { precision: { numerator: 1, denominator: 4 } },
      SpeedScale: { speed: { numerator: 1, denominator: 1 } },
      Accel: { accel: { enabled: true, maxMilli: 1200, threshold: 10, range: 28 } },
      Inertia: { inertia: { enabled: false, decayMilli: 900, startSpeed: 8 } },
      DragScale: { dragScale: { enabled: false, numerator: 1, denominator: 2 } },
    };
  }
  id(name) { const i = this.names.indexOf(name); return i < 0 ? undefined : i + 1; }
  nameOf(id) { return this.names[id - 1]; }
  // Stored by name, like a keymap that survives a firmware update: ids are
  // only how it is reported.
  factoryKeymap() {
    this.keys = Array.from({ length: KEY_COUNT }, (_, i) => ({ beh: 'Key Press', param1: KP + 4 + (i % 26), param2: 0 }));
    this.keys[J] = { beh: 'lt6_j', param1: 6, param2: KP + 0x0D };
    this.keys[Z] = { beh: 'mt_shift_z', param1: 0x0700E1, param2: KP + 0x1D };
    this.keys[1] = { beh: 'Key Press', param1: KP + 47, param2: 0 }; // '[' on US, '@' on JIS
  }
  combo(name, positions, beh, param1 = 0) {
    return { keyPositions: positions, beh, param1, param2: 0, timeoutMs: 50, requirePriorIdleMs: 0, layerMask: 1, slowRelease: false, name };
  }
  wire(b) { return { behaviorId: this.id(b.beh) ?? 0, param1: b.param1, param2: b.param2 }; }
  unwire(b) { return { beh: this.nameOf(b.behaviorId) ?? `?${b.behaviorId}`, param1: b.param1, param2: b.param2 }; }

  // --- the serial port ---
  async open() {
    const queue = [];
    let waiting = null, dead = null;
    this.push = bytes => { if (waiting) { waiting.resolve({ value: bytes, done: false }); waiting = null; } else queue.push(bytes); };
    this.kill = () => {
      dead = Object.assign(new Error('The device has been lost.'), { name: 'NetworkError' });
      if (waiting) { waiting.reject(dead); waiting = null; }
    };
    let buf = [], esc = false, inFrame = false;
    this.readable = { getReader: () => ({
      read: () => dead ? Promise.reject(dead)
        : queue.length ? Promise.resolve({ value: queue.shift(), done: false })
        : new Promise((resolve, reject) => { waiting = { resolve, reject }; }),
      cancel: async () => { if (waiting) { waiting.resolve({ done: true }); waiting = null; } },
      releaseLock() {},
    }) };
    this.writable = { getWriter: () => ({
      write: async bytes => {
        if (dead) throw dead;
        for (const b of bytes) {
          if (esc) { buf.push(b); esc = false; }
          else if (b === ESC) esc = true;
          else if (b === SOF) { buf = []; inFrame = true; }
          else if (b === EOF && inFrame) { inFrame = false; this.answer(Request.decode(new Uint8Array(buf))); }
          else buf.push(b);
        }
      },
      close: async () => {}, releaseLock() {},
    }) };
  }
  async close() {}

  answer(req) {
    const sub = ['core', 'behaviors', 'keymap', 'combo', 'macros', 'pointing'].find(s => req[s]);
    const rpc = Object.keys(req[sub]).find(k => Object.hasOwn(req[sub], k));
    const arg = req[sub][rpc];
    this.log.push(rpc);
    const result = this.fail.has(rpc) ? undefined : this.handle(rpc, arg);
    const rr = { requestId: req.requestId };
    if (result === undefined) rr.meta = { simpleError: this.fail.has(rpc) ? 0 : 2 };
    else rr[sub] = { [rpc]: result };
    const body = Response.encode(Response.fromObject({ requestResponse: rr })).finish();
    const out = [SOF];
    for (const b of body) { if (b === SOF || b === ESC || b === EOF) out.push(ESC); out.push(b); }
    out.push(EOF);
    setTimeout(() => this.push(new Uint8Array(out)), 0);
  }
  handle(rpc, a) {
    const pointing = /^(get|set)(Sensitivity|PrecisionScale|SpeedScale|Accel|Inertia|DragScale)$/.exec(rpc);
    if (pointing?.[1] === 'get') return this.pointing[this.slot][pointing[2]];
    if (pointing) {
      const stored = JSON.parse(JSON.stringify(a));
      // proto3 leaves "false" off the wire; the firmware reads it as false.
      if (/Accel|Inertia|DragScale/.test(pointing[2])) Object.values(stored)[0].enabled ??= false;
      this.pointing[this.slot][pointing[2]] = stored;
      return { ok: true };
    }
    switch (rpc) {
      case 'getLockState': return 1;
      case 'listAllBehaviors': return { behaviors: this.names.map((_, i) => i + 1) };
      case 'getBehaviorDetails': return this.nameOf(a.behaviorId) && { id: a.behaviorId, displayName: this.nameOf(a.behaviorId), metadata: [] };
      case 'getKeymap': return { layers: Array.from({ length: 7 }, (_, id) => ({
        id, name: id ? `Layer ${id}` : 'BASE', color: 0,
        bindings: this.keys.map(k => this.wire(id ? { beh: 'Transparent', param1: 0, param2: 0 } : k)),
      })), availableLayers: 0, maxLayerNameLength: 20 };
      case 'setLayerBinding':
        if (a.layerId !== 0) return 1; // only the base layer is modelled
        if (!this.nameOf(a.binding.behaviorId)) return 2;
        this.keys[a.keyPosition] = this.unwire(a.binding);
        return 0;
      case 'saveChanges': return { ok: true };
      case 'getCombos': return { combos: this.combos.map(({ beh, param1, param2, ...c }) => ({ ...c, binding: this.wire({ beh, param1, param2 }) })), maxCombos: 16 };
      case 'setCombo': case 'addCombo': {
        const { binding, ...c } = a.combo.toJSON ? { ...a.combo } : a.combo;
        const stored = { keyPositions: [...a.combo.keyPositions], timeoutMs: c.timeoutMs, requirePriorIdleMs: a.combo.requirePriorIdleMs, layerMask: a.combo.layerMask, slowRelease: a.combo.slowRelease, name: a.combo.name, ...this.unwire(binding) };
        if (rpc === 'addCombo') { this.combos.push(stored); return { ok: this.combos.length - 1 }; }
        this.combos[a.index] = stored;
        return 0;
      }
      case 'removeCombo': this.combos.splice(a.index, 1); return 0;
      case 'listAllMacros': return { macros: this.names.filter(n => n.startsWith('m_dyn_')).map(n => ({ id: this.id(n), name: this.macros[n]?.name || n, stepCount: this.macros[n]?.steps.length ?? 0 })), maxMacros: 16 };
      case 'getMacroData': {
        const slot = this.nameOf(a.macroId);
        if (!slot?.startsWith('m_dyn_')) return { err: 2 };
        return { macro: { id: a.macroId, name: this.macros[slot]?.name || slot, steps: this.macros[slot]?.steps ?? [], waitMs: 30, tapMs: 30 } };
      }
      case 'setMacro': {
        const slot = this.nameOf(a.macro.id);
        if (!slot?.startsWith('m_dyn_')) return 2;
        this.macros[slot] = { name: a.macro.name, steps: a.macro.steps.map(s => ({ actionType: s.actionType, value: s.value })) };
        return 0;
      }
      case 'getGestureConfig': {
        const slots = Array.from({ length: 40 }, (_, i) => this.gestures[i]);
        return { enabled: this.gesturesEnabled, endpointCount: 10, activeEndpoint: this.slot, hasOverride: slots.map(Boolean), overrides: slots.map(g => (g ? this.wire(g) : { behaviorId: 0, param1: 0, param2: 0 })) };
      }
      case 'getAutoLayer': return { enabled: true, requirePriorIdleMs: 100, excludedPositions: [], motionThreshold: 5, durationMs: 500 };
      case 'setAutoLayer': return { ok: true };
      case 'getUsbSlots': return { slots: Array.from({ length: 5 }, () => ({ name: '' })), activeIndex: this.usbSlot };
      case 'getBleProfiles': return { profiles: Array.from({ length: 5 }, () => ({ name: '', connected: false })), activeIndex: this.btProfile };
      case 'setUsbSlotName': case 'setBleProfileName': return true;
      case 'getOsConfig': return !this.osProfile ? { enabled: false, osMap: [], endpointCount: 0, activeEndpoint: 0, activeOs: 0 } : { enabled: false, osMap: [], endpointCount: 10, activeEndpoint: this.slot, activeOs: 0 };
      case 'setOsConfig': return true;
      case 'setActiveUsbSlot': this.slot = this.usbSlot = a.slotIndex; return true;
      case 'setActiveBleProfile': // like the firmware: says true, and stays on USB without a host
        this.btProfile = a.profileIndex;
        this.slot = this.btConnected.has(a.profileIndex) ? 5 + a.profileIndex : this.usbSlot;
        return true;
      case 'getKeyRepeatEnabled': return this.keyRepeat;
      case 'setKeyRepeatEnabled': this.keyRepeat = a.enabled; return true;
      case 'setGestureEnabled': this.gesturesEnabled = a.enabled; return true;
      case 'setGestureBinding': { // like the firmware: takes any id and says true
        const slot = a.endpointIndex * 4 + a.direction;
        if (a.clear) delete this.gestures[slot];
        else this.gestures[slot] = this.unwire(a.binding);
        return true;
      }
    }
    return undefined;
  }

  // --- what happens to it on the desk ---
  async unplug() { this.kill(); await tick(); }
  // A firmware update adds a behavior ahead of the others: every id moves by
  // one, so an old id names the neighbouring behavior. Stored data survives.
  updateFirmware({ drop } = {}) { this.names = ['Sticky Key', ...this.names.filter(n => n !== drop)]; }
  settingsReset() {
    this.names = ['Sticky Key', ...this.names];
    this.macros = {};
    this.gestures = {};
    this.gesturesEnabled = false;
    this.keyRepeat = false;
    this.slot = this.usbSlot = this.btProfile = 0;
    this.pointing = Array.from({ length: 10 }, FakeKeyboard.factoryPointing);
    this.combos = [this.combo('factory', [17, 18], 'Momentary Layer', 5)];
    this.factoryKeymap();
  }
}

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
const serialListeners = [];
let currentPort = null;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serial: {
  requestPort: async () => currentPort,
  getPorts: async () => [currentPort],
  addEventListener: (_, cb) => serialListeners.push(cb),
} } });
globalThis.alert = () => {};

const A_TAP = [{ actionType: 1, value: KP + 4 }, { actionType: 2, value: KP + 4 }];
const B_TAP = [{ actionType: 1, value: KP + 5 }, { actionType: 2, value: KP + 5 }];

const failures = [];
let scenario = '';
let checks = 0;
function check(what, ok, detail = '') {
  checks++;
  if (VERBOSE) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${scenario}: ${what}`);
  if (!ok) failures.push(`${scenario}: ${what}${detail ? ` -- ${detail}` : ''}`);
}

// Every line the editor would show in its console (and its Copy button).
const logLines = [];
globalThis.__captureLog = message => logLines.push(message);
const captureLog = {
  name: 'capture-log',
  enforce: 'pre',
  transform(code, id) {
    if (!id.includes('/DebugConsole.tsx')) return;
    const hook = 'globalLog(level, source, message);';
    if (!code.includes(hook)) throw new Error('DebugConsole.tsx changed: debugLog cannot be captured');
    return code.replace(hook, `${hook} globalThis.__captureLog(message);`);
  },
};

const server = await createServer({ root: ROOT, configFile: false, plugins: [captureLog], logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', optimizeDeps: { noDiscovery: true } });

async function run(name, body) {
  scenario = name;
  serialListeners.length = 0;
  server.moduleGraph.invalidateAll(); // a fresh editor per scenario
  const usb = await server.ssrLoadModule('/src/services/usbService.ts');
  const audit = await server.ssrLoadModule('/src/services/configAudit.ts');
  const kb = new FakeKeyboard();
  kb.macros = { m_dyn_0: { name: 'hello', steps: A_TAP }, m_dyn_1: { name: 'other', steps: B_TAP } };
  kb.combos = [
    kb.combo('scroll', [17, 18], 'Momentary Layer', 5),
    kb.combo('say hello', [0, 1], 'm_dyn_0'),
    kb.combo('click', [18, 19], 'Mouse Key Press', 4),
  ];
  currentPort = kb;
  const ctx = {
    usb, audit, kb,
    connect: async () => { if (!(await usb.connectUsb())) throw new Error('fake port did not open'); },
    // What the editor holds after connecting and pressing Read.
    read: async () => {
      const r = await usb.readKeymap();
      const macros = await usb.readMacrosFromDevice();
      const combos = await usb.getCombosFromDevice();
      return {
        layers: r.layers.map(l => ({ index: l.id, name: l.name, ledColor: '#000000', isProtected: false, keys: Object.entries(l.bindings).map(([id, binding]) => ({ id, binding })) })),
        macros, combos,
      };
    },
    key: (project, pos) => project.layers[0].keys[pos],
    replug: async change => { await kb.unplug(); change?.(); await ctx.connect(); },
  };
  try { await body(ctx); } catch (e) { check('ran to the end', false, e.stack?.split('\n').slice(0, 3).join(' ')); }
  try { await usb.disconnectUsb(); } catch { /* already gone */ }
}
const comboList = kb => kb.combos.map(c => `${c.name}=${c.beh}(${c.param1})`).join(', ');
const comboOf = (kb, name) => kb.combos.filter(c => c.name === name);

try {
  await run('combo-only macro, firmware update', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    await replug(() => kb.updateFirmware());
    p.combos[1].timeoutMs = 80;
    const r = await usb.writeCombosToDevice(p.combos);
    check('write reports success', r.ok);
    check('the combo still runs its macro', comboOf(kb, 'say hello')[0]?.beh === 'm_dyn_0', comboList(kb));
    check('the edit landed', comboOf(kb, 'say hello')[0]?.timeoutMs === 80);
    check('no combo was lost or duplicated', kb.combos.length === 3, comboList(kb));
  });

  await run('combo-only macro, settings reset', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    await replug(() => kb.settingsReset());
    const ensured = await usb.ensureMacrosOnDevice(p.macros, ['hello']);
    check('the wiped macro is written again', ensured.failed.length === 0 && Object.values(kb.macros).some(m => m.name === 'hello' && m.steps.length === 2), JSON.stringify({ ensured, macros: kb.macros }));
    const r = await usb.writeCombosToDevice(p.combos);
    const slot = Object.entries(kb.macros).find(([, m]) => m.name === 'hello')?.[0];
    check('the combo runs the slot the macro is in', r.ok && comboOf(kb, 'say hello')[0]?.beh === slot, comboList(kb));
  });

  await run('free macro slots after a firmware update', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    await read();
    await replug(() => kb.updateFirmware());
    const slot = await usb.claimFreeMacroSlot();
    check('the claimed slot is really free', kb.nameOf(slot) === 'm_dyn_2', `claimed ${slot} = ${kb.nameOf(slot)}`);
  });

  await run('delete and write one macro after a firmware update', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    const macro = name => p.macros.find(m => m.name === name);
    await replug(() => kb.updateFirmware());
    check('finds a macro in its own slot', kb.nameOf(await usb.findMacroSlot(macro('other'), p.macros)) === 'm_dyn_1');
    const renamed = { ...macro('other'), name: 'renamed' };
    check('finds a macro renamed in the editor', kb.nameOf(await usb.findMacroSlot(renamed, [macro('hello'), renamed])) === 'm_dyn_1');
    const moved = { ...macro('other'), name: 'lost', deviceSlot: 'm_dyn_0' };
    check('does not take a slot that holds another macro', await usb.findMacroSlot(moved, [...p.macros, moved]) === null);
    kb.fail.add('setMacro');
    check('a refused delete is reported', !(await usb.deleteMacroFromDevice(macro('other'), p.macros)));
    kb.fail.clear();
    check('delete reports success', await usb.deleteMacroFromDevice(macro('other'), p.macros));
    check('only that macro is gone', kb.macros.m_dyn_1.steps.length === 0 && kb.macros.m_dyn_0.steps.length === 2, JSON.stringify(kb.macros));
    await replug(() => { kb.updateFirmware(); kb.fail.add('listAllMacros'); });
    check('nothing is deleted when the slots cannot be read', !(await usb.deleteMacroFromDevice(macro('hello'), p.macros)) && kb.macros.m_dyn_0.steps.length === 2);
  });

  await run('macro table read fails after reconnect', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    await replug(() => { kb.updateFirmware(); kb.fail.add('getMacroData'); });
    const before = JSON.stringify(kb.macros);
    const ensured = await usb.ensureMacrosOnDevice(p.macros, ['hello']);
    check('says the macro is not usable', ensured.failed.includes('hello'), JSON.stringify(ensured));
    const r = await usb.writeCombosToDevice(p.combos);
    check('combo write is not a success', !r.ok);
    check('macros and combos are untouched', JSON.stringify(kb.macros) === before && comboOf(kb, 'say hello')[0]?.beh === 'm_dyn_0' && kb.combos.length === 3, comboList(kb));
    kb.fail.clear();
    check('works once the device answers again', (await usb.writeCombosToDevice(p.combos)).ok && kb.combos.length === 3, comboList(kb));
  });

  for (const [what, change] of [['firmware update', kb => kb.updateFirmware()], ['settings reset', kb => kb.settingsReset()]]) {
    await run(`custom hold-taps, ${what}`, async ({ usb, kb, connect, read, replug, key }) => {
      await connect();
      const p = await read();
      await replug(() => change(kb));
      const r = await usb.writeKeymapToDevice(p.layers, new Set(['0:R10', '0:L20', '0:L00']));
      check('write reports success', r.ok, JSON.stringify(r));
      check('J is still lt6_j', kb.keys[J].beh === 'lt6_j' && kb.keys[J].param1 === 6, JSON.stringify(kb.keys[J]));
      check('Z is still mt_shift_z', kb.keys[Z].beh === 'mt_shift_z', JSON.stringify(kb.keys[Z]));
      check('a plain key is still a key press', kb.keys[0].beh === 'Key Press' && kb.keys[0].param1 === KP + 4, JSON.stringify(kb.keys[0]));
      const again = await read();
      check('a Read shows the same keys', key(again, J).binding.type === 'layer-tap' && key(again, J).binding.tapLabel === 'J' && key(again, 0).binding.label === 'A', JSON.stringify(key(again, J).binding));
    });
  }

  await run('keys saved before behavior names were kept', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    for (const k of p.layers[0].keys) delete k.binding.behaviorName;
    await replug(() => { kb.names.unshift('Sticky Key', 'Key Repeat', 'Caps Word'); });
    const r = await usb.writeKeymapToDevice(p.layers, new Set(['0:R10', '0:L20']));
    check('J keeps the hold-tap the device has', r.ok && kb.keys[J].beh === 'lt6_j', JSON.stringify(kb.keys[J]));
    check('Z keeps the hold-tap the device has', kb.keys[Z].beh === 'mt_shift_z', JSON.stringify(kb.keys[Z]));
  });

  await run('hold-tap missing from the new firmware', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    await replug(() => { kb.updateFirmware({ drop: 'lt6_j' }); kb.keys[J] = { beh: 'Key Press', param1: KP + 0x0D, param2: 0 }; });
    const r = await usb.writeKeymapToDevice(p.layers, new Set(['0:R10']));
    check('refused instead of downgraded', !r.ok && r.failedKeys.includes('0:R10') && kb.keys[J].beh === 'Key Press', JSON.stringify({ r, j: kb.keys[J] }));
  });

  await run('compare with the device', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    await replug(() => kb.updateFirmware());
    check('renumbering alone is no difference', (await usb.findUnsyncedKeys(p.layers, new Set()))?.keys.length === 0);
    kb.keys[J] = { beh: 'Layer-Tap', param1: 6, param2: KP + 0x0D };
    const diff = await usb.findUnsyncedKeys(p.layers, new Set());
    check('J downgraded on the device is reported', diff?.keys.map(k => k.rawKey).join() === '0:R10', JSON.stringify(diff?.keys));
  });

  for (const first of [true, false]) {
    await run(`behavior list keeps failing, ${first ? 'first connection' : 'after reconnect'}`, async ({ usb, kb, connect, read, replug }) => {
      await connect();
      const p = await read();
      if (first) {
        // A fresh editor with the keymap it had saved.
        await usb.disconnectUsb();
        server.moduleGraph.invalidateAll();
        usb = await server.ssrLoadModule('/src/services/usbService.ts');
        kb.updateFirmware();
        kb.fail.add('listAllBehaviors');
        await usb.connectUsb();
      } else {
        await replug(() => { kb.updateFirmware(); kb.fail.add('listAllBehaviors'); });
      }
      const combosBefore = JSON.stringify(kb.combos), keysBefore = JSON.stringify(kb.keys);
      const k = await usb.writeKeymapToDevice(p.layers, new Set(['0:R10']));
      const c = await usb.writeCombosToDevice(p.combos);
      check('neither write is a success', !k.ok && !c.ok, JSON.stringify({ k: k.ok, c: c.ok }));
      check('combos on the device are untouched', JSON.stringify(kb.combos) === combosBefore, comboList(kb));
      check('keys on the device are untouched', JSON.stringify(kb.keys) === keysBefore, JSON.stringify(kb.keys[J]));
      check('a Read fails instead of showing wrong keys', (await usb.readKeymap()) === null);
      kb.fail.clear();
      check('works once the device answers again', (await usb.writeCombosToDevice(p.combos)).ok && JSON.stringify(kb.combos) === combosBefore, comboList(kb));
      await usb.disconnectUsb();
    });
  }

  await run('unplugged while the names are being read', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    await replug();
    const cut = usb.writeKeymapToDevice(p.layers, new Set(['0:R10']));
    for (let i = 0; i < 100 && kb.log.at(-1) !== 'getBehaviorDetails'; i++) await tick(0);
    await replug(() => kb.updateFirmware());
    check('the interrupted write is not a success', !(await cut).ok);
    const r = await usb.writeKeymapToDevice(p.layers, new Set(['0:R10']));
    check('the next write uses the new ids', r.ok && kb.keys[J].beh === 'lt6_j', JSON.stringify(kb.keys[J]));
  });

  await run('one combo cannot be converted', async ({ usb, kb, connect, read }) => {
    await connect();
    const p = await read();
    p.combos[1].binding = { type: 'basic', keyCode: '&gone', label: '&gone' };
    p.combos[2].timeoutMs = 90;
    p.combos.push({ ...p.combos[2], id: 'new', name: 'new one', keyPositions: ['L03', 'L04'] });
    const r = await usb.writeCombosToDevice(p.combos);
    check('not a success', !r.ok);
    check('names the combo', r.skipped?.join() === 'say hello', JSON.stringify(r.skipped));
    check('its combo on the device is kept', comboOf(kb, 'say hello')[0]?.beh === 'm_dyn_0', comboList(kb));
    check('the others are written once each', comboOf(kb, 'scroll').length === 1 && comboOf(kb, 'click').length === 1 && comboOf(kb, 'click')[0].timeoutMs === 90 && comboOf(kb, 'new one').length === 1 && kb.combos.length === 4, comboList(kb));
    check('read-back matches what was intended', (await usb.verifyDeviceState({}, r.expected)).ok);
  });

  await run('unconvertible combo while others moved', async ({ usb, kb, connect, read }) => {
    await connect();
    const p = await read();
    // "scroll" deleted in the editor, so every index is off by one.
    p.combos.shift();
    p.combos[0].binding = { type: 'basic', keyCode: '&gone', label: '&gone' };
    await usb.writeCombosToDevice(p.combos);
    check('nothing on the device is lost', ['scroll', 'say hello', 'click'].every(n => comboOf(kb, n).length === 1) && kb.combos.length === 3, comboList(kb));
  });

  await run('deleting a combo still works', async ({ usb, kb, connect, read }) => {
    await connect();
    const p = await read();
    p.combos.splice(1, 1);
    const r = await usb.writeCombosToDevice(p.combos);
    check('removed on the device', r.ok && kb.combos.map(c => c.name).join() === 'scroll,click', comboList(kb));
  });

  await run('Read from a device without macros', async ({ usb, kb, connect, read, replug }) => {
    await connect();
    const p = await read();
    await replug(() => kb.settingsReset());
    const merged = usb.mergeDeviceMacros(p.macros, await usb.readMacrosFromDevice());
    check('the macros of the editor keep their steps', merged.map(m => `${m.name}:${m.bindings.length}`).join() === 'hello:1,other:1', JSON.stringify(merged));
    const ensured = await usb.ensureMacrosOnDevice(merged, ['hello']);
    check('and can be written back', ensured.failed.length === 0 && Object.values(kb.macros).some(m => m.name === 'hello' && m.steps.length === 2), JSON.stringify(kb.macros));
  });

  for (const rpc of ['listAllMacros', 'getMacroData']) {
    await run(`Read while ${rpc} keeps failing`, async ({ usb, kb, connect, read, replug }) => {
      await connect();
      const p = await read();
      await replug(() => { kb.updateFirmware(); kb.fail.add(rpc); });
      const merged = usb.mergeDeviceMacros(p.macros, await usb.readMacrosFromDevice());
      check('the macros of the editor keep their steps', merged.map(m => `${m.name}:${m.bindings.length}`).join() === 'hello:1,other:1', JSON.stringify(merged));
    });
  }

  await run('Read with macros on both sides', async ({ usb, connect, read }) => {
    await connect();
    const p = await read();
    const editor = [{ ...p.macros[0], bindings: [] }, { name: 'mine', waitMs: 30, tapMs: 30, bindings: p.macros[1].bindings }];
    const merged = usb.mergeDeviceMacros(editor, await usb.readMacrosFromDevice());
    check('the device wins by name, the rest is kept', merged.map(m => `${m.name}:${m.bindings.length}`).join() === 'hello:1,other:1,mine:1', JSON.stringify(merged));
  });

  // USB 0 up = Cmd+A, BT 0 left = nothing at all, BT 1 down = J's hold-tap.
  const GESTURES = {
    0: { beh: 'Key Press', param1: 0x08070004, param2: 0 },
    22: { beh: 'None', param1: 0, param2: 0 },
    25: { beh: 'lt6_j', param1: 6, param2: KP + 0x0D },
  };
  const sameGestures = (kb, want) => JSON.stringify(Object.entries(kb.gestures)) === JSON.stringify(Object.entries(want));
  // Through JSON, like the file it is kept in.
  const backup = async usb => JSON.parse(JSON.stringify(await usb.collectDeviceSettingsSnapshot({ includeAllSlotProfiles: false })));

  for (const [what, change] of [['same device', () => {}], ['firmware update', kb => kb.updateFirmware()], ['settings reset', kb => kb.settingsReset()]]) {
    await run(`gesture backup, ${what}`, async ({ usb, kb, connect, replug }) => {
      kb.gestures = { ...GESTURES };
      kb.gesturesEnabled = true;
      await connect();
      const file = await backup(usb);
      check('the backup is complete', usb.hasAllGestureNames?.(file), JSON.stringify(file.gestureConfig?.overrides[0]));
      await replug(() => change(kb));
      kb.gestures[3] = { beh: 'Key Press', param1: KP + 9, param2: 0 }; // set since; not in the backup
      const r = await usb.applyDeviceSettingsSnapshot(file);
      check('every gesture is what it was', sameGestures(kb, GESTURES) && kb.gesturesEnabled, JSON.stringify(kb.gestures));
      check('restore reports success', r.ok && r.skippedGestures.length === 0, JSON.stringify(r));
    });
  }

  for (const saved of [true, false]) {
    await run(`key repeat backup, ${saved ? 'on' : 'off'}`, async ({ usb, kb, connect, replug }) => {
      const writes = () => kb.log.filter(rpc => rpc === 'setKeyRepeatEnabled').length;
      const restore = async file => { kb.log = []; return (await usb.applyDeviceSettingsSnapshot(file)).ok; };
      kb.keyRepeat = saved;
      await connect();
      const file = await backup(usb);
      check('the backup has it', file.keyRepeat === saved, JSON.stringify(file.keyRepeat));
      check('nothing is written when it is the same', await restore(file) && writes() === 0, `${writes()} writes`);
      await replug(() => kb.settingsReset());
      kb.keyRepeat = !saved;
      check('it is restored', await restore(file) && kb.keyRepeat === saved && writes() === 1, `${kb.keyRepeat}, ${writes()} writes`);

      kb.keyRepeat = !saved;
      const { keyRepeat: _, ...old } = file;
      check('a file without it leaves the device alone', await restore(old) && kb.keyRepeat === !saved && writes() === 0, `${kb.keyRepeat}`);
      kb.fail.add('getKeyRepeatEnabled');
      check('it is written when the present value cannot be read', await restore(file) && kb.keyRepeat === saved, `${kb.keyRepeat}`);
      kb.fail.delete('getKeyRepeatEnabled');
      kb.keyRepeat = !saved;
      const handle = kb.handle;
      kb.handle = function (rpc, a) { return rpc === 'setKeyRepeatEnabled' ? false : handle.call(this, rpc, a); };
      check('an answer of "no" is not a success', await restore(file) === false);
      kb.handle = handle;
      const answer = kb.answer;
      kb.answer = function (req) {
        if (!req.core || !Object.hasOwn(req.core, 'getKeyRepeatEnabled')) return answer.call(this, req);
        const body = Response.encode(Response.fromObject({ requestResponse: { requestId: req.requestId } })).finish();
        this.push(new Uint8Array([SOF, ...[...body].flatMap(b => (b >= SOF && b <= EOF ? [ESC, b] : [b])), EOF]));
      };
      check('an empty answer is left out, not saved as off', !('keyRepeat' in await backup(usb)));
      kb.answer = answer;
      kb.fail.add('setKeyRepeatEnabled');
      check('a refused write is not a success', await restore(file) === false);
      kb.fail.add('getKeyRepeatEnabled');
      check('unreadable is left out, not saved as off', !('keyRepeat' in await backup(usb)));
    });
  }

  const tuned = n => ({
    Sensitivity: { cursor: { numerator: 1, denominator: 1 }, scroll: { numerator: 2 + n, denominator: 3 }, cpi: 800 + n },
    PrecisionScale: { precision: { numerator: 1, denominator: 5 + n } },
    SpeedScale: { speed: { numerator: 3 + n, denominator: 2 } },
    Accel: { accel: { enabled: false, maxMilli: 1500 + n, threshold: 12, range: 30 } },
    Inertia: { inertia: { enabled: true, decayMilli: 800 + n, startSpeed: 6 } },
    DragScale: { dragScale: { enabled: true, numerator: 1, denominator: 3 + n } },
  });
  const factory = JSON.stringify(FakeKeyboard.factoryPointing());
  const sorted = o => (o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map(k => [k, sorted(o[k])])) : o);
  const samePointing = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
  const noGaps = g => !g.incomplete && g.emptySlots.length === 0;
  const cpis = kb => kb.pointing.map(p => p.Sensitivity.cpi).join();
  const switches = kb => kb.log.filter(rpc => rpc.startsWith('setActive')).length;
  for (const slot of [2, 7]) {
    await run(`trackball backup, active slot only (${slot})`, async ({ usb, kb, connect, replug }) => {
      kb.pointing = kb.pointing.map((_, n) => tuned(n));
      kb.slot = slot;
      await connect();
      kb.log = [];
      const file = await backup(usb);
      check('the output is not switched to make it', switches(kb) === 0);
      check('the backup is complete', noGaps(usb.trackballGaps(file, false)), JSON.stringify(file.trackball));
      await replug(() => kb.settingsReset()); // back on slot 0
      kb.log = [];
      const { ok } = await usb.applyDeviceSettingsSnapshot(file);
      check('it goes back to the same slot', ok && samePointing(kb.pointing[slot], tuned(slot)), JSON.stringify(kb.pointing[slot]));
      check('no other slot is touched', kb.pointing.every((p, n) => n === slot || JSON.stringify(p) === factory));
      check('the output in use is the same as before', switches(kb) === 3 && kb.slot === 0 && kb.usbSlot === 0 && kb.btProfile === 0, `${switches(kb)} switches, on ${kb.slot}`);
      kb.fail.add('getDragScale');
      check('says so when one could not be read', usb.trackballGaps(await backup(usb), false).incomplete);
      for (const rpc of ['Sensitivity', 'PrecisionScale', 'SpeedScale', 'Accel', 'Inertia']) kb.fail.add(`get${rpc}`);
      const none = await backup(usb);
      kb.log = [];
      check('nothing read, nothing switched', !none.trackballProfiles && (await usb.applyDeviceSettingsSnapshot(none)).ok && switches(kb) === 0);
      kb.fail = new Set(['getOsConfig', 'getGestureConfig']);
      kb.slot = slot;
      const unknown = await backup(usb);
      check('kept without a slot when the slot is unknown', !unknown.trackballProfiles && unknown.trackball?.sensitivity?.cpi === 800 + slot, JSON.stringify(unknown.trackball));
    });
  }
  await run('trackball backup, all slots', async ({ usb, kb, connect, replug }) => {
    kb.pointing = kb.pointing.map((_, n) => tuned(n));
    kb.slot = 7;
    kb.btProfile = 2;
    kb.usbSlot = 3;
    await connect();
    const full = async () => JSON.parse(JSON.stringify(await usb.collectDeviceSettingsSnapshot({ includeAllSlotProfiles: true })));
    const file = await full();
    check('the backup is complete and the output is back', noGaps(usb.trackballGaps(file, true)) && kb.slot === 7 && kb.usbSlot === 3, `on ${kb.slot}`);
    await replug(() => kb.settingsReset());
    const { ok } = await usb.applyDeviceSettingsSnapshot(file);
    check('every slot is restored', ok && kb.pointing.every((p, n) => samePointing(p, tuned(n))));
    for (const rpc of ['getUsbSlots', 'getBleProfiles', 'getDragScale', 'getAutoLayer']) {
      kb.fail = new Set([rpc]);
      check(`says so when ${rpc} fails`, usb.trackballGaps(await full(), true).incomplete);
    }
  });

  await run('trackball backup, firmware without the OS profile', async ({ usb, kb, connect }) => {
    kb.osProfile = false;
    kb.pointing = kb.pointing.map((_, n) => tuned(n));
    kb.slot = kb.usbSlot = 2;
    await connect();
    const one = await backup(usb);
    check('the active slot is filed under its number', one.trackballProfiles?.profiles[2].sensitivity?.cpi === 802);
    const file = JSON.parse(JSON.stringify(await usb.collectDeviceSettingsSnapshot({ includeAllSlotProfiles: true })));
    check('all slots are saved and the output is back', noGaps(usb.trackballGaps(file, true)) && kb.slot === 2, `on ${kb.slot}`);
    kb.pointing = Array.from({ length: 10 }, FakeKeyboard.factoryPointing);
    const r = await usb.applyDeviceSettingsSnapshot(file);
    check('all slots are restored and the output is back', r.ok && kb.pointing.every((p, n) => samePointing(p, tuned(n))) && kb.slot === 2, `${cpis(kb)} on ${kb.slot}`);
  });

  await run('trackball backup, no output connected', async ({ usb, kb, connect }) => {
    await connect();
    kb.usbSlot = 3; // Studio over Bluetooth, no cable: slot 0 is reported
    await usb.collectDeviceSettingsSnapshot({ includeAllSlotProfiles: true });
    check('the selected USB slot is kept', kb.usbSlot === 3, `${kb.usbSlot}`);
  });

  await run('trackball backup, Bluetooth hosts away', async ({ usb, kb, connect }) => {
    kb.pointing = kb.pointing.map((_, n) => tuned(n));
    await connect();
    const full = async () => JSON.parse(JSON.stringify(await usb.collectDeviceSettingsSnapshot({ includeAllSlotProfiles: true })));
    const file = await full();
    kb.btConnected = new Set([1]);
    kb.btProfile = 1;
    const partial = await full();
    check('both selections are back', kb.slot === 0 && kb.usbSlot === 0 && kb.btProfile === 1, `${kb.usbSlot} ${kb.btProfile}`);
    check('names the outputs it could not read', usb.trackballGaps(partial, true).emptySlots.join() === '5,7,8,9', JSON.stringify(usb.trackballGaps(partial, true)));
    check('and saves nothing under them', partial.trackballProfiles.profiles.map(p => p.sensitivity?.cpi ?? '').join() === '800,801,802,803,804,,806,,,');
    kb.pointing = Array.from({ length: 10 }, FakeKeyboard.factoryPointing);
    const r = await usb.applyDeviceSettingsSnapshot(file);
    check('only outputs that were reached are written', cpis(kb) === '800,801,802,803,804,0,806,0,0,0', cpis(kb));
    check('says which ones were not restored', !r.ok && r.skippedSlots.join() === '5,7,8,9', JSON.stringify(r));
    check('the output is back', kb.slot === 0, `on ${kb.slot}`);

    kb.btConnected = new Set([2]);
    kb.slot = 7;
    const one = await backup(usb);
    kb.btConnected = new Set();
    kb.slot = 0;
    kb.pointing = Array.from({ length: 10 }, FakeKeyboard.factoryPointing);
    const r1 = await usb.applyDeviceSettingsSnapshot(one);
    check('a single slot is not written to USB instead', cpis(kb) === '0,0,0,0,0,0,0,0,0,0' && !r1.ok && r1.skippedSlots.join() === '7', `${cpis(kb)} ${JSON.stringify(r1)}`);
  });

  // The Trackball tab: what it reads and writes goes to the output in use.
  for (const osProfile of [true, false]) {
    await run(`trackball tab, choosing an output${osProfile ? '' : ', no OS profile'}`, async ({ usb, kb, connect }) => {
      kb.osProfile = osProfile;
      kb.btConnected = new Set([1]);
      kb.slot = kb.usbSlot = 2;
      kb.btProfile = 3;
      await connect();
      const on = () => `${kb.slot} ${kb.usbSlot} ${kb.btProfile}`;
      check('knows the output in use', await usb.getActiveOutput() === 2 && usb.activeOutputOf(await usb.getOsConfig(), await usb.getGestureConfig()) === 2);
      check('a Bluetooth host that is away is refused', await usb.selectOutput(9) === false);
      check('and everything is back', on() === '2 2 3', on());
      check('a connected one is selected', await usb.selectOutput(6) && kb.slot === 6, on());
      check('from Bluetooth too, a refusal goes back', await usb.selectOutput(7) === false && on() === '6 2 1', on());
      check('and USB can be selected again', await usb.selectOutput(4) && kb.slot === 4, on());
      kb.log = [];
      check('nothing is switched for the output in use', await usb.selectOutput(4) && switches(kb) === 0);
      kb.fail = new Set(['getOsConfig', 'getGestureConfig']);
      check('nor when the output in use is unknown', await usb.selectOutput(1) === false && switches(kb) === 0 && kb.slot === 4, on());
    });
  }

  await run('gesture backup made before names were kept', async ({ usb, kb, connect, replug }) => {
    kb.gestures = { ...GESTURES };
    kb.gesturesEnabled = true;
    await connect();
    const file = await backup(usb);
    for (const o of file.gestureConfig.overrides) delete o.behaviorName;
    await replug(() => kb.settingsReset());
    kb.gestures = { 0: { beh: 'Key Press', param1: KP + 9, param2: 0 }, 3: { beh: 'Key Press', param1: KP + 9, param2: 0 } };
    const r = await usb.applyDeviceSettingsSnapshot(file);
    check('no gesture is written from a bare number', sameGestures(kb, { 0: { beh: 'Key Press', param1: KP + 9, param2: 0 } }), JSON.stringify(kb.gestures));
    check('says which ones were not restored', r.ok === false && r.skippedGestures?.join() === '0,22,25', JSON.stringify(r));
  });

  await run('gesture whose behavior the new firmware lacks', async ({ usb, kb, connect, replug }) => {
    kb.gestures = { ...GESTURES };
    await connect();
    const file = await backup(usb);
    await replug(() => { kb.updateFirmware({ drop: 'lt6_j' }); kb.gestures = {}; });
    const r = await usb.applyDeviceSettingsSnapshot(file);
    check('the others are restored', sameGestures(kb, { 0: GESTURES[0], 22: GESTURES[22] }), JSON.stringify(kb.gestures));
    check('says which one was not', r.ok === false && r.skippedGestures?.join() === '25', JSON.stringify(r));
  });

  await run('gestures while the behavior list keeps failing', async ({ usb, kb, connect, replug }) => {
    kb.gestures = { ...GESTURES };
    await connect();
    const file = await backup(usb);
    await replug(() => { kb.updateFirmware(); kb.fail.add('listAllBehaviors'); });
    const r = await usb.applyDeviceSettingsSnapshot(file);
    check('the gestures on the device are untouched', sameGestures(kb, GESTURES), JSON.stringify(kb.gestures));
    check('restore is not a success', r.ok === false && r.skippedGestures?.length === 3, JSON.stringify(r));
    const partial = await backup(usb);
    check('a backup without the names says so', usb.hasAllGestureNames?.(partial) === false);
  });

  // A macro may type a password, and the console is copied into bug reports.
  await run('macro contents stay out of the console', async ({ usb, kb, connect, read, replug }) => {
    const secret = [0x64, 0x65].flatMap(k => [{ actionType: 1, value: KP + k }, { actionType: 2, value: KP + k }]);
    kb.macros.m_dyn_0 = { name: 'hello', steps: secret };
    logLines.length = 0;
    await connect();
    const p = await read();
    await replug(() => kb.settingsReset());
    await usb.ensureMacrosOnDevice(p.macros, ['hello']);
    check('the macro was read and written', Object.values(kb.macros).some(m => m.name === 'hello' && m.steps.length === 4), JSON.stringify(kb.macros));
    check('the console names the macro', logLines.some(l => l.includes('getMacroData') && l.includes('"hello", 4 steps')));
    check('the console shows none of its keys', !logLines.some(l => /7006[45]|4588(52|53)|keyPress|keyRelease/i.test(l)), logLines.find(l => /7006[45]|4588(52|53)|keyPress|keyRelease/i.test(l)));
  });

  await run('US/JIS switch and audit across a reconnect', async ({ usb, audit, kb, connect, read }) => {
    await connect();
    const p = await read();
    const project = { layers: p.layers, combos: p.combos, macros: p.macros };
    const relabelled = () => { usb.setKeyboardLayout('jis'); const l = usb.relabelBindings(p.layers)[0].keys[1].binding.label; usb.setKeyboardLayout('us'); return l; };
    await kb.unplug();
    check('labels switch while unplugged', relabelled() === '@', relabelled());
    kb.updateFirmware();
    await connect();
    check('labels switch right after reconnecting', relabelled() === '@', relabelled());
    const findings = await audit.runConfigAudit(project);
    check('audit has no false findings', findings.filter(f => !f.message.includes('mt_shift」')).length === 0, JSON.stringify(findings));
    check('audit still looks at the keys', findings.some(f => f.message.includes('mt_shift」')), JSON.stringify(findings));
    check('labels switch once the new ids are known', relabelled() === '@', relabelled());
  });
} finally {
  await server.close();
}

if (failures.length) {
  console.error(`check-reconnect: ${failures.length} of ${checks} checks failed`);
  for (const f of failures) console.error('  ' + f);
  process.exit(1);
}
console.log(`check-reconnect: OK (${checks} checks)`);
