import { USB_SLOT_COUNT, endpointLabel } from '../data/devices';
import protobuf from 'protobufjs';
import { debugLog } from '../components/DebugConsole';
import protoJson from '../data/zmk-studio-proto.json';
import { keyIdsToPositions, positionsToKeyIds } from '../data/layout';
import { KEYCODES } from '../data/keycodes';
import type { DeviceSettingsSnapshot, KeyBinding, Layer, SensitivitySnapshot } from '../types';

const SOF = 171;
const EOF = 173;
const ESC = 172;
const BAUD_RATE = 12500;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let port: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let reader: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let writer: any = null;
// Request ids are namespaced per window. The Studio window and the minimap
// can share one native BLE link, and every reply from it is broadcast to both
// -- with both counting from 1, one window would happily resolve its pending
// request with the other window's answer. Each gets a disjoint range instead,
// handed out by the main process; replies outside our range are the other
// window's business and are ignored quietly.
const REQUEST_ID_SPAN = 0x10000000;
let requestIdBase = 0;
let requestId = 0;
let onDisconnectCallback: (() => void) | null = null;
let onActiveLayerCallback: ((highestLayer: number) => void) | null = null;
let onKeyInputCallback: ((position: number, pressed: boolean) => void) | null = null;

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timeout: number;
};

const pendingRequests = new Map<number, PendingRequest>();

// Bumped whenever the link goes away. The tables read from the device
// (behavior names, macro slots) carry the epoch they were read in: ids are
// handed out by the device and can be renumbered while it is gone
// (settings_reset, firmware update), so a table from an earlier epoch must be
// read again before anything is written with it. The old contents stay in
// place until then -- the US/JIS switch and the config audit work from them
// while disconnected.
let connectionEpoch = 1;

function resetConnectionState() {
  lastChargingSig = '';
  connectionEpoch++;
  for (const pending of pendingRequests.values()) {
    clearTimeout(pending.timeout);
    pending.reject(new Error('Connection closed'));
  }
  pendingRequests.clear();
  unlocked = false;
  cachedDeviceName = null;
}

export function onDeviceDisconnect(cb: () => void) {
  onDisconnectCallback = cb;
}

// ===== Automatic reconnection =====
// Losing the port is routine here -- flashing firmware, a reset, or an
// accidental tug all make the device vanish and come back a second later.
// Web Serial fires a 'connect' event when a port the user already granted
// reappears, and reopening it needs no fresh user gesture, so the session can
// resume itself. Only ever after an *unexpected* loss: an explicit Disconnect
// means the user wants it closed, and silently reopening would fight them.
let lastUsbPort: any = null;
let userDisconnected = false;
let autoReconnectWired = false;
let onReconnectCallback: (() => void) | null = null;

export function onDeviceReconnect(cb: () => void) {
  onReconnectCallback = cb;
  wireAutoReconnect();
}

function wireAutoReconnect() {
  if (autoReconnectWired || !('serial' in navigator)) return;
  autoReconnectWired = true;
  (navigator as any).serial.addEventListener('connect', async (event: any) => {
    const returned = event?.port ?? event?.target;
    if (userDisconnected || isConnected()) return;
    // Ignore other devices coming back; only resume the one we were on.
    if (lastUsbPort && returned && returned !== lastUsbPort) return;

    debugLog('INF', 'USB', 'Device reappeared -- reconnecting...');
    // The port can need a moment after enumeration before it accepts open().
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (userDisconnected || isConnected()) return;
      await new Promise((r) => setTimeout(r, attempt === 1 ? 300 : 700));
      if (await connectUsb({ silent: true })) {
        debugLog('INF', 'USB', `Reconnected automatically (attempt ${attempt})`);
        onReconnectCallback?.();
        return;
      }
    }
    debugLog('WRN', 'USB', 'Automatic reconnect gave up -- press Connect USB.');
  });
}

// Fires on the unsolicited layerChanged/runtimeStateChanged push notification
// the firmware sends when the active layer changes (zmk.core.Notification).
export function onActiveLayerChange(cb: (highestLayer: number) => void) {
  onActiveLayerCallback = cb;
}

// Fires on every physical key press/release, streamed by the firmware's
// input_stream_worker once subscribeInput(true) is sent (core_subsystem.c).
export function onKeyInputEvent(cb: (position: number, pressed: boolean) => void) {
  onKeyInputCallback = cb;
}

export async function subscribeToInput(enable: boolean): Promise<void> {
  try {
    await sendRequest({ core: { subscribeInput: { enable } } });
  } catch (e: any) {
    debugLog('ERR', 'USB', `subscribeInput failed: ${e.message}`);
  }
}

// Protobuf types
let RequestType: protobuf.Type;
let ResponseType: protobuf.Type;

function initProto() {
  if (RequestType) return;
  try {
    const root = protobuf.Root.fromJSON({ nested: protoJson } as protobuf.INamespace);
    RequestType = root.lookupType('zmk.studio.Request');
    ResponseType = root.lookupType('zmk.studio.Response');
    debugLog('INF', 'USB', 'Protobuf schema loaded');
  } catch (e: any) {
    debugLog('ERR', 'USB', `Protobuf init failed: ${e.message}`);
  }
}

// SLIP framing
function encodeFrame(data: Uint8Array): Uint8Array {
  const out: number[] = [SOF];
  for (const byte of data) {
    if (byte === SOF || byte === EOF || byte === ESC) {
      out.push(ESC, byte);
    } else {
      out.push(byte);
    }
  }
  out.push(EOF);
  return new Uint8Array(out);
}

class FrameDecoder {
  private buffer: number[] = [];
  private inFrame = false;
  private escaped = false;

  onData(data: Uint8Array) {
    for (const byte of data) {
      if (this.escaped) {
        this.buffer.push(byte);
        this.escaped = false;
        continue;
      }
      if (byte === ESC) { this.escaped = true; continue; }
      if (byte === EOF && this.inFrame) {
        this.inFrame = false;
        if (this.buffer.length > 0) {
          handleFrame(new Uint8Array(this.buffer));
        }
        this.buffer = [];
        continue;
      }
      if (byte === SOF) { this.buffer = []; this.inFrame = true; continue; }
      if (this.inFrame) this.buffer.push(byte);
    }
  }
}

const decoder = new FrameDecoder();

// ---- Web Bluetooth transport (ZMK Studio GATT RPC service) ----
// Same framed byte stream as serial: the firmware's gatt_rpc_transport.c
// feeds raw bytes into the same RPC ring buffer, so the SLIP-style
// encoder/decoder above is shared. Responses arrive as GATT indications
// (~27-byte chunks), so BLE requests get a much longer timeout than USB.
const STUDIO_BLE_SERVICE = '00000000-0196-6107-c967-c5cfb1c2482a';
const STUDIO_BLE_RPC_CHRC = '00000001-0196-6107-c967-c5cfb1c2482a';
const BLE_WRITE_CHUNK = 100;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let bleDevice: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let bleChar: any = null;

// Native BLE (Electron only): the main process talks to CoreBluetooth via
// noble and relays frames over IPC, because Electron's own Web Bluetooth is
// broken on recent macOS (chooser cancels instantly, electron#47046).
let bleNativeActive = false;
let bleNativeListenersWired = false;

function wireBleNativeListeners(api: any) {
  if (bleNativeListenersWired) return;
  bleNativeListenersWired = true;
  api.onBleNativeData((bytes: number[]) => {
    decoder.onData(new Uint8Array(bytes));
  });
  api.onBleNativeDisconnected(() => {
    if (!bleNativeActive) return;
    debugLog('WRN', 'BLE', 'Native BLE disconnected');
    bleNativeActive = false;
    resetConnectionState();
    onDisconnectCallback?.();
  });
}

// Claim this window's slice of the request-id space (Electron only; a browser
// tab is the sole client and can keep counting from 1).
async function claimRequestIdSpace() {
  if (requestIdBase > 0) return;
  const api = (window as { electronAPI?: { rpcClientId?: () => Promise<number> } }).electronAPI;
  if (!api?.rpcClientId) return;
  try {
    const clientId = await api.rpcClientId();
    requestIdBase = clientId * REQUEST_ID_SPAN;
    requestId = requestIdBase;
  } catch { /* stay on the default range */ }
}

/**
 * Attach to a native BLE connection another window already opened, instead of
 * reconnecting (or worse, showing "disconnected" over a live device). The link
 * itself lives in the main process, so this is just bookkeeping on our side.
 */
export async function adoptExistingBleConnection(): Promise<boolean> {
  const api = (window as any).electronAPI;
  if (!api?.bleNativeStatus || isConnected()) return false;
  try {
    const status = await api.bleNativeStatus();
    if (!status?.connected) return false;
    await claimRequestIdSpace();
    wireBleNativeListeners(api);
    bleNativeActive = true;
    initProto();
    debugLog('INF', 'BLE', `Adopted the BLE connection already open in another window (${status.name || 'conductor'})`);
    return true;
  } catch (e: any) {
    debugLog('WRN', 'BLE', `Could not adopt the existing BLE connection: ${e.message}`);
    return false;
  }
}

let bleConnectInFlight: Promise<boolean> | null = null;

export async function connectBle(): Promise<boolean> {
  // Single-flight: repeated clicks while a connect is pending share one
  // attempt instead of stacking parallel scans.
  if (bleConnectInFlight) return bleConnectInFlight;
  bleConnectInFlight = connectBleOnce().finally(() => { bleConnectInFlight = null; });
  return bleConnectInFlight;
}

async function connectBleOnce(): Promise<boolean> {
  const nativeApi = (window as any).electronAPI;
  if (nativeApi?.bleNativeConnect) {
    debugLog('INF', 'BLE', 'Connecting via native BLE bridge (Electron)...');
    await claimRequestIdSpace();
    wireBleNativeListeners(nativeApi);
    const res = await nativeApi.bleNativeConnect();
    if (!res?.ok) {
      debugLog('ERR', 'BLE', `Native BLE connect failed: ${res?.error || 'unknown'}`);
      return false;
    }
    bleNativeActive = true;
    initProto();
    debugLog('INF', 'BLE', `Studio native BLE connected (${res.name})`);
    return true;
  }

  if (!('bluetooth' in navigator)) {
    debugLog('ERR', 'BLE', 'Web Bluetooth API is not supported. Use Chrome or Edge.');
    alert('Web Bluetooth API is not supported. Use Chrome or Edge.');
    return false;
  }
  try {
    // Diagnostic: false here means Chromium considers the adapter absent /
    // unauthorized, in which case requestDevice cancels instantly without
    // ever firing Electron's select-bluetooth-device event.
    try {
      const avail = await (navigator as any).bluetooth.getAvailability?.();
      debugLog('INF', 'BLE', `Adapter availability: ${avail}`);
    } catch { /* optional API */ }
    debugLog('INF', 'BLE', 'Requesting Bluetooth device...');
    // Same requestDevice shape as the official zmk-studio-ts-client: filter
    // by the Studio service UUID ONLY. On macOS Chrome surfaces the
    // already-HID-connected keyboard through this filter (CoreBluetooth's
    // connected-peripherals lookup matches by service UUID), so no pairing
    // mode is needed. Do NOT add namePrefix filters: those also match the
    // OS pairing DB's classic-Bluetooth ghost entries ("<name> - Paired"),
    // which always fail gatt.connect() with "Unsupported device".
    bleDevice = await (navigator as any).bluetooth.requestDevice({
      filters: [{ services: [STUDIO_BLE_SERVICE] }],
      optionalServices: [STUDIO_BLE_SERVICE],
    });
    debugLog('INF', 'BLE', `Device selected: ${bleDevice.name}, connecting GATT...`);
    bleDevice.addEventListener('gattserverdisconnected', () => {
      debugLog('WRN', 'BLE', 'GATT disconnected');
      bleChar = null;
      bleDevice = null;
      resetConnectionState();
      onDisconnectCallback?.();
    });
    if (!bleDevice.gatt.connected) {
      await bleDevice.gatt.connect();
    }
    const service = await bleDevice.gatt.getPrimaryService(STUDIO_BLE_SERVICE);
    bleChar = await service.getCharacteristic(STUDIO_BLE_RPC_CHRC);
    // stop-then-start, like the official client: reconnecting to the same
    // device otherwise silently loses notifications. startNotifications
    // subscribes via CCC; the characteristic uses indications, which Web
    // Bluetooth handles through the same API.
    await bleChar.stopNotifications().catch(() => {});
    await bleChar.startNotifications();
    bleChar.addEventListener('characteristicvaluechanged', (e: any) => {
      const dv = e.target.value as DataView;
      decoder.onData(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
    });
    initProto();
    debugLog('INF', 'BLE', 'Studio GATT RPC connected');
    return true;
  } catch (e: any) {
    if (e?.name !== 'NotFoundError') {
      debugLog('ERR', 'BLE', `Connection failed: ${e.name}: ${e.message || e}`);
    } else {
      // NotFoundError covers BOTH "user dismissed the chooser" and
      // "Bluetooth adapter not available" (hardened-runtime/entitlement or
      // permission problems) -- log the real message to tell them apart.
      debugLog('INF', 'BLE', `Device selection ended: ${e.message || 'cancelled'}`);
    }
    try { bleDevice?.gatt?.disconnect?.(); } catch { /* ignore */ }
    bleDevice = null;
    bleChar = null;
    return false;
  }
}

export async function disconnectBle(): Promise<void> {
  if (bleNativeActive) {
    bleNativeActive = false;
    try { await (window as any).electronAPI?.bleNativeDisconnect?.(); } catch { /* best effort */ }
    resetConnectionState();
    debugLog('INF', 'BLE', 'Disconnected (native)');
    return;
  }
  try {
    if (bleChar) { await bleChar.stopNotifications().catch(() => {}); bleChar = null; }
    if (bleDevice) { bleDevice.gatt?.disconnect?.(); bleDevice = null; }
    resetConnectionState();
    debugLog('INF', 'BLE', 'Disconnected');
  } catch (e: any) {
    debugLog('WRN', 'BLE', `Disconnect error: ${e.message}`);
  }
}

// Web Bluetooth allows only ONE outstanding GATT operation per device:
// concurrent writeValueWithResponse calls reject with "GATT operation
// already in progress". The editor freely issues RPCs in parallel (battery
// polls, macro reads, subscribeInput, ...), which the serial transport
// tolerates (stream writers queue internally) but BLE does not -- so chain
// every frame write through a queue. Serializing whole frames (not just
// chunks) also prevents two frames' chunks from interleaving on the wire,
// which would corrupt the SLIP framing on the device side.
let bleWriteQueue: Promise<void> = Promise.resolve();

function bleWriteFrame(frame: Uint8Array): Promise<void> {
  const task = bleWriteQueue.then(async () => {
    if (bleNativeActive) {
      const api = (window as any).electronAPI;
      for (let offset = 0; offset < frame.length; offset += BLE_WRITE_CHUNK) {
        await api.bleNativeWrite(Array.from(frame.slice(offset, offset + BLE_WRITE_CHUNK)));
      }
      return;
    }
    if (!bleChar) throw new Error('BLE not connected');
    for (let offset = 0; offset < frame.length; offset += BLE_WRITE_CHUNK) {
      const chunk = frame.slice(offset, offset + BLE_WRITE_CHUNK);
      await bleChar.writeValueWithResponse(chunk);
    }
  });
  // Keep the chain alive past failures so one rejected write doesn't wedge
  // every subsequent request.
  bleWriteQueue = task.catch(() => {});
  return task;
}

// Serial connection
export async function connectUsb(options?: { silent?: boolean }): Promise<boolean> {
  if (!('serial' in navigator)) {
    debugLog('ERR', 'USB', 'Web Serial API is not supported. Use Chrome or Edge.');
    alert('Web Serial API is not supported. Use Chrome or Edge.');
    return false;
  }
  try {
    if (options?.silent) {
      // No user gesture available (e.g. the popup reclaiming the port after
      // Studio hands it back) — only previously-granted ports are usable.
      const granted = await (navigator as any).serial.getPorts();
      if (!granted.length) {
        debugLog('WRN', 'USB', 'Silent connect: no previously granted serial port');
        return false;
      }
      // Prefer the port this session was already on -- with several granted
      // ports (the debug firmware grants two), granted[0] may be the wrong one.
      port = (lastUsbPort && granted.includes(lastUsbPort)) ? lastUsbPort : granted[0];
    } else {
      debugLog('INF', 'USB', 'Requesting serial port...');
      port = await (navigator as any).serial.requestPort({});
    }
    debugLog('INF', 'USB', 'Port selected, opening...');
    await port!.open({ baudRate: BAUD_RATE });
    if (port!.readable && port!.writable) {
      reader = port!.readable.getReader();
      writer = port!.writable.getWriter();
      startReading();
      initProto();
      // Remember what to reopen, and that this session wants to be connected.
      lastUsbPort = port;
      userDisconnected = false;
      wireAutoReconnect();
      debugLog('INF', 'USB', `Serial port opened (baud: ${BAUD_RATE})`);
      return true;
    }
    debugLog('ERR', 'USB', 'Port not readable/writable');
    return false;
  } catch (e: any) {
    if (e?.name !== 'NotFoundError') {
      debugLog('ERR', 'USB', `Connection failed: ${e.message || e}`);
    } else {
      debugLog('INF', 'USB', 'User cancelled port selection');
    }
    port = null;
    return false;
  }
}

async function startReading() {
  try {
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) decoder.onData(value);
    }
  } catch (e: any) {
    if (e?.name !== 'AbortError') {
      debugLog('ERR', 'USB', `Read error: ${e.message}`);
      reader = null;
      writer = null;
      port = null;
      resetConnectionState();
      debugLog('INF', 'USB', 'Connection lost — state reset');
      onDisconnectCallback?.();
    }
  }
}

export function isConnected(): boolean {
  return port !== null || bleChar !== null || bleNativeActive;
}

export async function disconnectUsb(): Promise<void> {
  // Deliberate close: stay closed even if the device reappears.
  userDisconnected = true;
  try {
    if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); reader = null; }
    if (writer) { await writer.close().catch(() => {}); writer.releaseLock(); writer = null; }
    if (port) { await port.close().catch(() => {}); port = null; }
    resetConnectionState();
    debugLog('INF', 'USB', 'Disconnected');
  } catch (e: any) {
    debugLog('WRN', 'USB', `Disconnect error: ${e.message}`);
  }
}

function handleFrame(data: Uint8Array) {
  try {
    const resp = ResponseType.decode(data) as any;

    // Unsolicited pushes (not tied to a pending request).
    const highestLayer = resp.notification?.core?.layerChanged?.highestLayer
      ?? resp.notification?.core?.runtimeStateChanged?.highestLayer;
    if (highestLayer !== undefined) {
      onActiveLayerCallback?.(highestLayer);
    }

    // protobufjs leaves an unset message field as null (not undefined) on a
    // decoded message, so every other core notification (layerChanged, ...)
    // has inputKey === null here.
    const inputKey = resp.notification?.core?.inputKey;
    if (inputKey != null) {
      onKeyInputCallback?.(inputKey.position, !!inputKey.pressed);
    }

    const rr = resp.requestResponse;
    if (!rr) return;

    const pending = pendingRequests.get(rr.requestId);
    if (!pending) {
      // Another window's reply on the shared BLE link -- not our problem.
      const foreign = requestIdBase > 0
        && (rr.requestId <= requestIdBase || rr.requestId > requestIdBase + REQUEST_ID_SPAN);
      if (!foreign) debugLog('WRN', 'USB', `Unexpected response id: ${rr.requestId}`);
      return;
    }

    clearTimeout(pending.timeout);
    pendingRequests.delete(rr.requestId);

    if (rr.meta?.simpleError !== undefined && rr.meta?.simpleError !== null) {
      const errNames: Record<number, string> = { 0: 'GENERIC', 1: 'UNLOCK_REQUIRED', 2: 'RPC_NOT_FOUND', 3: 'MSG_DECODE_FAILED', 4: 'MSG_ENCODE_FAILED' };
      const errName = errNames[rr.meta.simpleError] || `code ${rr.meta.simpleError}`;
      debugLog('ERR', 'USB', `Device error: ${errName}`);
      if (rr.meta.simpleError === 1) unlocked = false;
      pending.reject(new Error(`Device error: ${errName}`));
      return;
    }

    pending.resolve(rr);
  } catch (e: any) {
    debugLog('WRN', 'USB', `Decode error: ${e.message}`);
  }
}

