/// <reference types="vite/client" />
import exampleXml from './example-preset.xml?raw';
import { createWebBridge, type MidiAccessLike, type WebDirHandleLike, type WebFileHandleLike } from './web-bridge.ts';

/**
 * Install the browser bridge onto window.api / window.platform when not
 * running inside Electron (where electron/preload.cjs already defines both).
 */
export function installWebBridge(): void {
  if (typeof window === 'undefined' || window.api) return;
  const win = window as unknown as {
    showOpenFilePicker?: (opts?: unknown) => Promise<WebFileHandleLike[]>;
    showSaveFilePicker?: (opts?: unknown) => Promise<WebFileHandleLike>;
    showDirectoryPicker?: (opts?: unknown) => Promise<WebDirHandleLike>;
  };
  const nav = navigator as unknown as {
    userAgent?: string;
    requestMIDIAccess?: (opts?: { sysex?: boolean }) => Promise<MidiAccessLike>;
  };
  const { api, platform } = createWebBridge({
    exampleXml,
    exampleSidecar: {
      labels: {
        '1': 'Intro Loop',
        '2': 'Verse Wash',
        '3': 'Chorus Pulse',
        '4': 'Next Column',
        '5': 'Blackout',
        '6': 'Clear All',
        '7': 'Comp Speed',
        '8': 'Master Opacity',
        '9': 'Layer 1 Opacity',
        '10': 'Layer 2 Opacity',
      },
    },
    userAgent: nav.userAgent ?? '',
    indexedDB: typeof indexedDB !== 'undefined' ? indexedDB : undefined,
    showOpenFilePicker: typeof win.showOpenFilePicker === 'function' ? win.showOpenFilePicker.bind(window) : undefined,
    showSaveFilePicker: typeof win.showSaveFilePicker === 'function' ? win.showSaveFilePicker.bind(window) : undefined,
    showDirectoryPicker: typeof win.showDirectoryPicker === 'function' ? win.showDirectoryPicker.bind(window) : undefined,
    requestMIDIAccess: typeof nav.requestMIDIAccess === 'function' ? nav.requestMIDIAccess.bind(navigator) : undefined,
    addWindowListener: (type, fn) => window.addEventListener(type, fn as EventListener),
    removeWindowListener: (type, fn) => window.removeEventListener(type, fn as EventListener),
  });
  window.api = api;
  window.platform = platform;
}
