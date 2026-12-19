import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeWebMidiBytes } from '../src/midi-decode.ts';
import { createWebBridge, EXAMPLE_PATH, MAX_FILE_BYTES } from '../src/web-bridge.ts';

function createMemoryIdb(opts = {}) {
  const dbs = new Map();
  return {
    open(name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        let stores = dbs.get(name);
        const isNew = !stores;
        if (!stores) {
          stores = new Map();
          dbs.set(name, stores);
        }
        const db = {
          objectStoreNames: { contains: (s) => stores.has(s) },
          createObjectStore(s) { if (!stores.has(s)) stores.set(s, new Map()); },
          close() {},
          transaction(storeName) {
            const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
            const map = stores.get(storeName);
            let failed = false;
            const store = {
              getAllKeys() {
                const r = { result: Array.from(map.keys()), onsuccess: null };
                queueMicrotask(() => r.onsuccess?.());
                return r;
              },
              get(key) {
                const r = { result: undefined, onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  r.result = map.get(key);
                  r.onsuccess?.();
                });
                return r;
              },
              put(value, key) {
                if (storeName === 'backups' && opts.failBackupPut) {
                  failed = true;
                  tx.error = new Error('quota');
                  queueMicrotask(() => tx.onerror?.());
                  return {};
                }
                map.set(key, value);
                queueMicrotask(() => { if (!failed) tx.oncomplete?.(); });
                return {};
              },
            };
            tx.objectStore = () => store;
            return tx;
          },
        };
        req.result = db;
        if (isNew) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function makeFakeFileHandle(name, initialText) {
  let content = initialText;
  let writeCount = 0;
  return {
    kind: 'file',
    name,
    async isSameEntry(other) { return other === this; },
    get text() { return content; },
    get writeCount() { return writeCount; },
    async getFile() {
      return { size: Buffer.byteLength(content, 'utf8'), async text() { return content; } };
    },
    async createWritable() {
      let buf = '';
      return {
        async write(data) { buf += data; },
        async close() { content = buf; writeCount += 1; },
      };
    },
  };
}

test('decodeWebMidiBytes covers all 7 channel-voice families and ignores system/realtime bytes', () => {
  assert.deepEqual(decodeWebMidiBytes([0x92, 60, 127], 'Pad', 10), {
    inputName: 'Pad', eventType: 'noteon', msg: { note: 60, velocity: 127, channel: 2 }, rawBytes: [0x92, 60, 127], timestamp: 10,
  });
  assert.deepEqual(decodeWebMidiBytes([0x82, 60, 0], 'Pad', 11), {
    inputName: 'Pad', eventType: 'noteoff', msg: { note: 60, velocity: 0, channel: 2 }, rawBytes: [0x82, 60, 0], timestamp: 11,
  });
  assert.deepEqual(decodeWebMidiBytes([0xb0, 7, 100], 'Pad', 12), {
    inputName: 'Pad', eventType: 'cc', msg: { controller: 7, value: 100, channel: 0 }, rawBytes: [0xb0, 7, 100], timestamp: 12,
  });
  assert.deepEqual(decodeWebMidiBytes([0xc5, 42], 'Pad', 13), {
    inputName: 'Pad', eventType: 'program', msg: { number: 42, channel: 5 }, rawBytes: [0xc5, 42], timestamp: 13,
  });
  assert.deepEqual(decodeWebMidiBytes([0xd1, 88], 'Pad', 14), {
    inputName: 'Pad', eventType: 'channel aftertouch', msg: { pressure: 88, channel: 1 }, rawBytes: [0xd1, 88], timestamp: 14,
  });
  assert.deepEqual(decodeWebMidiBytes([0xa3, 64, 55], 'Pad', 15), {
    inputName: 'Pad', eventType: 'poly aftertouch', msg: { note: 64, pressure: 55, channel: 3 }, rawBytes: [0xa3, 64, 55], timestamp: 15,
  });
  // Pitch bend center: LSB=0, MSB=64 => 8192 unsigned (matches electron/midi-bytes.cjs).
  assert.deepEqual(decodeWebMidiBytes([0xe0, 0x00, 0x40], 'Pad', 16), {
    inputName: 'Pad', eventType: 'pitch', msg: { value: 8192, channel: 0 }, rawBytes: [0xe0, 0x00, 0x40], timestamp: 16,
  });
  assert.equal(decodeWebMidiBytes([0xf8], 'Pad', 17), null); // MIDI clock
  assert.equal(decodeWebMidiBytes([0xfe], 'Pad', 18), null); // Active sensing
  assert.equal(decodeWebMidiBytes([0xf0, 0x7e, 0xf7], 'Pad', 19), null); // SysEx
  assert.equal(decodeWebMidiBytes([0x90, 60], 'Pad', 20), null); // Truncated
  assert.equal(decodeWebMidiBytes([0x40, 0x00], 'Pad', 21), null); // Running data byte
});

test('listMidiInputs is passive until requestMidiAccess is called explicitly (no SysEx)', async () => {
  let calls = 0;
  let receivedOpts = null;
  const fakeInput1 = { id: '1', name: 'APC mini', onmidimessage: null };
  const fakeInput2 = { id: '2', name: 'APC mini', onmidimessage: null };
  const { api, dispose } = createWebBridge({
    exampleXml: '<MidiShortcutPreset/>',
    requestMIDIAccess: async (opts) => {
      calls += 1;
      receivedOpts = opts;
      return { inputs: new Map([['1', fakeInput1], ['2', fakeInput2]]), onstatechange: null };
    },
  });

  assert.equal(api.web.getMidiStatus(), 'unrequested');
  assert.deepEqual(await api.listMidiInputs(), []);
  assert.deepEqual(await api.listMidiInputs(), []);
  assert.equal(calls, 0);

  const status = await api.web.requestMidiAccess();
  assert.equal(status, 'granted');
  assert.equal(calls, 1);
  assert.deepEqual(receivedOpts, { sysex: false });
  assert.deepEqual(await api.listMidiInputs(), ['APC mini', 'APC mini (2)']);

  const received = [];
  api.onMidiMessage((p) => received.push(p));
  assert.equal(await api.openMidiInput('APC mini (2)'), true);
  fakeInput2.onmidimessage({ data: new Uint8Array([0xf8]) });
  fakeInput2.onmidimessage({ data: new Uint8Array([0xb0, 48, 64]) });
  assert.equal(received.length, 1);
  assert.equal(received[0].inputName, 'APC mini (2)');
  assert.equal(received[0].msg.controller, 48);

  dispose();
  assert.equal(fakeInput2.onmidimessage, null);
});

test('in-place save backs up original XML once per session and aborts write if backup fails', async () => {
  const handle = makeFakeFileHandle('Show.xml', '<orig/>');
  const downloads = [];
  const { api } = createWebBridge({
    exampleXml: '<example/>',
    indexedDB: createMemoryIdb(),
    showOpenFilePicker: async () => [handle],
    showSaveFilePicker: async () => handle,
    downloadText: (filename, text) => downloads.push({ filename, text }),
  });

  const opened = await api.openResolumeFile();
  assert.ok(opened.path.endsWith('/Show.xml'));
  assert.equal(opened.text, '<orig/>');

  await api.saveResolumeFile(opened.path, '<v1/>');
  await api.saveResolumeFile(opened.path, '<v2/>');
  assert.equal(handle.text, '<v2/>');
  assert.equal(handle.writeCount, 2);
  assert.equal(await api.web.hasBackup(opened.path), true);

  assert.equal(await api.web.downloadBackup(opened.path), true);
  assert.deepEqual(downloads, [{ filename: 'Show.xml.bak', text: '<orig/>' }]);

  // If IndexedDB backup fails, write is aborted with zero disk writes.
  const handle2 = makeFakeFileHandle('Protected.xml', '<keep/>');
  const { api: failApi } = createWebBridge({
    exampleXml: '<example/>',
    indexedDB: createMemoryIdb({ failBackupPut: true }),
    showOpenFilePicker: async () => [handle2],
    showSaveFilePicker: async () => handle2,
  });
  const other = await failApi.openResolumeFile();
  await assert.rejects(
    () => failApi.saveResolumeFile(other.path, '<clobber/>'),
    /nothing was written/,
  );
  assert.equal(handle2.text, '<keep/>');
  assert.equal(handle2.writeCount, 0);
});

test('fallback file picker cancel returns null, example save prompts Save As, and 10 MB cap holds', async () => {
  const downloads = [];
  const { api } = createWebBridge({
    exampleXml: '<example/>',
    indexedDB: createMemoryIdb(),
    pickFileViaInput: async () => null,
    downloadText: (filename, text) => downloads.push({ filename, text }),
  });

  assert.equal(await api.openResolumeFile(), null);
  const ex = await api.web.openExamplePreset();
  assert.equal(ex.path, EXAMPLE_PATH);
  const saved = await api.saveResolumeFile(EXAMPLE_PATH, '<edited/>');
  assert.ok(saved.path.endsWith('/Resolume Preset.xml'));
  assert.deepEqual(downloads, [{ filename: 'Resolume Preset.xml', text: '<edited/>' }]);

  await assert.rejects(
    () => api.saveResolumeFile('Big.xml', 'a'.repeat(MAX_FILE_BYTES + 1)),
    /no larger than 10 MB/,
  );
});

test('keyboard shortcuts and beforeunload dirty guard attach/detach cleanly', () => {
  const listeners = new Map();
  const { api, platform, dispose } = createWebBridge({
    exampleXml: '<example/>',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    addWindowListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeWindowListener: (type, fn) => listeners.get(type)?.delete(fn),
  });
  assert.equal(platform.os, 'darwin');

  const commands = [];
  const off = api.onMenuCommand((ch) => commands.push(ch));
  const fireKey = (ev) => { for (const fn of listeners.get('keydown') ?? []) fn(ev); };

  let prevented = false;
  fireKey({ key: 's', metaKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  fireKey({ key: 'S', metaKey: true, shiftKey: true });
  fireKey({ key: 'z', metaKey: true, target: { tagName: 'INPUT' } }); // skipped in text field
  fireKey({ key: 'z', metaKey: true, target: { tagName: 'BODY' } });
  assert.deepEqual(commands, ['menu:save', 'menu:save-as', 'menu:undo']);

  api.setDirty(true);
  assert.equal(listeners.get('beforeunload')?.size, 1);
  const unloadEv = { prevented: false, returnValue: 'x', preventDefault() { this.prevented = true; } };
  for (const fn of listeners.get('beforeunload')) fn(unloadEv);
  assert.equal(unloadEv.prevented, true);
  assert.equal(unloadEv.returnValue, '');

  api.setDirty(false);
  assert.equal(listeners.get('beforeunload')?.size, 0);
  off();
  assert.equal(listeners.get('keydown')?.size, 0);
  dispose();
});

test('Save As protects nonempty destinations and backs up a new file on its first overwrite', async () => {
  const existing = makeFakeFileHandle('Show.xml', 'existing');
  let target = existing;
  const { api } = createWebBridge({ exampleXml: '', indexedDB: createMemoryIdb({ failBackupPut: true }),
    showSaveFilePicker: async () => target });
  await assert.rejects(api.saveResolumeFile(null, 'clobber'), /nothing was written/);
  assert.equal(existing.writeCount, 0);
  target = makeFakeFileHandle('Show.xml', '');
  const saved = await api.saveResolumeFile(null, 'first');
  await assert.rejects(api.saveResolumeFile(saved.path, 'second'), /nothing was written/);
  assert.equal(target.text, 'first');
});

test('two identical filenames keep independent destinations, sidecars and backups across sessions', async () => {
  const a = makeFakeFileHandle('Show.xml', 'one');
  const b = makeFakeFileHandle('Show.xml', 'two');
  const copies = [];
  const env = { exampleXml: '', indexedDB: createMemoryIdb(), showOpenFilePicker: async () => [a],
    showSaveFilePicker: async () => b, downloadText: (_, text) => copies.push(text) };
  const { api } = createWebBridge(env);
  const first = await api.openResolumeFile();
  const second = await api.saveResolumeFile(null, 'edited B');
  assert.notEqual(first.path, second.path);
  await api.writeSidecar(first.path, { labels: { key: 'A' } });
  await api.writeSidecar(second.path, { labels: { key: 'B' } });
  await api.saveResolumeFile(first.path, 'edited A');
  assert.equal(a.text, 'edited A');
  assert.equal(b.text, 'edited B');
  const reopened = createWebBridge(env).api;
  const path = (await reopened.openResolumeFile()).path;
  assert.equal(path, first.path);
  assert.equal((await reopened.readSidecar(path)).labels.key, 'A');
  await reopened.web.downloadBackup(path);
  await reopened.web.downloadBackup(second.path);
  assert.deepEqual(copies, ['one', 'two']);
  await api.saveResolumeFile(first.path, 'newer');
  await assert.rejects(reopened.saveResolumeFile(path, 'stale'), /changed on disk/);
  assert.equal(a.text, 'newer');
});

test('unverified filename-only labels are recoverable without applying them to the next preset', async () => {
  const h = makeFakeFileHandle('Same.xml', '<xml/>');
  const { api } = createWebBridge({ exampleXml: '', indexedDB: createMemoryIdb(), showOpenFilePicker: async () => [h] });
  await api.writeSidecar('MIDI/Same.xml', { labels: { a: 'legacy' } });
  await api.writeSidecar('Other.xml', { labels: { b: 'unrelated' } });
  const opened = await api.openResolumeFile();
  assert.equal(await api.readSidecar(opened.path), null);
  assert.deepEqual(await api.web.earlierCopies(opened.path), [{path:'MIDI/Same.xml',backup:false,labels:true}]);
  assert.equal((await api.readSidecar('MIDI/Same.xml')).labels.a, 'legacy');
});
