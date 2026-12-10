import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { Markdown } from "./Markdown";
import { Coding } from "./Coding";
import { hostedRestore } from "./hosted";
import { voices, VoiceFollowUp, speechAction, type Voice } from "./officeVoice";
import { VoicePlayer, type AudioFrame } from "./voice";
import { Listener, type ListenState } from "./listen";
import { SharedThread } from "./SharedThread";
import {
  formatConversationHeader,
  isCodingStreamFallbackError,
  type SharedSession,
  type StartConversationReply,
  type TenantOption,
} from "./shared";
import { listMicrophones, matchMicrophone, savedMicrophone, type Microphone } from "./microphones";
import "./App.css";

type Item =
  | { kind: "me"; key: string; text: string }
  | { kind: "reply"; key: string; text: string; status?: string }
  | { kind: "activity"; key: string; label: string; status?: string }
  | { kind: "approval"; key: string; sentence: string; state: "open" | "deciding" | "done"; outcome?: string }
  | { kind: "question"; key: string; question: string; options: string[]; answered?: string }
  | { kind: "display"; key: string; block: string; title: string; text: string }
  | { kind: "attached"; key: string; name: string; fileKind: string; warnings: string[] }
  | { kind: "made"; key: string; fileId: string; name: string; bytes: number }
  | { kind: "work"; key: string; title: string; sentence: string }
  | { kind: "note"; key: string; text: string; error?: boolean };

type AmosEvent = { session_id?: string; type: string; seq?: number; payload: Record<string, any> };

const OUTCOME_WORDS: Record<string, string> = {
  approved: "Approved.",
  declined: "Declined.",
  failed: "Approved, but it did not work.",
};