async function sendRequest(payload: Record<string, unknown>, minTimeoutMs?: number): Promise<any> {
  const viaBle = bleChar !== null || bleNativeActive;
  if (!writer && !viaBle) throw new Error('Not connected');
  initProto();

  const id = ++requestId;
  const msg = RequestType.create({ requestId: id, ...payload });
  const buffer = RequestType.encode(msg).finish();
  const frame = encodeFrame(buffer);

  // BLE responses arrive as ~27-byte GATT indications (each acked per conn
  // interval), so large replies like getKeymap take seconds -- give BLE a
  // much longer deadline than the serial transport. minTimeoutMs raises the
  // floor further for RPCs known to be slow on the firmware side (e.g.
  // saveChanges, which does one blocking settings_save_one() per dirty key).
  const timeoutMs = Math.max(viaBle ? 30000 : 5000, minTimeoutMs ?? 0);

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error('Response timeout'));
    }, timeoutMs);

    pendingRequests.set(id, { resolve, reject, timeout });

    const write = viaBle ? bleWriteFrame(frame) : writer!.write(frame);
    write.catch((e: any) => {
      clearTimeout(timeout);
      pendingRequests.delete(id);
      reject(e);
    });
  });
}

// ZMK Studio API
// Device name doubles as the topology marker: the dongle build advertises
// "conductorD", standalone R advertises "conductor". Cached so
// getRuntimeState can remap battery slots without an extra RPC per poll;
// cleared on disconnect (resetConnectionState).
let cachedDeviceName: string | null = null;

export function isStandaloneCentral(): boolean {
  return cachedDeviceName !== null && !cachedDeviceName.toLowerCase().includes('conductord');
}

export async function getDeviceInfo(): Promise<{ name: string; firmwareVersion: string } | null> {
  try {
    const resp = await sendRequest({ core: { getDeviceInfo: true } });
    const info = resp.core?.getDeviceInfo;
    if (info) {
      debugLog('INF', 'USB', `Device: ${info.name} (FW: ${info.firmwareVersion})`);
      cachedDeviceName = info.name;
      return { name: info.name, firmwareVersion: info.firmwareVersion };
    }
    return null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getDeviceInfo failed: ${e.message}`);
    return null;
  }
}

export interface RuntimeBatteryState {
  // 'dongle': central is the (battery-less) dongle, slot0=R, slot1=L.
  // 'standalone': central is R itself; the fields below are already remapped
  // so peripheralR = R's own battery and central = null (no dongle exists).
  topology: 'dongle' | 'standalone';
  central: number | null; // dongle; null = unknown (255 on the wire) or standalone
  peripheralR: number | null; // slot 0 -- has the trackball
  peripheralL: number | null; // slot 1
  // The central's own flag as sent on the wire: USB power on the dongle,
  // charger-IC state on a standalone R. Prefer chargingR/chargingL below.
  charging: boolean;
  // Per-half "charger IC is charging", already remapped for the topology.
  // Needs firmware from 2026-11-17 on BOTH ends (the peripheral reports it,
  // the central relays it); older firmware just reads false for a
  // peripheral, and on a standalone R falls back to "USB powered".
  chargingR: boolean;
  chargingL: boolean;
  highestLayer: number;
  activeOs?: number;
  osProfileEnabled?: boolean;
  activeLayersBitmask?: number;
  // Always decode to a real boolean (proto3 default is false), even on
  // firmware older than 0.6.12 that doesn't send these fields at all --
  // there's no wire-level way to tell "false" from "field absent" here.
  // Callers MUST cross-check the connected device's firmware version
  // (see firmwareCompat.ts) before trusting these as real connection
  // state; on unsupported firmware they'll misleadingly read as false.
  peripheralRConnected: boolean;
  peripheralLConnected: boolean;
}

const UNKNOWN_BATTERY = 255;
function normalizeBattery(v: number | undefined): number | null {
  return v === undefined || v === UNKNOWN_BATTERY ? null : v;
}

let lastChargingSig = '';

export async function getRuntimeState(): Promise<RuntimeBatteryState | null> {
  try {
    // Topology detection needs the device name; fetch it once if a poll
    // lands before any getDeviceInfo call has populated the cache.
    if (cachedDeviceName === null) {
      await getDeviceInfo();
    }
    const resp = await sendRequest({ core: { getRuntimeState: true } });
    const rs = resp.core?.getRuntimeState;
    if (!rs) return null;
    // Log the raw charging flags whenever they change (not per poll): when a
    // bolt is missing this says at once whether the device never reported it
    // or the UI dropped it.
    const chargingSig = `${!!rs.charging}/${!!rs.chargingPeripheral}/${!!rs.chargingPeripheralL}`;
    if (chargingSig !== lastChargingSig) {
      lastChargingSig = chargingSig;
      debugLog('INF', 'Battery', `Charging flags from device: central=${!!rs.charging} slot0=${!!rs.chargingPeripheral} slot1=${!!rs.chargingPeripheralL}`);
    }
    if (isStandaloneCentral()) {
      // Standalone R: the central IS R (battery in batteryCentral), and its
      // single split peripheral (slot 0, batteryPeripheral) is L. Remap here
      // so every consumer (connection panel, minimap, tray) shows the right
      // labels without knowing about topology.
      return {
        topology: 'standalone',
        central: null,
        peripheralR: normalizeBattery(rs.batteryCentral),
        peripheralL: normalizeBattery(rs.batteryPeripheral),
        charging: !!rs.charging,
        chargingR: !!rs.charging, // R is the central here
        chargingL: !!rs.chargingPeripheral, // slot 0 = L here
        highestLayer: rs.highestLayer ?? 0,
        activeOs: rs.activeOs ?? 0,
        osProfileEnabled: !!rs.osProfileEnabled,
        activeLayersBitmask: rs.activeLayersBitmask ?? 0,
        peripheralRConnected: true, // R is the device we're talking to
        peripheralLConnected: rs.peripheralRConnected, // slot 0 = L here
      };
    }
    return {
      topology: 'dongle',
      central: normalizeBattery(rs.batteryCentral),
      peripheralR: normalizeBattery(rs.batteryPeripheral),
      peripheralL: normalizeBattery(rs.batteryPeripheralL),
      charging: !!rs.charging,
      chargingR: !!rs.chargingPeripheral,
      chargingL: !!rs.chargingPeripheralL,
      highestLayer: rs.highestLayer ?? 0,
      activeOs: rs.activeOs ?? 0,
      osProfileEnabled: !!rs.osProfileEnabled,
      activeLayersBitmask: rs.activeLayersBitmask ?? 0,
      peripheralRConnected: rs.peripheralRConnected,
      peripheralLConnected: rs.peripheralLConnected,
    };
  } catch (e: any) {
    debugLog('ERR', 'USB', `getRuntimeState failed: ${e.message}`);
    return null;
  }
}

// null = the device never answered, which is NOT the same as answering "0"
// (locked). Collapsing the two used to make every timeout look like a locked
// device, sending you off to press an unlock combo that couldn't help.
export async function getLockState(): Promise<number | null> {
  try {
    const resp = await sendRequest({ core: { getLockState: true } });
    return resp.core?.getLockState ?? 0;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getLockState failed: ${e.message}`);
    return null;
  }
}

let unlocked = false;
// Why the last requestUnlock() failed, so callers can say something true:
// 'locked' = the device answered and said it's locked; 'unreachable' = it
// didn't answer at all (bad cable, wrong serial port, firmware wedged).
export type UnlockFailure = 'locked' | 'unreachable';
let lastUnlockFailure: UnlockFailure | null = null;

export function isUnlocked(): boolean {
  return unlocked;
}

export function getUnlockFailure(): UnlockFailure | null {
  return lastUnlockFailure;
}

/** Message matching why the unlock actually failed. */
export function unlockFailureMessage(): string {
  if (lastUnlockFailure === 'unreachable') {
    return 'デバイスから応答がありません（タイムアウト）。\n\n'
      + '・ケーブルと接続を確認し、一度切断してから接続し直してください\n'
      + '・シリアルポートが複数見える場合は、別のポートを選び直してください'
      + '（デバッグ版ファームウェアはログ用のポートも見えます）';
  }
  return 'デバイスがロックされています。キーボードのstudio_unlockコンボを押してからもう一度試してください。';
}

export async function requestUnlock(): Promise<boolean> {
  debugLog('INF', 'USB', 'Checking lock state...');
  const state = await getLockState();
  if (state === null) {
    debugLog('WRN', 'USB', 'Lock state: no response');
  } else {
    debugLog('INF', 'USB', `Lock state: ${state} (0=locked, 1=unlocked)`);
    if (state === 1) {
      unlocked = true;
      lastUnlockFailure = null;
      debugLog('INF', 'USB', 'Device is unlocked');
      return true;
    }
  }

  // Probe behaviors as fallback
  let probeAnswered = false;
  try {
    const behaviors = await listBehaviors();
    probeAnswered = true;
    if (behaviors.length > 0) {
      unlocked = true;
      lastUnlockFailure = null;
      debugLog('INF', 'USB', `Device accessible (${behaviors.length} behaviors). Treating as unlocked.`);
      return true;
    }
  } catch (e: any) {
    debugLog('WRN', 'USB', `Behavior probe failed: ${e.message}`);
  }

  unlocked = false;
  // Only call it locked if something actually answered; otherwise the device
  // is simply not talking to us.
  lastUnlockFailure = state === null && !probeAnswered ? 'unreachable' : 'locked';
  if (lastUnlockFailure === 'unreachable') {
    debugLog('ERR', 'USB', 'Device is not responding (no RPC replies). Check the cable / serial port selection.');
  } else {
    debugLog('WRN', 'USB', 'Device is LOCKED. Press the studio_unlock combo on your keyboard to unlock.');
  }
  return false;
}

// Behavior cache: behaviorId -> { displayName, ... }
// Outlives the connection; see behaviorTableIsCurrent for whether its ids are
// the connected device's.
// Exported for scripts/check-keycodes.mjs only.
export const behaviorCache: Record<number, { displayName: string }> = {};
let behaviorTableEpoch = 0;
let behaviorTableRead: Promise<boolean> | null = null;

function behaviorTableIsCurrent(): boolean {
  return behaviorTableEpoch === connectionEpoch;
}

export async function listBehaviors(): Promise<number[]> {
  try {
    const resp = await sendRequest({ behaviors: { listAllBehaviors: true } });
    const ids = resp.behaviors?.listAllBehaviors?.behaviors || [];
    debugLog('INF', 'USB', `Behaviors: ${ids.length} available`);
    return ids;
  } catch (e: any) {
    debugLog('ERR', 'USB', `listBehaviors failed: ${e.message}`);
    return [];
  }
}

// Discovers every custom hold-tap behavior the firmware currently exposes
// (not a hardcoded name list -- generalizes TimingConfig.tsx's per-name
// lookup pattern via CUSTOM_HOLDTAP_RE so new customs show up without an
// editor code change). Used by KeyConfig.tsx to offer them as an explicit
// choice for layer-tap/mod-tap keys, instead of only ever being reachable
// by having read one off the device previously.
// Null when the device could not be asked, which is not the same as having none.
export async function listCustomHoldTapBehaviors(): Promise<{ id: number; name: string; kind: 'lt' | 'mt' }[] | null> {
  if (!(await ensureBehaviorsLoaded())) return null;
  return getBehaviorCacheEntries()
    .filter(b => CUSTOM_HOLDTAP_RE.test(b.displayName))
    .map(b => ({ id: b.id, name: b.displayName, kind: /^lt/i.test(b.displayName) ? 'lt' : 'mt' }));
}

export async function getBehaviorDetails(behaviorId: number): Promise<{ displayName: string } | null> {
  if (isConnected() && !(await ensureBehaviorsLoaded())) return null;
  return behaviorCache[behaviorId] ?? null;
}

// Makes sure behaviorCache describes the device that is connected now,
// reading it once per connection. False when it does not (the read failed) or
// when there is no table at all: ids must not be sent to the device then.
// While disconnected the last table is as good as it gets.
export async function ensureBehaviorsLoaded(): Promise<boolean> {
  if (!isConnected()) return Object.keys(behaviorCache).length > 0;
  if (behaviorTableIsCurrent()) return true;
  behaviorTableRead ??= readBehaviorTable().finally(() => { behaviorTableRead = null; });
  return behaviorTableRead;
}

// All or nothing when the device stops answering or is locked: a partly read
// table would make the missing behaviors look like something the firmware does
// not have.
async function readBehaviorTable(): Promise<boolean> {
  const epoch = connectionEpoch;
  const ids = await listBehaviors();
  if (ids.length === 0) return false;
  const fresh: typeof behaviorCache = {};
  for (const id of ids) {
    try {
      const resp = await sendRequest({ behaviors: { getBehaviorDetails: { behaviorId: id } } });
      const details = resp.behaviors?.getBehaviorDetails;
      if (details) fresh[id] = { displayName: details.displayName || `b${id}` };
    } catch (e: any) {
      const refused = /^Device error/.test(e.message) && !/UNLOCK_REQUIRED/.test(e.message);
      if (refused) {
        debugLog('WRN', 'USB', `The device lists behavior ${id} but cannot describe it: ${e.message}`);
        continue;
      }
      debugLog('ERR', 'USB', `Behavior list not usable: getBehaviorDetails(${id}) failed: ${e.message}`);
      return false;
    }
  }
  // The second test: the device went away meanwhile.
  if (Object.keys(fresh).length === 0 || epoch !== connectionEpoch) return false;

  moveRawBindings(fresh);
  for (const id of Object.keys(behaviorCache)) delete behaviorCache[Number(id)];
  Object.assign(behaviorCache, fresh);
  behaviorTableEpoch = epoch;
  debugLog('INF', 'USB', `Loaded ${Object.keys(behaviorCache).length} behavior details`);
  return true;
}

// rawBindings holds ids of the table being replaced. Carry them over by name,
// or every later look-up (US/JIS switch, audit, Write) would take them for
// whatever behavior has that number now.
function moveRawBindings(fresh: typeof behaviorCache) {
  let moved = 0, dropped = 0;
  for (const [key, raw] of Object.entries(rawBindings)) {
    const name = behaviorCache[raw.behaviorId]?.displayName;
    if (fresh[raw.behaviorId]?.displayName === name) continue;
    const id = name === undefined ? undefined : behaviorIdByName(name, fresh);
    if (id === undefined) {
      delete rawBindings[key];
      dropped++;
    } else {
      raw.behaviorId = id;
      moved++;
    }
  }
  if (moved || dropped) debugLog('WRN', 'USB', `Behavior ids were renumbered by the device: ${moved} key(s) carried over by name${dropped ? `, ${dropped} forgotten (behavior no longer in the firmware)` : ''}`);
}

function behaviorIdByName(name: string, table: typeof behaviorCache = behaviorCache): number | undefined {
  const hit = Object.entries(table).find(([, b]) => b.displayName === name);
  return hit && Number(hit[0]);
}

// HID Usage Code to key label
// HID keyboard page (0x07) usage codes
const KB_USAGE_US: Record<number, string> = {
  0: 'NONE', 4: 'A', 5: 'B', 6: 'C', 7: 'D', 8: 'E', 9: 'F', 10: 'G', 11: 'H', 12: 'I', 13: 'J',
  14: 'K', 15: 'L', 16: 'M', 17: 'N', 18: 'O', 19: 'P', 20: 'Q', 21: 'R', 22: 'S', 23: 'T',
  24: 'U', 25: 'V', 26: 'W', 27: 'X', 28: 'Y', 29: 'Z',
  30: '1', 31: '2', 32: '3', 33: '4', 34: '5', 35: '6', 36: '7', 37: '8', 38: '9', 39: '0',
  40: 'Enter', 41: 'Esc', 42: 'Bksp', 43: 'Tab', 44: 'Space',
  // 50 is the ISO "Non-US #" key (ZMK NUHS); see 100 below for why it must
  // not be labelled '#'.
  45: '-', 46: '=', 47: '[', 48: ']', 49: '\\', 50: 'NUHS', 51: ';', 52: "'", 53: '`', 54: ',', 55: '.', 56: '/',
  57: 'Caps', 58: 'F1', 59: 'F2', 60: 'F3', 61: 'F4', 62: 'F5', 63: 'F6',
  64: 'F7', 65: 'F8', 66: 'F9', 67: 'F10', 68: 'F11', 69: 'F12',
  70: 'PrtSc', 71: 'ScrLk', 72: 'Pause', 73: 'Ins', 74: 'Home', 75: 'PgUp',
  76: 'Del', 77: 'End', 78: 'PgDn', 79: 'Right', 80: 'Left', 81: 'Down', 82: 'Up',
  83: 'Num Lock',
  84: 'KP /', 85: 'KP *', 86: 'KP -', 87: 'KP +', 88: 'KP Enter',
  89: 'KP 1', 90: 'KP 2', 91: 'KP 3', 92: 'KP 4', 93: 'KP 5',
  94: 'KP 6', 95: 'KP 7', 96: 'KP 8', 97: 'KP 9', 98: 'KP 0', 99: 'KP .',
  // 100 is the ISO "Non-US \\" key (ZMK NUBS). It must not share a label with
  // 49: labels are reversed back into usages on Write (labelToParam), and the
  // later entry won, so a plain backslash was written as 100. Every label in
  // these tables has to be unique per layout for that reason.
  100: 'NUBS', 101: 'App',
  104: 'F13', 105: 'F14', 106: 'F15', 107: 'F16', 108: 'F17', 109: 'F18',
  110: 'F19', 111: 'F20', 112: 'F21', 113: 'F22', 114: 'F23', 115: 'F24',
  135: 'INT_RO', 136: 'INT_KANA', 137: 'INT_YEN', 138: 'INT_HENKAN', 139: 'INT_MUHENKAN',
  144: 'LANG1', 145: 'LANG2',
  224: 'L Ctrl', 225: 'L Shift', 226: 'L Alt', 227: 'L GUI',
  228: 'R Ctrl', 229: 'R Shift', 230: 'R Alt', 231: 'R GUI',
};

const SHIFT_MAP_US: Record<number, string> = {
  30: '!', 31: '@', 32: '#', 33: '$', 34: '%', 35: '^', 36: '&', 37: '*', 38: '(', 39: ')',
  45: '_', 46: '+', 47: '{', 48: '}', 49: '|', 51: ':', 52: '"', 53: '~', 54: '<', 55: '>', 56: '?',
};

// JIS overrides (same HID codes, different printed characters)
const KB_USAGE_JIS_OVERRIDE: Record<number, string> = {
  46: '^', 47: '@', 48: '[', 49: ']', 51: ';', 52: ':', 53: '半/全',
  135: '\\', 136: 'カナ', 137: '¥', 138: '変換', 139: '無変換',
};

// No entry for 39 (Shift+0 types nothing on JIS; '~' is Shift+^, 46) or for
// 53 (半/全 is the unshifted key): a second usage under the same label makes
// the label resolve to the wrong one on Write.
const SHIFT_MAP_JIS: Record<number, string> = {
  30: '!', 31: '"', 32: '#', 33: '$', 34: '%', 35: '&', 36: "'", 37: '(', 38: ')',
  45: '=', 46: '~', 47: '`', 48: '{', 49: '}', 51: '+', 52: '*', 54: '<', 55: '>', 56: '?',
  // Shift+ろ and Shift+¥ -- the only way to type these two on a JIS layout.
  135: '_', 137: '|',
};

let currentLayout: 'us' | 'jis' = 'us';

export function setKeyboardLayout(layout: 'us' | 'jis') {
  currentLayout = layout;
  // Rebuild reverse lookup tables
  rebuildLabelTables();
}

export function getBehaviorDisplayName(behaviorId: number): string | undefined {
  return behaviorCache[behaviorId]?.displayName;
}

// Read-only snapshots for the config audit (configAudit.ts): the raw
// per-position bindings captured by the last device Read, and the behavior
// id->name table. Copies, so audit code can't mutate connection state.
export function getRawBindingsSnapshot(): Record<string, { behaviorId: number; param1: number; param2: number }> {
  return { ...rawBindings };
}

export function getBehaviorCacheEntries(): { id: number; displayName: string }[] {
  return Object.entries(behaviorCache).map(([id, b]) => ({ id: Number(id), displayName: b.displayName }));
}

export function getKeyboardLayout(): 'us' | 'jis' {
  return currentLayout;
}

export function relabelBindings(layers: import('../types').Layer[]): import('../types').Layer[] {
  return layers.map((layer, layerIdx) => ({
    ...layer,
    keys: layer.keys.map(k => {
      const raw = rawBindings[`${layer.index}:${k.id}`];
      if (!raw) return k;
      const beh = behaviorCache[raw.behaviorId];
      const behName = beh?.displayName || '';
      if (behName.includes('Key Press') || behName === 'kp') {
        const label = hidToLabel(raw.param1);
        return { ...k, binding: { ...k.binding, label, keyCode: label } };
      }
      if (behName.includes('Mod-Tap') || behName === 'mt') {
        const tapLabel = hidToLabel(raw.param2);
        const label = hidToLabel(raw.param1);
        return { ...k, binding: { ...k.binding, label: tapLabel, tapLabel, keyCode: label } };
      }
      if (behName.includes('Layer-Tap') || behName === 'lt') {
        const tapLabel = hidToLabel(raw.param2);
        return { ...k, binding: { ...k.binding, tapLabel } };
      }
      return k;
    }),
  }));
}

function getKbUsage(): Record<number, string> {
  if (currentLayout === 'jis') {
    return { ...KB_USAGE_US, ...KB_USAGE_JIS_OVERRIDE };
  }
  return KB_USAGE_US;
}

