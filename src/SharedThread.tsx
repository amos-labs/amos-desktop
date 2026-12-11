import { useEffect, useState } from "react";
import { Markdown } from "./Markdown";
import { invoke } from "@tauri-apps/api/core";
import { catchUp, emptyJournal, visibleMessages, type EventPage, type SharedJob, type SharedSession } from "./shared";

export function SharedThread({session, onRevoked, onCursor, onMessages}: {
  session: SharedSession; onRevoked: () => void; onCursor: (cursor: number) => void;
  onMessages?: (messages: ReturnType<typeof visibleMessages>) => void;
}) {
  const [journal, setJournal] = useState(emptyJournal);
  const [jobs, setJobs] = useState<SharedJob[]>([]);
  const [status, setStatus] = useState("Loading shared conversation…");
  const [confirm, setConfirm] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let live = true;
    let fetching = false;
    let previous = emptyJournal();
    async function refresh() {
      if (!live || fetching || document.hidden) return;
      fetching = true;
      try {
        const args = {session: session.session_id};
        const next = await catchUp(previous, session.continuity_id,
          after => invoke<EventPage>("shared_history", {...args, after}));
        if (!live) return;
        const reports = await invoke<{jobs: SharedJob[]}>("shared_jobs", args);
        if (!live) return;
        previous = next;
        setJournal(next);
        setJobs(reports.jobs);
        onCursor(next.after);
        setStatus("");
        setReady(!document.hidden);
        onMessages?.(!document.hidden ? visibleMessages(next) : []);
      } catch (error) {
        if (!live) return;
        if (/Sign-in unavailable|Membership unavailable/.test(String(error))) {
          live = false;
          setJournal(emptyJournal());
          setJobs([]);
          onMessages?.([]);
          onRevoked();
        } else setStatus("Shared history could not refresh. " + String(error));
      } finally { fetching = false; }
    }
    function visibilityChanged() {
      if (document.hidden) {
        setReady(false);
        onMessages?.([]);
      } else void refresh();
    }
    void refresh();
    const timer = window.setInterval(refresh, 2500);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      live = false;
      onMessages?.([]);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [session, onRevoked, onCursor, onMessages]);

  async function forget(target: string) {
    setSaving(true);
    try {
      await invoke("forget_shared_message", {session: session.session_id, target});
      setReady(false);
      setConfirm(null);
    } catch (error) {
      if (/Sign-in unavailable|Membership unavailable/.test(String(error))) onRevoked();
      else setStatus(String(error));
    } finally { setSaving(false); }
  }

  return <>
    {status && <p role="status" className="meta status-line">{status}</p>}
    {ready && jobs.length > 0 && (
      <details className="shared-jobs-banner">
        <summary>
          <span className="jobs-dot" aria-hidden="true" />
          Workstation jobs ({jobs.length})
        </summary>
        <div className="shared-jobs-list">
          {jobs.map(job => (
            <div className="shared-job-row" key={job.device_id + job.job_id}>
              <span className="shared-job-title">{job.title || job.job_id}</span>
              <span className={`status-pill status-${job.status}`}>{job.status}</span>
              <time className="fine" dateTime={job.reported_at}>{new Date(job.reported_at).toLocaleString()}</time>
            </div>
          ))}
        </div>
      </details>
    )}
    {ready && visibleMessages(journal).map(row => (
      <div
        className={`msg-row ${row.kind === "user" ? "msg-user" : "msg-assistant"}${confirm === row.event_id ? " msg-confirming" : ""}`}
        key={row.event_id}
      >
        {row.kind === "user" ? (
          <div className="me">
            {row.supersedes && <small className="amended-badge">Amends an earlier message</small>}
            <p>{row.text}</p>
          </div>
        ) : (
          <div className="reply">
            <span className="reply-role">AMOS</span>
            <Markdown text={row.text ?? ""} />
          </div>
        )}
        {confirm === row.event_id ? (
          <div className="forget-confirm">
            <span>Forget this message on all linked devices?</span>
            <button className="danger-btn" disabled={saving} onClick={() => void forget(row.event_id)}>Confirm forget</button>
            <button className="quiet" disabled={saving} onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        ) : (
          <div className="msg-actions">
            <button className="quiet forget-btn" onClick={() => setConfirm(row.event_id)}>Forget</button>
          </div>
        )}
      </div>
    ))}
  </>;
}
