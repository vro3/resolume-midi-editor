import { decodeWebMidiBytes } from './midi-decode.ts';
import type {
  MidiMessagePayload,
  PlatformBridge,
  PresetListEntry,
  PresetListing,
  ResolumeEditorApi,
  ResolumeFileResult,
  ResolumeSaveResult,
  SidecarData,
  WebMidiStatus,
} from './types/api.ts';

const DB_NAME = 'resolume-editor-web-v1';
const DB_VERSION = 2;
const STORE_ENTRIES = 'fileEntries';
const STORE_SIDECARS = 'sidecars';
const STORE_BACKUPS = 'backups';
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const EXAMPLE_PATH = 'web-example://Synthetic Example.xml';

export interface StoredBackup {
  path: string;
  filename: string;
  savedAt: string;
  text: string;
}

export interface WebFileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  isSameEntry?(other: WebFileHandleLike): Promise<boolean>;
  getFile(): Promise<{ text(): Promise<string>; size?: number }>;
  createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
}

export interface WebDirHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  values(): AsyncIterableIterator<WebFileHandleLike | { readonly kind: 'directory'; readonly name: string }>;
}

export interface MidiInputLike {
  id: string;
  name?: string | null;
  onmidimessage: ((ev: { data: ArrayLike<number> | null; timeStamp?: number }) => void) | null;
  open?(): Promise<unknown>;
  close?(): Promise<unknown>;
}

export interface MidiAccessLike {
  inputs: Map<string, MidiInputLike> | { values(): IterableIterator<MidiInputLike> };
  onstatechange: (() => void) | null;
}

export interface WebBridgeEnv {
  exampleXml: string;
  exampleSidecar?: SidecarData;
  userAgent?: string;
  indexedDB?: IDBFactory;
  showOpenFilePicker?: (opts?: unknown) => Promise<WebFileHandleLike[]>;
  showSaveFilePicker?: (opts?: unknown) => Promise<WebFileHandleLike>;
  showDirectoryPicker?: (opts?: unknown) => Promise<WebDirHandleLike>;
  requestMIDIAccess?: (opts?: { sysex?: boolean }) => Promise<MidiAccessLike>;
  pickFileViaInput?: (accept: string) => Promise<{ name: string; text: string } | null>;
  downloadText?: (filename: string, text: string, mime: string) => void;
  addWindowListener?: (type: string, fn: (ev: unknown) => void) => void;
  removeWindowListener?: (type: string, fn: (ev: unknown) => void) => void;
  logError?: (payload: { message: string; stack?: string }) => void;
  now?: () => number;
}

export function detectBrowserOs(userAgent = ''): PlatformBridge['os'] {
  if (/Mac|iPhone|iPad|iPod/i.test(userAgent)) return 'darwin';
  if (/Win/i.test(userAgent)) return 'win32';
  return 'linux';
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || 'preset.xml';
}

function defaultPickFileViaInput(accept: string): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    let settled = false;
    const finish = (val: { name: string; text: string } | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(val);
    };
    input.addEventListener('change', async () => {
      const f = input.files?.[0];
      if (!f) { finish(null); return; }
      try {
        finish({ name: f.name, text: await f.text() });
      } catch (err) {
        if (!settled) {
          settled = true;
          input.remove();
          reject(err);
        }
      }
    });
    input.addEventListener('cancel', () => finish(null));
    document.body.appendChild(input);
    input.click();
  });
}

function defaultDownloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ENTRIES)) db.createObjectStore(STORE_ENTRIES);
      if (!db.objectStoreNames.contains(STORE_SIDECARS)) db.createObjectStore(STORE_SIDECARS);
      if (!db.objectStoreNames.contains(STORE_BACKUPS)) db.createObjectStore(STORE_BACKUPS);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB unavailable'));
  });
}

async function idbGet<T>(idb: IDBFactory | undefined, storeName: string, key: string): Promise<T | null> {
  if (!idb) return null;
  const db = await openDb(idb);
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

// Earlier versions used a basename or a single folder and basename. Keep
// those records downloadable without attaching them to an unverified file.
async function earlierKeys(idb: IDBFactory, store: string, name: string): Promise<string[]> {
  const db = await openDb(idb);
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
      req.onsuccess = () => resolve(req.result.filter((key): key is string =>
        typeof key === 'string' && key !== EXAMPLE_PATH && !/^file-[a-f0-9-]{36}[/]/i.test(key) &&
        baseName(key) === name));
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function idbPut(idb: IDBFactory | undefined, storeName: string, key: string, value: unknown): Promise<void> {
  if (!idb) throw new Error('Browser storage (IndexedDB) is unavailable.');
  const db = await openDb(idb);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
    });
  } finally {
    db.close();
  }
}