function getShiftMap(): Record<number, string> {
  return currentLayout === 'jis' ? SHIFT_MAP_JIS : SHIFT_MAP_US;
}

// Aliases for backward compat within this file
const KB_USAGE = KB_USAGE_US;

// Consumer page (0x0C)
const CONSUMER_USAGE: Record<number, string> = {
  0x6F: 'Bri+', 0x70: 'Bri-',
  0xB5: 'Next', 0xB6: 'Prev', 0xB7: 'Stop', 0xCD: 'Play',
  0xB8: 'Eject',
  0xE2: 'Mute', 0xE9: 'Vol+', 0xEA: 'Vol-',
  // AC_NEXT_KEYBOARD_LAYOUT_SELECT -- the macOS "🌐 Globe/fn" key
  // (dt-bindings/zmk/keys.h's GLOBE define).
  0x29D: 'Globe',
  // What QMK/Keychron send for Mission Control / Launchpad. 0x2A0 is "AC
  // Soft Key Left" in the HID tables -- not ZMK's similarly named
  // C_AC_DESKTOP_SHOW_ALL_APPLICATIONS, which is 0x2A2.
  0x29F: 'Mission', 0x2A0: 'Apps',
};

const MOD_BITS: [number, string][] = [
  [0x01, 'C'], [0x02, 'S'], [0x04, 'A'], [0x08, 'G'],
  [0x10, 'RC'], [0x20, 'RS'], [0x40, 'RA'], [0x80, 'RG'],
];

function parseParam(param: number): { mods: number; page: number; usage: number } {
  return {
    mods: (param >> 24) & 0xFF,
    page: (param >> 16) & 0xFF,
    usage: param & 0xFFFF,
  };
}

function modPrefix(mods: number): string {
  const parts: string[] = [];
  for (const [bit, name] of MOD_BITS) {
    if (mods & bit) parts.push(name);
  }
  return parts.length > 0 ? parts.join('+') + '+' : '';
}

export function hidToLabel(param: number): string {
  const { mods, page, usage } = parseParam(param);
  const kbUsage = getKbUsage();
  const shiftMap = getShiftMap();

  if (page === 0x07 || page === 0x00) {
    const base = kbUsage[usage];
    if (mods === 0) return base || `HID:${usage.toString(16)}`;
    const hasShift = (mods & 0x22) !== 0;
    if (hasShift && shiftMap[usage]) {
      const remainingMods = mods & ~0x22;
      if (remainingMods === 0) return shiftMap[usage];
      return modPrefix(remainingMods) + shiftMap[usage];
    }
    const prefix = modPrefix(mods);
    return prefix + (base || `HID:${usage.toString(16)}`);
  }
  if (page === 0x0C) {
    const base = CONSUMER_USAGE[usage] || `Con:${usage.toString(16)}`;
    if (mods === 0) return base;
    return modPrefix(mods) + base;
  }
  return `0x${param.toString(16)}`;
}

// Raw protobuf bindings from last Read, keyed by "layerId:posId"
const rawBindings: Record<string, { behaviorId: number; param1: number; param2: number }> = {};

// Reverse lookup tables (rebuilt on layout change)
let LABEL_TO_USAGE: Record<string, number> = {};
let LABEL_TO_SHIFTED: Record<string, number> = {};
const LABEL_TO_CONSUMER: Record<string, number> = {};
for (const [code, label] of Object.entries(CONSUMER_USAGE)) {
  LABEL_TO_CONSUMER[label] = Number(code);
}

function rebuildLabelTables() {
  LABEL_TO_USAGE = {};
  for (const [code, label] of Object.entries(getKbUsage())) {
    LABEL_TO_USAGE[label] = Number(code);
  }
  LABEL_TO_SHIFTED = {};
  for (const [code, label] of Object.entries(getShiftMap())) {
    LABEL_TO_SHIFTED[label] = Number(code);
  }
}
rebuildLabelTables();

// Protobuf bindings array order: row-by-row, left then right per row
const KEY_ORDER = [
  'L00','L01','L02','L03','L04','R00','R01','R02','R03','R04',
  'L10','L11','L12','L13','L14','R10','R11','R12','R13','R14',
  'L20','L21','L22','L23','L24','R20','R21','R22','R23','R24',
  'L30','L31','L32','L33','L34','L35','R30','R31','R32','R33',
];

// Detect macro behaviors (non-standard behaviors). Module-scope so both
// readKeymap and combo decoding (which sees the same behaviorId universe)
// can classify a behaviorId as "a firmware macro" consistently.
const STANDARD_BEHAVIORS = new Set([
  'key press', 'mouse key press', 'mouse_move', 'mouse_scroll',
  'none', 'transparent', 'caps word', 'external power',
  'grave/escape', 'key repeat', 'key toggle', 'output selection',
  'sticky key', 'momentary layer', 'sticky layer', 'studio unlock',
  'reset', 'to layer', 'bluetooth', 'bootloader',
  'layer-tap', 'mod-tap', 'toggle layer', 'toggle scroll invert',
  'enc_key_press', 'toggle aml', 'usb slot select', 'pinch zoom',
]);

function computeMacroBehaviorIds(): Set<number> {
  const ids = new Set<number>();
  for (const [idStr, beh] of Object.entries(behaviorCache)) {
    if (!STANDARD_BEHAVIORS.has(beh.displayName.toLowerCase()) && !beh.displayName.toLowerCase().startsWith('mt_')) {
      ids.add(Number(idStr));
    }
  }
  return ids;
}

// Custom hold-tap behaviors (lt6_j, mt_shift, mt_shift_z, ...) are project-
// specific ZMK behaviors layered on top of the built-in &lt/&mt, named by
// convention as "lt<N>_..."/"mt_...". Their firmware displayName is the
// literal behavior name (e.g. "lt6_j"), not a generic "Layer-Tap" category
// string, so they need this separate recognition path. Canonical location:
// configAudit.ts reuses this same regex to detect when one silently stops
// being referenced by any key (the 2026-07 J/Z incident's signature).
export const CUSTOM_HOLDTAP_RE = /^(mt|lt)\d*_/i;

// Decode a raw {behaviorId, param1, param2} triple (as returned by any RPC
// that carries a BehaviorBinding -- keymap bindings, combo bindings, gesture
// overrides) into the editor's local KeyBinding shape. Shared so combos
// don't need their own, slightly-different copy of this classification logic.
export function decodeBinding(binding: { behaviorId: number; param1: number; param2: number }): KeyBinding {
  const macroBehaviorIds = computeMacroBehaviorIds();
  const beh = behaviorCache[binding.behaviorId];
  const behName = beh?.displayName || '';

  let type = 'basic';
  let label = hidToLabel(binding.param1);
  let keyCode = label;
  const extra: any = {};

  if (behName.includes('Bluetooth') || behName === 'bt' || behName.includes('bt')) {
    type = 'basic';
    // param1: 0=CLR, 1=NXT, 2=PRV, 3=SEL, 4=CLR_ALL, 5=DISC
    if (binding.param1 === 3) {
      label = `BT ${binding.param2}`;
      keyCode = `BT_SEL ${binding.param2}`;
    } else if (binding.param1 === 0) {
      label = 'BT Clr'; keyCode = 'BT_CLR';
    } else if (binding.param1 === 4) {
      label = 'BT All'; keyCode = 'BT_CLR_ALL';
    } else if (binding.param1 === 1) {
      label = 'BT Nxt'; keyCode = 'BT_NXT';
    } else if (binding.param1 === 2) {
      label = 'BT Prv'; keyCode = 'BT_PRV';
    } else if (binding.param1 === 5) {
      label = 'BT Disc'; keyCode = 'BT_DISC';
    } else {
      label = `BT(${binding.param1},${binding.param2})`;
      keyCode = label;
    }
  } else if (behName.includes('USB Slot Select') || behName === 'usb_sel') {
    type = 'basic';
    label = `USB ${binding.param1}`;
    keyCode = `USB_SEL_${binding.param1}`;
  } else if (behName.includes('Bootloader') || behName === 'bootloader') {
    type = 'basic'; label = 'Boot'; keyCode = 'BOOTLOADER';
  } else if (behName.includes('Reset') || behName === 'sys_reset') {
    type = 'basic'; label = 'Reset'; keyCode = 'RESET';
  } else if (behName.includes('Output') || behName === 'out') {
    type = 'basic';
    // dt-bindings/zmk/outputs.h: OUT_TOG=0, OUT_USB=1, OUT_BLE=2.
    if (binding.param1 === 1) {
      label = 'Out USB'; keyCode = 'OUT_USB';
    } else if (binding.param1 === 2) {
      label = 'Out BT'; keyCode = 'OUT_BT';
    } else if (binding.param1 === 0) {
      label = 'Out Toggle'; keyCode = 'OUT_TOG';
    } else {
      label = `Out(${binding.param1})`; keyCode = label;
    }
  } else if (behName.includes('Scroll Invert') || behName.includes('scrl_inv') || behName.includes('SCRL_INV')) {
    type = 'basic'; label = 'Scrl Inv'; keyCode = 'SCRL_INV';
  } else if (behName.toLowerCase() === 'toggle aml' || behName === 'aml_tog') {
    // Must be checked before the generic "Toggle" (layer toggle) branch
    // below, since "Toggle AML" contains that substring too.
    type = 'basic'; label = 'AML Tog'; keyCode = 'AML_TOG';
  } else if (behName.toLowerCase() === 'pinch zoom' || behName === 'pinch_zm') {
    type = 'basic'; label = 'Pinch Zoom'; keyCode = 'PINCH_ZOOM';
  } else if (behName.includes('Mouse Key Press') || behName === 'mkp' || behName.includes('mkp')) {
    type = 'basic';
    const mouseLabel: Record<number, string> = { 1: 'Click', 2: 'R Click', 4: 'M Click', 8: 'MB4', 16: 'MB5' };
    const mouseCode: Record<number, string> = { 1: 'KC_BTN1', 2: 'KC_BTN2', 4: 'KC_BTN3', 8: 'KC_BTN4', 16: 'KC_BTN5' };
    label = mouseLabel[binding.param1] || `MB${binding.param1}`;
    keyCode = mouseCode[binding.param1] || `mkp MB${binding.param1}`;
  } else if (behName.includes('Key Press') || behName === 'kp') {
    type = 'basic';
    const { mods: kpMods } = parseParam(binding.param1);
    if (kpMods) {
      const modMap: [number, string][] = [
        [0x01, 'lctrl'], [0x02, 'lshift'], [0x04, 'lalt'], [0x08, 'lgui'],
        [0x10, 'rctrl'], [0x20, 'rshift'], [0x40, 'ralt'], [0x80, 'rgui'],
      ];
      const mods: string[] = [];
      for (const [bit, name] of modMap) {
        if (kpMods & bit) mods.push(name);
      }
      extra.modifiers = mods;
      const baseParam = binding.param1 & 0x00FFFFFF;
      const baseLabel = hidToLabel(baseParam);
      label = baseLabel;
      keyCode = baseLabel;
    }
  } else if (behName.includes('Mod-Tap') || behName === 'mt') {
    type = 'mod-tap';
    extra.tapLabel = hidToLabel(binding.param2);
    label = extra.tapLabel;
  } else if (behName.includes('Layer-Tap') || behName === 'lt') {
    type = 'layer-tap';
    extra.layer = binding.param1;
    extra.tapLabel = hidToLabel(binding.param2);
    label = extra.tapLabel;
  } else if (CUSTOM_HOLDTAP_RE.test(behName)) {
    // Project-specific hold-tap (lt6_j, mt_shift, mt_shift_z, ...) -- same
    // param layout as the built-in &lt/&mt cases above, just decoded via the
    // custom behavior's own literal name instead of a generic display string.
    if (/^lt/i.test(behName)) {
      type = 'layer-tap';
      extra.layer = binding.param1;
      extra.tapLabel = hidToLabel(binding.param2);
      label = extra.tapLabel;
    } else {
      type = 'mod-tap';
      extra.tapLabel = hidToLabel(binding.param2);
      label = extra.tapLabel;
    }
  } else if (behName.includes('Momentary') || behName === 'mo') {
    type = 'momentary';
    extra.layer = binding.param1;
    label = `L${binding.param1}`;
    keyCode = `MO(${binding.param1})`;
  } else if (behName.includes('Toggle') || behName === 'tog') {
    type = 'toggle';
    extra.layer = binding.param1;
    label = `TG${binding.param1}`;
    keyCode = `TG(${binding.param1})`;
  } else if (behName.includes('None') || behName === 'none') {
    type = 'none';
    label = '';
    keyCode = 'NONE';
  } else if (behName.includes('Trans') || behName === 'trans') {
    type = 'trans';
    label = '---';
    keyCode = 'TRANS';
  } else if (macroBehaviorIds.has(binding.behaviorId)) {
    type = 'basic';
    const editorName = Object.entries(knownMacroSlots()).find(([, id]) => id === binding.behaviorId)?.[0];
    const macroName = editorName || behaviorCache[binding.behaviorId]?.displayName || `macro_${binding.behaviorId}`;
    label = `&${macroName}`;
    keyCode = `&${macroName}`;
  } else if (binding.behaviorId === 0 && binding.param1 === 0 && binding.param2 === 0) {
    type = 'none';
    label = '';
    keyCode = 'NONE';
  }

  return { type, keyCode, label, behaviorId: binding.behaviorId, ...(beh && { behaviorName: beh.displayName }), ...extra } as KeyBinding;
}

export async function readKeymap(): Promise<any> {
  try {
    debugLog('INF', 'USB', 'Reading keymap from device...');

    // Without the names, every key would be shown as something it is not.
    if (!(await ensureBehaviorsLoaded())) {
      debugLog('ERR', 'USB', 'Read keymap failed: the behavior list could not be read from the device');
      return null;
    }

    const macroBehaviorIds = computeMacroBehaviorIds();
    debugLog('INF', 'USB', `Non-standard behaviors found: ${macroBehaviorIds.size} [${[...macroBehaviorIds].map(id => `${id}:${behaviorCache[id]?.displayName}`).join(', ')}]`);
    debugLog('INF', 'USB', `Non-standard check: cache has ${Object.keys(behaviorCache).length} behaviors, standard set has ${STANDARD_BEHAVIORS.size} entries`);

    const resp = await sendRequest({ keymap: { getKeymap: true } });
    const keymap = resp.keymap?.getKeymap;
    if (!keymap) {
      debugLog('WRN', 'USB', 'Empty keymap response');
      return null;
    }

    const layerCount = keymap.layers?.length ?? 0;
    debugLog('INF', 'USB', `Keymap received: ${layerCount} layers`);

    // Convert protobuf keymap to app format
    const layers = keymap.layers.map((layer: any) => {
      const bindings: Record<string, any> = {};

      (layer.bindings || []).forEach((binding: any, idx: number) => {
        if (idx >= KEY_ORDER.length) return;
        const posId = KEY_ORDER[idx];
        const decoded = decodeBinding(binding);

        bindings[posId] = decoded;
        rawBindings[`${layer.id}:${posId}`] = { behaviorId: binding.behaviorId, param1: binding.param1, param2: binding.param2 };
        if (layer.id === 0 && (posId === 'L00' || posId === 'L01')) {
          debugLog('INF', 'USB', `  RAW ${posId}: beh=${binding.behaviorId} p1=0x${binding.param1.toString(16)} p2=0x${binding.param2.toString(16)} → "${decoded.label}"`);
        }
      });

      const layerName = layer.name && layer.name.length > 0 ? layer.name : `Layer ${layer.id}`;
      // Wire value is a packed 0xRRGGBB with bit 24 set to mark "a real color
      // follows" (0 = not reported, e.g. no LED widget compiled in at all);
      // undefined here means "leave ledColor as-is".
      const ledColor = layer.color > 0 ? `#${(layer.color & 0xFFFFFF).toString(16).padStart(6, '0')}` : undefined;
      debugLog('INF', 'USB', `  Layer ${layer.id}: "${layerName}" (${Object.keys(bindings).length} keys)${ledColor ? `, color=${ledColor}` : ''}`);
      return {
        id: layer.id,
        name: layerName,
        bindings,
        ledColor,
      };
    });

    return { layers, raw: keymap };
  } catch (e: any) {
    debugLog('ERR', 'USB', `Read keymap failed: ${e.message}`);
    return null;
  }
}

export async function setLayerBinding(layerId: number, keyPosition: number, behaviorId: number, param1: number, param2: number): Promise<boolean> {
  try {
    const resp = await sendRequest({
      keymap: {
        setLayerBinding: { layerId, keyPosition, binding: { behaviorId, param1, param2 } },
      },
    });
    const result = resp.keymap?.setLayerBinding;
    const errNames: Record<number, string> = { 0: 'OK', 1: 'INVALID_LOCATION', 2: 'INVALID_BEHAVIOR', 3: 'INVALID_PARAMETERS' };
    if (typeof result === 'number' && result !== 0) {
      debugLog('ERR', 'USB', `setLayerBinding response: ${errNames[result] || result}`);
      return false;
    }
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setLayerBinding failed: ${e.message}`);
    return false;
  }
}

export async function setLayerProps(layerId: number, name: string, colorHex?: string): Promise<boolean> {
  try {
    // Firmware color field: 0 means "leave color unchanged". A real color has
    // bit 24 (0x01000000) set so packed black (#000000) doesn't collide with
    // that sentinel. Anything that isn't a #rrggbb string (e.g. a pre-v0.36.0
    // keyword like 'green' surviving in an imported file) is treated as "no
    // change" rather than half-parsed into a garbage color -- parseInt(hex)
    // reads 'cyan' as 0xC and 'green' as NaN.
    let color = 0;
    if (colorHex !== undefined) {
      if (/^#[0-9a-f]{6}$/i.test(colorHex)) {
        color = 0x01000000 | parseInt(colorHex.slice(1), 16);
      } else {
        debugLog('WRN', 'USB', `setLayerProps: unrecognized color "${colorHex}" for layer ${layerId}, leaving device color unchanged`);
      }
    }
    const resp = await sendRequest({
      keymap: { setLayerProps: { layerId, name, color } },
    });
    const result = resp.keymap?.setLayerProps;
    if (typeof result === 'number' && result !== 0) {
      debugLog('ERR', 'USB', `setLayerProps response: ${result}`);
      return false;
    }
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setLayerProps failed: ${e.message}`);
    return false;
  }
}

export async function saveChanges(): Promise<boolean> {
  try {
    debugLog('INF', 'USB', 'Saving changes to device flash...');
    // Firmware writes one settings_save_one() per dirty key, fully serially
    // (see zmk/app/src/keymap.c's save_bindings()) -- a large diff can easily
    // exceed the default 5s serial timeout even though the device is still
    // working, not stuck. 20s floor gives that room without weakening BLE's
    // already-larger default.
    const resp = await sendRequest({ keymap: { saveChanges: true } }, 20000);
    const saveResp = resp.keymap?.saveChanges;
    if (saveResp?.err !== undefined && saveResp?.err !== null && saveResp.err !== 0) {
      const errNames: Record<number, string> = { 1: 'GENERIC', 2: 'NOT_SUPPORTED', 3: 'NO_SPACE' };
      debugLog('ERR', 'USB', `Save error: ${errNames[saveResp.err] || `code ${saveResp.err}`}`);
      return false;
    }
    debugLog('INF', 'USB', 'Changes saved to flash');
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `Save failed: ${e.message}`);
    return false;
  }
}

export async function discardChanges(): Promise<boolean> {
  try {
    const resp = await sendRequest({ keymap: { discardChanges: true } });
    debugLog('INF', 'USB', 'Changes discarded');
    return resp.keymap?.discardChanges !== undefined;
  } catch (e: any) {
    debugLog('ERR', 'USB', `Discard failed: ${e.message}`);
    return false;
  }
}

export async function getTappingTerm(): Promise<number | null> {
  try {
    const resp = await sendRequest({ core: { getTappingTerm: true } });
    const tt = resp.core?.getTappingTerm;
    if (tt) {
      const ms = tt.tappingTermMs ?? tt.tappingTerm ?? null;
      debugLog('INF', 'USB', `Tapping term: ${ms}ms (default: ${tt.defaultTappingTermMs}ms)`);
      return ms;
    }
    return null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getTappingTerm failed: ${e.message}`);
    return null;
  }
}

export async function setTappingTerm(ms: number): Promise<boolean> {
  try {
    await sendRequest({ core: { setTappingTerm: { tappingTermMs: ms } } });
    debugLog('INF', 'USB', `Tapping term set to ${ms}ms`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setTappingTerm failed: ${e.message}`);
    return false;
  }
}

// Keyboard-side key-repeat emulation (works around macOS not repeating
// letter keys under a sustained hold -- see conductor_key_repeat.h on the
// firmware side). Default off.
// Build identity of one unit (dongle itself or a split peripheral), for
// firmware-mismatch detection. buildId is the CI-injected short git SHA --
// identical across every unit of one CI run, "" on local builds or firmware
// too old to report it (which the UI shows as "unknown", not a mismatch).
export interface FirmwareUnitInfo {
  connected: boolean;
  stamp: string;
  buildId: string;
}

