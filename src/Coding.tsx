import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { PhoneReview } from "./PhoneReview";
import { WorkerInbox } from "./WorkerInbox";
import { parseUnifiedDiff } from "./diff";

type Review = {
  id: string; title: string; provider: string; status: string; summary: string;
  checks: { command: string; status: string }[]; patch: string | null;
  review_state?: string;
};

export function Coding({ task, setTask }: { task: string; setTask: (text: string) => void }) {
  const [repo, setRepo] = useState("");
  const [provider, setProvider] = useState("amos-local");
  const [sharePatch, setSharePatch] = useState(false);
  const [check, setCheck] = useState("");
  const [approveCheck, setApproveCheck] = useState(false);
  useEffect(() => { setApproveCheck(false); }, [task]);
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

  // Follow the selected job until both execution and delivery settle. Offline
  // refreshes only read local job state and do not start a sign-in or an upload.
  const reviewId = review?.id;
  const following = !!review && (["created", "queued", "running", "cancel_requested"].includes(review.status)
    || review.review_state === "pending" || review.review_state === "running");
  useEffect(() => {
    if (!reviewId || !following) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const latest = await invoke<Review>("coding_show", { id: reviewId });
        if (!cancelled) setReview((current) => current?.id === reviewId ? latest : current);
      } catch { /* Keep the current review visible during a transient read failure. */ }
      if (!cancelled) timer = setTimeout(poll, 10000);
    };
    timer = setTimeout(poll, 10000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [reviewId, following]);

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
      setReview({ ...job, title: task, provider, summary: "The job has started on this computer.", checks: [], patch: null });
    } catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  }

  const diffFiles = useMemo(() => (review?.patch ? parseUnifiedDiff(review.patch) : []), [review?.patch]);

  return <section className="coding-page">
      <WorkerInbox />

      <div className="card coding-form dispatch-card">
        <div className="card-eyebrow-row">
          <span className="eyebrow">ISOLATED WORKTREE HARNESS</span>
          <span className="fine">Runs locally · Zero cloud sign-in required for Home Qwen</span>
        </div>
        <h1>Work on a repository</h1>

        <div className="field-grid">
          <div className="field-block">
            <label>Repository</label>
            <div className="repo-picker-row">
              <button type="button" onClick={chooseRepo} disabled={busy}>Choose folder…</button>
              <code className={`repo-path ${repo ? "has-repo" : ""}`}>{repo || "No repository selected"}</code>
            </div>
          </div>

          <div className="field-block">
            <label htmlFor="coding-provider">Model provider</label>
            <select id="coding-provider" value={provider} disabled={busy} onChange={(event) => setProvider(event.target.value)}>
              <option value="amos-local">Home Qwen</option>
              <option value="amos-qwen">AMOS Intelligence</option>
            </select>
            <p className="fine">{provider === "amos-local"
              ? "Runs on your local Qwen node. Keep it reachable while the job runs."
              : "AMOS Intelligence processes the task and repository context in the cloud."}</p>
          </div>
        </div>

        <div className="field-block">
          <label htmlFor="coding-task">Task</label>
          <textarea
            id="coding-task"
            rows={4}
            value={task}
            maxLength={4000}
            disabled={busy}
            onChange={(event) => { setTask(event.target.value); setApproveCheck(false); }}
            placeholder="Describe the change, bug fix, or refactor you want…"
          />
          <p className="fine">Changes execute in an isolated Git worktree. Jobs without an approved check command are marked partially verified.</p>
        </div>

        <div className="verification-box">
          <div className="field-block">
            <label htmlFor="coding-check">Verification command <span className="fine">(optional)</span></label>
            <input
              id="coding-check"
              value={check}
              maxLength={1024}
              disabled={busy}
              onChange={(event) => { setCheck(event.target.value); setApproveCheck(false); }}
              placeholder="e.g. npm test, cargo test --locked, python -m unittest"
            />
          </div>
          {check.trim() && (
            <label className="switch approve-check-row">
              <input type="checkbox" checked={approveCheck} disabled={busy} onChange={(event) => setApproveCheck(event.target.checked)} />
              <span>I approve running this exact command against this job’s isolated worktree</span>
            </label>
          )}
          <label className="switch">
            <input type="checkbox" checked={sharePatch} disabled={busy} onChange={(event) => setSharePatch(event.target.checked)} />
            <span>Include the code diff and reviewer notes in iPhone Companion review</span>
          </label>
        </div>

        <div className="dispatch-actions">
          <button
            className="primary"
            disabled={busy || !repo || !task.trim() || (!!check.trim() && !approveCheck)}
            onClick={start}
          >
            {busy ? "Working…" : "Start coding job"}
          </button>
          <span className="fine">Connected accounts sync job title, status, summary, and check outcomes automatically.</span>
        </div>
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      <div className="card coding-form review-card">
        <div className="review-card-header">
          <div>
            <span className="eyebrow">INSPECTION & DIFF</span>
            <h2>Local job review</h2>
          </div>
          <details className="job-lookup">
            <summary>Find another job by ID</summary>
            <div className="row job-lookup-row">
              <input
                aria-label="Job identifier"
                disabled={busy}
                value={jobId}
                onChange={(event) => { setJobId(event.target.value); setReview(null); }}
                placeholder="12-character job ID"
              />
              <button disabled={busy || !/^[0-9a-f]{12}$/.test(jobId.trim())} onClick={() => refresh()}>Open review</button>
            </div>
          </details>
        </div>

        {!review && <p className="fine empty-review-hint">Your latest coding job, verification checks, and unified Git diff will appear here.</p>}

        {review && (
          <div className="review-active-header">
            <div className="review-title-block">
              <h3>{review.title}</h3>
              <div className="review-badges">
                <span className={`status-pill status-${review.status}`}>{review.status}</span>
                <span className="meta-chip">{review.provider === "amos-local" ? "Home Qwen" : review.provider === "amos-qwen" ? "AMOS Intelligence" : review.provider}</span>
                <code className="meta-chip">{review.id}</code>
              </div>
            </div>
            <button type="button" className="quiet" disabled={busy} onClick={() => refresh(review.id)}>Refresh review</button>
          </div>
        )}

        <PhoneReview job={review} onShare={(id, state) => {
          setReview((current) => current?.id === id ? { ...current, review_state: state } : current);
        }} />

        {review && <>
          <div className="review-section">
            <h3>Summary</h3>
            <p className="coding-summary">{review.summary || "No summary yet."}</p>
          </div>

          <div className="review-section">
            <h3>Checks</h3>
            {review.checks.length ? (
              <ul className="check-list">
                {review.checks.map((item, index) => (
                  <li key={index} className="check-row">
                    <code>{item.command}</code>
                    <span className={`status-pill status-${item.status}`}>{item.status}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="fine">No check results recorded.</p>
            )}
          </div>

          <div className="review-section">
            <div className="diff-section-header">
              <h3>Patch</h3>
              {diffFiles.length > 0 && (
                <span className="fine">
                  {diffFiles.length} {diffFiles.length === 1 ? "file" : "files"} changed
                </span>
              )}
            </div>
            {review.patch ? (
              diffFiles.length > 0 ? (
                <div className="diff-viewer">
                  {diffFiles.map((file, fileIdx) => (
                    <div className="diff-file" key={`${file.path}-${fileIdx}`}>
                      <div className="diff-file-header">
                        <code className="diff-file-path">{file.path}</code>
                        <span className="diff-stats">
                          <span className="diff-stat-add">+{file.added}</span>
                          <span className="diff-stat-del">−{file.removed}</span>
                        </span>
                      </div>
                      <pre className="coding-patch">
                        {file.lines.map((line, lineIdx) => (
                          <div key={lineIdx} className={`diff-line diff-${line.kind}`}>
                            {line.text || " "}
                          </div>
                        ))}
                      </pre>
                    </div>
                  ))}
                </div>
              ) : (
                <pre className="coding-patch">{review.patch}</pre>
              )
            ) : (
              <p className="fine">No patch available yet.</p>
            )}
          </div>
        </>}
      </div>
  </section>;
}
