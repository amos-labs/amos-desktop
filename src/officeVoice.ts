export const voices = { Amos: "Amos", Ames: "Ames", Ryan: "Ryan", af_bella: "Bella", bm_george: "George" } as const;
export type Voice = keyof typeof voices;
export type SpeechAction =
  | { kind: "ignore" | "wake" | "stop" | "coding" | "home" | "work" }
  | { kind: "message" | "codingDraft"; text: string }
  | { kind: "voice"; voice: Voice };

export type BargeInSnapshot = {
  /** When the microphone started listening (ms, performance clock). */
  startedAt: number;
  hold: object | null;
  responseId: string | null;
  heardIndex: number;
  wasSpeakingOrReplying: boolean;
};

export type TranscriptResult = {
  heard?: boolean;
  text?: string;
};

export type BargeInResolution = {
  kind: "action" | "empty" | "ignore";
  action: SpeechAction | null;
  interrupt: boolean;
  discardResponseId: string | null;
  playbackInterrupted: { response_id: string; through_index: number } | null;
  cancelResponse: boolean;
  releaseHold: boolean;
};

export function speechAction(transcript: string, addressedOnly: boolean): SpeechAction {
  const words = transcript.trim();
  const address = /^(?:hey[,\s]+)?amos\b[\s,.:!?—-]*/i.exec(words);
  if (addressedOnly && !address) return { kind: "ignore" };
  const text = words.slice(address?.[0].length ?? 0).trim();
  if (!text) return { kind: address ? "wake" : "ignore" };
  const command = text.replace(/[’]/g, "'").replace(/[.!?]+$/, "").trim().toLowerCase();
  if (command === "stop listening") return { kind: "stop" };
  if (address) {
    for (const mode of ["home", "work", "coding"] as const) {
      if (command === "open " + mode || command === "switch to " + mode + " mode") return {kind: mode};
    }
  }
  const task = address && /^draft a coding task\b[\s,:—-]+([\s\S]+)/i.exec(text);
  if (task) return { kind: "codingDraft", text: task[1].trim() };
  if (address) {
    for (const voice of Object.keys(voices) as Voice[]) {
      if (command === "use " + voices[voice].toLowerCase() + "'s voice" ||
          command === "switch to " + voices[voice].toLowerCase()) return { kind: "voice", voice };
    }
  }
  return { kind: "message", text };
}

/**
 * An utterance needs "Hey AMOS" again only when the user is not already
 * mid-conversation with AMOS. Utterances that began while AMOS was speaking
 * or actively replying (barge-in) are treated as addressed conversational
 * turns without a wake phrase, even before the post-audio follow-up window
 * opens in VoiceFollowUp.
 */
export function shouldRequireWakePhrase(addressedOnly: boolean, followUpAllowed: boolean, bargeIn: boolean): boolean {
  return addressedOnly && !followUpAllowed && !bargeIn;
}

/**
 * Pure barge-in resolution used by the voice pipeline. Decides whether a
 * transcribed utterance is an empty false start, ignorable background noise,
 * or an addressed action, and whether the in-flight reply must be interrupted
 * (discard + playback.interrupted + optional response.cancel) or whether the
 * suspended AudioContext hold should be released so AMOS resumes talking.
 */
export function resolveBargeInInterruption({ snapshot, transcript, addressedOnly, followUpAllowed, stillReplying }: {
  snapshot: BargeInSnapshot;
  transcript: TranscriptResult;
  addressedOnly: boolean;
  followUpAllowed: boolean;
  stillReplying: boolean;
}): BargeInResolution {
  const text = transcript.text ?? "";
  if (!transcript.heard || !text.trim()) {
    return {
      kind: "empty",
      action: null,
      interrupt: false,
      discardResponseId: null,
      playbackInterrupted: null,
      cancelResponse: false,
      releaseHold: true,
    };
  }
  const requireWake = shouldRequireWakePhrase(addressedOnly, followUpAllowed, snapshot.wasSpeakingOrReplying);
  const action = speechAction(text, requireWake);
  if (action.kind === "ignore") {
    return {
      kind: "ignore",
      action,
      interrupt: false,
      discardResponseId: null,
      playbackInterrupted: null,
      cancelResponse: false,
      releaseHold: true,
    };
  }
  const interrupt = snapshot.wasSpeakingOrReplying || snapshot.hold !== null;
  return {
    kind: "action",
    action,
    interrupt,
    discardResponseId: interrupt ? snapshot.responseId : null,
    playbackInterrupted: interrupt && snapshot.responseId
      ? { response_id: snapshot.responseId, through_index: snapshot.heardIndex }
      : null,
    // The "stop" command already sends response.cancel itself; do not double-send.
    cancelResponse: interrupt && stillReplying && action.kind !== "stop",
    releaseHold: !interrupt,
  };
}

// A spoken invitation can open one follow-up. Typed turns and unrelated
// responses never arm this window.
export class VoiceFollowUp {
  private from = 0;
  private until = 0;
  private awaitingReply = false;
  private replyId: string | null = null;

  reset() {
    this.from = this.until = 0;
    this.awaitingReply = false;
    this.replyId = null;
  }

  allows(startedAt: number) {
    return this.until > 0 && startedAt >= this.from && startedAt <= this.until;
  }

  openAfterCue(startedAt: number, now: number) {
    this.reset();
    this.from = startedAt;
    this.until = now + 8000;
  }

  expectReply() {
    this.reset();
    this.awaitingReply = true;
  }

  beginReply(id: string) {
    if (this.awaitingReply) {
      this.awaitingReply = false;
      this.replyId = id;
    }
  }

  finishReply(id: string, audibleEnd: number) {
    if (this.replyId !== id) return;
    this.reset();
    this.from = audibleEnd;
    this.until = audibleEnd + 8000;
  }
}
