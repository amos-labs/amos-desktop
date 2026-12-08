// Live speech from AMOS: 24 kHz 16-bit mono frames, played back to back as
// they arrive. The same rules as the meeting app: a frame from an older reply
// (lower generation) is dropped; a newer generation stops what is playing.

import type { SoundTouchNode } from "@soundtouchjs/audio-worklet";

export type AudioFrame = {
  response_id: string;
  generation: number;
  index: number;
  sample_rate?: number;
  pcm: string;
};

type Playing = { source: AudioBufferSourceNode; index: number; start: number };

export class VoicePlayer {
  private context: AudioContext | null = null;
  private playhead = 0;
  private echoUntil = 0;
  private loadingTempo?: Promise<void>;
  private makeTempo?: () => SoundTouchNode;
  private tempo: SoundTouchNode | null = null;
  private rate = 1;
  private playing: Playing[] = [];
  private generation = 0;
  private discarded: string | null = null;
  responseId: string | null = null;

  private ctx(): AudioContext {
    if (!this.context) this.context = new AudioContext();
    return this.context;
  }

  /** Call from a click or key press so the browser allows sound. */
  unlock(): void {
    const context = this.ctx();
    void context.resume();
    this.loadingTempo ??= Promise.all([
      import("@soundtouchjs/audio-worklet"),
      import("@soundtouchjs/audio-worklet/processor?url"),
    ]).then(async ([{ SoundTouchNode }, { default: url }]) => {
      await SoundTouchNode.register(context, url);
      this.makeTempo = () => new SoundTouchNode({ context });
    }).catch(error => console.warn("Using native voice pace", error));
  }

  play(frame: AudioFrame, requestedRate = 1): void {
    if (frame.generation < this.generation || frame.response_id === this.discarded) return;
    if (frame.generation > this.generation) {
      this.stop();
      this.generation = frame.generation;
    }
    if (!this.responseId || this.responseId !== frame.response_id || !this.playhead) {
      this.rate = this.makeTempo ? requestedRate : 1;
      if (this.rate !== 1 && this.makeTempo) {
        this.tempo = this.makeTempo();
        this.tempo.playbackRate.value = this.rate;
        this.tempo.connect(this.ctx().destination);
      }
    }
    this.responseId = frame.response_id;
    const raw = atob(frame.pcm);
    const samples = new Float32Array(raw.length / 2);
    for (let i = 0; i < samples.length; i++) {
      let value = raw.charCodeAt(2 * i) | (raw.charCodeAt(2 * i + 1) << 8);
      if (value >= 32768) value -= 65536;
      samples[i] = value / 32768;
    }
    const context = this.ctx();
    const buffer = context.createBuffer(1, samples.length, frame.sample_rate ?? 24000);
    buffer.copyToChannel(samples, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    if (this.rate !== 1) source.playbackRate.value = this.rate;
    source.connect(this.tempo ?? context.destination);
    const start = Math.max(this.playhead, context.currentTime + 0.05);
    source.start(start);
    this.playhead = start + buffer.duration / this.rate;
    this.echoUntil = Math.max(this.echoUntil, this.playhead + this.echoTail(context));
    this.playing.push({ source, index: frame.index, start });
    source.onended = () => {
      this.playing = this.playing.filter((item) => item.source !== source);
    };
  }

  /** Whether speech is still coming out of the speakers. */
  speaking(): boolean {
    return !!this.context && this.playhead > this.context.currentTime;
  }

  // Account for the output device, the tempo worklet and room reflections.
  private echoTail(context: AudioContext): number {
    return (context.outputLatency || 0) + (context.baseLatency || 0) + 0.35;
  }

  echoRemainingMs(): number {
    return this.context ? Math.max(0, this.echoUntil - this.context.currentTime) * 1000 : 0;
  }

  mayEcho(): boolean {
    return this.echoRemainingMs() > 0;
  }

  /** The last frame actually heard, for an interruption report. */
  heardIndex(): number {
    const now = this.context?.currentTime ?? 0;
    let heard = -1;
    for (const item of this.playing) if (item.start <= now) heard = Math.max(heard, item.index);
    return Math.max(heard, 0);
  }

  /** Stop at once, dropping anything queued. */
  stop(): void {
    if (this.context && this.speaking()) {
      this.echoUntil = this.context.currentTime + this.echoTail(this.context);
    }
    for (const item of this.playing) {
      try {
        item.source.stop();
      } catch {
        /* already finished */
      }
    }
    this.tempo?.disconnect();
    this.tempo = null;
    this.playing = [];
    this.playhead = 0;
  }

  /** An audible acknowledgement when the microphone hears its name. */
  cue(): void {
    const ctx = this.ctx();
    const tone = ctx.createOscillator();
    const gain = ctx.createGain();
    tone.frequency.value = 660;
    gain.gain.setValueAtTime(0.035, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.09);
    tone.connect(gain).connect(ctx.destination);
    const end = ctx.currentTime + 0.09;
    // A short cue ends as the follow-up window opens.
    this.echoUntil = Math.max(this.echoUntil, end + (ctx.outputLatency || 0) + (ctx.baseLatency || 0));
    tone.start(); tone.stop(end);
  }

  discardReply(): void {
    this.discarded = this.responseId;
    this.stop();
  }

  resetSession(): void {
    this.discarded = null;
    this.stop();
    this.generation = 0;
    this.responseId = null;
  }

  /** The server stopped the reply: drop it and anything older. */
  interrupted(generation: number): void {
    if (generation < this.generation) return;
    this.stop();
    this.generation = generation;
  }
}