function isValidSidecar(v: unknown): v is SidecarData {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  if (obj.labels === undefined) return true;
  if (!obj.labels || typeof obj.labels !== 'object' || Array.isArray(obj.labels)) return false;
  return Object.values(obj.labels as Record<string, unknown>).every((x) => typeof x === 'string');
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function checkPresetSize(text: string): void {
  if (typeof text !== 'string' || utf8ByteLength(text) > MAX_FILE_BYTES) {
    throw new Error('Preset must be text no larger than 10 MB.');
  }
}

export function createWebBridge(env: WebBridgeEnv): { api: ResolumeEditorApi; platform: PlatformBridge; dispose: () => void } {
  const platform: PlatformBridge = { os: detectBrowserOs(env.userAgent ?? '') };
  const idb = env.indexedDB;
  const now = env.now ?? (() => Date.now());
  const pickFile = env.pickFileViaInput ?? defaultPickFileViaInput;
  const downloadText = env.downloadText ?? defaultDownloadText;
  const logError = env.logError ?? ((payload) => console.error('[resolume-editor]', payload.message, payload.stack ?? ''));

  const fileHandles = new Map<string, WebFileHandleLike>();
  const openedOriginals = new Map<string, string>();
  const backedUpThisSession = new Set<string>();
  const folderHandles = new Map<string, WebFileHandleLike>();
  let folderName = '';
  let folderEntries: PresetListEntry[] = [];

  // --- Web MIDI state (explicit opt-in only; never queried on 3 s poll) ---
  const midiSupported = typeof env.requestMIDIAccess === 'function';
  let midiStatus: WebMidiStatus = midiSupported ? 'unrequested' : 'unsupported';
  let midiAccess: MidiAccessLike | null = null;
  let midiRequestInFlight: Promise<WebMidiStatus> | null = null;
  const midiListeners = new Set<(payload: MidiMessagePayload) => void>();
  const activeInputs = new Map<string, MidiInputLike>();

  function buildNamedInputs(): Map<string, MidiInputLike> {
    const out = new Map<string, MidiInputLike>();
    if (!midiAccess) return out;
    const counts = new Map<string, number>();
    for (const input of midiAccess.inputs.values()) {
      const raw = (input.name || input.id || 'MIDI Input').trim();
      const count = (counts.get(raw) ?? 0) + 1;
      counts.set(raw, count);
      const label = count === 1 ? raw : `${raw} (${count})`;
      out.set(label, input);
    }
    return out;
  }

  function detachInput(name: string): boolean {
    const input = activeInputs.get(name);
    if (!input) return false;
    input.onmidimessage = null;
    activeInputs.delete(name);
    return true;
  }

  // --- Menu shortcuts & beforeunload ---
  const menuListeners = new Set<(channel: string) => void>();
  let keydownAttached = false;
  const onKeyDown = (rawEv: unknown) => {
    const e = rawEv as {
      key?: string;
      metaKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      target?: { tagName?: string; isContentEditable?: boolean } | null;
      preventDefault?: () => void;
    };
    const mod = platform.os === 'darwin' ? Boolean(e.metaKey && !e.ctrlKey) : Boolean(e.ctrlKey && !e.metaKey);
    if (!mod || e.altKey || !e.key) return;
    const key = e.key.toLowerCase();
    const isEditable = Boolean(
      e.target && (e.target.isContentEditable || e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA'),
    );
    let channel: string | null = null;
    if (key === 'o') channel = 'menu:open';
    else if (key === 's') channel = e.shiftKey ? 'menu:save-as' : 'menu:save';
    else if (key === 'z' && !isEditable) channel = e.shiftKey ? 'menu:redo' : 'menu:undo';
    else if (key === 'y' && platform.os !== 'darwin' && !isEditable) channel = 'menu:redo';
    if (!channel) return;
    e.preventDefault?.();
    for (const cb of menuListeners) cb(channel);
  };

  let isDirty = false;
  const onBeforeUnload = (rawEv: unknown) => {
    if (!isDirty) return;
    const e = rawEv as { preventDefault?: () => void; returnValue?: string };
    e.preventDefault?.();
    e.returnValue = '';
  };
  let beforeUnloadAttached = false;

  // A filename (even with its immediate parent) cannot identify a file.
  // Keep browser handles local. If storage fails, isolate the file for this session.
  type Entry = { path: string; handle: WebFileHandleLike };
  const knownEntries = new Map<string, Entry[]>();
  async function entryPath(handle: WebFileHandleLike): Promise<string> {
    const name = handle.name;
    let entries = knownEntries.get(name);
    if (!entries) {
      entries = await idbGet<Entry[]>(idb, STORE_ENTRIES, name).catch(() => null) ?? [];
      knownEntries.set(name, entries);
    }
    for (const entry of entries) {
      if (entry.handle === handle || await handle.isSameEntry?.(entry.handle).catch(() => false)) return entry.path;
    }
    const path = `file-${crypto.randomUUID()}/${name}`;
    entries.push({ path, handle });
    if (handle.isSameEntry) await idbPut(idb, STORE_ENTRIES, name, entries).catch(() => {});
    return path;
  }

  async function ensureBackupBeforeOverwrite(targetPath: string, currentHandle: WebFileHandleLike): Promise<void> {
    const file = await currentHandle.getFile();
    if (file.size !== undefined && file.size > MAX_FILE_BYTES) throw new Error('Existing preset is too large to back up.');
    const original = await file.text();
    checkPresetSize(original);
    if (openedOriginals.has(targetPath) && openedOriginals.get(targetPath) !== original) {
      throw new Error('This preset changed on disk. Reopen it or save to a new file. Nothing was written.');
    }
    if (backedUpThisSession.has(targetPath) || !original.length) return;
    const backup: StoredBackup = {
      path: targetPath,
      filename: baseName(targetPath),
      savedAt: new Date(now()).toISOString(),
      text: original,
    };
    try {
      await idbPut(idb, STORE_BACKUPS, targetPath, backup);
      backedUpThisSession.add(targetPath);
    } catch (err) {
      throw new Error(`Could not save a pre-edit backup in browser storage (nothing was written): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function scanFolder(dir: WebDirHandleLike): Promise<PresetListing> {
    folderHandles.clear();
    const entries: PresetListEntry[] = [];
    for await (const entry of dir.values()) {
      if (entry.kind !== 'file') continue;
      if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.xml')) continue;
      const p = await entryPath(entry);
      folderHandles.set(p, entry);
      entries.push({ name: entry.name.replace(/\.xml$/i, ''), path: p });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    folderName = dir.name;
    folderEntries = entries;
    return { folder: folderName, presets: [...folderEntries] };
  }

  const api: ResolumeEditorApi = {
    web: {
      isWeb: true,
      midiSupported,
      supportsFileSystemAccess: typeof env.showOpenFilePicker === 'function' && typeof env.showSaveFilePicker === 'function',
      supportsDirectoryPicker: typeof env.showDirectoryPicker === 'function',
      getMidiStatus: () => midiStatus,
      async requestMidiAccess() {
        if (!env.requestMIDIAccess) {
          midiStatus = 'unsupported';
          return midiStatus;
        }
        if (midiStatus === 'granted' && midiAccess) return 'granted';
        if (midiRequestInFlight) return midiRequestInFlight;
        midiRequestInFlight = (async () => {
          try {
            // Channel-voice only — no SysEx needed for Resolume MIDI Learn.
            midiAccess = await env.requestMIDIAccess!({ sysex: false });
            midiStatus = 'granted';
            midiAccess.onstatechange = () => {
              const current = buildNamedInputs();
              for (const name of [...activeInputs.keys()]) {
                if (!current.has(name)) detachInput(name);
              }
            };
          } catch {
            midiAccess = null;
            midiStatus = 'denied';
          } finally {
            midiRequestInFlight = null;
          }
          return midiStatus;
        })();
        return midiRequestInFlight;
      },
      async openExamplePreset() {
        openedOriginals.set(EXAMPLE_PATH, env.exampleXml);
        return { path: EXAMPLE_PATH, text: env.exampleXml };
      },
      async openFolder() {
        if (!env.showDirectoryPicker) return null;
        try {
          const dir = await env.showDirectoryPicker({ id: 'resolume-shortcuts', mode: 'readwrite' });
          return await scanFolder(dir);
        } catch (err) {
          if (isAbortError(err)) return null;
          throw err;
        }
      },
      async earlierCopies(presetPath: string) {
        if (!idb || presetPath === EXAMPLE_PATH) return [];
        const name = baseName(presetPath);
        const [backups, labels] = await Promise.all([
          earlierKeys(idb, STORE_BACKUPS, name), earlierKeys(idb, STORE_SIDECARS, name),
        ]);
        return Array.from(new Set([...backups, ...labels])).filter(path => path !== presetPath)
          .map(path => ({ path, backup: backups.includes(path), labels: labels.includes(path) }));
      },
      async hasBackup(presetPath: string) {
        try {
          return (await idbGet<StoredBackup>(idb, STORE_BACKUPS, presetPath)) !== null;
        } catch {
          return false;
        }
      },
      async downloadBackup(presetPath: string) {
        const backup = await idbGet<StoredBackup>(idb, STORE_BACKUPS, presetPath);
        if (!backup) return false;
        downloadText(`${backup.filename}.bak`, backup.text, 'application/xml');
        return true;
      },
      exportSidecar(presetPath: string, data: SidecarData) {
        const stem = baseName(presetPath).replace(/\.xml$/i, '');
        downloadText(`${stem}.midibrain.json`, JSON.stringify(data, null, 2) + '\n', 'application/json');
      },
      async importSidecar() {
        const picked = await pickFile('.json,application/json');
        if (!picked) return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(picked.text);
        } catch {
          throw new Error('Could not read labels file — invalid JSON.');
        }
        if (!isValidSidecar(parsed)) {
          throw new Error('Invalid .midibrain.json labels file.');
        }
        return { labels: { ...(parsed.labels ?? {}) } };
      },
      isExamplePath: (presetPath) => presetPath === EXAMPLE_PATH,
      canWriteInPlace: (presetPath) => Boolean(presetPath && presetPath !== EXAMPLE_PATH && fileHandles.has(presetPath)),
    },

    async openResolumeFile(): Promise<ResolumeFileResult | null> {
      if (env.showOpenFilePicker) {
        let handles: WebFileHandleLike[];
        try {
          handles = await env.showOpenFilePicker({
            multiple: false,
            types: [{ description: 'Resolume MIDI preset', accept: { 'application/xml': ['.xml'] } }],
          });
        } catch (err) {
          if (isAbortError(err)) return null;
          throw err;
        }
        const handle = handles[0];
        if (!handle) return null;
        const file = await handle.getFile();
        if (typeof file.size === 'number' && file.size > MAX_FILE_BYTES) {
          throw new Error('Preset must be no larger than 10 MB.');
        }
        const text = await file.text();
        checkPresetSize(text);
        const key = await entryPath(handle);
        fileHandles.set(key, handle);
        openedOriginals.set(key, text);
        backedUpThisSession.delete(key);
        return { path: key, text };
      }

      const picked = await pickFile('.xml,text/xml,application/xml');
      if (!picked) return null;
      checkPresetSize(picked.text);
      // Without a file handle the browser gives no reliable identity.
      return { path: `import-${crypto.randomUUID()}/${picked.name}`, text: picked.text };
    },

    async openResolumePath(targetPath: string): Promise<ResolumeFileResult | null> {
      if (targetPath === EXAMPLE_PATH) {
        return { path: EXAMPLE_PATH, text: env.exampleXml };
      }
      const handle = folderHandles.get(targetPath) ?? fileHandles.get(targetPath);
      if (!handle) return null;
      const file = await handle.getFile();
      if (typeof file.size === 'number' && file.size > MAX_FILE_BYTES) {
        throw new Error('Preset must be no larger than 10 MB.');
      }
      const text = await file.text();
      checkPresetSize(text);
      fileHandles.set(targetPath, handle);
      openedOriginals.set(targetPath, text);
      backedUpThisSession.delete(targetPath);
      return { path: targetPath, text };
    },

    async saveResolumeFile(targetPath: string | null, text: string): Promise<ResolumeSaveResult | null> {
      checkPresetSize(text);
      const isExample = targetPath === EXAMPLE_PATH;
      const existingHandle = targetPath && !isExample ? fileHandles.get(targetPath) : undefined;

      if (existingHandle && targetPath) {
        await ensureBackupBeforeOverwrite(targetPath, existingHandle);
        const writable = await existingHandle.createWritable();
        await writable.write(text);
        await writable.close();
        openedOriginals.set(targetPath, text);
        return { path: targetPath };
      }

      if (env.showSaveFilePicker) {
        const suggestedName = targetPath && !isExample ? baseName(targetPath) : 'Resolume Preset.xml';
        let handle: WebFileHandleLike;
        try {
          handle = await env.showSaveFilePicker({
            suggestedName,
            types: [{ description: 'Resolume MIDI preset', accept: { 'application/xml': ['.xml'] } }],
          });
        } catch (err) {
          if (isAbortError(err)) return null;
          throw err;
        }
        const outPath = await entryPath(handle);
        await ensureBackupBeforeOverwrite(outPath, handle);
        const writable = await handle.createWritable();
        await writable.write(text);
        await writable.close();
        fileHandles.set(outPath, handle);
        openedOriginals.set(outPath, text);
        return { path: outPath };
      }

      // Safari / Firefox download fallback — never overwrites the original on disk.
      const outName = targetPath && !isExample ? baseName(targetPath) : 'Resolume Preset.xml';
      downloadText(outName, text, 'application/xml');
      const path = targetPath && !isExample ? targetPath : `import-${crypto.randomUUID()}/${outName}`;
      return { path };
    },

    async listPresets(): Promise<PresetListing> {
      return { folder: folderName, presets: [...folderEntries] };
    },

    async readSidecar(presetPath: string): Promise<SidecarData | null> {
      try {
        const saved = await idbGet<SidecarData>(idb, STORE_SIDECARS, presetPath);
        if (isValidSidecar(saved)) {
          if (presetPath === EXAMPLE_PATH && env.exampleSidecar && Object.keys(saved.labels ?? {}).length === 0) {
            return { ...env.exampleSidecar, labels: { ...(env.exampleSidecar.labels ?? {}) } };
          }
          return saved;
        }
      } catch {
        // fall through to default example sidecar if applicable
      }
      if (presetPath === EXAMPLE_PATH && env.exampleSidecar) {
        return { ...env.exampleSidecar, labels: { ...(env.exampleSidecar.labels ?? {}) } };
      }
      return null;
    },

    async writeSidecar(presetPath: string, data: SidecarData): Promise<boolean> {
      try {
        await idbPut(idb, STORE_SIDECARS, presetPath, data);
        return true;
      } catch {
        return false;
      }
    },

    async watchFolder(): Promise<boolean> { return false; },
    async unwatchFolder(): Promise<boolean> { return false; },
    async defaultPresetsFolder(): Promise<string> { return folderName; },
    onWatcherChange(): () => void { return () => {}; },

    async listMidiInputs(): Promise<string[]> {
      // Strictly passive: never triggers requestMIDIAccess during the 3 s poll.
      if (midiStatus !== 'granted' || !midiAccess) return [];
      return [...buildNamedInputs().keys()];
    },

    async openMidiInput(name: string): Promise<boolean> {
      if (midiStatus !== 'granted' || !midiAccess) return false;
      if (activeInputs.has(name)) return true;
      const input = buildNamedInputs().get(name);
      if (!input) return false;
      try {
        await input.open?.();
        input.onmidimessage = (ev) => {
          const decoded = decodeWebMidiBytes(ev.data, name, now());
          if (!decoded) return;
          for (const cb of midiListeners) cb(decoded);
        };
        activeInputs.set(name, input);
        return true;
      } catch {
        return false;
      }
    },

    async closeMidiInput(name: string): Promise<boolean> {
      return detachInput(name);
    },

    onMidiMessage(callback: (payload: MidiMessagePayload) => void): () => void {
      midiListeners.add(callback);
      return () => { midiListeners.delete(callback); };
    },

    onMenuCommand(callback: (channel: string) => void): () => void {
      menuListeners.add(callback);
      if (!keydownAttached) {
        env.addWindowListener?.('keydown', onKeyDown);
        keydownAttached = true;
      }
      return () => {
        menuListeners.delete(callback);
        if (menuListeners.size === 0 && keydownAttached) {
          env.removeWindowListener?.('keydown', onKeyDown);
          keydownAttached = false;
        }
      };
    },

    setDirty(dirty: boolean): void {
      isDirty = Boolean(dirty);
      if (isDirty && !beforeUnloadAttached) {
        env.addWindowListener?.('beforeunload', onBeforeUnload);
        beforeUnloadAttached = true;
      } else if (!isDirty && beforeUnloadAttached) {
        env.removeWindowListener?.('beforeunload', onBeforeUnload);
        beforeUnloadAttached = false;
      }
    },

    logError,
  };

  function dispose() {
    for (const name of [...activeInputs.keys()]) detachInput(name);
    if (keydownAttached) {
      env.removeWindowListener?.('keydown', onKeyDown);
      keydownAttached = false;
    }
    if (beforeUnloadAttached) {
      env.removeWindowListener?.('beforeunload', onBeforeUnload);
      beforeUnloadAttached = false;
    }
    menuListeners.clear();
    midiListeners.clear();
  }

  return { api, platform, dispose };
}
