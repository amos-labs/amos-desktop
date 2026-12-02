import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { Markdown } from "./Markdown";
import { Coding } from "./Coding";
import { hostedRestore } from "./hosted";
import { VoicePlayer, type AudioFrame } from "./voice";
import { Listener, type ListenState } from "./listen";
import { SharedThread } from "./SharedThread";
import type { SharedSession } from "./shared";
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

export default function App() {
  // Never restore hosted access from a remembered view or during app startup.
  const [view, setView] = useState<"launch" | "conversation" | "coding">("launch");
  const viewRef = useRef(view);
  viewRef.current = view;
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const restoreHosted = useRef(hostedRestore(() => invoke<{ signed_in: boolean }>("auth_status")));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [model, setModel] = useState<"included" | "frontier">("included");
  const [speak, setSpeak] = useState(true);
  const [connection, setConnection] = useState("idle");
  const [items, setItems] = useState<Item[]>([]);
  const [draft, setDraft] = useState("");
  const [replying, setReplying] = useState(false);
  const player = useRef(new VoicePlayer());
  const seen = useRef(new Set<number>());
  const bottom = useRef<HTMLDivElement>(null);
  const [listenState, setListenState] = useState<ListenState>("off");
  const listener = useRef<Listener | null>(null);
  const [level, setLevel] = useState(0);
  const autoStarted = useRef(false);
  const [stream, setStream] = useState<"company" | "personal" | null>(null);
  const [shared, setShared] = useState<SharedSession | null>(null);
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
    setReplying(false);
    listener.current?.stop(); player.current.stop();
    setShared(null); setDraft(""); setItems([]); setConnection("signed_out"); setSignedIn(false);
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
          setReplying(true);
          add({ kind: "reply", key: p.response_id, text: "" });
          break;
        case "response.text.delta":
          update(p.response_id, (item) => (item.kind === "reply" ? { ...item, text: item.text + p.text } : item));
          break;
        case "response.done":
          setReplying(false);
          update(p.response_id, (item) => (item.kind === "reply" ? { ...item, status: p.status } : item));
          break;
        case "response.audio":
          if (speakRef.current && viewRef.current === "conversation") player.current.play(p as AudioFrame);
          break;
        case "response.interrupted":
          player.current.interrupted(p.generation ?? 0);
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

  async function openConversation(kind: "company" | "personal" | null = null) {
    autoStarted.current = false;
    clearAfter.current = 0;
    recordCursor(0);
    setStream(kind);
    setDraft(""); setShared(null); setItems([]);
    setView("conversation");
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
    listener.current?.stop();
    await invoke("sign_out");
    setItems([]);
    setConnection("idle");
    revoke();
  }

  async function startConversation(chosen: "included" | "frontier" = model) {
    setBusy(true);
    setError(null);
    player.current.unlock();
    try {
      if (activeSession.current) retired.current.add(activeSession.current);
      listener.current?.stop();
      player.current.stop();
      seen.current = new Set();
      setItems([]); setShared(null); setReplying(false); setConnection("connecting");
      const session = await invoke<SharedSession>("start_conversation", { model: chosen, speak, shared: stream, clearAfter: clearAfter.current, expectedConversation: shared?.continuity_id });
      activeSession.current = session.session_id;
      if (stream) setShared(session);
    } catch (e) {
      setConnection("idle");
      if (String(e).includes("Membership unavailable")) revoke();
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  // Restore and conversation creation follow an explicit hosted choice this launch.
  useEffect(() => {
    if (view === "conversation" && signedIn && !autoStarted.current) {
      autoStarted.current = true;
      void startConversation();
    }
    if (!signedIn) autoStarted.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, view]);

  async function chooseModel(next: "included" | "frontier") {
    setModel(next);
    await startConversation(next);
  }

  async function toggleSpeak() {
    const next = !speak;
    setSpeak(next);
    player.current.unlock();
    if (!next) player.current.stop();
    if (connection !== "idle") await invoke("send_event", { kind: "voice.set", payload: { speak: next } });
  }

  // Talking over the reply: stop it here and say how much was heard.
  const interruptPlayback = useCallback(async () => {
    if (!player.current.speaking()) return;
    const heard = player.current.heardIndex();
    player.current.stop();
    await invoke("send_event", {
      kind: "playback.interrupted",
      payload: { response_id: player.current.responseId, through_index: heard },
    }).catch(() => undefined);
  }, []);

  const sendSpoken = useCallback(
    async (pcm: Uint8Array) => {
      const key = `spoken-${Date.now()}`;
      add({ kind: "me", key, text: "…" });
      try {
        diag(`spoken: sending ${pcm.length} bytes`);
        const out = await invoke<{ heard: boolean; text?: string; sentence?: string }>("send_spoken", pcm);
        diag(`spoken: heard=${out.heard} chars=${out.text?.length ?? 0}`);
        if (out.heard && out.text) {
          update(key, () => ({ kind: "me", key, text: out.text! }));
        } else {
          update(key, () => ({ kind: "note", key, text: out.sentence ?? "I didn't catch that." }));
        }
      } catch (e) {
        diag(`spoken: failed ${String(e)}`);
        update(key, () => ({ kind: "note", key, text: String(e), error: true }));
      }
    },
    [add, update, diag],
  );

  useEffect(() => {
    listener.current = new Listener({
      onSpeechStart: () => void interruptPlayback(),
      onClip: (pcm) => void sendSpoken(pcm),
      onState: (state) => {
        setListenState(state);
        if (state === "off") setLevel(0);
        diag(`mic: state=${state}`);
      },
      amosSpeaking: () => player.current.speaking(),
      onLevel: setLevel,
      onProblem: (sentence) =>
        add({ kind: "note", key: `mic-${Date.now()}`, text: sentence, error: true }),
      log: diag,
    });
    return () => listener.current?.stop();
  }, [interruptPlayback, sendSpoken, add, diag]);

  async function toggleMic() {
    const mic = listener.current;
    if (!mic) return;
    if (mic.on) {
      mic.stop();
      return;
    }
    player.current.unlock();
    try {
      await mic.start();
    } catch (e) {
      add({
        kind: "note",
        key: `mic-${Date.now()}`,
        text: `The microphone is not available (${String(e)}). Allow AMOS in System Settings → Privacy & Security → Microphone.`,
        error: true,
      });
    }
  }

  async function sendText(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    player.current.unlock();
    await interruptPlayback();
    add({ kind: "me", key: `me-${Date.now()}`, text: trimmed });
    await invoke("send_event", { kind: "message.send", payload: { text: trimmed } });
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
    player.current.stop();
    await invoke("send_event", { kind: "response.cancel", payload: {} });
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
    listener.current?.stop();
    player.current.stop();
    setView("coding");
  }

  if (view === "coding") return <Coding onBack={() => setView("launch")} />;

  if (view === "launch") return (
    <main className="center">
      <div className="welcome">
        <h1>AMOS</h1>
        <p>Work on a repository or open your hosted assistant.</p>
        <div className="launch-actions">
          <button className="primary" onClick={openCoding}>Coding</button>
          <button onClick={() => void openConversation("company")}>Continue company conversation</button>
          <button onClick={() => void openConversation("personal")}>Continue personal conversation</button>
          <button onClick={() => void openConversation()}>Hosted conversation</button>
        </div>
        <p className="fine">Coding with Home Qwen needs no AMOS cloud sign-in. Hosted conversation uses your saved AMOS session or asks you to sign in.</p>
      </div>
    </main>
  );

  if (signedIn === null) return <main className="center"><div className="welcome">
    <p>{busy ? "Opening hosted conversation…" : "Hosted conversation could not be opened."}</p>
    {error && <p className="error">{error}</p>}
    {!busy && <button onClick={() => void openConversation(stream)}>Try again</button>}
    <button onClick={() => setView("launch")}>Home</button>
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
          <button onClick={() => setView("launch")}>Home</button>
          {error && <p className="error">{error}</p>}
          <p className="fine">
            Signing in also sets up this computer to approve steps for you. The approval key stays on this
            computer.
          </p>
        </div>
      </main>
    );
  }

  const live = connection === "open" || (!stream && (connection === "reconnecting" || connection === "retrying"));

  return (
    <main className="app">
      <header>
        <strong>{stream ? (stream === "company" ? "Company" : "Personal") + (shared ? " · " + shared.tenant_id.slice(0,8) : "") : "AMOS"}</strong>
        <div className="controls">
          <button onClick={openCoding}>Coding</button>
          <label className="switch">
            <input type="checkbox" checked={speak} onChange={toggleSpeak} /> Speak replies
          </label>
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

      <section className="log" aria-live="polite">
        {shared && <SharedThread key={shared.session_id} session={shared} onCursor={recordCursor} onRevoked={revoke} />}
        {shared && replying && <p className="meta">AMOS is replying…</p>}
        {items.length === 0 && !shared && (
          <div className="empty">
            <p>{live ? "Press Talk and speak, or type below." : busy ? "Connecting…" : "Not connected."}</p>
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
                  <p>{item.text}</p>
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

      <footer>
        <button
          className={`mic ${listenState}`}
          onClick={toggleMic}
          disabled={!live}
          title={listenState === "off" ? "Talk to AMOS hands-free" : "Stop listening"}
          aria-pressed={listenState !== "off"}
        >
          {listenState === "off" ? "Talk" : listenState === "hearing" ? "Hearing you…" : "Listening"}
          {listenState !== "off" && (
            <span className="level" aria-hidden="true">
              <span style={{ width: `${Math.min(100, Math.round(level * 1200))}%` }} />
            </span>
          )}
        </button>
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
        {replying ? (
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
