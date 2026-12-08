import { useEffect, useState } from "react";
import { Markdown } from "./Markdown";
import { invoke } from "@tauri-apps/api/core";
import { catchUp, emptyJournal, visibleMessages, type EventPage, type SharedJob, type SharedSession } from "./shared";

export function SharedThread({session, onRevoked, onCursor}: {
  session: SharedSession; onRevoked: () => void; onCursor: (cursor: number) => void;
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
      } catch (error) {
        if (!live) return;
        if (/Sign-in unavailable|Membership unavailable/.test(String(error))) {
          live = false;
          setJournal(emptyJournal());
          setJobs([]);
          onRevoked();
        } else setStatus("Shared history could not refresh. " + String(error));
      } finally { fetching = false; }
    }
    function visibilityChanged() {
      if (document.hidden) setReady(false);
      else void refresh();
    }
    void refresh();
    const timer = window.setInterval(refresh, 2500);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [session, onRevoked, onCursor]);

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
    {status && <p role="status" className="meta">{status}</p>}
    {ready && jobs.length > 0 && <details><summary>Workstation jobs ({jobs.length})</summary>{jobs.map(job =>
      <p key={job.device_id + job.job_id}>{job.title || job.job_id} · {job.status} · <time dateTime={job.reported_at}>{new Date(job.reported_at).toLocaleString()}</time></p>
    )}</details>}
    {ready && visibleMessages(journal).map(row => <div className={row.kind === "user" ? "me" : "reply"} key={row.event_id}>
      {row.kind === "user" && row.supersedes && <small>Amends an earlier message</small>}
      {row.kind === "user" ? <p>{row.text}</p> : <Markdown text={row.text ?? ""} />}
      {confirm === row.event_id ? <>
        <span>Forget this message on all linked devices?</span>
        <button disabled={saving} onClick={() => void forget(row.event_id)}>Confirm forget</button>
        <button disabled={saving} onClick={() => setConfirm(null)}>Cancel</button>
      </> : <button className="quiet" onClick={() => setConfirm(row.event_id)}>Forget</button>}
    </div>)}
  </>;
}
