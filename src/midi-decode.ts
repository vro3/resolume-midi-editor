import type { MidiMessagePayload } from './types/api.ts';

/**
 * Decode raw Web MIDI bytes into the exact MidiMessagePayload shape produced
 * by electron/midi-engine.cjs (easymidi semantics).
 *
 * Returns null for System Common / System Realtime (>= 0xF0), data bytes
 * without a status byte (< 0x80), or truncated messages.
 */
export function decodeWebMidiBytes(
  data: ArrayLike<number> | null | undefined,
  inputName: string,
  timestamp: number,
): MidiMessagePayload | null {
  if (!data || data.length < 1) return null;
  const status = data[0] & 0xff;
  if (status < 0x80 || status >= 0xf0) return null;

  const channel = status & 0x0f;
  const family = status & 0xf0;

  switch (family) {
    case 0x80: {
      if (data.length < 3) return null;
      const note = data[1] & 0x7f;
      const velocity = data[2] & 0x7f;
      return { inputName, eventType: 'noteoff', msg: { note, velocity, channel }, rawBytes: [status, note, velocity], timestamp };
    }
    case 0x90: {
      if (data.length < 3) return null;
      const note = data[1] & 0x7f;
      const velocity = data[2] & 0x7f;
      return { inputName, eventType: 'noteon', msg: { note, velocity, channel }, rawBytes: [status, note, velocity], timestamp };
    }
    case 0xa0: {
      if (data.length < 3) return null;
      const note = data[1] & 0x7f;
      const pressure = data[2] & 0x7f;
      return { inputName, eventType: 'poly aftertouch', msg: { note, pressure, channel }, rawBytes: [status, note, pressure], timestamp };
    }
    case 0xb0: {
      if (data.length < 3) return null;
      const controller = data[1] & 0x7f;
      const value = data[2] & 0x7f;
      return { inputName, eventType: 'cc', msg: { controller, value, channel }, rawBytes: [status, controller, value], timestamp };
    }
    case 0xc0: {
      if (data.length < 2) return null;
      const number = data[1] & 0x7f;
      return { inputName, eventType: 'program', msg: { number, channel }, rawBytes: [status, number], timestamp };
    }
    case 0xd0: {
      if (data.length < 2) return null;
      const pressure = data[1] & 0x7f;
      return { inputName, eventType: 'channel aftertouch', msg: { pressure, channel }, rawBytes: [status, pressure], timestamp };
    }
    case 0xe0: {
      if (data.length < 3) return null;
      const lsb = data[1] & 0x7f;
      const msb = data[2] & 0x7f;
      // Unsigned 14-bit value (0..16383, center 8192), matching electron/midi-bytes.cjs.
      const value = lsb | (msb << 7);
      return { inputName, eventType: 'pitch', msg: { value, channel }, rawBytes: [status, lsb, msb], timestamp };
    }
    default:
      return null;
  }
}