export async function getFirmwareInfo(): Promise<{ self: FirmwareUnitInfo; peripherals: FirmwareUnitInfo[] } | null> {
  try {
    const resp = await sendRequest({ core: { getFirmwareInfo: true } });
    const info = resp.core?.getFirmwareInfo;
    if (!info?.self) {
      // Firmware predating the RPC responds without this oneof member.
      return null;
    }
    const unit = (u: any): FirmwareUnitInfo => ({
      connected: u?.connected === true,
      stamp: u?.stamp ?? '',
      buildId: u?.buildId ?? '',
    });
    return { self: unit(info.self), peripherals: (info.peripherals ?? []).map(unit) };
  } catch (e: any) {
    debugLog('WRN', 'USB', `getFirmwareInfo failed (old firmware?): ${e.message}`);
    return null;
  }
}

export async function getKeyRepeatEnabled(): Promise<boolean | null> {
  try {
    const resp = await sendRequest({ core: { getKeyRepeatEnabled: true } });
    // Unreadable is not OFF: a backup would record it as such.
    return resp.core ? resp.core.getKeyRepeatEnabled === true : null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getKeyRepeatEnabled failed: ${e.message}`);
    return null;
  }
}

export async function setKeyRepeatEnabled(enabled: boolean): Promise<boolean> {
  try {
    const resp = await sendRequest({ core: { setKeyRepeatEnabled: { enabled } } });
    if (resp.core?.setKeyRepeatEnabled !== true) {
      debugLog('ERR', 'USB', 'setKeyRepeatEnabled was not accepted');
      return false;
    }
    debugLog('INF', 'USB', `Key repeat emulation ${enabled ? 'enabled' : 'disabled'}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setKeyRepeatEnabled failed: ${e.message}`);
    return false;
  }
}

export async function getBleProfiles(): Promise<{ profiles: { name: string; connected: boolean }[]; activeIndex: number } | null> {
  try {
    const resp = await sendRequest({ core: { getBleProfiles: true } });
    const p = resp.core?.getBleProfiles;
    if (p) {
      return { profiles: p.profiles ?? [], activeIndex: p.activeIndex ?? 0 };
    }
    return null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getBleProfiles failed: ${e.message}`);
    return null;
  }
}

// SetBleProfileNameRequest.name / SetUsbSlotNameRequest.name are max_size:15
// in core.options, i.e. 14 bytes of UTF-8 plus the NUL. A longer name fails
// nanopb decode on the firmware, which then sends no response at all -- the
// host only sees a Response timeout. Refuse it here with the reason instead.
export const DEVICE_NAME_MAX_BYTES = 14;

export function deviceNameByteLength(name: string): number {
  return new TextEncoder().encode(name).length;
}

// What get_ble_profiles returns for a bonded profile that has no stored name:
// the peer address as formatted by bt_addr_le_to_str, e.g.
// "AA:BB:CC:DD:EE:FF (random)". It is a placeholder, not a name.
export function isBleAddressPlaceholderName(name: string): boolean {
  return /^[0-9a-f]{2}(:[0-9a-f]{2}){5} \(/i.test(name);
}

function deviceNameTooLong(what: string, name: string): boolean {
  const bytes = deviceNameByteLength(name);
  if (bytes <= DEVICE_NAME_MAX_BYTES) return false;
  debugLog('ERR', 'USB', `${what} name "${name}" is ${bytes} bytes; the device accepts at most ${DEVICE_NAME_MAX_BYTES} (a Japanese character is 3 bytes). Not sent`);
  return true;
}

export async function setBleProfileName(profileIndex: number, name: string): Promise<boolean> {
  if (deviceNameTooLong(`BT profile ${profileIndex}`, name)) return false;
  try {
    await sendRequest({ core: { setBleProfileName: { profileIndex, name } } });
    debugLog('INF', 'USB', `BT profile ${profileIndex} name set to "${name}"`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setBleProfileName failed: ${e.message}`);
    return false;
  }
}

export async function setActiveBleProfile(profileIndex: number): Promise<boolean> {
  try {
    await sendRequest({ core: { setActiveBleProfile: { profileIndex } } });
    debugLog('INF', 'USB', `Active BT profile set to ${profileIndex}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setActiveBleProfile failed: ${e.message}`);
    return false;
  }
}

// USB has no ZMK-native "profile" concept (unlike BLE), so it gets 5
// software-selected virtual slots (see conductor_usb_slot.h on the firmware
// side) mirroring the 5 BLE profiles, switched on-device via &usb_sel.
export async function getUsbSlots(): Promise<{ slots: { name: string }[]; activeIndex: number } | null> {
  try {
    const resp = await sendRequest({ core: { getUsbSlots: true } });
    const s = resp.core?.getUsbSlots;
    if (s) {
      return { slots: s.slots ?? [], activeIndex: s.activeIndex ?? 0 };
    }
    return null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getUsbSlots failed: ${e.message}`);
    return null;
  }
}

export async function setUsbSlotName(slotIndex: number, name: string): Promise<boolean> {
  if (deviceNameTooLong(`USB slot ${slotIndex}`, name)) return false;
  try {
    await sendRequest({ core: { setUsbSlotName: { slotIndex, name } } });
    debugLog('INF', 'USB', `USB slot ${slotIndex} name set to "${name}"`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setUsbSlotName failed: ${e.message}`);
    return false;
  }
}

export async function setActiveUsbSlot(slotIndex: number): Promise<boolean> {
  try {
    await sendRequest({ core: { setActiveUsbSlot: { slotIndex } } });
    debugLog('INF', 'USB', `Active USB slot set to ${slotIndex}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setActiveUsbSlot failed: ${e.message}`);
    return false;
  }
}

// Pointing (trackball) APIs
export async function getSensitivity(): Promise<{ cpi: number; cursorNum: number; cursorDen: number; scrollNum: number; scrollDen: number; scrollInverted: boolean } | null> {
  try {
    const resp = await sendRequest({ pointing: { getSensitivity: {} } });
    const s = resp.pointing?.getSensitivity;
    if (s) {
      // scroll.numerator is wire-type uint32 (see pointing.proto), but
      // setSensitivity() below encodes "inverted" by sending a negative JS
      // number into it, which wraps to a huge unsigned value (e.g. -400 ->
      // 4294966896). protobufjs decodes a uint32 field as a plain
      // non-negative number, so it never comes back negative here -- fix by
      // reinterpreting values above the int32 range as their two's-
      // complement negative equivalent before checking the sign, instead of
      // just testing `< 0` (which could never be true and left inversion
      // undetected + that huge number surfacing as-is in diagnostics).
      const u32ScrollNum = (s.scroll?.numerator ?? 1) >>> 0;
      const rawScrollNum = u32ScrollNum > 0x7FFFFFFF ? u32ScrollNum - 0x100000000 : u32ScrollNum;
      const scrollInverted = rawScrollNum < 0;
      return { cpi: s.cpi, cursorNum: s.cursor?.numerator ?? 1, cursorDen: s.cursor?.denominator ?? 1, scrollNum: Math.abs(rawScrollNum), scrollDen: s.scroll?.denominator ?? 1, scrollInverted };
    }
    return null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getSensitivity failed: ${e.message}`);
    return null;
  }
}

export async function setSensitivity(cpi: number, scrollNum: number, scrollDen: number, scrollInverted: boolean = false): Promise<boolean> {
  try {
    const signedScrollNum = scrollInverted ? -scrollNum : scrollNum;
    await sendRequest({ pointing: { setSensitivity: { cpi, cursor: { numerator: 1, denominator: 1 }, scroll: { numerator: signedScrollNum, denominator: scrollDen } } } });
    debugLog('INF', 'USB', `Sensitivity set: CPI=${cpi}, scroll=${scrollNum}/${scrollDen}, inverted=${scrollInverted}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setSensitivity failed: ${e.message}`);
    return false;
  }
}

export async function getAutoLayer(): Promise<{ enabled: boolean; requirePriorIdleMs: number; excludedPositions: number[]; motionThreshold: number; durationMs: number } | null> {
  try {
    const resp = await sendRequest({ pointing: { getAutoLayer: {} } });
    const aml = resp.pointing?.getAutoLayer;
    if (!aml) return null;
    return {
      enabled: aml.enabled ?? true,
      requirePriorIdleMs: aml.requirePriorIdleMs ?? 0,
      excludedPositions: aml.excludedPositions ?? [],
      motionThreshold: aml.motionThreshold ?? 0,
      durationMs: aml.durationMs ?? 0,
    };
  } catch (e: any) {
    debugLog('ERR', 'USB', `getAutoLayer failed: ${e.message}`);
    return null;
  }
}

export async function setAutoLayer(enabled: boolean, requirePriorIdleMs: number, excludedPositions: number[], motionThreshold: number, durationMs?: number): Promise<boolean> {
  try {
    await sendRequest({ pointing: { setAutoLayer: { enabled, requirePriorIdleMs, excludedPositions, motionThreshold, durationMs: durationMs ?? 0 } } });
    debugLog('INF', 'USB', `AML set: enabled=${enabled}, idle=${requirePriorIdleMs}ms, duration=${durationMs ?? 0}ms, excluded=[${excludedPositions.join(',')}]`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setAutoLayer failed: ${e.message}`);
    return false;
  }
}

export async function getHoldTapPositions(behaviorId: number): Promise<{ positions: number[]; hasRuntimeOverride: boolean } | null> {
  try {
    const resp = await sendRequest({ behaviors: { getHoldTapPositions: { behaviorId } } });
    const details = resp.behaviors?.getHoldTapPositions;
    if (!details) return null;
    return {
      positions: details.positions ?? [],
      hasRuntimeOverride: details.hasRuntimeOverride ?? false,
    };
  } catch (e: any) {
    debugLog('ERR', 'USB', `getHoldTapPositions failed: ${e.message}`);
    return null;
  }
}

export async function setHoldTapPositions(behaviorId: number, positions: number[], clearOverride: boolean = false): Promise<boolean> {
  try {
    const resp = await sendRequest({ behaviors: { setHoldTapPositions: { behaviorId, positions, clearOverride } } });
    // The firmware answers a rejected write (1=INVALID, 2=STORAGE) with the
    // `err` arm of the result oneof rather than an RPC error, so a reply alone
    // is not success.
    const err = resp.behaviors?.setHoldTapPositions?.err;
    if (err) {
      debugLog('ERR', 'USB', `setHoldTapPositions rejected by device: ${err === 1 ? 'INVALID' : err === 2 ? 'STORAGE' : `code ${err}`}`);
      return false;
    }
    debugLog('INF', 'USB', `hold-tap positions set for behavior ${behaviorId}: clear=${clearOverride}, positions=[${positions.join(',')}]`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setHoldTapPositions failed: ${e.message}`);
    return false;
  }
}

// Hold-tap "flavor" (decision algorithm) runtime override. 0-3, matching
// firmware's enum flavor / the devicetree flavor property's enum order:
// 0=hold-preferred, 1=balanced, 2=tap-preferred, 3=tap-unless-interrupted.
export async function getHoldTapFlavor(behaviorId: number): Promise<{ flavor: number; hasRuntimeOverride: boolean } | null> {
  try {
    const resp = await sendRequest({ behaviors: { getHoldTapFlavor: { behaviorId } } });
    const details = resp.behaviors?.getHoldTapFlavor;
    if (!details) return null;
    return {
      flavor: details.flavor ?? 0,
      hasRuntimeOverride: details.hasRuntimeOverride ?? false,
    };
  } catch (e: any) {
    debugLog('ERR', 'USB', `getHoldTapFlavor failed: ${e.message}`);
    return null;
  }
}

export async function setHoldTapFlavor(behaviorId: number, flavor: number, clearOverride: boolean = false): Promise<boolean> {
  try {
    const resp = await sendRequest({ behaviors: { setHoldTapFlavor: { behaviorId, flavor, clearOverride } } });
    const err = resp.behaviors?.setHoldTapFlavor?.err;
    if (err) {
      debugLog('ERR', 'USB', `setHoldTapFlavor rejected by device: ${err === 1 ? 'INVALID' : err === 2 ? 'STORAGE' : `code ${err}`}`);
      return false;
    }
    debugLog('INF', 'USB', `hold-tap flavor set for behavior ${behaviorId}: clear=${clearOverride}, flavor=${flavor}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setHoldTapFlavor failed: ${e.message}`);
    return false;
  }
}

export async function getPrecisionScale(): Promise<{ numerator: number; denominator: number } | null> {
  try {
    const resp = await sendRequest({ pointing: { getPrecisionScale: {} } });
    return resp.pointing?.getPrecisionScale?.precision || null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getPrecisionScale failed: ${e.message}`);
    return null;
  }
}

export async function setPrecisionScale(numerator: number, denominator: number): Promise<boolean> {
  try {
    await sendRequest({ pointing: { setPrecisionScale: { precision: { numerator, denominator } } } });
    debugLog('INF', 'USB', `Precision set: ${numerator}/${denominator}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setPrecisionScale failed: ${e.message}`);
    return false;
  }
}

export async function getSpeedScale(): Promise<{ numerator: number; denominator: number } | null> {
  try {
    const resp = await sendRequest({ pointing: { getSpeedScale: {} } });
    return resp.pointing?.getSpeedScale?.speed || null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getSpeedScale failed: ${e.message}`);
    return null;
  }
}

export async function setSpeedScale(numerator: number, denominator: number): Promise<boolean> {
  try {
    await sendRequest({ pointing: { setSpeedScale: { speed: { numerator, denominator } } } });
    debugLog('INF', 'USB', `Speed set: ${numerator}/${denominator}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setSpeedScale failed: ${e.message}`);
    return false;
  }
}

export async function getAccel(): Promise<{ enabled: boolean; maxMilli: number; threshold: number; range: number } | null> {
  try {
    const resp = await sendRequest({ pointing: { getAccel: {} } });
    return resp.pointing?.getAccel?.accel || null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getAccel failed: ${e.message}`);
    return null;
  }
}

export async function setAccel(enabled: boolean, maxMilli: number, threshold: number, range: number): Promise<boolean> {
  try {
    await sendRequest({ pointing: { setAccel: { accel: { enabled, maxMilli, threshold, range } } } });
    debugLog('INF', 'USB', `Accel set: enabled=${enabled}, max=${maxMilli}, threshold=${threshold}, range=${range}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setAccel failed: ${e.message}`);
    return false;
  }
}

export async function getInertia(): Promise<{ enabled: boolean; decayMilli: number; startSpeed: number } | null> {
  try {
    const resp = await sendRequest({ pointing: { getInertia: {} } });
    return resp.pointing?.getInertia?.inertia || null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getInertia failed: ${e.message}`);
    return null;
  }
}

export async function setInertia(enabled: boolean, decayMilli: number, startSpeed: number): Promise<boolean> {
  // A settings backup drops `enabled: false` (a proto3 default is not an own
  // property of the decoded message, so JSON.stringify skips it).
  enabled = !!enabled;
  try {
    await sendRequest({ pointing: { setInertia: { inertia: { enabled, decayMilli, startSpeed } } } });
    debugLog('INF', 'USB', `Inertia set: enabled=${enabled}, decay=${decayMilli}, startSpeed=${startSpeed}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setInertia failed: ${e.message}`);
    return false;
  }
}