function bytesLabel(bytes: number): string {
  return bytes > 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

const microphoneKey = "amos.desktop.microphone";
const voiceKey = "amos.desktop.voice";

export default function App() {
  // Never restore hosted access from a remembered view or during app startup.
  const [view, setView] = useState<"launch" | "conversation" | "coding">("launch");
  const [hostedRequest, setHostedRequest] = useState(0);
  const sessionRevision = useRef(0);
  const navigateByVoice = useRef<(mode: "home" | "work" | "coding") => void>(() => {});

  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const restoreHosted = useRef(hostedRestore(() => invoke<{ signed_in: boolean }>("auth_status")));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [model, setModel] = useState<"included" | "frontier">("included");
  const [speak, setSpeak] = useState(true);
  const [voice, setVoice] = useState<Voice>(() => {
    const saved = localStorage.getItem(voiceKey);
    return saved && Object.prototype.hasOwnProperty.call(voices, saved) ? saved as Voice : "Amos";
  });
  const [speechRate, setSpeechRate] = useState(() => {
    const saved = localStorage.getItem("amos.desktop.speech-rate");
    const value = saved === null ? NaN : Number(saved);
    return value >= 0.75 && value <= 1.5 ? value : null;
  });
  const rateRef = useRef(1);
  const conversationRate = speechRate ?? (voice === "Amos" ? 1.15 : 1);
  rateRef.current = conversationRate;
  const [addressed, setAddressed] = useState(() => localStorage.getItem("amos.desktop.addressed") !== "false");
  const addressedRef = useRef(addressed);
  addressedRef.current = addressed;
  const [codingOpened, setCodingOpened] = useState(false);
  const [codingDraft, setCodingDraft] = useState("");
  const pendingTalk = useRef(false);
  const micEpoch = useRef(0);
  const clipQueue = useRef(Promise.resolve());
  const queuedClips = useRef(0);
  const followUps = useRef(new VoiceFollowUp());
  const [listeningHint, setListeningHint] = useState("");
  const speechStartedAt = useRef(0);
  const [transcribing, setTranscribing] = useState(false);
  const [connection, setConnection] = useState("idle");
  const [items, setItems] = useState<Item[]>([]);
  const [draft, setDraft] = useState("");
  const [replying, setReplying] = useState(false);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [player] = useState(() => new VoicePlayer(setAudioPlaying));
  const speechHold = useRef<object | null>(null);
  const seen = useRef(new Set<number>());
  const bottom = useRef<HTMLDivElement>(null);
  const [microphone, setMicrophone] = useState(() => savedMicrophone(localStorage.getItem(microphoneKey)));
  const [inputs, setInputs] = useState<Microphone[]>([]);
  const [activeInput, setActiveInput] = useState("");
  const [micFeedback, setMicFeedback] = useState("");
  const [discovering, setDiscovering] = useState(false);
  const discovery = useRef(0);
  const selectedInput = matchMicrophone(microphone, inputs);
  const [listenState, setListenState] = useState<ListenState>("off");
  const listener = useRef<Listener | null>(null);
  const [level, setLevel] = useState(0);
  const autoStarted = useRef(false);
  const [stream, setStream] = useState<"company" | "personal" | "coding" | null>(null);
  const [shared, setShared] = useState<SharedSession | null>(null);
  const [tenants, setTenants] = useState<TenantOption[]>([]);
  const [activeTenantId, setActiveTenantId] = useState("");
  const [activeTenantName, setActiveTenantName] = useState("");
  const [codingStreamPending, setCodingStreamPending] = useState(false);
  const retired = useRef(new Set<string>());
  const activeSession = useRef("");
  const [sharedCursor, recordCursor] = useState(0);
  const clearAfter = useRef(0);
  const revoke = useCallback(() => {
    const session = activeSession.current;
    if (session) {
      retired.current.add(session);
      void invoke("close_conversation", {session}).catch(() => undefined);
    }
    activeSession.current = "";
    sessionRevision.current++;
    setCodingDraft(""); setCodingOpened(false); setCodingStreamPending(false); setView("conversation");
    setReplying(false);
    micEpoch.current++; pendingTalk.current = false; setTranscribing(false);
    listener.current?.stop(); player.stop();
    setShared(null); setTenants([]); setActiveTenantId(""); setActiveTenantName("");
    setDraft(""); setItems([]); setConnection("signed_out"); setSignedIn(false);
    autoStarted.current = false;
  }, []);

  const diag = useCallback((line: string) => void invoke("log_line", { line }).catch(() => undefined), []);
  const add = useCallback((item: Item) => setItems((all) => [...all, item]), []);
  const update = useCallback(
    (key: string, change: (item: Item) => Item) =>
      setItems((all) => all.map((item) => (item.key === key ? change(item) : item))),
    [],
  );

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [items]);

  useEffect(() => {
    const onEvent = listen<AmosEvent>("amos-event", ({ payload: event }) => {
      if (event.session_id && retired.current.has(event.session_id)) return;
      if (typeof event.seq === "number") {
        if (seen.current.has(event.seq)) return;
        seen.current.add(event.seq);
      }
      const p = event.payload ?? {};
      switch (event.type) {
        case "response.begin":
          followUps.current.beginReply(p.response_id);
          setReplying(true);
          add({ kind: "reply", key: p.response_id, text: "" });
          break;
        case "response.text.delta":
          update(p.response_id, (item) => (item.kind === "reply" ? { ...item, text: item.text + p.text } : item));
          break;
        case "response.done":
          if (!speakRef.current && p.status === "completed") followUps.current.finishReply(p.response_id, performance.now());
          setReplying(false);
          update(p.response_id, (item) => (item.kind === "reply" ? { ...item, status: p.status } : item));
          break;
        case "response.audio":
          if (speakRef.current) player.play(p as AudioFrame, rateRef.current);
          break;
        case "response.audio.done":
          followUps.current.finishReply(p.response_id, performance.now() + player.echoRemainingMs());
          if (p.frames === 0 && speakRef.current) add({ kind: "note", key: crypto.randomUUID(), text: "Voice playback was unavailable for this reply." });
          break;
        case "response.interrupted":
          player.interrupted(p.generation ?? 0);
          break;
        case "activity.begin":
          add({ kind: "activity", key: p.activity_id, label: p.label });
          break;
        case "activity.end":
          update(p.activity_id, (item) => (item.kind === "activity" ? { ...item, status: p.status } : item));
          break;
        case "approval.request":
          add({ kind: "approval", key: p.approval_id, sentence: p.sentence, state: "open" });
          break;
        case "approval.clear":
          update(p.approval_id, (item) =>
            item.kind === "approval" ? { ...item, state: "done", outcome: p.outcome } : item,
          );
          break;
        case "question.ask":
          add({ kind: "question", key: p.question_id, question: p.question, options: p.options ?? [] });
          break;
        case "display.present":
          add({ kind: "display", key: p.display_id, block: p.block, title: p.title, text: p.text });
          break;
        case "file.attached":
          add({ kind: "attached", key: p.file_id, name: p.name, fileKind: p.kind, warnings: p.warnings ?? [] });
          break;
        case "file.created":
          add({ kind: "made", key: p.file_id, fileId: p.file_id, name: p.name, bytes: p.bytes ?? 0 });
          break;
        case "work.started":
          add({ kind: "work", key: `${p.work_id}-start`, title: p.title, sentence: "Started in the background." });
          break;
        case "work.update":
          add({ kind: "work", key: `${p.work_id}-${event.seq}`, title: p.title, sentence: p.sentence });
          break;
        case "session.rejected":
          add({ kind: "note", key: `rejected-${event.seq}`, text: p.sentence, error: true });
          break;
      }
    });
    const onConnection = listen<{ session_id?: string; state: string; error?: string }>("amos-connection", ({ payload }) => {
      if (payload.session_id && retired.current.has(payload.session_id)) return;
      setConnection(payload.state);
      if (payload.state === "signed_out") revoke();
    });
    return () => {
      onEvent.then((stop) => stop());
      onConnection.then((stop) => stop());
    };
  }, [add, update, revoke]);

  const speakRef = useRef(speak);
  useEffect(() => {
    speakRef.current = speak;
  }, [speak]);

  async function signIn() {
    setBusy(true);
    setError(null);
    try {
      await invoke("sign_in");
      setSignedIn(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function openConversation(kind: "company" | "personal" | "coding" | null = null, destination: typeof view = "conversation") {
    if (busy) return;
    setView(destination);
    if (activeSession.current && stream === kind && signedIn && connection === "open") return;
    sessionRevision.current++;
    if (listener.current?.on) pendingTalk.current = true;
    micEpoch.current++;
    listener.current?.stop();
    if (activeSession.current) retired.current.add(activeSession.current);
    activeSession.current = "";
    player.resetSession();
    setConnection("idle");
    setHostedRequest(n => n + 1);
    autoStarted.current = false;
    clearAfter.current = 0;
    recordCursor(0);
    setStream(kind);
    setDraft(""); setShared(null); setItems([]);
    if (signedIn !== null) return;
    setBusy(true);
    setError(null);
    try {
      const status = await restoreHosted.current();
      setSignedIn(status.signed_in);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    micEpoch.current++; pendingTalk.current = false; setTranscribing(false); setCodingDraft("");
    listener.current?.stop();
    await invoke("sign_out");
    setItems([]);
    setConnection("idle");
    revoke();
  }

  const applyTenantsPayload = useCallback((payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const data = payload as {
      current_tenant_id?: string | null;
      tenant_id?: string;
      tenant_name?: string | null;
      tenants?: TenantOption[];
    };
    if (Array.isArray(data.tenants)) setTenants(data.tenants);
    const tid = data.current_tenant_id || data.tenant_id;
    if (typeof tid === "string" && tid.trim()) setActiveTenantId(tid.trim());
    if (typeof data.tenant_name === "string" && data.tenant_name.trim()) {
      setActiveTenantName(data.tenant_name.trim());
    } else if (typeof tid === "string" && Array.isArray(data.tenants)) {
      const match = data.tenants.find(item => item.tenant_id === tid);
      if (match?.tenant_name) setActiveTenantName(match.tenant_name);
    }
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    let alive = true;
    void invoke("list_companies")
      .then(result => {
        if (alive) applyTenantsPayload(result);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [signedIn, applyTenantsPayload]);

  async function switchCompany(nextTenantId: string) {
    if (!nextTenantId || nextTenantId === (shared?.tenant_id || activeTenantId) || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await invoke("switch_company", { tenantId: nextTenantId });
      applyTenantsPayload(updated);
      clearAfter.current = 0;
      recordCursor(0);
      setShared(null);
      setItems([]);
      await startConversation(model, true);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  async function startConversation(chosen: "included" | "frontier" = model, ignoreExpectedConversation = false) {
    const revision = ++sessionRevision.current;
    setBusy(true);
    setError(null);
    setCodingStreamPending(false);
    player.unlock();
    micEpoch.current++; setTranscribing(false);
    try {
      if (activeSession.current) retired.current.add(activeSession.current);
      listener.current?.stop();
      activeSession.current = "";
      player.resetSession();
      seen.current = new Set();
      setItems([]); setShared(null); setReplying(false); setConnection("connecting");
      const session = await invoke<StartConversationReply>("start_conversation", {
        model: chosen,
        speak,
        voice,
        shared: stream,
        clearAfter: clearAfter.current,
        expectedConversation: ignoreExpectedConversation ? undefined : shared?.continuity_id,
      });
      if (revision !== sessionRevision.current) {
        retired.current.add(session.session_id);
        void invoke("close_conversation", {session: session.session_id}).catch(() => undefined);
        return;
      }
      activeSession.current = session.session_id;
      applyTenantsPayload(session);
      if (session.coding_stream_pending) setCodingStreamPending(true);
      if (stream && session.continuity_id) {
        setShared({
          session_id: session.session_id,
          tenant_id: session.tenant_id || activeTenantId || "",
          continuity_id: session.continuity_id,
          tenant_name: session.tenant_name,
          tenants: session.tenants,
        });
      }
    } catch (e) {
      if (revision !== sessionRevision.current) return;
      setConnection("idle");
      const message = String(e);
      if (/Sign-in unavailable|Membership unavailable/.test(message)) revoke();
      if (stream === "coding" && isCodingStreamFallbackError(message)) {
        setCodingStreamPending(true);
        setError(null);
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  // Restore and conversation creation follow an explicit hosted choice this launch.
  useEffect(() => {
    if (hostedRequest && signedIn && !autoStarted.current) {
      autoStarted.current = true;
      void startConversation();
    }
    if (!signedIn) autoStarted.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, hostedRequest]);

  async function chooseModel(next: "included" | "frontier") {
    if (listener.current?.on) pendingTalk.current = true;
    setModel(next);
    await startConversation(next);
  }

  const chooseVoice = useCallback(async (next: Voice) => {
    try {
      if (activeSession.current) await invoke("send_event", { kind: "voice.set", payload: { voice: next }, expectedSession: activeSession.current });
      setVoice(next);
      localStorage.setItem(voiceKey, next);
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    }
  }, []);

  async function toggleSpeak() {
    const next = !speak;
    setSpeak(next);
    player.unlock();
    if (!next) player.stop();
    if (connection !== "idle") await invoke("send_event", { kind: "voice.set", payload: { speak: next } });
  }

  // Talking over the reply: stop it here and say how much was heard.
  const interruptPlayback = useCallback(async () => {
    if (!player.speaking()) return;
    const heard = player.heardIndex();
    player.discardReply();
    await invoke("send_event", {
      kind: "playback.interrupted", expectedSession: activeSession.current,
      payload: { response_id: player.responseId, through_index: heard },
    }).catch(() => undefined);
  }, []);

  const sendSpoken = useCallback((pcm: Uint8Array) => {
    const hold = speechHold.current;
    speechHold.current = null;
    const session = activeSession.current;
    const epoch = micEpoch.current;
    const onlyAddressed = addressedRef.current;
    const startedAt = speechStartedAt.current;
    if (queuedClips.current >= 3) {
      player.releaseSpeech(hold);
      setError("Voice input is catching up. Please repeat that last phrase.");
      return;
    }
    queuedClips.current++;
    const current = () => session && activeSession.current === session && epoch === micEpoch.current;
    // Process clips in speaking order, including a stop command before the
    // next clip. Never deliver an old transcript into a new conversation.
    clipQueue.current = clipQueue.current.then(async () => {
      try {
        if (!current()) return;
        // The wake clip ahead of this one may still have been transcribing
        // when this utterance started. Consume its window in capture order.
        const followUp = followUps.current.allows(startedAt);
        if (followUp) followUps.current.reset();
        setMicFeedback("");
        diag("mic: clip submitted");
        setTranscribing(true);
        const out = await invoke<{ heard: boolean; text?: string }>("transcribe_clip", pcm,
          { headers: { "x-amos-session": session } });
        if (!current()) return;
        if (!out.heard || !out.text) {
          diag("mic: no words recognized");
          setMicFeedback("No words recognized. Try again or check your microphone.");
          return;
        }
        const action = speechAction(out.text, onlyAddressed && !followUp);
        if (action.kind !== "ignore" && player.ownsHold(hold)) await interruptPlayback();
        if (!current()) return;
        switch (action.kind) {
          case "ignore":
            diag("mic: wake phrase not recognized");
            setMicFeedback("Speech detected. Say “Hey Amos” first or turn off the wake phrase.");
            return;
          case "wake":
            followUps.current.openAfterCue(startedAt, performance.now());
            if (speechStartedAt.current === startedAt) player.cue();
            return;
          case "stop":
            player.cue();
            micEpoch.current++;
            listener.current?.stop(); player.stop(); setTranscribing(false);
            await invoke("send_event", { kind: "response.cancel", payload: {}, expectedSession: session });
            return;
          case "voice":
            if (await chooseVoice(action.voice)) player.cue();
            return;
          case "home":
          case "work":
            navigateByVoice.current(action.kind);
            return;
          case "coding":
          case "codingDraft":
            if (action.kind === "codingDraft") setCodingDraft(action.text);
            navigateByVoice.current("coding");
            return;
          case "message":
            if (onlyAddressed) followUps.current.expectReply();
            await invoke("send_event", { kind: "message.send", payload: { text: action.text }, expectedSession: session });
            diag("mic: message sent");
            if (current()) add({ kind: "me", key: crypto.randomUUID(), text: action.text });
        }
      } catch (e) {
        if (current()) {
          micEpoch.current++; setTranscribing(false); listener.current?.stop();
          setError("Voice input stopped: " + String(e));
        }
      } finally {
        player.releaseSpeech(hold);
        queuedClips.current--;
        if (current()) setTranscribing(false);
      }
    });
  }, [add, chooseVoice, interruptPlayback, diag]);

  useEffect(() => {
    listener.current = new Listener({
      requestPermission: () => invoke("request_microphone"),
      onSpeechStart: () => {
        speechStartedAt.current = performance.now();
        speechHold.current = player.holdForSpeech();
      },
      onDiscard: () => player.releaseSpeech(speechHold.current),
      onInput: setActiveInput,
      onClip: (pcm) => void sendSpoken(pcm),
      onState: (state) => {
        setListenState(state);
        if (state === "off") { player.resetMicrophone(); followUps.current.reset(); setListeningHint(""); setLevel(0); setActiveInput(""); }
        diag(`mic: state=${state}`);
      },
      micInput: level => player.micInput(level),
      onLevel: level => {
        setLevel(level);
        setListeningHint(player.mayEcho() ? "Amos is speaking…" :
          addressedRef.current && followUps.current.allows(performance.now()) ? "Listening for your reply…" : "");
      },
      onProblem: (sentence) =>
        add({ kind: "note", key: `mic-${Date.now()}`, text: sentence, error: true }),
      log: diag,
    });
    return () => listener.current?.stop();
  }, [sendSpoken, add, diag]);

  useEffect(() => {
    if (!signedIn || !navigator.mediaDevices?.enumerateDevices) return;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void listMicrophones().then(devices => { if (current === revision) setInputs(devices); }).catch(() => {});
    };
    refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => {
      revision++;
      navigator.mediaDevices.removeEventListener("devicechange", refresh);
    };
  }, [signedIn, activeInput]);

  useEffect(() => () => { discovery.current++; }, [signedIn]);

  async function discoverInputs() {
    const attempt = ++discovery.current;
    setDiscovering(true);
    setMicFeedback("");
    let probe: MediaStream | undefined;
    try {
      // Device names may be hidden until the user grants microphone access.
      // Use this short-lived stream only to enumerate inputs.
      if (!listener.current?.on) {
        await invoke("request_microphone");
        if (discovery.current !== attempt) return;
        probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      if (discovery.current !== attempt) return;
      const devices = await listMicrophones();
      if (discovery.current !== attempt) return;
      setInputs(devices);
      if (!devices.length) setMicFeedback("The system did not list any microphones.");
    } catch {
      if (discovery.current === attempt) setMicFeedback("Could not list microphones. Check microphone permission and try again.");
    } finally {
      probe?.getTracks().forEach(track => track.stop());
      setDiscovering(false);
    }
  }

  async function startMic(device?: Microphone | null) {
    followUps.current.reset();
    setMicFeedback("");
    player.unlock();
    try {
      await listener.current?.start(device);
    } catch (e) {
      setMicFeedback(device
        ? "Could not open the selected microphone. Refresh microphones or choose System default."
        : "Could not open the system microphone. Check its connection and microphone permission.");
      diag("mic: start failed " + (e instanceof Error ? e.name : "permission or device error"));
    }
  }

  function chooseInput(id: string) {
    const next = inputs.find(device => device.id === id) ?? null;
    setMicrophone(next);
    if (next) localStorage.setItem(microphoneKey, JSON.stringify(next));
    else localStorage.removeItem(microphoneKey);
    setMicFeedback("");
    if (listener.current?.on) {
      micEpoch.current++; setTranscribing(false);
      listener.current.stop();
      void startMic(next);
    }
  }

  async function toggleMic() {
    const mic = listener.current;
    if (!mic) return;
    if (mic.on) {
      micEpoch.current++; setTranscribing(false);
      mic.stop();
      return;
    }
    await startMic(selectedInput ?? microphone);
  }

  useEffect(() => {
    if (pendingTalk.current && connection === "open" && !busy && activeSession.current) {
      pendingTalk.current = false;
      if (!listener.current?.on) void toggleMic();
    }
  }, [connection, busy, view]);

  async function sendText(text: string) {
    const trimmed = text.trim();
    const session = activeSession.current;
    if (!trimmed || !session) return;
    followUps.current.reset();
    player.unlock();
    await interruptPlayback();
    add({ kind: "me", key: `me-${Date.now()}`, text: trimmed });
    await invoke("send_event", { kind: "message.send", expectedSession: session, payload: { text: trimmed } });
  }

  async function submit() {
    const text = draft;
    setDraft("");
    try {
      await sendText(text);
    } catch (e) {
      add({ kind: "note", key: `err-${Date.now()}`, text: String(e), error: true });
    }
  }

  async function stopReply() {
    followUps.current.reset();
    const session = activeSession.current;
    await interruptPlayback();
    if (replying) await invoke("send_event", { kind: "response.cancel", payload: {}, expectedSession: session });
  }

  async function attach() {
    const path = await open({ multiple: false, directory: false });
    if (!path || Array.isArray(path)) return;
    const key = `attaching-${Date.now()}`;
    add({ kind: "note", key, text: "Reading the file…" });
    try {
      await invoke("attach_file", { path });
      setItems((all) => all.filter((item) => item.key !== key));
    } catch (e) {
      update(key, () => ({ kind: "note", key, text: String(e), error: true }));
    }
  }

  async function download(fileId: string, name: string) {
    const path = await save({ defaultPath: name });
    if (!path) return;
    try {
      await invoke("download_file", { fileId, path });
      add({ kind: "note", key: `saved-${Date.now()}`, text: `Saved ${name}.` });
    } catch (e) {
      add({ kind: "note", key: `err-${Date.now()}`, text: String(e), error: true });
    }
  }

  async function decide(approvalId: string, approve: boolean) {
    update(approvalId, (item) => (item.kind === "approval" ? { ...item, state: "deciding" } : item));
    try {
      await invoke("decide_approval", { approvalId, approve });
    } catch (e) {
      update(approvalId, (item) => (item.kind === "approval" ? { ...item, state: "open" } : item));
      add({ kind: "note", key: `err-${Date.now()}`, text: String(e), error: true });
    }
  }

  async function answer(questionKey: string, option: string) {
    update(questionKey, (item) => (item.kind === "question" ? { ...item, answered: option } : item));
    await sendText(option);
  }

  function openCoding() {
    setCodingOpened(true);
    void openConversation("coding", "coding");
  }

  function selectMode(mode: "coding" | "work" | "home") {
    if (mode === "coding") openCoding();
    else void openConversation(mode === "work" ? "company" : "personal");
  }
  navigateByVoice.current = selectMode;

  const nav = <nav aria-label="Desktop mode" className="mode-tabs">
    {(["home", "work", "coding"] as const).map(mode =>
      <button key={mode} disabled={busy} aria-pressed={view !== "launch" && mode === (view === "coding" ? "coding" : stream === "company" ? "work" : "home")}
        onClick={() => selectMode(mode)}>{mode[0].toUpperCase() + mode.slice(1)}</button>)}
  </nav>;
  const micButton = <button
          className={`mic ${listenState}`}
          onClick={() => void toggleMic()}
          disabled={discovering || busy || (!listener.current?.on && connection !== "open")}
          title={listenState === "off" ? "Talk to AMOS hands-free" : "Stop listening"}
          aria-pressed={listenState !== "off"}
        >
          {listenState === "off" ? "Talk" : "Stop listening"}
          {listenState !== "off" && (
            <span className="level" aria-hidden="true">
              <span style={{ width: `${Math.min(100, Math.round(level * 1200))}%` }} />
            </span>
          )}
        </button>;
  const voiceSettings = <section className="voice-bar" aria-label="Hands-free voice">
        <div className="microphone-settings">
          <label htmlFor="microphone-input">Microphone</label>
          <select id="microphone-input" value={selectedInput?.id ?? microphone?.id ?? ""}
            disabled={discovering} onChange={event => chooseInput(event.target.value)}>
            <option value="">System default</option>
            {microphone && !selectedInput && <option value={microphone.id}>{microphone.label || "Saved microphone"} (saved)</option>}
            {inputs.map((device, index) => <option key={device.id} value={device.id}>{device.label || `Microphone ${index + 1}`}</option>)}
          </select>
          <button className="quiet" disabled={discovering || listenState === "opening"} onClick={discoverInputs}>
            {discovering ? "Finding microphones…" : "Refresh microphones"}
          </button>
        </div>
        <div className="voice-speed">
          <label htmlFor="voice-speed">Speaking speed · {conversationRate.toFixed(2)}×</label>
          <input id="voice-speed" type="range" min="0.75" max="1.5" step="0.05" value={conversationRate}
            aria-valuetext={conversationRate.toFixed(2) + " times normal"} onChange={event => {
              const rate = event.currentTarget.valueAsNumber;
              localStorage.setItem("amos.desktop.speech-rate", String(rate));
              setSpeechRate(rate);
            }} />
          <button className="quiet" disabled={speechRate === null} onClick={() => {
            localStorage.removeItem("amos.desktop.speech-rate");
            setSpeechRate(null);
          }}>Use voice default</button>
        </div>
        <div>
          <strong role="status">{listenState === "opening" ? "Opening microphone…" : listenState === "off" ? "Microphone off" : listenState === "hearing" ? "Hearing you…" : transcribing ? "Transcribing…" : listeningHint || (addressed ? "Listening for “Hey AMOS”" : "Listening")}</strong>
          {activeInput && <p>Using {activeInput}</p>}
          {micFeedback && <p role="status">{micFeedback}</p>}
          <p>{listenState === "off" ? "Start Talk to use your microphone." : "AMOS transcribes detected speech while Talk is on. Say “AMOS, stop listening” to end."}</p>
        </div>
        <label><input type="checkbox" checked={addressed} onChange={e => {
          const next = e.target.checked; micEpoch.current++; followUps.current.reset(); speechStartedAt.current = 0; setTranscribing(false);
          setAddressed(next); localStorage.setItem("amos.desktop.addressed", String(next));
        }} /> Start with “Hey AMOS”</label>
      </section>;
  const live = connection === "open" || (!stream && (connection === "reconnecting" || connection === "retrying"));
  const conversationLog = (
      <section className="log" aria-live="polite">
        {shared && <SharedThread key={shared.session_id} session={shared} onCursor={recordCursor} onRevoked={revoke} />}
        {shared && replying && <p className="meta">AMOS is replying…</p>}
        {items.length === 0 && !shared && (
          <div className="empty">
            <p>{live ? listenState === "off" ? "Press Talk and speak, or type below." : "You can also type below." : busy ? "Connecting…" : "Not connected."}</p>
            {!live && !busy && <button onClick={() => void startConversation()}>Try again</button>}
          </div>
        )}
        {items.filter(item => !shared || (item.kind !== "reply" && item.kind !== "me")).map((item) => {
          switch (item.kind) {
            case "me":
              return <p key={item.key} className="me">{item.text}</p>;
            case "reply":
              return (
                <div key={item.key} className="reply">
                  <Markdown text={item.text} />
                  {item.status && item.status !== "completed" && <span className="meta">{item.status}</span>}
                </div>
              );
            case "activity":
              return (
                <p key={item.key} className="activity">
                  {item.label}
                  {item.status === undefined ? "…" : item.status === "done" ? "" : item.status === "needs_approval" ? " — waiting for you" : " — that did not work"}
                </p>
              );
            case "approval":
              return (
                <div key={item.key} className="card">
                  <p>{item.sentence}</p>
                  {item.state === "done" ? (
                    <p className="meta">{OUTCOME_WORDS[item.outcome ?? ""] ?? item.outcome}</p>
                  ) : (
                    <div className="row">
                      <button className="primary" disabled={item.state === "deciding"} onClick={() => decide(item.key, true)}>
                        Yes, do it
                      </button>
                      <button disabled={item.state === "deciding"} onClick={() => decide(item.key, false)}>
                        No
                      </button>
                    </div>
                  )}
                </div>
              );
            case "question":
              return (
                <div key={item.key} className="card">
                  <p>{item.question}</p>
                  {item.answered ? (
                    <p className="meta">You chose: {item.answered}</p>
                  ) : (
                    <div className="row">
                      {item.options.map((option) => (
                        <button key={option} onClick={() => answer(item.key, option)}>
                          {option}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            case "display":
              return (
                <div key={item.key} className="card document">
                  <h3>{item.title}</h3>
                  {item.block === "html" ? (
                    <iframe sandbox="" srcDoc={item.text} title={item.title} />
                  ) : (
                    <Markdown text={item.text} />
                  )}
                </div>
              );
            case "attached":
              return (
                <div key={item.key} className="activity">
                  Attached {item.name} ({item.fileKind})
                  {item.warnings.map((warning) => (
                    <p key={warning} className="meta">{warning}</p>
                  ))}
                </div>
              );
            case "made":
              return (
                <div key={item.key} className="card file">
                  <span>{item.name} · {bytesLabel(item.bytes)}</span>
                  <button onClick={() => download(item.fileId, item.name)}>Save…</button>
                </div>
              );
            case "work":
              return (
                <p key={item.key} className="activity">
                  <strong>{item.title}</strong> — {item.sentence}
                </p>
              );
            case "note":
              return <p key={item.key} className={item.error ? "error" : "meta"}>{item.text}</p>;
          }
        })}
        <div ref={bottom} />
      </section>
  );
  const companySwitcher = signedIn && tenants.length > 1 ? (
    <select
      aria-label="Switch company"
      title="Switch active company"
      value={shared?.tenant_id || activeTenantId || tenants[0]?.tenant_id || ""}
      disabled={busy}
      onChange={(e) => void switchCompany(e.target.value)}
    >
      {tenants.map((t) => (
        <option key={t.tenant_id} value={t.tenant_id}>
          {t.tenant_name}
        </option>
      ))}
    </select>
  ) : null;

  const codingError = error && !isCodingStreamFallbackError(error) ? error : null;
  const codingPage = codingOpened && <main className="app" hidden={view !== "coding"}>
    {view === "coding" && <header>{nav}{companySwitcher}{micButton}</header>}
    {codingError && <p className="error" role="alert">{codingError}</p>}
    <Coding task={codingDraft} setTask={setCodingDraft} />
    {view === "coding" && <details className="coding-conversation" open><summary>Coding conversation</summary>
      {signedIn ? <>
        {codingStreamPending && (
          <p className="meta" role="status">
            Shared cross-device Coding sync is initializing; your session and local coding workspace are ready.
          </p>
        )}
        {conversationLog}
        <form onSubmit={event => {event.preventDefault(); void submit();}}>
          <input aria-label="Message AMOS in Coding" disabled={!live} value={draft} onChange={e => setDraft(e.target.value)} />
          <button disabled={!draft.trim() || connection !== "open"}>Send</button>
        </form>
      </> : signedIn === false ? <button disabled={busy} onClick={signIn}>Sign in to chat</button>
        : busy ? <p>Connecting…</p> : <button onClick={openCoding}>Try again</button>}
    </details>}
    {view === "coding" && <details className="coding-voice"><summary>Voice · {listenState === "off" ? "microphone off" : listeningHint || listenState}</summary>
      {voiceSettings}
      <label><input type="checkbox" checked={speak} onChange={toggleSpeak} /> Speak replies</label>
      <select aria-label="Assistant voice" value={voice} onChange={e => void chooseVoice(e.target.value as Voice)}>
        {Object.entries(voices).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </details>}
  </main>;

  function conversationPage() {
    if (view === "coding") return null;
    if (view === "launch") return <main className="center">
      <div className="welcome home-panel"><h1>Choose a mode</h1>{nav}
        <p className="fine">AMOS can recall your conversations across all three modes in this account.</p>
      </div>
    </main>;

    if (signedIn === null) return <main className="center"><div className="welcome">
      <p>{busy ? "Opening hosted conversation…" : "Hosted conversation could not be opened."}</p>
      {error && <p className="error">{error}</p>}
      {!busy && <button onClick={() => void openConversation(stream)}>Try again</button>}
      <button onClick={() => { pendingTalk.current = false; setView("launch"); }}>Choose mode</button>
      <button onClick={openCoding}>Coding</button>
    </div></main>;

    if (!signedIn) {
      return (
        <main className="center">
          <div className="welcome">
            <h1>AMOS</h1>
            <p>Your right hand for running the company. Sign in to talk, or start a local coding job.</p>
            <button className="primary" disabled={busy} onClick={signIn}>
              {busy ? "Finish signing in in your browser…" : "Sign in"}
            </button>
            <button onClick={openCoding}>Coding · no cloud sign-in needed</button>
            <button onClick={() => { pendingTalk.current = false; setView("launch"); }}>Choose mode</button>
            {error && <p className="error">{error}</p>}
            <p className="fine">
              Signing in also sets up this computer to approve steps for you. The approval key stays on this
              computer.
            </p>
          </div>
        </main>
      );
    }



    return (
      <main className="app">
        <header>
          <strong>{formatConversationHeader(stream, shared, tenants, activeTenantId, activeTenantName)}</strong>
          <div className="controls">
            {nav}
            {stream === "company" && companySwitcher}
            <label className="switch">
              <input type="checkbox" checked={speak} onChange={toggleSpeak} /> Speak replies
            </label>
            <select aria-label="Assistant voice" title="Voice for the next reply" value={voice} disabled={busy}
              onChange={(e) => void chooseVoice(e.target.value as Voice)}>
              {Object.entries(voices).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>

            <select
              value={model}
              disabled={busy}
              title="Changing the model starts a new conversation"
              onChange={(e) => void chooseModel(e.target.value as "included" | "frontier")}
            >
              <option value="included">Included model</option>
              <option value="frontier">Frontier model</option>
            </select>
            <button onClick={() => { if (shared) clearAfter.current = sharedCursor; void startConversation(); }} disabled={busy || (!!shared && !sharedCursor)}>
              {stream ? "Clear context" : "New conversation"}
            </button>
            <button className="quiet" onClick={signOut}>
              Sign out
            </button>
          </div>
        </header>
        {connection === "reconnecting" && <div className="banner">Reconnecting…</div>}
        {error && <div className="banner error">{error}</div>}

        {conversationLog}

        {voiceSettings}
        <footer>
          {micButton}
          <button className="quiet" onClick={attach} disabled={!live} title="Attach a file">
            Attach
          </button>
          <textarea
            value={draft}
            placeholder={live ? "Ask or tell AMOS something" : "Connecting…"}
            disabled={!live}
            rows={2}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          {replying || audioPlaying ? (
            <button onClick={stopReply}>Stop</button>
          ) : (
            <button className="primary" onClick={submit} disabled={!live || !draft.trim()}>
              Send
            </button>
          )}
        </footer>
      </main>
    );
  }
  return <>{codingPage}{conversationPage()}</>;
}
