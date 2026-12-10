import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type WorkerQuestion = {
  owner: string; job: string; question: string; text: string; task: string;
  agent: string; assignment?: string | null; shared: boolean;
};
type WorkerDecision = {action: string; job: string; owner: string; company?: string; status: string; summary: string; shared: boolean};
type Inbox = { decisions?: WorkerDecision[]; questions: WorkerQuestion[]; answers: (WorkerQuestion & { answer: string })[] };

function identity(question: WorkerQuestion) {
  return [question.owner, question.job, question.question].join("/");
}

function Context({ question }: { question: WorkerQuestion }) {
  return <p className="fine worker-meta">{question.agent} · {question.owner} · Job <code>{question.job}</code>
    {question.assignment && <> · Assignment <code>{question.assignment}</code></>}
  </p>;
}

function Question({ question, busy, sending, onAnswer }: {
  question: WorkerQuestion; busy: boolean; sending: boolean;
  onAnswer: (question: WorkerQuestion, answer: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const field = "answer-" + identity(question);
  return <form className="worker-question" onSubmit={event => {
    event.preventDefault();
    if (!busy && draft.trim()) onAnswer(question, draft.trim());
  }}>
    <Context question={question} />
    <p className="worker-task">{question.task}</p>
    <label htmlFor={field}>{question.text}</label>
    {question.shared && <p className="fine">All workers on this assignment will receive your answer.</p>}
    <textarea id={field} rows={2} maxLength={4000} value={draft} disabled={sending}
      placeholder="Write an answer to unblock this worker…"
      onChange={event => setDraft(event.target.value)} />
    <button className="primary" disabled={busy || !draft.trim()}>{sending ? "Sending…" : "Send answer"}</button>
  </form>;
}

export function WorkerInbox() {
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const [submitting, setSubmitting] = useState("");
  const generation = useRef(0);
  const loading = useRef(false);
  const sending = useRef(false);

  const refresh = useCallback(async () => {
    if (loading.current || sending.current) return;
    const request = ++generation.current;
    loading.current = true;
    try {
      const result = await invoke<Inbox>("coding_inbox");
      if (generation.current === request) {
        setInbox(result);
        setError("");
      }
    } catch (failure) {
      if (generation.current === request) setError(String(failure));
    } finally {
      if (generation.current === request) loading.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh();
    const poll = window.setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    window.addEventListener("focus", refresh);
    return () => {
      ++generation.current;
      loading.current = false;
      window.clearInterval(poll);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);

  async function answer(question: WorkerQuestion, value: string) {
    if (sending.current) return;
    sending.current = true;
    loading.current = false;
    const request = ++generation.current;
    const key = identity(question);
    setSubmitting(key);
    setReceipt("");
    try {
      await invoke("coding_answer", { owner: question.owner, job: question.job, question: question.question, answer: value });
      if (generation.current === request) {
        setInbox(current => current && { ...current, questions: current.questions.filter(q => identity(q) !== key) });
        setReceipt(`Answer saved for job ${question.job}.`);
      }
    } catch (failure) {
      if (generation.current === request) setReceipt(`Could not confirm your answer. ${String(failure)}`);
    } finally {
      if (generation.current === request) {
        sending.current = false;
        setSubmitting("");
        void refresh();
      }
    }
  }

  async function decide(d: WorkerDecision, choice: "approve" | "decline") {
    if (sending.current) return;
    sending.current = true;
    ++generation.current;
    loading.current = false;
    setSubmitting(d.action);
    try {
      await invoke("coding_decide", {owner: d.owner, job: d.job, action: d.action, choice});
      setReceipt(choice === "approve" ? "Approval delivered to the local worker." : "Decision declined.");
    } catch (failure) {
      setError(String(failure));
    } finally {
      sending.current = false;
      setSubmitting("");
      void refresh();
    }
  }

  const pendingDecisions = (inbox?.decisions ?? []).filter(d => ["awaiting_decision", "pending"].includes(d.status));
  const waitingCount = (inbox?.questions.length ?? 0) + pendingDecisions.length;
  const isQuiet = inbox !== null && waitingCount === 0 && !(inbox.decisions?.length) && !inbox.answers.length && !error && !receipt;

  return <section className={`card coding-form inbox-card ${waitingCount > 0 ? "inbox-active" : isQuiet ? "inbox-quiet" : ""}`} aria-labelledby="worker-questions">
    <div className="inbox-heading">
      <div className="inbox-title-group">
        <h2 id="worker-questions">Worker questions</h2>
        {waitingCount > 0 && <span className="status-pill status-waiting">{waitingCount} waiting</span>}
        {isQuiet && <span className="fine">No workers are waiting for an answer.</span>}
      </div>
      <button className="quiet" onClick={refresh} disabled={!!submitting}>Refresh inbox</button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {!inbox && !error && <p className="fine">Loading worker questions…</p>}
    {!isQuiet && inbox?.questions.length === 0 && !pendingDecisions.length && <p className="fine">No workers are waiting for an answer.</p>}
    {inbox?.questions.map(q => <Question key={identity(q)} question={q} busy={!!submitting}
      sending={submitting === identity(q)} onAnswer={answer} />)}
    {inbox?.decisions?.map(d => <div key={d.action} className="worker-question worker-decision">
      <div className="decision-header">
        <strong>Worker decision · {d.status.split("_").join(" ")}</strong>
        <span className={`status-pill status-${d.status}`}>{d.company || "Personal"} · Job <code>{d.job}</code></span>
      </div>
      <p>{d.summary}</p>
      {["awaiting_decision", "pending"].includes(d.status) && (d.shared
        ? <button className="primary" onClick={() => void invoke("coding_open_decision", {owner: d.owner, job: d.job, action: d.action})
            .catch(failure => setError(String(failure)))}>Review decision</button>
        : <div className="row"><button className="primary" disabled={!!submitting} onClick={() => void decide(d, "approve")}>Approve isolated database</button>
            <button disabled={!!submitting} onClick={() => void decide(d, "decline")}>Decline</button></div>)}
    </div>)}
    {receipt && <p className="receipt-banner" role="status">{receipt}</p>}
    {!!inbox?.answers.length && <details className="recent-answers"><summary>Recent answers ({inbox.answers.length})</summary>
      {inbox.answers.map(q => <div key={identity(q)} className="worker-history">
        <Context question={q} /><p className="worker-q-text">{q.text}</p><p className="coding-summary">{q.answer}</p>
      </div>)}
    </details>}
  </section>;
}