export async function getDragScale(): Promise<{ enabled: boolean; numerator: number; denominator: number } | null> {
  try {
    const resp = await sendRequest({ pointing: { getDragScale: {} } });
    return resp.pointing?.getDragScale?.dragScale || null;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getDragScale failed: ${e.message}`);
    return null;
  }
}

export async function setDragScale(enabled: boolean, numerator: number, denominator: number): Promise<boolean> {
  enabled = !!enabled; // see setInertia
  try {
    await sendRequest({ pointing: { setDragScale: { dragScale: { enabled, numerator, denominator } } } });
    debugLog('INF', 'USB', `Drag scale set: enabled=${enabled}, ratio=${numerator}/${denominator}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setDragScale failed: ${e.message}`);
    return false;
  }
}

// Per-output-device gesture binding override. Flattened per (endpoint,
// direction): index = endpointIndex*4 + direction (0=up,1=down,2=left,3=right).
// endpointIndex is zmk_endpoint_instance_to_index (NONE=0, USB=1, BT profile
// N=2+N). hasOverride[i]=false means that slot falls back to the shared/DT
// default gesture binding.
export interface GestureBindingValue { behaviorId: number; param1: number; param2: number; }

// Best-effort label for a gesture override value, for display only (mirrors
// relabelBindings' 'kp' case). Requires ensureBehaviorsLoaded() to have run
// for the behavior name to be known; falls back to a generic id otherwise.
export function gestureBindingLabel(v: GestureBindingValue): string {
  const name = getBehaviorDisplayName(v.behaviorId) ?? '';
  if (name === 'Key Press' || name === 'kp') {
    return hidToLabel(v.param1);
  }
  if (name === 'None' || name === 'none') {
    return '---';
  }
  return name || `#${v.behaviorId}`;
}

export async function getGestureConfig(): Promise<{ enabled: boolean; hasOverride: boolean[]; overrides: GestureBindingValue[]; endpointCount: number; activeEndpoint: number } | null> {
  try {
    const resp = await sendRequest({ pointing: { getGestureConfig: {} } });
    const g = resp.pointing?.getGestureConfig;
    if (!g) return null;
    return {
      enabled: g.enabled ?? false,
      hasOverride: g.hasOverride ?? [],
      overrides: (g.overrides ?? []).map((o: any) => ({
        behaviorId: o.behaviorId ?? 0, param1: o.param1 ?? 0, param2: o.param2 ?? 0,
      })),
      endpointCount: g.endpointCount ?? 0,
      activeEndpoint: g.activeEndpoint ?? 0,
    };
  } catch (e: any) {
    debugLog('ERR', 'USB', `getGestureConfig failed: ${e.message}`);
    return null;
  }
}

export async function setGestureEnabled(enabled: boolean): Promise<boolean> {
  try {
    await sendRequest({ pointing: { setGestureEnabled: { enabled } } });
    debugLog('INF', 'USB', `Gesture overrides enabled=${enabled}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setGestureEnabled failed: ${e.message}`);
    return false;
  }
}

export async function setGestureBinding(endpointIndex: number, direction: number, clear: boolean, binding?: GestureBindingValue): Promise<boolean> {
  try {
    await sendRequest({
      pointing: {
        setGestureBinding: {
          endpointIndex, direction, clear,
          binding: binding ?? { behaviorId: 0, param1: 0, param2: 0 },
        },
      },
    });
    debugLog('INF', 'USB', `Gesture binding set: endpoint=${endpointIndex} direction=${direction} clear=${clear}`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setGestureBinding failed: ${e.message}`);
    return false;
  }
}

// Per-output-device keymap overlay. osMap is indexed by
// zmk_endpoint_instance_to_index (NONE=0, USB=1, BT profile N=2+N); each
// entry is a layer id activated on top of the shared keymap when that
// endpoint is selected (0 = no overlay, shared keymap only).
export async function getOsConfig(): Promise<{ enabled: boolean; osMap: number[]; endpointCount: number; activeEndpoint: number; activeOs: number } | null> {
  try {
    const resp = await sendRequest({ core: { getOsConfig: true } });
    const c = resp.core?.getOsConfig;
    if (!c) return null;
    return {
      enabled: c.enabled ?? false,
      osMap: c.osMap ?? [],
      endpointCount: c.endpointCount ?? 0,
      activeEndpoint: c.activeEndpoint ?? 0,
      activeOs: c.activeOs ?? 0,
    };
  } catch (e: any) {
    debugLog('ERR', 'USB', `getOsConfig failed: ${e.message}`);
    return null;
  }
}

export async function setOsConfig(enabled: boolean, osMap: number[]): Promise<boolean> {
  try {
    await sendRequest({ core: { setOsConfig: { enabled, osMap } } });
    debugLog('INF', 'USB', `OS config set: enabled=${enabled}, map=[${osMap.join(',')}]`);
    return true;
  } catch (e: any) {
    debugLog('ERR', 'USB', `setOsConfig failed: ${e.message}`);
    return false;
  }
}

// Hold-tap behaviors with positional gating (hold-trigger-key-positions),
// defined in config/monokey.keymap. Resolved to a behaviorId by name at
// runtime since local IDs aren't stable identifiers we can hardcode.
export const POSITIONAL_HOLD_TAP_NAMES = ['mt_shift_z', 'lt6_j'] as const;

// Every hold-tap behavior instance in this keymap, and how it's identified
// to Studio: &mt/&lt report their built-in display-name, the project's own
// custom instances (config/monokey.keymap) have no display-name set so
// Studio falls back to their devicetree node label.
export const FLAVOR_HOLD_TAP_NAMES = ['Mod-Tap', 'Layer-Tap', 'mt_shift', 'lt6_j', 'mt_shift_z'] as const;

// Asks the device rather than behaviorCache: ids can be renumbered by a
// settings_reset, which is exactly when a backup gets restored, and the cache
// outlives the connection. A stale id would write to another behavior.
async function readHoldTapIds(): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  const missing = new Set<string>(FLAVOR_HOLD_TAP_NAMES);
  for (const id of await listBehaviors()) {
    if (missing.size === 0) break;
    try {
      const resp = await sendRequest({ behaviors: { getBehaviorDetails: { behaviorId: id } } });
      const name = resp.behaviors?.getBehaviorDetails?.displayName;
      if (missing.delete(name)) ids.set(name, id);
    } catch (e: any) {
      debugLog('WRN', 'USB', `getBehaviorDetails(${id}) failed: ${e.message}`);
    }
  }
  return ids;
}

// The overrides with the name of each behavior, for a backup. Without a name
// (hasAllGestureNames) an override cannot be restored: the number alone means
// another behavior once the device has renumbered them.
async function collectGestureConfig(): Promise<DeviceSettingsSnapshot['gestureConfig'] | null> {
  const epoch = connectionEpoch;
  const named = await ensureBehaviorsLoaded();
  const config = await getGestureConfig();
  // Names and numbers from two different connections do not belong together.
  if (!config || !named || epoch !== connectionEpoch) return config;
  return {
    ...config,
    overrides: config.overrides.map((o, i) => {
      const behaviorName = config.hasOverride[i] ? getBehaviorDisplayName(o.behaviorId) : undefined;
      return behaviorName === undefined ? o : { ...o, behaviorName };
    }),
  };
}

export function hasAllGestureNames(snapshot: DeviceSettingsSnapshot): boolean {
  const g = snapshot.gestureConfig;
  return !g || g.hasOverride.every((has, i) => !has || g.overrides[i]?.behaviorName !== undefined);
}

// Restores the per-output gestures by behavior name and returns the slots
// (endpoint * 4 + direction) it left alone: the backup has no name for them
// (made up to v0.38.81), this firmware has no such behavior, or its behaviors
// could not be read. The firmware stores any number it is given and reports
// success, so a doubtful one must not be sent.
async function applyGestureConfig(
  config: NonNullable<DeviceSettingsSnapshot['gestureConfig']>,
  remember: (label: string, action: Promise<boolean>) => Promise<boolean>,
): Promise<number[]> {
  const skipped: number[] = [];
  const directions = 4;
  await remember('gesture enabled', setGestureEnabled(config.enabled));
  for (let i = 0; i < config.hasOverride.length; i++) {
    const endpointIndex = Math.floor(i / directions);
    const direction = i % directions;
    const label = `gesture ${endpointIndex}:${direction}`;
    if (!config.hasOverride[i]) {
      await remember(label, setGestureBinding(endpointIndex, direction, true));
      continue;
    }
    const saved = config.overrides[i];
    const name = saved?.behaviorName;
    // Asked per slot: the device may have been replugged since the last one.
    const behaviorId = name !== undefined && await ensureBehaviorsLoaded() ? behaviorIdByName(name) : undefined;
    if (behaviorId === undefined) {
      skipped.push(i);
      await remember(`${label} (${name === undefined ? `the backup has only the number ${saved?.behaviorId}` : `behavior "${name}" not found on this device`})`, Promise.resolve(false));
      continue;
    }
    await remember(label, setGestureBinding(endpointIndex, direction, false, { behaviorId, param1: saved.param1, param2: saved.param2 }));
  }
  return skipped;
}

async function collectHoldTaps(): Promise<NonNullable<DeviceSettingsSnapshot['holdTaps']>> {
  const ids = await readHoldTapIds();
  const holdTaps: NonNullable<DeviceSettingsSnapshot['holdTaps']> = [];
  for (const name of FLAVOR_HOLD_TAP_NAMES) {
    const id = ids.get(name);
    if (id === undefined) {
      debugLog('WRN', 'USB', `Hold-tap "${name}" not found on the device: not in this backup`);
      continue;
    }
    const entry: (typeof holdTaps)[number] = { name };
    if ((POSITIONAL_HOLD_TAP_NAMES as readonly string[]).includes(name)) {
      const p = await getHoldTapPositions(id);
      if (p) entry.positions = p.hasRuntimeOverride ? p.positions : null;
      else debugLog('WRN', 'USB', `Hold-tap "${name}" positions could not be read: not in this backup`);
    }
    const f = await getHoldTapFlavor(id);
    if (f) entry.flavor = f.hasRuntimeOverride ? f.flavor : null;
    else debugLog('WRN', 'USB', `Hold-tap "${name}" flavor could not be read: not in this backup`);
    if (entry.positions !== undefined || entry.flavor !== undefined) holdTaps.push(entry);
  }
  return holdTaps;
}

// False when a backup lacks any of the Timing tab's hold-tap settings, so
// Export can say so instead of handing over a silently partial file.
export function hasAllHoldTaps(snapshot: DeviceSettingsSnapshot): boolean {
  return FLAVOR_HOLD_TAP_NAMES.every(name => {
    const entry = snapshot.holdTaps?.find(h => h.name === name);
    return entry?.flavor !== undefined &&
      (entry.positions !== undefined || !(POSITIONAL_HOLD_TAP_NAMES as readonly string[]).includes(name));
  });
}

type SlotProfile = NonNullable<DeviceSettingsSnapshot['trackballProfiles']>['profiles'][number];

// What a backup lacks of the trackball settings. emptySlots: outputs that could
// not be selected (usually Bluetooth without its host), when all were asked
// for. incomplete: anything else that could not be read.
export function trackballGaps(snapshot: DeviceSettingsSnapshot, allSlots: boolean): { emptySlots: number[]; incomplete: boolean } {
  const complete = (p?: SlotProfile) =>
    !!(p?.sensitivity && p.precisionScale && p.speedScale && p.accel && p.inertia && p.dragScale);
  const profiles = snapshot.trackballProfiles?.profiles ?? [];
  const noAml = !snapshot.trackball?.autoLayer;
  if (!allSlots) return { emptySlots: [], incomplete: noAml || !(profiles.some(complete) || complete(snapshot.trackball)) };
  const { usbSlots, bluetoothProfiles } = snapshot;
  if (!usbSlots || !bluetoothProfiles || profiles.length !== usbSlots.slots.length + bluetoothProfiles.profiles.length) {
    return { emptySlots: [], incomplete: true };
  }
  const isEmpty = (p: SlotProfile) => Object.keys(p).length === 0;
  return {
    emptySlots: profiles.flatMap((p, n) => (isEmpty(p) ? [n] : [])),
    incomplete: noAml || profiles.some(p => !isEmpty(p) && !complete(p)),
  };
}

const setActiveOutput = (endpoint: number): Promise<boolean> => endpoint < USB_SLOT_COUNT
  ? setActiveUsbSlot(endpoint)
  : setActiveBleProfile(endpoint - USB_SLOT_COUNT);

// Both configs report the output in use, but firmware built without the OS
// profile (the dongle) answers getOsConfig with zeros instead of an error: no
// endpoints means no answer, not "USB 0".
type EndpointReport = { endpointCount?: number; activeEndpoint?: number } | null | undefined;
export const activeOutputOf = (...reports: EndpointReport[]): number | undefined =>
  reports.find(r => (r?.endpointCount ?? 0) > 0)?.activeEndpoint;

export const getActiveOutput = async (): Promise<number | undefined> =>
  activeOutputOf(await getOsConfig()) ?? activeOutputOf(await getGestureConfig());

// The output in use, plus the slot each of USB and Bluetooth has selected: the
// one not in use is remembered by the device too, and a scan moves both.
interface OutputSelection { active?: number; usb?: number; bt?: number }
export const getOutputSelection = async (): Promise<OutputSelection> => ({
  active: await getActiveOutput(),
  usb: (await getUsbSlots())?.activeIndex,
  bt: (await getBleProfiles())?.activeIndex,
});
export async function restoreOutputSelection({ active, usb, bt }: OutputSelection): Promise<boolean> {
  if (active === undefined) {
    debugLog('ERR', 'USB', 'Could not determine the original active output; left on the last one used. Check the active USB slot / BLE profile on the device.');
    return false;
  }
  if (active < USB_SLOT_COUNT) {
    if (bt !== undefined && bt < 5) await setActiveBleProfile(bt); // 5 is Studio's own hidden profile
    // With nothing connected the device reports 0, whatever slot is selected.
    return setActiveUsbSlot(usb ?? active);
  }
  if (usb !== undefined) await setActiveUsbSlot(usb);
  return setActiveOutput(active);
}

// Trackball reads and writes go to the output really in use. Selecting a
// Bluetooth profile whose host is not connected succeeds, but the keyboard
// stays on USB: without this check its values would be another output's, and a
// restore would overwrite that one.
export async function reachOutput(endpoint: number): Promise<boolean> {
  if (!(await setActiveOutput(endpoint))) return false;
  const actual = await getActiveOutput();
  if (actual === endpoint) return true;
  debugLog('WRN', 'USB', `Output ${endpointLabel(endpoint)} is not available (not connected?): its trackball settings are skipped`);
  return false;
}

// Moves to an output and stays there, or puts everything back and says false.
export async function selectOutput(endpoint: number): Promise<boolean> {
  const original = await getOutputSelection();
  if (original.active === endpoint) return true;
  // Neither the move nor the way back could be checked.
  if (original.active === undefined) return false;
  if (await reachOutput(endpoint)) return true;
  await restoreOutputSelection(original);
  return false;
}

// Writes only what differs: each set is a flash write on the device.
async function applyHoldTaps(
  holdTaps: NonNullable<DeviceSettingsSnapshot['holdTaps']>,
  remember: (label: string, action: Promise<boolean>) => Promise<boolean>,
): Promise<void> {
  const ids = await readHoldTapIds();
  for (const { name, positions, flavor } of holdTaps) {
    const id = ids.get(name);
    if (id === undefined) {
      await remember(`hold-tap ${name} (not on this device)`, Promise.resolve(false));
      continue;
    }
    if (positions !== undefined) {
      const now = await getHoldTapPositions(id);
      const wanted = positions === null ? null : [...positions].sort((a, b) => a - b).join(',');
      const current = now?.hasRuntimeOverride ? [...now.positions].sort((a, b) => a - b).join(',') : null;
      if (!now || wanted !== current) {
        await remember(`hold-tap ${name} positions`, setHoldTapPositions(id, positions ?? [], positions === null));
      }
    }
    if (flavor !== undefined) {
      const now = await getHoldTapFlavor(id);
      const current = now?.hasRuntimeOverride ? now.flavor : null;
      if (!now || flavor !== current) {
        await remember(`hold-tap ${name} flavor`, setHoldTapFlavor(id, flavor ?? 0, flavor === null));
      }
    }
  }
}

function stripCursor(sensitivity: { cpi: number; cursorNum: number; cursorDen: number; scrollNum: number; scrollDen: number; scrollInverted: boolean }): SensitivitySnapshot {
  return { cpi: sensitivity.cpi, scrollNum: sensitivity.scrollNum, scrollDen: sensitivity.scrollDen, scrollInverted: sensitivity.scrollInverted };
}

export async function collectDeviceSettingsSnapshot(options?: { includeAllSlotProfiles?: boolean }): Promise<DeviceSettingsSnapshot> {
  const snapshot: DeviceSettingsSnapshot = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
  };

  if (!isConnected()) {
    debugLog('WRN', 'USB', 'Device settings snapshot skipped: no device connected');
    return snapshot;
  }

  // The trackball and hold-tap reads and the per-slot cycling below are all
  // secured RPCs. If the device can't be unlocked, every switch would silently
  // fail and leave the snapshot full of empty {} entries.
  let includeAllSlotProfiles = options?.includeAllSlotProfiles ?? true;
  if (!isUnlocked() && !(await requestUnlock())) {
    debugLog('WRN', 'USB', 'Device is locked: some settings will be missing from this backup');
    includeAllSlotProfiles = false;
  }

  const [
    device,
    tappingTerm,
    bluetoothProfiles,
    usbSlots,
    sensitivity,
    autoLayer,
    precisionScale,
    speedScale,
    accel,
    inertia,
    dragScale,
    osConfig,
    keyRepeat,
  ] = await Promise.all([
    getDeviceInfo(),
    getTappingTerm(),
    getBleProfiles(),
    getUsbSlots(),
    getSensitivity(),
    getAutoLayer(),
    getPrecisionScale(),
    getSpeedScale(),
    getAccel(),
    getInertia(),
    getDragScale(),
    getOsConfig(),
    getKeyRepeatEnabled(),
  ]);

  if (device) snapshot.device = device;
  if (tappingTerm !== null) snapshot.tappingTerm = tappingTerm;
  if (keyRepeat !== null) snapshot.keyRepeat = keyRepeat;
  const holdTaps = await collectHoldTaps();
  if (holdTaps.length > 0) snapshot.holdTaps = holdTaps;
  const gestureConfig = await collectGestureConfig();
  if (bluetoothProfiles) snapshot.bluetoothProfiles = bluetoothProfiles;
  if (usbSlots) snapshot.usbSlots = usbSlots;
  // Trackball settings belong to an output slot. Without the full scan only the
  // active one is known: file it under its number, so a restore cannot put it
  // on another output. Slot numbers need both lists; short of that, keep the
  // values without a slot rather than lose them.
  const activeEndpoint = activeOutputOf(osConfig, gestureConfig);
  const slotCount = usbSlots && bluetoothProfiles ? usbSlots.slots.length + bluetoothProfiles.profiles.length : 0;
  const activeSlotOnly = !includeAllSlotProfiles && activeEndpoint !== undefined && activeEndpoint < slotCount;
  const perSlot = activeSlotOnly || (includeAllSlotProfiles && !!(usbSlots || bluetoothProfiles));
  if (sensitivity || autoLayer || precisionScale || speedScale || accel || inertia || dragScale) {
    snapshot.trackball = {};
    if (sensitivity && !perSlot) snapshot.trackball.sensitivity = stripCursor(sensitivity);
    if (autoLayer) snapshot.trackball.autoLayer = autoLayer;
    if (precisionScale && !perSlot) snapshot.trackball.precisionScale = precisionScale;
    if (speedScale && !perSlot) snapshot.trackball.speedScale = speedScale;
    if (accel && !perSlot) snapshot.trackball.accel = accel;
    if (inertia && !perSlot) snapshot.trackball.inertia = inertia;
    if (dragScale && !perSlot) snapshot.trackball.dragScale = dragScale;
  }

  if (activeSlotOnly) {
    const active: SlotProfile = {
      ...(sensitivity && { sensitivity: stripCursor(sensitivity) }),
      ...(precisionScale && { precisionScale }),
      ...(speedScale && { speedScale }),
      ...(accel && { accel }),
      ...(inertia && { inertia }),
      ...(dragScale && { dragScale }),
    };
    if (Object.keys(active).length > 0) {
      const profiles = Array.from({ length: slotCount }, (_, n): SlotProfile => (n === activeEndpoint ? active : {}));
      snapshot.trackballProfiles = { conductorSlotCount: slotCount, profiles };
    }
  }

  if (includeAllSlotProfiles && (usbSlots || bluetoothProfiles)) {
    const usbCount = usbSlots?.slots?.length ?? 0;
    const btCount = bluetoothProfiles?.profiles?.length ?? 0;
    const total = usbCount + btCount;
    const profiles: NonNullable<DeviceSettingsSnapshot['trackballProfiles']>['profiles'] = [];
    const original = { active: activeEndpoint, usb: usbSlots?.activeIndex, bt: bluetoothProfiles?.activeIndex };

    for (let slotIndex = 0; slotIndex < total; slotIndex++) {
      const selected = await reachOutput(slotIndex);
      if (!selected) {
        profiles[slotIndex] = {};
        continue;
      }
      const [slotSensitivity, slotPrecisionScale, slotSpeedScale, slotAccel, slotInertia, slotDragScale] = await Promise.all([
        getSensitivity(),
        getPrecisionScale(),
        getSpeedScale(),
        getAccel(),
        getInertia(),
        getDragScale(),
      ]);
      profiles[slotIndex] = {};
      if (slotSensitivity) profiles[slotIndex].sensitivity = stripCursor(slotSensitivity);
      if (slotPrecisionScale) profiles[slotIndex].precisionScale = slotPrecisionScale;
      if (slotSpeedScale) profiles[slotIndex].speedScale = slotSpeedScale;
      if (slotAccel) profiles[slotIndex].accel = slotAccel;
      if (slotInertia) profiles[slotIndex].inertia = slotInertia;
      if (slotDragScale) profiles[slotIndex].dragScale = slotDragScale;
    }

    await restoreOutputSelection(original);

    snapshot.trackballProfiles = {
      conductorSlotCount: total,
      profiles,
    };
  }

  if (osConfig) snapshot.osConfig = osConfig;
  if (gestureConfig) snapshot.gestureConfig = gestureConfig;

  debugLog('INF', 'USB', 'Device settings snapshot collected');
  return snapshot;
}

// skippedGestures: see applyGestureConfig. skippedSlots: outputs whose trackball
// settings were not restored because they could not be selected.
export async function applyDeviceSettingsSnapshot(snapshot: DeviceSettingsSnapshot): Promise<{ ok: boolean; skippedGestures: number[]; skippedSlots: number[] }> {
  if (!isConnected()) {
    debugLog('WRN', 'USB', 'Device settings import skipped: no device connected');
    return { ok: false, skippedGestures: [], skippedSlots: [] };
  }
  if (!isUnlocked() && !(await requestUnlock())) {
    debugLog('ERR', 'USB', 'Device settings import failed: device is locked');
    return { ok: false, skippedGestures: [], skippedSlots: [] };
  }

  let ok = true;
  const skippedSlots: number[] = [];
  const remember = async (label: string, action: Promise<boolean>) => {
    const result = await action;
    if (!result) {
      ok = false;
      debugLog('WRN', 'USB', `Device settings import step failed: ${label}`);
    }
    return result;
  };

  if (snapshot.tappingTerm !== undefined) {
    await remember('tapping term', setTappingTerm(snapshot.tappingTerm));
  }

  if (snapshot.holdTaps) await applyHoldTaps(snapshot.holdTaps, remember);

  // The device saves this one itself, to flash: write only a change.
  if (snapshot.keyRepeat !== undefined && await getKeyRepeatEnabled() !== snapshot.keyRepeat) {
    await remember('key repeat', setKeyRepeatEnabled(snapshot.keyRepeat));
  }

  if (snapshot.bluetoothProfiles?.profiles) {
    for (let i = 0; i < snapshot.bluetoothProfiles.profiles.length; i++) {
      const name = snapshot.bluetoothProfiles.profiles[i]?.name;
      if (name === undefined) continue;
      if (isBleAddressPlaceholderName(name)) {
        debugLog('INF', 'USB', `BT profile ${i} has no name in the backup (only its address) -- nothing to restore`);
        continue;
      }
      await remember(`BT profile ${i} name`, setBleProfileName(i, name));
    }
  }

  if (snapshot.usbSlots?.slots) {
    for (let i = 0; i < snapshot.usbSlots.slots.length; i++) {
      const name = snapshot.usbSlots.slots[i]?.name;
      if (name !== undefined) await remember(`USB slot ${i} name`, setUsbSlotName(i, name));
    }
    if (snapshot.usbSlots.activeIndex !== undefined) {
      debugLog('WRN', 'USB', 'USB active slot is recorded in the JSON, but current firmware has no RPC to restore it');
    }
  }

  const trackball = snapshot.trackball;
  const trackballProfiles = snapshot.trackballProfiles;
  const hasTrackballProfiles = !!trackballProfiles?.profiles?.length;
  if (!hasTrackballProfiles && trackball?.sensitivity) {
    const s = trackball.sensitivity;
    await remember('trackball sensitivity', setSensitivity(s.cpi, s.scrollNum, s.scrollDen, s.scrollInverted));
  }
  if (trackball?.autoLayer) {
    const a = trackball.autoLayer;
    await remember('AML', setAutoLayer(a.enabled, a.requirePriorIdleMs, a.excludedPositions, a.motionThreshold, a.durationMs));
  }
  if (!hasTrackballProfiles && trackball?.precisionScale) {
    const p = trackball.precisionScale;
    await remember('precision scale', setPrecisionScale(p.numerator, p.denominator));
  }
  if (!hasTrackballProfiles && trackball?.speedScale) {
    const s = trackball.speedScale;
    await remember('speed scale', setSpeedScale(s.numerator, s.denominator));
  }
  if (!hasTrackballProfiles && trackball?.accel) {
    const a = trackball.accel;
    await remember('accel', setAccel(a.enabled, a.maxMilli, a.threshold, a.range));
  }
  if (!hasTrackballProfiles && trackball?.inertia) {
    const i = trackball.inertia;
    await remember('inertia', setInertia(i.enabled, i.decayMilli, i.startSpeed));
  }
  if (!hasTrackballProfiles && trackball?.dragScale) {
    const d = trackball.dragScale;
    await remember('drag scale', setDragScale(d.enabled, d.numerator, d.denominator));
  }

  if (trackballProfiles?.profiles?.length) {
    const usbCount = snapshot.usbSlots?.slots?.length ?? 0;
    const btCount = snapshot.bluetoothProfiles?.profiles?.length ?? 0;
    const total = Math.min(trackballProfiles.profiles.length, usbCount + btCount);
    // Back to the output in use now, not the one in use when it was exported.
    const original = await getOutputSelection();
    let current = original.active;
    let switched = false;

    for (let slotIndex = 0; slotIndex < total; slotIndex++) {
      // Nothing saved for this slot: don't switch the output for it.
      if (Object.keys(trackballProfiles.profiles[slotIndex] ?? {}).length === 0) continue;
      if (current !== slotIndex) {
        current = undefined;
        switched = true;
        if (!(await remember(`select ${endpointLabel(slotIndex)}`, reachOutput(slotIndex)))) {
          skippedSlots.push(slotIndex);
          continue;
        }
        current = slotIndex;
      }
      const profile = trackballProfiles.profiles[slotIndex];
      if (profile?.sensitivity) {
        const s = profile.sensitivity;
        await remember(`trackball sensitivity ${slotIndex}`, setSensitivity(s.cpi, s.scrollNum, s.scrollDen, s.scrollInverted));
      }
      if (profile?.precisionScale) {
        const p = profile.precisionScale;
        await remember(`precision scale ${slotIndex}`, setPrecisionScale(p.numerator, p.denominator));
      }
      if (profile?.speedScale) {
        const s = profile.speedScale;
        await remember(`speed scale ${slotIndex}`, setSpeedScale(s.numerator, s.denominator));
      }
      if (profile?.accel) {
        const a = profile.accel;
        await remember(`accel ${slotIndex}`, setAccel(a.enabled, a.maxMilli, a.threshold, a.range));
      }
      if (profile?.inertia) {
        const i = profile.inertia;
        await remember(`inertia ${slotIndex}`, setInertia(i.enabled, i.decayMilli, i.startSpeed));
      }
      if (profile?.dragScale) {
        const d = profile.dragScale;
        await remember(`drag scale ${slotIndex}`, setDragScale(d.enabled, d.numerator, d.denominator));
      }
      await remember(`save pointing ${slotIndex}`, saveChanges());
    }

    if (switched) await remember('return to the active output', restoreOutputSelection(original));
  }

  if (snapshot.osConfig) {
    await remember('per-device keymap overlay', setOsConfig(snapshot.osConfig.enabled, snapshot.osConfig.osMap));
  }

  const skippedGestures = snapshot.gestureConfig ? await applyGestureConfig(snapshot.gestureConfig, remember) : [];

  if (
    snapshot.tappingTerm !== undefined ||
    trackball?.autoLayer ||
    (!hasTrackballProfiles && (trackball?.sensitivity || trackball?.precisionScale || trackball?.speedScale || trackball?.accel || trackball?.inertia || trackball?.dragScale))
  ) {
    await remember('save changes', saveChanges());
  }

  debugLog(ok ? 'INF' : 'WRN', 'USB', ok ? 'Device settings imported' : 'Device settings import completed with warnings');
  return { ok, skippedGestures, skippedSlots };
}

// --- Macro RPC ---

export interface DeviceMacroSummary {
  id: number;
  name: string;
  stepCount: number;
}

export interface DeviceMacroStep {
  action: 'keyPress' | 'keyRelease' | 'waitMs';
  value: number;
}

export interface DeviceMacroData {
  id: number;
  name: string;
  steps: DeviceMacroStep[];
  waitMs?: number;
  tapMs?: number;
}

export async function listAllMacros(): Promise<{ macros: DeviceMacroSummary[]; maxMacros: number } | null> {
  try {
    const resp = await sendRequest({ macros: { listAllMacros: true } });
    const data = resp.macros?.listAllMacros;
    if (!data) return null;
    const macros = (data.macros || []).map((m: any) => ({
      id: m.id ?? 0,
      name: m.name ?? '',
      stepCount: m.stepCount ?? 0,
    }));
    debugLog('INF', 'USB', `listAllMacros: ${macros.length} macros (max ${data.maxMacros})`);
    return { macros, maxMacros: data.maxMacros ?? 16 };
  } catch (e: any) {
    debugLog('ERR', 'USB', `listAllMacros failed: ${e.message}`);
    return null;
  }
}

export async function getMacroData(macroId: number): Promise<DeviceMacroData | null> {
  try {
    const resp = await sendRequest({ macros: { getMacroData: { macroId } } });
    const data = resp.macros?.getMacroData;
    if (!data) {
      debugLog('WRN', 'USB', `getMacroData(${macroId}): no response`);
      return null;
    }
    // oneof: check macro field first (protobufjs may show err=0 as default)
    const macro = data.macro;
    if (!macro) {
      debugLog('WRN', 'USB', `getMacroData(${macroId}) error: ${data.err}`);
      return null;
    }
    const steps: DeviceMacroStep[] = (macro.steps || []).map((s: any) => {
      const actionType = s.actionType ?? 1;
      const value = s.value ?? 0;
      if (actionType === 2) return { action: 'keyRelease' as const, value };
      if (actionType === 3) return { action: 'waitMs' as const, value };
      return { action: 'keyPress' as const, value };
    });
    // Never log the steps: a macro may type a password, and people paste this
    // console into bug reports.
    debugLog('INF', 'USB', `getMacroData(${macroId}): "${macro.name}", ${steps.length} steps`);
    return { id: macro.id ?? macroId, name: macro.name ?? '', steps, waitMs: macro.waitMs ?? 0, tapMs: macro.tapMs ?? 0 };
  } catch (e: any) {
    debugLog('ERR', 'USB', `getMacroData failed: ${e.message}`);
    return null;
  }
}

export async function setMacro(macroId: number, name: string, steps: DeviceMacroStep[], timing?: { waitMs: number; tapMs: number }): Promise<boolean> {
  const protoSteps = steps.map(s => {
    const actionType = s.action === 'keyRelease' ? 2 : s.action === 'waitMs' ? 3 : 1;
    return { actionType, value: s.value };
  });
  // set_macro synchronously does a settings_save_one() NVS write on the
  // firmware side (same as saveChanges), which can exceed the default 5s
  // USB timeout once the NVS area holding up to 32 macro slots needs
  // garbage collection -- give it the same floor as saveChanges. In
  // practice the first attempt still sometimes times out even with this
  // floor (observed even right after a full settings_reset), so retry a
  // couple of times before giving up -- a manual re-click has reliably
  // succeeded in the past, so an automatic retry should too.
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const resp = await sendRequest({
        macros: { setMacro: { macro: { id: macroId, name, steps: protoSteps, waitMs: timing?.waitMs ?? 0, tapMs: timing?.tapMs ?? 0 } } }
      }, 20000);
      const result = resp.macros?.setMacro;
      if (result === 0 || result === 'SET_MACRO_RESP_OK') {
        debugLog('INF', 'USB', `setMacro(${macroId}): OK, ${steps.length} steps saved${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
        return true;
      }
      debugLog('WRN', 'USB', `setMacro(${macroId}) error: ${result}`);
      return false;
    } catch (e: any) {
      if (attempt < MAX_ATTEMPTS) {
        debugLog('WRN', 'USB', `setMacro(${macroId}) attempt ${attempt} failed: ${e.message}, retrying...`);
        continue;
      }
      debugLog('ERR', 'USB', `setMacro failed after ${MAX_ATTEMPTS} attempts: ${e.message}`);
      return false;
    }
  }
  return false;
}

let freeDeviceMacroSlots: number[] = [];
let macroNameToDeviceId: Record<string, number> = {};

export function getFreeMacroSlots(): number[] {
  return freeDeviceMacroSlots;
}

export async function claimFreeMacroSlot(): Promise<number | null> {
  if (!(await ensureMacroTableLoaded())) return null;
  return freeDeviceMacroSlots.shift() ?? null;
}

// Returns a device macro slot to the free pool immediately after it's
// cleared (deleting a macro), instead of requiring a fresh Read to notice
// it's free again -- without this, all 16 dynamic slots can appear
// exhausted (silently hiding "Write to Device" on any new macro) even right
// after the user deleted an old one to make room.
export function releaseMacroSlot(deviceId: number) {
  if (!freeDeviceMacroSlots.includes(deviceId)) freeDeviceMacroSlots.push(deviceId);
  for (const [name, id] of Object.entries(macroNameToDeviceId)) {
    if (id === deviceId) delete macroNameToDeviceId[name];
  }
}

export function registerMacroDeviceId(name: string, deviceId: number) {
  macroNameToDeviceId[name] = deviceId;
}

// What to remember about the slot a macro was just written to.
export function macroSlotRef(deviceId: number): { deviceId: number; deviceSlot?: string } {
  return { deviceId, deviceSlot: getBehaviorDisplayName(deviceId) };
}

// The slot that holds `macro` on the connected device, null when it is not
// there, or 'unknown' when the device could not be asked. Never goes by
// macro.deviceId alone: after a renumbering that is another macro's slot, and
// deleting or writing there destroys it. `macros` is the editor's list.
export async function findMacroSlot(
  macro: import('../types').Macro,
  macros: import('../types').Macro[],
): Promise<number | null | 'unknown'> {
  if (!(await ensureMacroTableLoaded())) return 'unknown';
  const byName = macroNameToDeviceId[macro.name];
  if (byName !== undefined) return byName;
  // Renamed in the editor since it was written: the slot still has the old
  // name. Not so if that name is another macro of the editor.
  const slot = macro.deviceSlot === undefined ? undefined : behaviorIdByName(macro.deviceSlot);
  if (slot === undefined || freeDeviceMacroSlots.includes(slot)) return null;
  const holds = Object.entries(macroNameToDeviceId).find(([, id]) => id === slot)?.[0];
  return holds !== undefined && !macros.some(m => m.name === holds) ? slot : null;
}

// Empties the macro's slot. True when the device no longer holds it.
export async function deleteMacroFromDevice(
  macro: import('../types').Macro,
  macros: import('../types').Macro[],
): Promise<boolean> {
  const slot = await findMacroSlot(macro, macros);
  if (slot === 'unknown') return false;
  if (slot === null) return true;
  if (!(await setMacro(slot, '', []))) return false;
  await saveChanges();
  releaseMacroSlot(slot);
  return true;
}

let macroTableEpoch = 0;

// Same contract as ensureBehaviorsLoaded, for the macro slots.
async function ensureMacroTableLoaded(): Promise<boolean> {
  if (!isConnected()) return macroTableEpoch > 0;
  if (!(await ensureBehaviorsLoaded())) return false; // slots are identified by behavior name
  if (macroTableEpoch !== connectionEpoch) await readMacrosFromDevice();
  return macroTableEpoch === connectionEpoch;
}

// Editor macro name -> slot id, or nothing when the ids on hand belong to an
// earlier connection.
function knownMacroSlots(): Record<string, number> {
  return !isConnected() || macroTableEpoch === connectionEpoch ? macroNameToDeviceId : {};
}

// Read the given slots back and confirm each holds real steps. A setMacro
// that was acknowledged but never landed (or a Write that skipped the macro
// step entirely) otherwise goes unnoticed until the key is pressed.
export async function verifyMacrosOnDevice(slots: Record<string, number>): Promise<string[]> {
  const missing: string[] = [];
  for (const [name, id] of Object.entries(slots)) {
    const data = await getMacroData(id);
    const real = !!data && data.steps.some(s => s.action !== 'waitMs' && s.value !== 0);
    if (!real) missing.push(name);
    debugLog(real ? 'INF' : 'ERR', 'USB', `Macro "${name}" slot ${id}: ${real ? `${data!.steps.length} steps on device` : 'EMPTY on device'}`);
  }
  return missing;
}

// Make sure every editor macro in `names` actually exists on the device
// before the keymap bindings that point at it are written. Without this a
// key bound to a macro that was never written (or was wiped by a factory
// reset and then restored only in the editor by an import) resolved to
// behavior 0 and failed with INVALID_BEHAVIOR -- and the keymap's own Write
// had no step that could fix it.
export async function ensureMacrosOnDevice(
  macros: import('../types').Macro[],
  names: Iterable<string>,
): Promise<{ assigned: Record<string, number>; failed: string[] }> {
  const assigned: Record<string, number> = {};
  const failed: string[] = [];
  const wanted = [...new Set(names)].filter(n => macros.some(m => m.name === n));
  if (wanted.length === 0) return { assigned, failed };

  // The slot table is only known after a Read; a connect alone leaves it
  // empty, so a stored deviceId cannot be trusted until the device has been
  // asked what is really in its slots.
  if (!(await ensureMacroTableLoaded())) {
    debugLog('ERR', 'USB', 'The macro slots could not be read from the device');
    return { assigned, failed: wanted };
  }

  for (const name of wanted) {
    if (macroNameToDeviceId[name] !== undefined) continue;
    const macro = macros.find(m => m.name === name)!;
    let slot: number | null = null;
    if (macro.deviceId !== undefined && freeDeviceMacroSlots.includes(macro.deviceId)) {
      // Its old slot is empty on the device (factory reset): reuse it so the
      // editor's deviceId stays valid.
      slot = macro.deviceId;
      freeDeviceMacroSlots = freeDeviceMacroSlots.filter(s => s !== slot);
    } else {
      slot = await claimFreeMacroSlot();
    }
    if (slot === null) {
      debugLog('ERR', 'USB', `Macro "${name}" is not on the device and no free macro slot is left`);
      failed.push(name);
      continue;
    }
    const wireSteps = computeMacroWireStepCount(macro);
    if (wireSteps > MAX_MACRO_WIRE_STEPS) {
      releaseMacroSlot(slot);
      debugLog('ERR', 'USB', `Macro "${name}" needs ${wireSteps} device steps, firmware allows ${MAX_MACRO_WIRE_STEPS}`);
      failed.push(name);
      continue;
    }
    debugLog('INF', 'USB', `Macro "${name}" is missing on the device -- writing it to slot ${slot} first`);
    const ok = await writeMacroToDevice(slot, macro);
    if (!ok) {
      releaseMacroSlot(slot);
      failed.push(name);
      continue;
    }
    registerMacroDeviceId(name, slot);
    assigned[name] = slot;
  }
  return { assigned, failed };
}

function isDynamicSlot(name: string): boolean {
  return /^m_dyn_\d+$/.test(name);
}

export async function readMacrosFromDevice(): Promise<import('../types').Macro[] | null> {
  try {
    const epoch = connectionEpoch;
    const result = await listAllMacros();
    if (!result) return null;
    if (result.macros.length === 0) {
      freeDeviceMacroSlots = [];
      macroNameToDeviceId = {};
      macroTableEpoch = epoch;
      return null;
    }

    const macros: import('../types').Macro[] = [];
    const freeSlots: number[] = [];
    // The firmware answers for every slot it lists, empty ones included, so
    // no data means the read failed. Such a slot is not known to be free, and
    // the macro in it is not known to be missing.
    let complete = true;

    for (const summary of result.macros) {
      const data = await getMacroData(summary.id);
      if (!data) {
        complete = false;
        continue;
      }

      if (isDynamicSlot(summary.name)) {
        const hasRealSteps = data.steps.some(s => s.action !== 'waitMs' && s.value !== 0);
        if (!hasRealSteps) {
          freeSlots.push(summary.id);
          debugLog('INF', 'USB', `Free macro slot: ${summary.name} (id=${summary.id})`);
          continue;
        }
      }

      const bindings: import('../types').MacroStep[] = [];
      for (const step of data.steps) {
        if (step.action === 'waitMs') {
          bindings.push({ action: 'macro_wait_time', ms: step.value });
        } else {
          const label = hidToLabel(step.value);
          const action = step.action === 'keyPress' ? 'macro_press' : 'macro_release';
          bindings.push({ action, behavior: 'kp', param: label });
        }
      }

      // Merge consecutive press+release of same key into tap
      const merged: import('../types').MacroStep[] = [];
      for (let i = 0; i < bindings.length; i++) {
        const cur = bindings[i];
        const next = bindings[i + 1];
        if (cur.action === 'macro_press' && next?.action === 'macro_release' &&
            cur.param === next.param) {
          merged.push({ ...cur, action: 'macro_tap' });
          i++; // skip the release
        } else {
          merged.push(cur);
        }
      }

      macros.push({ name: data.name, waitMs: data.waitMs || 30, tapMs: data.tapMs || 30, bindings: merged, ...macroSlotRef(summary.id) });
    }
    if (!complete || epoch !== connectionEpoch) {
      debugLog('ERR', 'USB', 'readMacrosFromDevice: some macro slots could not be read; nothing will be written to macro slots until a full read succeeds');
      return macros;
    }
    freeDeviceMacroSlots = freeSlots;
    macroNameToDeviceId = {};
    for (const m of macros) {
      if (m.deviceId !== undefined) {
        macroNameToDeviceId[m.name] = m.deviceId;
      }
    }
    macroTableEpoch = epoch;
    debugLog('INF', 'USB', `readMacrosFromDevice: ${macros.length} macros loaded, ${freeDeviceMacroSlots.length} free slots`);
    return macros;
  } catch (e: any) {
    debugLog('ERR', 'USB', `readMacrosFromDevice failed: ${e.message}`);
    return null;
  }
}

// The editor's macro list after a Read. Merge, never replace: a macro that
// exists only in the editor (not yet written, or wiped from the device by a
// factory reset) must survive, or the only copy of its steps is gone. That
// includes a device with no macros at all and a read that failed (`device` is
// null), which says nothing about what is on it.
export function mergeDeviceMacros(
  editor: import('../types').Macro[],
  device: import('../types').Macro[] | null,
): import('../types').Macro[] {
  if (!device) return editor;
  const onDevice = new Set(device.map(m => m.name));
  const editorOnly = editor
    .filter(m => !onDevice.has(m.name))
    .map(m => ({ ...m, deviceId: undefined, deviceSlot: undefined }));
  if (editorOnly.length > 0) {
    debugLog('WRN', 'Editor', `Macros kept from the editor but absent on the device: ${editorOnly.map(m => m.name).join(', ')} -- they will be written on the next Write of a key that uses them`);
  }
  return [...device, ...editorOnly];
}

// Firmware's MAX_MACRO_STEPS (macro_subsystem.c) and the wire protocol's
// MacroSequence.steps max_count (macros.options) are both 50 (raised from
// 32 on 2026-07-22). A single UI "Tap" row expands to 2 wire steps
// (keyPress+keyRelease) below, so the wire count can exceed the UI's
// displayed step count -- exceeding the limit on the wire causes the
// request to fail nanopb decode on the firmware side, which can't even
// send back a clean error, so the host just sees a Response timeout with
// nothing indicating *why*. Check before sending.
export const MAX_MACRO_WIRE_STEPS = 50;

export function computeMacroWireStepCount(macro: import('../types').Macro): number {
  let count = 0;
  for (const step of macro.bindings) {
    count += step.action === 'macro_tap' ? 2 : 1;
  }
  return count;
}

export async function writeMacroToDevice(macroId: number, macro: import('../types').Macro): Promise<boolean> {
  const steps: DeviceMacroStep[] = [];

  for (const step of macro.bindings) {
    if (step.action === 'macro_wait_time') {
      steps.push({ action: 'waitMs', value: step.ms ?? 100 });
    } else {
      const param = labelToParam(step.param || '', step.param || '');
      if (step.action === 'macro_tap') {
        steps.push({ action: 'keyPress', value: param });
        steps.push({ action: 'keyRelease', value: param });
      } else if (step.action === 'macro_press') {
        steps.push({ action: 'keyPress', value: param });
      } else if (step.action === 'macro_release') {
        steps.push({ action: 'keyRelease', value: param });
      }
    }
  }

  if (steps.length > MAX_MACRO_WIRE_STEPS) {
    debugLog('ERR', 'USB', `writeMacroToDevice: "${macro.name}" needs ${steps.length} wire steps (Tap = 2 steps each), exceeds firmware limit of ${MAX_MACRO_WIRE_STEPS}`);
    return false;
  }

  return setMacro(macroId, macro.name, steps, { waitMs: macro.waitMs, tapMs: macro.tapMs });
}

const ZMK_TO_USAGE: Record<string, number> = {
  ENTER: 40, ESC: 41, BSPC: 42, DEL: 76, TAB: 43, SPACE: 44, CAPS: 57,
  UP: 82, DOWN: 81, LEFT: 80, RIGHT: 79, HOME: 74, END: 77, PG_UP: 75, PG_DN: 78,
  MINUS: 45, EQUAL: 46, LBKT: 47, RBKT: 48, BSLH: 49, SEMI: 51, SQT: 52,
  GRAVE: 53, COMMA: 54, DOT: 55, FSLH: 56,
  LSHIFT: 225, RSHIFT: 229, LCTRL: 224, RCTRL: 228,
  LALT: 226, RALT: 230, LGUI: 227, RGUI: 231,
  N1: 30, N2: 31, N3: 32, N4: 33, N5: 34, N6: 35, N7: 36, N8: 37, N9: 38, N0: 39,
  LANG1: 144, LANG2: 145, LANG3: 146,
  INT_RO: 135, INT_KANA: 136, INT_YEN: 137, INT_HENKAN: 138, INT_MUHENKAN: 139,
  // Keypad/numpad usages (USB HID Keyboard/Keypad page 0x54-0x63) -- distinct
  // from the top-row N1-N0 above, used when a layer is bound to &kp KP_N1 etc.
  KP_FSLH: 84, KP_STAR: 85, KP_MINUS: 86, KP_PLUS: 87, KP_ENTER: 88,
  KP_N1: 89, KP_N2: 90, KP_N3: 91, KP_N4: 92, KP_N5: 93,
  KP_N6: 94, KP_N7: 95, KP_N8: 96, KP_N9: 97, KP_N0: 98, KP_DOT: 99,
};

const ZMK_TO_SHIFTED: Record<string, number> = {
  EXCL: 30, AT: 31, HASH: 32, DLLR: 33, PRCNT: 34, CARET: 35,
  AMPS: 36, STAR: 37, LPAR: 38, RPAR: 39,
  PLUS: 46, UNDER: 45, TILDE: 53, PIPE: 49,
};

const ZMK_TO_CONSUMER: Record<string, number> = {
  C_VOL_UP: 0xE9, C_VOL_DN: 0xEA, C_MUTE: 0xE2,
  C_PLAY_PAUSE: 0xCD, C_NEXT: 0xB5, C_PREV: 0xB6,
  C_BRI_UP: 0x6F, C_BRI_DN: 0x70,
  C_APPS: 0x2A0, C_MISSION: 0x29F, C_EJECT: 0xB8,
};

// Key picker entries (src/data/keycodes.ts) whose label is not one hidToLabel
// produces, so the label tables below cannot resolve them: the picker says
// "Insert" / "LANG1 (かな)" / "Globe (🌐/fn)" where a Read says "Ins" / "LANG1"
// / "Globe". Keyed by the entry's code, which is what stays stable when a
// label is reworded. Layout-independent keys only -- symbols go through the
// label tables, because which usage types a symbol depends on the US/JIS
// setting.
const KEYCODE_TO_PARAM: Record<string, number> = {
  KC_INS: 0x070049, KC_DEL: 0x07004C,
  KC_LANG1: 0x070090, KC_LANG2: 0x070091,
  KC_INT1: 0x070087, KC_INT2: 0x070088, KC_INT3: 0x070089, KC_INT4: 0x07008A, KC_INT5: 0x07008B,
  KC_HENK: 0x07008A, KC_MHEN: 0x07008B, KC_KANA: 0x070088,
  GLOBE: 0x0C029D,
};

// Picker label -> code, for callers that only kept the label (the shared
// gesture editor stores "C+Insert" as both label and keyCode).
const PICKER_LABEL_TO_CODE: Record<string, string> = {};
for (const k of KEYCODES) {
  if (PICKER_LABEL_TO_CODE[k.label] === undefined) PICKER_LABEL_TO_CODE[k.label] = k.code;
}

// A single key's display label (no modifier prefix) -> param, or undefined.
function baseLabelToParam(label: string): number | undefined {
  if (LABEL_TO_SHIFTED[label] !== undefined) {
    return (0x02 << 24) | (0x07 << 16) | LABEL_TO_SHIFTED[label];
  }
  if (LABEL_TO_USAGE[label] !== undefined) {
    return (0x07 << 16) | LABEL_TO_USAGE[label];
  }
  if (LABEL_TO_CONSUMER[label] !== undefined) {
    return (0x0C << 16) | LABEL_TO_CONSUMER[label];
  }
  // hidToLabel's placeholders for usages it has no name for.
  const unnamed = label.match(/^(HID|Con):([0-9a-f]+)$/i);
  if (unnamed) {
    return ((unnamed[1].toLowerCase() === 'hid' ? 0x07 : 0x0C) << 16) | parseInt(unnamed[2], 16);
  }
  const pickerCode = PICKER_LABEL_TO_CODE[label];
  if (pickerCode !== undefined && KEYCODE_TO_PARAM[pickerCode] !== undefined) {
    return KEYCODE_TO_PARAM[pickerCode];
  }
  return undefined;
}

const LABEL_MOD_BITS: Record<string, number> = {
  C: 0x01, S: 0x02, A: 0x04, G: 0x08, RC: 0x10, RS: 0x20, RA: 0x40, RG: 0x80,
};

// Returns 0 when the label/keyCode pair names no HID usage -- callers must
// treat that as "cannot be written as a key press", never send it: &kp 0 is
// rejected by the keymap RPC and silently stored by the combo/gesture ones.
export function labelToParam(label: string, keyCode: string): number {
  // ZMK-style labels from macro editor
  if (ZMK_TO_SHIFTED[label] !== undefined) {
    return (0x02 << 24) | (0x07 << 16) | ZMK_TO_SHIFTED[label];
  }
  if (ZMK_TO_USAGE[label] !== undefined) {
    return (0x07 << 16) | ZMK_TO_USAGE[label];
  }
  if (ZMK_TO_CONSUMER[label] !== undefined) {
    return (0x0C << 16) | ZMK_TO_CONSUMER[label];
  }
  const direct = baseLabelToParam(label);
  if (direct !== undefined) return direct;
  // Mod+key pattern like "C+Up" (hidToLabel's modPrefix, incl. right-hand
  // "RC+"/"RS+"...)
  const modMatch = label.match(/^((?:R?[CSAG]\+)+)(.+)$/);
  if (modMatch) {
    let mods = 0;
    for (const m of modMatch[1].split('+')) mods |= LABEL_MOD_BITS[m] || 0;
    const base = baseLabelToParam(modMatch[2]);
    if (base !== undefined) return (mods << 24) | base;
  }
  // Label unknown: fall back to the picker entry's code.
  if (KEYCODE_TO_PARAM[keyCode] !== undefined) return KEYCODE_TO_PARAM[keyCode];
  return 0;
}

// Whether two label/keyCode pairs name the same key press. Lets a picker
// highlight its entry for a key that was read back from the device under a
// different spelling ("Ins" vs the picker's "Insert", "Esc" vs "ESC").
// Always false for non-key-press entries (layers, BT, mouse...), which the
// callers match by code/label instead.
export function isSameKeyPress(labelA: string | undefined, codeA: string | undefined, labelB: string, codeB: string): boolean {
  if (!labelA && !codeA) return false;
  const a = labelToParam(labelA || '', codeA || '');
  return a !== 0 && a === labelToParam(labelB, codeB);
}

// Behavior-name -> behaviorId lookup, shared by resolveKeyBindingRpc and
// behaviorIdsByType (the keymap Write) so both use the same matching
// rules (exact/specific matches first to avoid e.g. "toggle" colliding with
// "toggle scroll invert").
export function computeBehByType(cache: typeof behaviorCache = behaviorCache): Record<string, number> {
  const behByType: Record<string, number> = {};
  for (const [idStr, beh] of Object.entries(cache)) {
    const n = beh.displayName.toLowerCase();
    const id = Number(idStr);
    if (!behByType['mkp'] && (n === 'mouse key press' || n === 'mkp')) behByType['mkp'] = id;
    if (!behByType['kp'] && n === 'key press') behByType['kp'] = id;
    if (!behByType['mo'] && (n === 'momentary layer' || n.includes('momentary'))) behByType['mo'] = id;
    if (!behByType['lt'] && (n === 'layer-tap' || n === 'lt')) behByType['lt'] = id;
    if (!behByType['mt'] && (n === 'mod-tap' || n === 'mt')) behByType['mt'] = id;
    if (!behByType['tog'] && (n === 'toggle layer' || n.includes('toggle layer'))) behByType['tog'] = id;
    if (!behByType['none'] && n === 'none') behByType['none'] = id;
    if (!behByType['trans'] && n === 'transparent') behByType['trans'] = id;
    if (!behByType['bt'] && n === 'bluetooth') behByType['bt'] = id;
    if (!behByType['boot'] && n === 'bootloader') behByType['boot'] = id;
    if (!behByType['sys_reset'] && (n === 'reset' || n === 'sys_reset')) behByType['sys_reset'] = id;
    if (!behByType['scrl_inv'] && (n.includes('scroll invert') || n === 'scrl_inv')) behByType['scrl_inv'] = id;
    if (!behByType['usb_sel'] && n === 'usb slot select') behByType['usb_sel'] = id;
    if (!behByType['out'] && (n === 'output selection' || n === 'out')) behByType['out'] = id;
    if (!behByType['aml_tog'] && (n === 'toggle aml' || n === 'aml_tog')) behByType['aml_tog'] = id;
    if (!behByType['pinch_zm'] && (n === 'pinch zoom' || n === 'pinch_zm')) behByType['pinch_zm'] = id;
  }
  return behByType;
}

// Resolves a KeyBinding to {behaviorId, param1, param2} for RPCs that store
// a standalone binding value rather than a keymap layer position (e.g.
// gesture overrides, combo bindings). Null when it cannot be expressed:
// callers skip the combo / show an error rather than storing &kp 0 -- those
// RPCs don't validate params the way setLayerBinding does.
export async function resolveKeyBindingRpc(binding: KeyBinding): Promise<WireBinding | null> {
  if (!(await ensureBehaviorsLoaded())) return null;
  // A macro only a combo uses is looked up here and nowhere else in a Write.
  if (isMacroBinding(binding)) await ensureMacroTableLoaded();
  const wire = encodeKeyBinding(binding, undefined, computeBehByType());
  return 'reason' in wire ? null : wire;
}

// Reads the device's real combos via combo.getCombos (previously never
// called -- the Combos tab used to show a hardcoded local demo list with no
// relation to what's actually compiled into the keyboard). Firmware 0.6.12+
// persists combo names on the device (DT combos report their devicetree node
// name); older firmware sends no name, so those get a synthetic placeholder
// that App.tsx's Read merge can override with a local name.
export async function getCombosFromDevice(): Promise<import('../types').Combo[] | null> {
  if (!(await ensureBehaviorsLoaded())) return null;
  try {
    const resp = await sendRequest({ combo: { getCombos: true } });
    const data = resp.combo?.getCombos;
    if (!data) {
      debugLog('WRN', 'USB', 'Empty combos response');
      return null;
    }
    const combos: import('../types').Combo[] = (data.combos || []).map((c: any, i: number) => {
      const binding = decodeBinding({
        behaviorId: c.binding?.behaviorId ?? 0,
        param1: c.binding?.param1 ?? 0,
        param2: c.binding?.param2 ?? 0,
      });
      const layers: number[] = [];
      const mask = c.layerMask ?? 0;
      for (let bit = 0; bit < 32; bit++) {
        if (mask & (1 << bit)) layers.push(bit);
      }
      return {
        id: `combo_${i}`,
        name: c.name || `Combo ${i + 1}`,
        keyPositions: positionsToKeyIds(c.keyPositions || []),
        binding,
        timeoutMs: c.timeoutMs || 50,
        layers,
        requirePriorIdleMs: c.requirePriorIdleMs || 0,
        slowRelease: !!c.slowRelease,
      };
    });
    debugLog('INF', 'USB', `Loaded ${combos.length} combos from device (max ${data.maxCombos})`);
    return combos;
  } catch (e: any) {
    debugLog('ERR', 'USB', `getCombosFromDevice failed: ${e.message}`);
    return null;
  }
}

// Truncate to at most maxBytes of UTF-8 without splitting a character.
function truncateUtf8(s: string, maxBytes: number): string {
  const enc = new TextEncoder();
  if (enc.encode(s).length <= maxBytes) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const b = enc.encode(ch).length;
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

// A combo resolved to exactly the values the device receives and stores.
export type WireCombo = {
  name: string;
  positions: number[];
  binding: { behaviorId: number; param1: number; param2: number };
  timeoutMs: number;
  layerMask: number;
  requirePriorIdleMs: number;
  slowRelease: boolean;
};

// Key-position order doesn't matter to the firmware's matcher, so compare
// as sorted sets to avoid treating a mere reordering as a difference. An
// empty device name means the firmware predates name persistence and would
// report "" forever -- don't let that count as a mismatch. Shared between
// the diffing writer and the post-write verification.
function wireComboMatchesDevice(local: WireCombo, dev: any): boolean {
  const devPositions: number[] = dev.keyPositions || [];
  const a = [...local.positions].sort((x, y) => x - y);
  const b = [...devPositions].sort((x, y) => x - y);
  if (a.length !== b.length || a.some((v, i) => v !== b[i])) return false;
  if ((dev.binding?.behaviorId ?? 0) !== local.binding.behaviorId ||
      (dev.binding?.param1 ?? 0) !== local.binding.param1 ||
      (dev.binding?.param2 ?? 0) !== local.binding.param2) return false;
  if ((dev.timeoutMs || 50) !== local.timeoutMs) return false;
  if ((dev.layerMask ?? 0) !== local.layerMask) return false;
  if ((dev.requirePriorIdleMs ?? 0) !== local.requirePriorIdleMs) return false;
  if (!!dev.slowRelease !== local.slowRelease) return false;
  if ((dev.name || '') !== '' && dev.name !== local.name) return false;
  return true;
}

function deviceComboToWire(dev: any): WireCombo {
  return {
    name: dev.name || '',
    positions: [...(dev.keyPositions || [])],
    binding: {
      behaviorId: dev.binding?.behaviorId ?? 0,
      param1: dev.binding?.param1 ?? 0,
      param2: dev.binding?.param2 ?? 0,
    },
    timeoutMs: dev.timeoutMs || 50,
    layerMask: dev.layerMask ?? 0,
    requirePriorIdleMs: dev.requirePriorIdleMs ?? 0,
    slowRelease: !!dev.slowRelease,
  };
}

// Which combo goes to which device index when some editor combos (`skipped`)
// could not be converted. Going by index would write the next combo over the
// skipped one, so match by content, then name, then keys, and leave every
// device combo that nothing matches alone -- it may be the skipped one.
function placeCombosKeepingDevice(
  wireCombos: WireCombo[],
  deviceCombos: any[],
  skipped: { name: string; positions: number[] }[],
): { slots: (WireCombo | null)[]; extra: WireCombo[] } {
  const slots: (WireCombo | null)[] = deviceCombos.map(() => null);
  const kept = new Set<number>();
  const keysOf = (positions: number[]) => [...positions].sort((a, b) => a - b).join(',');
  const sameName = (c: { name: string }, dev: any) => c.name !== '' && c.name === dev.name;
  const sameKeys = (c: { positions: number[] }, dev: any) => keysOf(c.positions) === keysOf(dev.keyPositions || []);
  const findFree = (matches: (dev: any) => boolean) =>
    deviceCombos.findIndex((dev, i) => slots[i] === null && !kept.has(i) && matches(dev));

  for (const matches of [sameName, sameKeys]) {
    skipped = skipped.filter(c => {
      const i = findFree(dev => matches(c, dev));
      if (i >= 0) kept.add(i);
      return i < 0;
    });
  }
  let rest = wireCombos;
  for (const matches of [wireComboMatchesDevice, sameName, sameKeys]) {
    rest = rest.filter(c => {
      const i = findFree(dev => matches(c, dev));
      if (i >= 0) slots[i] = c;
      return i < 0;
    });
  }
  return { slots, extra: rest };
}

export interface ComboWriteResult {
  ok: boolean;
  // What the device should hold now, for verifyDeviceState. Null when nothing
  // was attempted.
  expected: WireCombo[] | null;
  // Names of the combos that could not be converted and were not written.
  skipped: string[];
}

// Syncs the local combo list to the device with a positional diff: combos at
// matching indexes are compared field by field and only rewritten (setCombo)
// when they actually differ, extra local combos are added, extra device
// combos removed from the end down. The previous implementation was a full
// delete-all + re-add on every Write (~2 RPCs per combo, several seconds),
// which also made touching nothing cost as much as changing everything.
// Once any local combo cannot be converted, nothing is removed and no index is
// reused (placeCombosKeepingDevice): the device's copy may be the only one
// that still works.
export async function writeCombosToDevice(combos: import('../types').Combo[]): Promise<ComboWriteResult> {
  if (!(await ensureBehaviorsLoaded())) {
    debugLog('ERR', 'USB', 'Combos not written: the behavior list could not be read from the device');
    return { ok: false, expected: null, skipped: combos.map(c => c.name) };
  }

  // wireCombos is what we WANT on the device -- the caller (App.tsx) hands
  // this straight to verifyDeviceState() as its ground truth, independent of
  // whether every RPC below actually lands. It must survive a partial
  // failure below: previously the whole loop lived inside one try/catch, so
  // a single RPC timing out mid-sync threw the entire computed set away and
  // returned expected: [], which made verifyDeviceState report a false
  // "expected 0 combos, found N on device" -- the device's combos were never
  // touched, but the caller couldn't tell that from an empty expected set.
  let ok = true;
  const wireCombos: WireCombo[] = [];
  const skipped: { name: string; positions: number[] }[] = [];
  for (const combo of combos) {
    // Firmware-side storage is 32 bytes including the NUL, and nanopb
    // rejects the whole message if the string exceeds that, so truncate
    // by UTF-8 bytes (names can be Japanese). Firmware older than
    // 0.6.12's name support simply ignores the field.
    const name = truncateUtf8(combo.name || '', 31);
    let positions: number[] = [];
    const skip = (why: string) => {
      debugLog('ERR', 'USB', `Skipping combo "${combo.name}": ${why}`);
      skipped.push({ name, positions });
      ok = false;
    };
    try {
      positions = keyIdsToPositions(combo.keyPositions);
      const rpcBinding = await resolveKeyBindingRpc(combo.binding);
      if (!rpcBinding) {
        skip(`unresolvable binding (${combo.binding.type}/${combo.binding.keyCode})`);
        continue;
      }
      if (positions.length < 2) {
        skip('fewer than 2 key positions');
        continue;
      }
      let layerMask = 0;
      for (const l of combo.layers || []) layerMask |= (1 << l);
      wireCombos.push({
        name,
        positions,
        binding: rpcBinding,
        timeoutMs: combo.timeoutMs || 50,
        layerMask,
        requirePriorIdleMs: combo.requirePriorIdleMs || 0,
        slowRelease: !!combo.slowRelease,
      });
    } catch (e: any) {
      skip(e.message);
    }
  }
  const skippedNames = skipped.map(c => c.name);

  let deviceCombos: any[] = [];
  try {
    const before = await sendRequest({ combo: { getCombos: true } });
    deviceCombos = before.combo?.getCombos?.combos ?? [];
  } catch (e: any) {
    // Can't diff against a device state we failed to read, so nothing below
    // is safe to send -- bail out without touching any combo RPCs. expected
    // still reflects the locally-intended set, so verifyDeviceState can
    // still give an honest (if unhappy) report against whatever's actually
    // on the device, rather than the "expected 0" false alarm.
    debugLog('ERR', 'USB', `writeCombosToDevice: failed to read current device combos, aborting sync: ${e.message}`);
    return { ok: false, expected: wireCombos, skipped: skippedNames };
  }

  const keepDevice = skipped.length > 0;
  const { slots, extra } = keepDevice
    ? placeCombosKeepingDevice(wireCombos, deviceCombos, skipped)
    : { slots: wireCombos.slice(0, deviceCombos.length), extra: wireCombos.slice(deviceCombos.length) };

  let updated = 0;
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  const comboMessage = (c: WireCombo) => ({
    keyPositions: c.positions,
    binding: c.binding,
    timeoutMs: c.timeoutMs,
    layerMask: c.layerMask,
    requirePriorIdleMs: c.requirePriorIdleMs,
    slowRelease: c.slowRelease,
    name: c.name,
  });

  // Indexes the device already has: rewrite in place only where something
  // differs.
  for (let i = 0; i < slots.length; i++) {
    const wire = slots[i];
    if (!wire) continue;
    if (wireComboMatchesDevice(wire, deviceCombos[i])) {
      unchanged++;
      continue;
    }
    try {
      const setResp = await sendRequest({ combo: { setCombo: { index: i, combo: comboMessage(wire) } } });
      if ((setResp.combo?.setCombo ?? 0) !== 0) {
        debugLog('WRN', 'USB', `Failed to update combo "${wire.name}" at ${i}: code ${setResp.combo?.setCombo}`);
        ok = false;
      } else {
        updated++;
      }
    } catch (e: any) {
      debugLog('ERR', 'USB', `Failed to update combo "${wire.name}" at ${i}: ${e.message}`);
      ok = false;
    }
  }

  // Extra local combos: append.
  for (const wire of extra) {
    try {
      const addResp = await sendRequest({ combo: { addCombo: { combo: comboMessage(wire) } } });
      if (addResp.combo?.addCombo?.ok === undefined) {
        debugLog('WRN', 'USB', `Failed to add combo "${wire.name}": ${JSON.stringify(addResp.combo?.addCombo)}`);
        ok = false;
      } else {
        added++;
      }
    } catch (e: any) {
      debugLog('ERR', 'USB', `Failed to add combo "${wire.name}": ${e.message}`);
      ok = false;
    }
  }

  if (keepDevice) {
    const left = slots.filter(c => c === null).length;
    debugLog('WRN', 'USB', `Combo sync: ${skipped.length} combo(s) could not be converted, so none were removed from the device (${left} left as they are there)`);
    debugLog('INF', 'USB', `Combo sync: ${unchanged} unchanged, ${updated} updated, ${added} added`);
    const expected = [...slots.map((c, i) => c ?? deviceComboToWire(deviceCombos[i])), ...extra];
    return { ok, expected, skipped: skippedNames };
  }

  // Extra device combos: remove from the end down so indexes stay stable.
  for (let i = deviceCombos.length - 1; i >= wireCombos.length; i--) {
    try {
      await sendRequest({ combo: { removeCombo: { index: i } } });
      removed++;
    } catch (e: any) {
      debugLog('ERR', 'USB', `Failed to remove combo at ${i}: ${e.message}`);
      ok = false;
    }
  }

  debugLog('INF', 'USB', `Combo sync: ${unchanged} unchanged, ${updated} updated, ${added} added, ${removed} removed`);
  return { ok, expected: wireCombos, skipped: skippedNames };
}

// --- Editor binding -> wire triple -------------------------------------

export interface WireBinding { behaviorId: number; param1: number; param2: number }

const MOD_BITS_BY_NAME: Record<string, number> = {
  lctrl: 0x01, lshift: 0x02, lalt: 0x04, lgui: 0x08,
  rctrl: 0x10, rshift: 0x20, ralt: 0x40, rgui: 0x80,
};
const MOD_USAGE_BY_NAME: Record<string, number> = {
  lctrl: 0x700E0, lshift: 0x700E1, lalt: 0x700E2, lgui: 0x700E3,
  rctrl: 0x700E4, rshift: 0x700E5, ralt: 0x700E6, rgui: 0x700E7,
};

// Behaviors seen in the device's own keymap win over a plain scan of the
// behavior list; the scan then fills in types the keymap never uses.
function behaviorIdsByType(): Record<string, number> {
  const inUse: typeof behaviorCache = {};
  for (const raw of Object.values(rawBindings)) {
    const beh = behaviorCache[raw.behaviorId];
    if (beh) inUse[raw.behaviorId] = beh;
  }
  return { ...computeBehByType(), ...computeBehByType(inUse) };
}

// The modifier a mod-tap sends while held. The picker stores it in
// `modifiers`; a key read from the device has none and carries it as the
// keyCode ("L GUI"), with `label` being the *tap* key.
function modTapHoldUsage(binding: KeyBinding): number | null {
  if (binding.modifiers?.length) return MOD_USAGE_BY_NAME[binding.modifiers[0]] ?? null;
  const usage = labelToParam(binding.keyCode, '');
  return usage >= 0x700E0 && usage <= 0x700E7 ? usage : null;
}

export function isMacroBinding(binding: KeyBinding): boolean {
  return binding.type === 'basic' && !!binding.keyCode?.startsWith('&') && binding.keyCode.length > 1;
}

// The custom hold-tap (lt6_j, ...) a layer-tap/mod-tap key is meant to use:
// its id on this device, undefined for the generic &lt/&mt, or the reason it
// cannot be written. Goes by name: the stored id is the number the behavior
// had when the key was read, possibly before the device renumbered them.
function customHoldTapId(binding: KeyBinding, raw: WireBinding | undefined): number | undefined | { reason: string } {
  // A key switched between layer-tap and mod-tap keeps the old behavior, whose
  // parameters mean something else.
  const fits = (name: string | undefined) => name !== undefined && CUSTOM_HOLDTAP_RE.test(name) &&
    /^lt/i.test(name) === (binding.type === 'layer-tap');

  if (binding.behaviorName !== undefined) {
    if (!fits(binding.behaviorName)) return undefined;
    return behaviorIdByName(binding.behaviorName) ??
      { reason: `the firmware has no "${binding.behaviorName}" behavior -- choose another one for this key` };
  }
  // Saved before names were kept (up to v0.38.80): only the id is left.
  if (binding.behaviorId === undefined) return undefined;
  const name = behaviorCache[binding.behaviorId]?.displayName;
  if (fits(name)) return binding.behaviorId;
  const isGeneric = name === (binding.type === 'layer-tap' ? 'Layer-Tap' : 'Mod-Tap');
  if (!isGeneric && raw && fits(behaviorCache[raw.behaviorId]?.displayName)) {
    // The id names something that is no hold-tap, so it is likely stale. Keep
    // the custom one the device has on this key rather than downgrade it.
    return raw.behaviorId;
  }
  return undefined;
}

// Converts one key of the editor's keymap to what setLayerBinding takes, or
// says why it cannot. `raw` is the device's current binding for that key,
// passed through for binding types the editor does not model.
export function encodeKeyBinding(
  binding: KeyBinding,
  raw: WireBinding | undefined,
  behByType: Record<string, number>,
): WireBinding | { reason: string } {
  const make = (type: string, param1 = 0, param2 = 0): WireBinding | { reason: string } =>
    behByType[type] === undefined
      ? { reason: `the firmware has no "${type}" behavior` }
      : { behaviorId: behByType[type], param1, param2 };
  // Preserve a custom hold-tap (lt6_j, ...) instead of downgrading to the
  // generic built-in &lt/&mt, whatever the reason the key is written.
  const makeHoldTap = (type: 'lt' | 'mt', hold: number, tap: number): WireBinding | { reason: string } => {
    const custom = customHoldTapId(binding, raw);
    if (custom === undefined) return make(type, hold, tap);
    return typeof custom === 'number' ? { behaviorId: custom, param1: hold, param2: tap } : custom;
  };

  switch (binding.type) {
    case 'basic': {
      const code = binding.keyCode ?? '';
      if (isMacroBinding(binding)) {
        const macroName = code.substring(1);
        // Editor macro name -> slot first, then the firmware's own name.
        const id = knownMacroSlots()[macroName] ?? behaviorIdByName(macroName);
        return id === undefined
          ? { reason: `macro "${macroName}" is not on the device` }
          : { behaviorId: id, param1: 0, param2: 0 };
      }
      if (code.startsWith('USB_SEL')) return make('usb_sel', parseInt(code.replace(/^USB_SEL[_ ]/, '') || '0'));
      if (code.startsWith('BT_SEL')) return make('bt', 3, parseInt(code.replace(/^BT_SEL[_ ]/, '') || '0'));
      if (code === 'BT_CLR') return make('bt', 0);
      if (code === 'BT_CLR_ALL') return make('bt', 4);
      if (code === 'BT_NXT') return make('bt', 1);
      if (code === 'BT_PRV') return make('bt', 2);
      // dt-bindings/zmk/outputs.h: OUT_TOG=0, OUT_USB=1, OUT_BLE=2.
      if (code === 'OUT_USB') return make('out', 1);
      if (code === 'OUT_BT') return make('out', 2);
      if (code === 'OUT_TOG') return make('out', 0);
      if (code === 'BOOTLOADER') return make('boot');
      if (code === 'RESET') return make('sys_reset');
      if (code === 'SCRL_INV') return make('scrl_inv');
      if (code === 'AML_TOG') return make('aml_tog');
      if (code === 'PINCH_ZOOM') return make('pinch_zm');
      if (code.startsWith('mkp') || code.startsWith('KC_BTN') ||
          binding.label?.startsWith('MB') || binding.label === 'Click' || binding.label === 'R Click' || binding.label === 'M Click') {
        const btnMap: Record<string, number> = {
          'KC_BTN1': 1, 'KC_BTN2': 2, 'KC_BTN3': 4, 'KC_BTN4': 8, 'KC_BTN5': 16,
          'Click': 1, 'R Click': 2, 'M Click': 4,
          'MB1': 1, 'MB2': 2, 'MB3': 4, 'MB4': 8, 'MB5': 16,
        };
        return make('mkp', btnMap[code] || btnMap[binding.label || ''] || 1);
      }
      let param1 = labelToParam(binding.label, code);
      if (param1 === 0) return { reason: 'no HID usage for this key' };
      let mods = (param1 >>> 24) & 0xFF;
      for (const m of binding.modifiers ?? []) mods |= MOD_BITS_BY_NAME[m] || 0;
      param1 = ((mods << 24) | (param1 & 0x00FFFFFF)) >>> 0;
      return make('kp', param1);
    }
    case 'momentary': return make('mo', binding.layer ?? 0);
    case 'toggle': return make('tog', binding.layer ?? 0);
    case 'none': return make('none');
    case 'trans': return make('trans');
    case 'layer-tap': {
      const tap = labelToParam(binding.tapLabel || binding.label, binding.tapKeyCode || '') >>> 0;
      if (tap === 0) return { reason: 'no HID usage for the tap key' };
      return makeHoldTap('lt', binding.layer ?? 0, tap);
    }
    case 'mod-tap': {
      const hold = modTapHoldUsage(binding);
      if (hold === null) return { reason: 'no modifier chosen for the hold' };
      const tapKey = binding.tapLabel || binding.label;
      const tap = labelToParam(tapKey, binding.tapKeyCode || tapKey) >>> 0;
      if (tap === 0) return { reason: 'no HID usage for the tap key' };
      return makeHoldTap('mt', hold, tap);
    }
    default:
      return raw ?? { reason: `"${binding.type}" keys are not supported` };
  }
}

export interface UnsyncedKey {
  rawKey: string; // "layerIndex:positionId", the dirty-set key format
  layerIndex: number;
  posId: string;
  editor: KeyBinding;
  device: KeyBinding;
}

// Re-reads the device and lists the keys whose binding differs from the
// editor's although they were not edited here (`dirtyKeys`). A Write only
// sends edited keys and that set lives in memory, so anything that resets
// the device behind the editor's back -- settings_reset, another computer,
// an app restart with unwritten edits -- or replaces the editor's keymap
// (Import, restoring a backup) used to leave the two silently different,
// with the editor showing keys the device does not have.
// Returns null when the device could not be read.
export async function findUnsyncedKeys(layers: Layer[], dirtyKeys: Set<string>): Promise<{
  keys: UnsyncedKey[];
  deviceBindings: Record<string, KeyBinding>;
} | null> {
  const read = await readKeymap();
  if (!read?.layers) return null;
  const deviceBindings: Record<string, KeyBinding> = {};
  for (const dl of read.layers) {
    for (const [posId, b] of Object.entries(dl.bindings)) deviceBindings[`${dl.id}:${posId}`] = b as KeyBinding;
  }

  const behByType = behaviorIdsByType();
  const keys: UnsyncedKey[] = [];
  layers.forEach((layer, arrayIdx) => {
    for (const key of layer.keys) {
      const rawKey = `${layer.index}:${key.id}`;
      if (dirtyKeys.has(rawKey) || dirtyKeys.has(`${arrayIdx}:${key.id}`)) continue;
      const raw = rawBindings[rawKey];
      const device = deviceBindings[rawKey];
      if (!raw || !device) continue; // a layer this device does not have
      if (isSameBinding(key.binding, device)) continue;
      const wire = encodeKeyBinding(key.binding, raw, behByType);
      if ('reason' in wire) {
        debugLog('WRN', 'USB', `  Compare ${key.id}@L${layer.index}: "${key.binding.label}" (${key.binding.keyCode}) skipped: ${wire.reason}`);
        continue;
      }
      if (wire.param1 === raw.param1 && wire.param2 === raw.param2) {
        if (wire.behaviorId === raw.behaviorId) continue;
        // Same hold and tap, only a different hold-tap behavior. Worth asking
        // about when the editor knows by name that a custom one was meant (the
        // J/Z incident); an id alone is no proof, since the device may have
        // renumbered them.
        if (key.binding.type === device.type && (device.type === 'layer-tap' || device.type === 'mod-tap') &&
            !CUSTOM_HOLDTAP_RE.test(key.binding.behaviorName ?? '')) {
          debugLog('WRN', 'USB', `  Compare ${key.id}@L${layer.index}: hold-tap behavior differs (editor=${wire.behaviorId}, device=${raw.behaviorId}), left as it is`);
          continue;
        }
      }
      keys.push({ rawKey, layerIndex: layer.index, posId: key.id, editor: key.binding, device });
    }
  });
  debugLog(keys.length ? 'WRN' : 'INF', 'USB', `Compare with device: ${keys.length} unedited key(s) differ${keys.length ? ` (${keys.map(k => k.rawKey).join(', ')})` : ''}`);
  return { keys, deviceBindings };
}

// Same binding as a Read would show it, for keys whose decoded form cannot
// be turned back into a param (reset, scroll invert, ...).
function isSameBinding(a: KeyBinding, b: KeyBinding): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'none' || a.type === 'trans') return true;
  const mods = (k: KeyBinding) => [...(k.modifiers ?? [])].sort().join(',');
  return a.keyCode === b.keyCode && a.label === b.label && a.layer === b.layer &&
    (a.tapLabel ?? '') === (b.tapLabel ?? '') && mods(a) === mods(b) &&
    (a.behaviorName !== undefined && b.behaviorName !== undefined
      ? a.behaviorName === b.behaviorName
      : a.behaviorId === undefined || a.behaviorId === b.behaviorId);
}

