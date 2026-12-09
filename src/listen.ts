// Detect local speech, keeping a short lead-in, and submit each utterance
// as 24 kHz mono PCM. Gate possible speaker echo before it can start a turn.

import { listMicrophones, matchMicrophone, type Microphone } from "./microphones.ts";

export type ListenState = "opening" | "off" | "listening" | "hearing";

export type ListenerOptions = {
  requestPermission: () => Promise<void>;
  onSpeechStart: () => void;
  onInput?: (name: string) => void;
  onClip: (pcm: Uint8Array) => void;
  onState: (state: ListenState) => void;
  /** Classify mic blocks against the local speaker signal and its acoustic tail. */
  micInput: (level: number) => "pass" | "silence" | "block";
  onDiscard?: () => void;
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
  discard?: () => void;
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

  feed(block: Float32Array, suppress = false, quiet = false): void {
    if (suppress) {
      if (this.speaking || this.lead.length) this.reset();
      return;
    }
    const ms = (block.length / this.rate) * 1000;
    const level = quiet ? 0 : rms(block);
    const threshold = Math.max(0.012, this.floor * 3);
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
    this.reset();
    if (enough) this.events.clip(samples);
    else this.events.discard?.();
  }

  private reset(): void {
    if (this.speaking) this.events.end();
    this.speaking = false;
    this.lead = [];
    this.leadMs = 0;
    this.clip = [];
    this.clipMs = 0;
    this.loudMs = 0;
    this.quietMs = 0;
    this.speechMs = 0;
    this.onsetGapMs = 0;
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
      discard: this.options.onDiscard,
      clip: (samples) => this.options.onClip(toPcm24k(samples, context.sampleRate)),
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
      const mode = this.options.micInput(level);
      // Keep the beginning of a real interruption intact while discounting
      // possible speaker tail from the duration of confirmed speech.
      if (mode === "silence" && !gate.speaking) event.data.fill(0);
      gate.feed(event.data, mode === "block", mode === "silence");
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
