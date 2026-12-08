export const voices = { Amos: "Amos", Ames: "Ames", Ryan: "Ryan", af_bella: "Bella", bm_george: "George" } as const;
export type Voice = keyof typeof voices;
type SpeechAction =
  | { kind: "ignore" | "wake" | "stop" | "coding" }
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
  if (address && command === "open coding") return { kind: "coding" };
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