// Returns the raw triples actually sent per position key ("layer:posId"),
// so the caller can verify they landed on the device (verifyDeviceState).
// `failedKeys` lists the "layerIndex:positionId" of every dirty key that did
// not land (rejected by the device, or not encodable) -- `ok` is false
// whenever it is non-empty, even if other keys were written.
// `exact`: write `dirtyKeys` and nothing else. Set when the caller has already
// compared against the device (findUnsyncedKeys) and the user chose what goes.
export async function writeKeymapToDevice(layers: Layer[], dirtyKeys?: Set<string>, exact = false): Promise<{ ok: boolean; written: Record<string, WireBinding>; failedKeys: string[] }> {
  // NOTE: check the shared connection state, not `writer` -- that's the USB
  // serial handle only, and a BLE connection (web or native bridge) leaves
  // it null. Checking `writer` here silently skipped every key-binding
  // write over BLE while names/colors/combos (no such check) succeeded.
  if (!isConnected()) {
    debugLog('ERR', 'USB', 'Not connected');
    return { ok: false, written: {}, failedKeys: [] };
  }

  if (!(await ensureBehaviorsLoaded())) {
    debugLog('ERR', 'USB', 'Keys not written: the behavior list could not be read from the device');
    return { ok: false, written: {}, failedKeys: [...(dirtyKeys ?? [])] };
  }
  if (layers.some(l => l.keys.some(k => isMacroBinding(k.binding)))) await ensureMacroTableLoaded();

  const behByType = behaviorIdsByType();
  // Log all behaviors for debugging
  const allBehaviors = Object.entries(behaviorCache).map(([id, b]) => `${id}:${b.displayName}`);
  debugLog('INF', 'USB', `All behaviors: ${allBehaviors.join(', ')}`);
  debugLog('INF', 'USB', `Behavior IDs: ${JSON.stringify(behByType)}`);

  let written = 0;
  let skipped = 0;
  let failed = 0;
  const failedKeys: string[] = [];
  const writtenBindings: Record<string, { behaviorId: number; param1: number; param2: number }> = {};

  for (const layer of layers) {
    for (let keyIdx = 0; keyIdx < KEY_ORDER.length; keyIdx++) {
      const posId = KEY_ORDER[keyIdx];
      const key = layer.keys.find(k => k.id === posId);
      if (!key) continue;

      const rawKey = `${layer.index}:${posId}`;
      const raw = rawBindings[rawKey];
      const layerArrayIdx = layers.indexOf(layer);
      let isDirty = dirtyKeys ? (dirtyKeys.has(rawKey) || dirtyKeys.has(`${layerArrayIdx}:${posId}`)) : true;

      // A key that points at a macro is also stale when the device's own
      // binding (as of the last Read) does not reference that macro's slot --
      // e.g. the macro was (re)written to a slot after the key was last
      // written, or a factory reset left &none behind. The dirty set only
      // knows about edits made in the editor, so it misses that case (seen
      // live on hardware: layer 6 position 26 resolving to "none" while the
      // editor showed a macro).
      // Only for a key that is still a macro key: switching its Type (to
      // None, Trans, ...) keeps the old `&name` in keyCode, and such a key
      // would otherwise be rewritten on every Write.
      if (!isDirty && !exact && isMacroBinding(key.binding)) {
        const expected = knownMacroSlots()[key.binding.keyCode.substring(1)];
        if (expected !== undefined && raw?.behaviorId !== expected) {
          debugLog('INF', 'USB', `  ${posId}@L${layer.index}: device binding (beh=${raw?.behaviorId ?? '?'}) does not reference macro slot ${expected} -- rewriting`);
          isDirty = true;
        }
      }

      // If key wasn't modified by user, skip it entirely
      if (!isDirty) {
        skipped++;
        continue;
      }

      const wire = encodeKeyBinding(key.binding, raw, behByType);
      if ('reason' in wire) {
        // The firmware would reject it anyway; fail it here with a reason
        // instead of a bare INVALID_PARAMETERS.
        debugLog('ERR', 'USB', `  ${posId}@L${layer.index}: "${key.binding.label}" (${key.binding.keyCode}) cannot be written: ${wire.reason}. Key left unchanged on the device`);
        failed++;
        failedKeys.push(rawKey);
        continue;
      }
      const { behaviorId, param1, param2 } = wire;

      debugLog('INF', 'USB', `  Write ${posId}@L${layer.index}: beh=${behaviorId} p1=0x${param1.toString(16)} p2=0x${param2.toString(16)}`);

      try {
        // setLayerBinding() catches its own errors and resolves to false
        // rather than throwing (e.g. INVALID_BEHAVIOR) -- the boolean
        // return must be checked, or a per-key rejection silently counts
        // as written, and a genuinely partial Write reports success.
        const success = await setLayerBinding(layer.index, keyIdx, behaviorId, param1, param2);
        if (success) {
          written++;
          writtenBindings[rawKey] = { behaviorId, param1, param2 };
        } else {
          failed++;
          failedKeys.push(rawKey);
        }
      } catch (e: any) {
        debugLog('ERR', 'USB', `Failed to write ${posId} on layer ${layer.index}: ${e.message}`);
        failed++;
        failedKeys.push(rawKey);
      }
    }
  }

  debugLog('INF', 'USB', `Write complete: ${written} bindings updated, ${skipped} unchanged${failed > 0 ? `, ${failed} FAILED` : ''}`);
  return { ok: failed === 0, written: writtenBindings, failedKeys };
}

