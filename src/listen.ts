// Hands-free listening. The microphone runs with the system's echo
// cancellation, so AMOS's own voice is not heard as the person. A simple
// level detector with a moving noise floor decides when someone starts and
// stops talking:
//   - start: louder than the floor for a moment -> `onSpeechStart` (the app
//     uses it to stop AMOS talking, as a person would when interrupted);
//   - stop: quiet for a while -> the clip, with a little lead-in, goes to
//     `onClip` as 24 kHz mono signed-16 PCM.
// Nothing is recorded between utterances.

import { listMicrophones, matchMicrophone, type Microphone } from "./microphones.ts";

export type ListenState = "opening" | "off" | "listening" | "hearing";

export type ListenerOptions = {
  requestPermission: () => Promise<void>;
  onSpeechStart: () => void;
  onInput?: (name: string) => void;
  onClip: (pcm: Uint8Array) => void;
  onState: (state: ListenState) => void;
  /** True while AMOS is speaking: it then takes a clearer voice to start. */
  amosSpeaking: () => boolean;
  /** The microphone level (0..1), a few times a second. */
  onLevel?: (level: number) => void;
  /** Something is wrong that the person should hear about. */
  onProblem?: (sentence: string) => void;
  /** Diagnostic lines for the app log. */
  log?: (line: string) => void;
};

const TARGET_RATE = 24000;
const START_MS = 95; // this long above the threshold starts an utterance
const END_MS = 850; // this long of quiet ends it
const LEAD_MS = 300; // kept from just before the start
const MIN_SPEECH_MS = 240; // shorter bursts are coughs and clicks
const MAX_CLIP_MS = 55_000; // the platform takes 60 s; send long speech in parts

export function rms(block: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
  return Math.sqrt(sum / Math.max(1, block.length));
}

/** Resample to 24 kHz and encode as little-endian signed 16-bit. */
export function toPcm24k(samples: Float32Array, rate: number): Uint8Array {
  const count = Math.max(0, Math.floor((samples.length * TARGET_RATE) / rate));
  const out = new DataView(new ArrayBuffer(count * 2));
  const step = rate / TARGET_RATE;
  for (let i = 0; i < count; i++) {
    const at = i * step;
    const low = Math.floor(at);
    const high = Math.min(low + 1, samples.length - 1);
    const value = samples[low] + (samples[high] - samples[low]) * (at - low);
    const clipped = Math.max(-1, Math.min(1, value));
    out.setInt16(i * 2, Math.round(clipped * 32767), true);
  }
  return new Uint8Array(out.buffer);
}

function join(blocks: Float32Array[]): Float32Array {
  const total = blocks.reduce((n, b) => n + b.length, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const block of blocks) {
    out.set(block, at);
    at += block.length;
  }
  return out;
}

type GateEvents = {
  start: () => void;
  end: () => void;
  clip: (samples: Float32Array) => void;
  strict: () => boolean;
};

/** The speech detector on its own, so it can be tested without a microphone. */
export class SpeechGate {
  private floor = 0.004;
  private loudMs = 0;
  private quietMs = 0;
  private onsetGapMs = 0;
  private speechMs = 0;
  private lead: Float32Array[] = [];
  private leadMs = 0;
  private clip: Float32Array[] = [];
  private clipMs = 0;
  speaking = false;
  private rate: number;
  private events: GateEvents;

  constructor(rate: number, events: GateEvents) {
    this.rate = rate;
    this.events = events;
  }

  feed(block: Float32Array): void {
    const ms = (block.length / this.rate) * 1000;
    const level = rms(block);
    const strict = this.events.strict();
    const threshold = Math.max(strict ? 0.035 : 0.012, this.floor * (strict ? 5 : 3));
    const loud = level > threshold;
    if (!this.speaking) {
      // Do not learn the start of a sentence as room noise. Worklet blocks
      // are typically just 128 samples, so smoothing must use elapsed time.
      if (!loud && this.loudMs === 0) {
        const weight = 1 - Math.exp(-ms / 750);
        this.floor += (Math.min(level, 0.05) - this.floor) * weight;
      }
      this.lead.push(block);
      this.leadMs += ms;
      while (this.leadMs > LEAD_MS && this.lead.length > 1) {
        this.leadMs -= (this.lead.shift()!.length / this.rate) * 1000;
      }
      if (loud) {
        this.loudMs += ms;
        this.onsetGapMs = 0;
      } else {
        this.onsetGapMs += ms;
        if (this.onsetGapMs > 55) this.loudMs = 0;
      }
      if (this.loudMs >= START_MS) {
        this.speaking = true;
        this.clip = [...this.lead];
        this.clipMs = this.leadMs;
        this.speechMs = this.loudMs;
        this.quietMs = 0;
        this.lead = [];
        this.leadMs = 0;
        this.events.start();
      }
      return;
    }
    this.clip.push(block);
    this.clipMs += ms;
    if (loud) {
      this.speechMs += ms;
      this.quietMs = 0;
    } else {
      this.quietMs += ms;
    }
    if (this.quietMs >= END_MS || this.clipMs >= MAX_CLIP_MS) this.finish();
  }

