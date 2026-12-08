export const voices = { Amos: "Amos", Ames: "Ames", Ryan: "Ryan", af_bella: "Bella", bm_george: "George" } as const;
export type Voice = keyof typeof voices;
type SpeechAction =
  | { kind: "ignore" | "wake" | "stop" | "coding" | "home" | "work" }
  | { kind: "message" | "codingDraft"; text: string }
  | { kind: "voice"; voice: Voice };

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
