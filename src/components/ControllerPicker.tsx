// Minimal "Listen on:" input picker. Replaces MidiBrain's full Live Routing
// sidebar — the standalone editor only needs to know which controller to
// listen to for the per-row Learn feature.

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { WebMidiStatus } from '../types/api';

interface Props {
  inputs: string[];
  refresh: () => void;
  busy: boolean;
  selectedInput: string | null;
  onSelectInput: (name: string | null) => void;
}

export default function ControllerPicker({ inputs, busy, refresh, selectedInput, onSelectInput }: Props) {
  const web = window.api?.web;
  const [midiStatus, setMidiStatus] = useState<WebMidiStatus>(() => web?.getMidiStatus() ?? 'granted');
  const [requesting, setRequesting] = useState(false);

  // Open the selected input on the host side so the engine subscribes.
  useEffect(() => {
    const api = window.api;
    if (!api || !selectedInput) return;
    api.openMidiInput(selectedInput);
    return () => {
      api.closeMidiInput(selectedInput);
    };
  }, [selectedInput]);

  if (web && midiStatus !== 'granted') {
    if (midiStatus === 'unsupported') {
      return (
        <span className="text-[11px] text-zinc-500 whitespace-nowrap" title="Web MIDI is required for MIDI Learn in the browser. Manual editing works in every browser.">
          MIDI Learn: Chrome/Edge
        </span>
      );
    }
    const enable = async () => {
      setRequesting(true);
      try {
        const next = await web.requestMidiAccess();
        setMidiStatus(next);
        if (next === 'granted') refresh();
      } finally {
        setRequesting(false);
      }
    };
    return (
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void enable()}
          disabled={requesting}
          className="text-xs px-2.5 py-1 rounded bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 whitespace-nowrap disabled:opacity-50"
          title="Request browser MIDI input access for per-row MIDI Learn (no SysEx required)"
        >
          {requesting ? 'Checking MIDI…' : midiStatus === 'denied' ? 'MIDI blocked · Retry' : 'Enable MIDI'}
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <label className="text-[10px] uppercase tracking-widest text-zinc-500 font-bold whitespace-nowrap">
        Listen on
      </label>
      <select
        value={selectedInput ?? ''}
        onChange={(e) => onSelectInput(e.target.value || null)}
        className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-xs text-zinc-100 min-w-[140px] sm:min-w-[180px]"
      >
        <option value="">— No controller —</option>
        {inputs.map((name) => (
          <option key={name} value={name}>{name}</option>
        ))}
      </select>
      <button
        onClick={refresh}
        disabled={busy}
        className="w-7 h-7 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-400 disabled:opacity-50"
        title="Refresh device list"
      >
        <RefreshCw size={12} className={busy ? 'animate-spin' : ''} />
      </button>
    </div>
  );
}