  /** End the utterance when silence or the duration limit is reached. */
  finish(): void {
    if (!this.speaking) return;
    const samples = join(this.clip);
    const enough = this.speechMs >= MIN_SPEECH_MS;
    this.speaking = false;
    this.clip = [];
    this.clipMs = 0;
    this.loudMs = 0;
    this.quietMs = 0;
    this.speechMs = 0;
    this.onsetGapMs = 0;
    this.events.end();
    if (enough) this.events.clip(samples);
  }
}

export class Listener {
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private attempt = 0;
  private options: ListenerOptions;

  constructor(options: ListenerOptions) {
    this.options = options;
  }

  get on(): boolean {
    return this.context !== null;
  }

  /** Call straight from the click: the audio is created before any wait, so
   * the browser counts it as started by the person and lets it run. */
  async start(preferred?: Microphone | null): Promise<void> {
    if (this.on) return;
    const attempt = ++this.attempt;
    const log = this.options.log ?? (() => undefined);
    const context = new AudioContext();
    this.context = context;
    this.options.onState("opening");
    const resumed = context.resume().catch(() => undefined);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw Error("Microphone capture is unavailable in this window.");
      let deviceId: string | undefined;
      if (preferred) {
        let device = matchMicrophone(preferred, await listMicrophones());
        if (attempt !== this.attempt) return;
        if (!device) {
          // WebKit hides labels and rotates IDs on a fresh launch. Obtain
          // names under this Talk gesture, then open only the saved input.
          await this.options.requestPermission();
          if (attempt !== this.attempt) return;
          const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
          try {
            if (attempt !== this.attempt) return;
            this.stream = probe;
            device = matchMicrophone(preferred, await listMicrophones());
          } finally {
            probe.getTracks().forEach(track => track.stop());
            if (this.stream === probe) this.stream = null;
          }
        }
        if (attempt !== this.attempt) return;
        if (!device) throw Error("The saved microphone is unavailable.");
        deviceId = device.id;
      }
      await this.options.requestPermission();
      if (attempt !== this.attempt) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      if (attempt !== this.attempt) { stream.getTracks().forEach(track => track.stop()); return; }
      this.stream = stream;
      const track = stream.getAudioTracks()[0];
      if (!track) throw Error("No microphone input was found.");
      this.options.onInput?.(track.label);
      track.onended = () => {
        if (attempt !== this.attempt) return;
        this.stop();
        this.options.onProblem?.("The microphone disconnected. Select an input and start listening again.");
      };
      await resumed;
      if (attempt !== this.attempt) return;
      await context.audioWorklet.addModule("/mic-worklet.js");
      if (attempt !== this.attempt) return;
      this.capture(context, stream, log);
    } catch (error) {
      if (attempt !== this.attempt) return;
      this.stop();
      throw error;
    }
  }

  private capture(context: AudioContext, stream: MediaStream, log: (line: string) => void): void {
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "mic-tap");
    const gate = new SpeechGate(context.sampleRate, {
      start: () => {
        this.options.onState("hearing");
        this.options.onSpeechStart();
      },
      end: () => this.options.onState("listening"),
      clip: (samples) => this.options.onClip(toPcm24k(samples, context.sampleRate)),
      strict: this.options.amosSpeaking,
    });
    let blocks = 0;
    let peak = 0;
    let lastLevel = 0;
    node.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (this.node !== node) return;
      blocks++;
      const level = rms(event.data);
      peak = Math.max(peak, level);
      const now = performance.now();
      if (now - lastLevel > 80) {
        lastLevel = now;
        this.options.onLevel?.(level);
      }
      gate.feed(event.data);
    };
    // If no sound arrives, say so instead of sitting there "listening".
    setTimeout(() => {
      if (this.node !== node) return;
      log(`mic: after 2s blocks=${blocks} peak=${peak.toFixed(4)} context=${context.state}`);
      if (blocks === 0) this.options.onProblem?.("No sound is coming from the microphone.");
    }, 2000);
    source.connect(node);
    // The tap produces no sound; it is connected only so it keeps running.
    const mute = context.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(context.destination);
    this.context = context;
    this.stream = stream;
    this.node = node;
    this.options.onState("listening");
  }

  stop(): void {
    this.attempt++;
    this.node?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    void this.context?.close();
    this.context = null;
    this.stream = null;
    this.node = null;
    this.options.onState("off");
  }
}
