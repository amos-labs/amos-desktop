import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { catchUp, emptyJournal, visibleMessages, type EventPage, type SharedJob, type SharedSession } from "./shared";

export function SharedThread({session, onRevoked, onCursor}: {
  session: SharedSession; onRevoked: () => void; onCursor: (cursor:number) => void;
}) {
  const [journal, setJournal] = useState(emptyJournal);
  const [jobs, setJobs] = useState<SharedJob[]>([]);
  const [status, setStatus] = useState("Loading shared conversation…");
  useEffect(() => {
    let live = true, fetching = false, previous = emptyJournal();
    async function refresh() {
      if (!live || fetching || document.hidden) return;
      fetching = true;
      try {
        const fetchPage = (after: number) => invoke<EventPage>("shared_history", {session: session.session_id, after});
        const next = await catchUp(previous, session.continuity_id, fetchPage);
        if (!live) return;
        const reports = await invoke<{jobs:SharedJob[]}>("shared_jobs", {session:session.session_id});
        if (!live) return;
        previous = next;
        setJournal(next); setJobs(reports.jobs); onCursor(next.after); setStatus("");
      } catch (error) {
        if (!live) return;
        if (String(error).includes("Membership unavailable")) {
          live = false; setJournal(emptyJournal()); setJobs([]); onRevoked();
        } else setStatus("Shared history could not refresh. " + String(error));
      } finally { fetching = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 2500);
    document.addEventListener("visibilitychange", refresh);
    return () => {live = false; window.clearInterval(timer); document.removeEventListener("visibilitychange",refresh);};
  }, [session, onRevoked, onCursor]);
  return <>
    {status && <p role="status" className="meta">{status}</p>}
    {jobs.length > 0 && <details><summary>Workstation jobs ({jobs.length})</summary>{jobs.map(job =>
      <p key={job.device_id + job.job_id}>{job.title || job.job_id} · {job.status} · <time dateTime={job.reported_at}>{new Date(job.reported_at).toLocaleString()}</time></p>
    )}</details>}
    {visibleMessages(journal).map(row => <div className={row.kind === "user" ? "me" : "reply"} key={row.event_id}>
      {row.kind === "user" && row.supersedes && <small>Amends an earlier message</small>}
      <p>{row.text}</p>
    </div>)}
  </>;
}