// Post-write verification: re-read the keymap and combos from the device
// and confirm what we just wrote actually landed. Guards against the class
// of failure where an RPC "succeeds" but NVS keeps or corrupts old data --
// the same kind of silent divergence behind the J/Z incident. Returns a
// human-readable mismatch list (empty = verified clean).
export async function verifyDeviceState(
  expectedKeys: Record<string, { behaviorId: number; param1: number; param2: number }>,
  expectedCombos: WireCombo[] | null,
): Promise<{ ok: boolean; mismatches: string[] }> {
  const mismatches: string[] = [];
  try {
    // readKeymap refreshes the module-level rawBindings from the device.
    const reread = await readKeymap();
    if (!reread) {
      return { ok: false, mismatches: ['実機からの再読込に失敗しました（検証不能）'] };
    }
    for (const [key, exp] of Object.entries(expectedKeys)) {
      const actual = rawBindings[key];
      if (!actual) {
        mismatches.push(`${key}: 再読込に存在しません`);
        continue;
      }
      if (actual.behaviorId !== exp.behaviorId || actual.param1 !== exp.param1 || actual.param2 !== exp.param2) {
        mismatches.push(`${key}: 期待 beh=${exp.behaviorId}/p1=0x${exp.param1.toString(16)}/p2=0x${exp.param2.toString(16)} → 実機 beh=${actual.behaviorId}/p1=0x${actual.param1.toString(16)}/p2=0x${actual.param2.toString(16)}`);
      }
    }

    if (expectedCombos === null) return { ok: mismatches.length === 0, mismatches };
    const resp = await sendRequest({ combo: { getCombos: true } });
    const deviceCombos: any[] = resp.combo?.getCombos?.combos ?? [];
    if (deviceCombos.length !== expectedCombos.length) {
      mismatches.push(`コンボ数: 期待${expectedCombos.length}件 → 実機${deviceCombos.length}件`);
    } else {
      for (let i = 0; i < expectedCombos.length; i++) {
        if (!wireComboMatchesDevice(expectedCombos[i], deviceCombos[i])) {
          mismatches.push(`コンボ「${expectedCombos[i].name || `#${i}`}」が書き込んだ内容と一致しません`);
        }
      }
    }

    return { ok: mismatches.length === 0, mismatches };
  } catch (e: any) {
    debugLog('ERR', 'USB', `verifyDeviceState failed: ${e.message}`);
    return { ok: false, mismatches: [`検証中にエラー: ${e.message}`] };
  }
}
