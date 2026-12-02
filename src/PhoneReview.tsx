import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type Props = {
  job: { id: string; title: string; review_state?: string } | null;
  onShare: (id: string, state: string) => void;
};

const delivery: Record<string, string> = {
  synced: "Ready to read. In AMOS Companion, open Coding with the account that owns this job.",
  pending: "Saved on this computer. AMOS will send it when the connection is available.",
  running: "AMOS will send this review when the job finishes.",
  needs_link: "This job is saved only on this computer.",
  other_account: "This job belongs to a different AMOS account or company.",
  conflict: "AMOS already has a different review for this job. Your copy is saved on this computer.",
  rejected: "AMOS could not accept this review. You can still read it on this computer.",
};

export function PhoneReview({ job, onShare }: Props) {
  const [linked, setLinked] = useState<boolean | null>(null);
  const [action, setAction] = useState<"connect" | "share" | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    // This command reads the worker's local settings. Sign-in starts only on a click.
    invoke<{ linked: boolean }>("coding_review_connection")
      .then((result) => { if (current) setLinked(result.linked); })
      .catch(() => { if (current) setError("Couldn’t read the phone review settings on this computer."); });
    return () => { current = false; };
  }, []);

  async function connect() {
    setAction("connect");
    setError("");
    try {
      const result = await invoke<{ linked: boolean }>("coding_review_connect");
      setLinked(result.linked);
      if (!result.linked) setError("Sign-in didn’t finish. You can try again when you’re ready.");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "Couldn’t finish connecting your AMOS account.");
    } finally {
      setAction(null);
    }
  }

  async function share() {
    if (!job || !linked || job.review_state !== "needs_link") return;
    const id = job.id;
    setAction("share");
    setError("");
    try {
      const result = await invoke<{ state: string }>("coding_review_share", { id });
      onShare(id, result.state);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "Couldn’t share this job. Its review is saved on this computer.");
    } finally {
      setAction(null);
    }
  }

  return <section aria-labelledby="phone-review-heading" className="phone-review">
    <h3 id="phone-review-heading">Review on iPhone</h3>
    {linked ? <details><summary>Linked AMOS account</summary>
      <p className="fine">Changing accounts sends future reviews to the account you choose. Earlier jobs stay with their original account.</p>
      <button type="button" disabled={action !== null} onClick={connect}>{action === "connect" ? "Waiting for browser sign-in…" : "Change account"}</button>
    </details> : <>
      <p className="fine">Connect with the same account and company you use in AMOS Companion. Future job titles, summaries and check results will appear there.</p>
      <button type="button" disabled={action !== null || (linked === null && !error)} onClick={connect}>
        {action === "connect" ? "Waiting for browser sign-in…" : "Connect phone review"}
      </button>
    </>}
    {job?.review_state && <p role="status">{delivery[job.review_state] ?? "Delivery status is unavailable."}</p>}
    {linked && job?.review_state === "needs_link" && <>
      <p className="fine">Share this job using the patch and report settings you chose when you started it.</p>
      <button type="button" disabled={action !== null} onClick={share}>{action === "share" ? "Sharing…" : "Share this job"}</button>
    </>}
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}
