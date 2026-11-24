import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

import { WorkerInbox } from "./WorkerInbox";

type Review = {
  id: string; title: string; provider: string; status: string; summary: string;
  checks: { command: string; status: string }[]; patch: string | null;
  review_state?: string;
};

export function Coding({ onBack }: { onBack: () => void }) {
  const [repo, setRepo] = useState("");
  const [task, setTask] = useState("");
  const [provider, setProvider] = useState("amos-local");
  const [sharePatch, setSharePatch] = useState(false);
  const [check, setCheck] = useState("");
  const [approveCheck, setApproveCheck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jobId, setJobId] = useState(() => localStorage.getItem("amos-last-coding-job") ?? "");
  const [review, setReview] = useState<Review | null>(null);

  async function refresh(id = jobId) {
    setBusy(true); setError(null);
    try { setReview(await invoke<Review>("coding_show", { id: id.trim() })); }
    catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    if (/^[0-9a-f]{12}$/.test(jobId)) void refresh(jobId);
    // Restore the last job once. Refresh is explicit while work continues.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function chooseRepo() {
    try {
      const path = await open({ directory: true, multiple: false, title: "Choose a Git repository" });
      if (typeof path === "string") { setRepo(path); setApproveCheck(false); }
    } catch (failure) { setError(String(failure)); }
  }

  async function start() {
    setBusy(true); setError(null); setReview(null);
    try {
      const job = await invoke<{ id: string; status: string }>("coding_start", {
        request: { repo, provider, task, share_patch: sharePatch, check: approveCheck && check.trim() ? check.trim() : null },
      });
      setJobId(job.id);
      localStorage.setItem("amos-last-coding-job", job.id);
      setReview({ ...job, title: task, provider, summary: "The local job has started. Refresh to see progress.", checks: [], patch: null });
    } catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  }

  return <main className="app">
    <header><strong>AMOS · Coding</strong><button onClick={onBack}>Home</button></header>
    <section className="coding-page">
      <WorkerInbox />
      <div className="card coding-form">
        <h1>Work on a repository</h1>
        <p>Start a job on this computer. Home Qwen does not require an AMOS cloud sign-in.</p>
        <label>Repository</label>
        <div className="row"><button onClick={chooseRepo} disabled={busy}>Choose folder…</button><span className="repo-path">{repo || "No repository selected"}</span></div>
        <label htmlFor="coding-provider">Model provider</label>
        <select id="coding-provider" value={provider} disabled={busy} onChange={(event) => setProvider(event.target.value)}>
          <option value="amos-local">Home Qwen</option><option value="amos-qwen">AMOS Intelligence</option>
        </select>
        <p className="fine">{provider === "amos-local"
          ? "Uses the home model endpoint configured in the installed harness. That endpoint must be reachable."
          : "Sends the task and repository context to hosted AMOS Intelligence using the harness’s AMOS credentials."}</p>
        <label htmlFor="coding-task">Task</label>
        <textarea id="coding-task" rows={5} value={task} maxLength={4000} disabled={busy} onChange={(event) => { setTask(event.target.value); setApproveCheck(false); }} placeholder="Describe the change you want…" />
        <p className="fine">The harness prepares changes in an isolated worktree. Jobs without approved checks are reported as partially verified.</p>
        <label htmlFor="coding-check">Check command (optional)</label>
        <input id="coding-check" value={check} maxLength={1024} disabled={busy} onChange={(event) => { setCheck(event.target.value); setApproveCheck(false); }} placeholder="For example: python -m unittest" />
        {check.trim() && <label className="switch"><input type="checkbox" checked={approveCheck} disabled={busy} onChange={(event) => setApproveCheck(event.target.checked)} /> I approve running this exact command against this job’s worktree</label>}
        <label className="switch"><input type="checkbox" checked={sharePatch} disabled={busy} onChange={(event) => setSharePatch(event.target.checked)} /> Share the patch and reviewer report with my AMOS company for phone review</label>
        <p className="fine">When the harness is connected to AMOS, job titles, status, summaries and check results can sync to your company. Patch and reviewer report contents sync only if you select this option. Run logs are not shared. Local work can continue while AMOS is unavailable.</p>
        <details><summary>Connect phone review</summary><p className="fine">In Terminal, run <code>~/.local/bin/amos-coding-agent coding sync --connect</code> once and complete AMOS sign-in. This links future jobs. To share an earlier local job, explicitly run <code>~/.local/bin/amos-coding-agent coding sync --adopt JOB_ID</code> with its ID. Open Coding in the iPhone app using the same AMOS account and company.</p></details>
        <button className="primary" disabled={busy || !repo || !task.trim() || (!!check.trim() && !approveCheck)} onClick={start}>{busy ? "Working…" : "Start coding job"}</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="card coding-form">
        <h2>Local job review</h2>
        <div className="row"><input aria-label="Job identifier" value={jobId} onChange={(event) => { setJobId(event.target.value); setReview(null); }} placeholder="12-character job ID" /><button disabled={busy || !/^[0-9a-f]{12}$/.test(jobId.trim())} onClick={() => refresh()}>Refresh</button></div>
        {!review && <p className="fine">Start a job or enter an existing local job ID to review it.</p>}
        {review && <>
          <h3>{review.title}</h3><p>{review.status} · {review.provider === "amos-local" ? "Home Qwen" : review.provider === "amos-qwen" ? "AMOS Intelligence" : review.provider}</p>
          {review.review_state && <p className="fine">Phone review: {review.review_state.replace(/_/g, " ")}</p>}
          <p className="coding-summary">{review.summary || "No summary yet."}</p>
          <h3>Checks</h3>
          {review.checks.length ? <ul>{review.checks.map((check, index) => <li key={index}><code>{check.command}</code> — {check.status}</li>)}</ul> : <p className="fine">No check results recorded.</p>}
          <h3>Patch</h3>
          {review.patch ? <pre className="coding-patch">{review.patch}</pre> : <p className="fine">No patch available yet.</p>}
        </>}
      </div>
    </section>
  </main>;
}
