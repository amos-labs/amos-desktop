//! Phone-review setup delegates identity selection and ownership enforcement to
//! the installed worker. Credentials and private worker reports stay native.
use crate::coding::{HarnessOutput, run_captured, valid_id};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::future::Future;
use tokio::sync::Mutex;

const STATUS_WAIT: u64 = 30;
const CONNECT_WAIT: u64 = 600;
const SHARE_WAIT: u64 = 120;
const INVALID_STATUS: &str = "The installed coding harness returned an invalid phone-review status. Update the harness and try again.";
const ACCOUNT_CHANGED: &str = "The phone-review account changed during this request. Check the connection and try again with the original AMOS account and company.";
const ACCOUNT_MISMATCH: &str =
    "The signed-in account differs from the linked account. Sign in to the original account.";
static SETUP_ACTION: Mutex<()> = Mutex::const_new(());

#[derive(Serialize)]
pub struct ReviewConnection {
    linked: bool,
}

#[derive(Serialize)]
pub struct ReviewShare {
    state: String,
}

// Deliberately not Serialize: no account/origin identifiers are frontend data.
#[derive(Deserialize, PartialEq, Eq)]
struct Destination {
    origin: String,
    user_id: String,
    tenant_id: String,
}

#[derive(Deserialize)]
struct Delivery {
    id: String,
    state: String,
}

#[derive(Deserialize)]
struct WorkerReport {
    linked: Option<Destination>,
    jobs: Vec<Delivery>,
    error: Option<String>,
}

fn report(bytes: &[u8]) -> Result<WorkerReport, String> {
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| INVALID_STATUS)?;
    // Missing and explicit null must differ: old/incompatible worker output
    // must not look like an authenticated but unlinked worker.
    if !value.is_object() || value.get("linked").is_none() {
        return Err(INVALID_STATUS.into());
    }
    let parsed: WorkerReport = serde_json::from_value(value).map_err(|_| INVALID_STATUS)?;
    if let Some(destination) = &parsed.linked
        && [
            &destination.origin,
            &destination.user_id,
            &destination.tenant_id,
        ]
        .iter()
        .any(|part| part.trim().is_empty())
    {
        return Err(INVALID_STATUS.into());
    }
    let mut ids = HashSet::new();
    for job in &parsed.jobs {
        if !valid_id(&job.id)
            || !ids.insert(&job.id)
            || !matches!(
                job.state.as_str(),
                "synced"
                    | "pending"
                    | "running"
                    | "needs_link"
                    | "other_account"
                    | "conflict"
                    | "rejected"
                    | "error"
            )
        {
            return Err(INVALID_STATUS.into());
        }
    }
    Ok(parsed)
}

fn status_args() -> Vec<String> {
    ["coding", "sync", "--status"].map(String::from).into()
}

fn connect_args() -> Vec<String> {
    ["coding", "sync", "--connect"].map(String::from).into()
}

fn share_args(id: &str) -> Result<Vec<String>, String> {
    if !valid_id(id) {
        return Err("Enter a valid coding job identifier".into());
    }
    Ok(["coding", "sync", "--adopt", id].map(String::from).into())
}

async fn read_status<F, Fut>(run: &mut F) -> Result<WorkerReport, String>
where
    F: FnMut(Vec<String>, u64) -> Fut,
    Fut: Future<Output = Result<HarnessOutput, String>>,
{
    // Exit 1 may only describe another job's conflict/rejection. Validate the
    // complete private report rather than turning that into a connection error.
    let output = run(status_args(), STATUS_WAIT).await?;
    let status = report(&output.stdout)?;
    if status.error.is_some() {
        return Err("Could not read the local phone-review connection. Check the installed harness and try again.".into());
    }
    Ok(status)
}

fn completed_action(output: HarnessOutput, action: &str) -> Result<WorkerReport, String> {
    let parsed = report(&output.stdout).map_err(|_| {
        if output.success {
            INVALID_STATUS.to_string()
        } else if action == "connect" {
            "Phone-review sign-in did not return a confirmed result. Complete browser sign-in, then check the connection before retrying.".into()
        } else {
            "This review could not be shared. Connect phone review using the job's original AMOS account and company, then try again.".into()
        }
    })?;
    if parsed.error.as_deref() == Some(ACCOUNT_MISMATCH) {
        return Err(ACCOUNT_CHANGED.into());
    }
    Ok(parsed)
}

async fn connect_with<F, Fut>(mut run: F) -> Result<ReviewConnection, String>
where
    F: FnMut(Vec<String>, u64) -> Fut,
    Fut: Future<Output = Result<HarnessOutput, String>>,
{
    let action = run(connect_args(), CONNECT_WAIT).await;
    let current = read_status(&mut run).await?;
    let completed = completed_action(action?, "connect")?;
    if completed.linked.is_none() {
        return Err(
            "Phone review is not connected. Complete AMOS browser sign-in and try again.".into(),
        );
    }
    if completed.linked != current.linked {
        return Err(ACCOUNT_CHANGED.into());
    }
    Ok(ReviewConnection { linked: true })
}

fn share_result(
    id: &str,
    completed: &WorkerReport,
    current: &WorkerReport,
) -> Result<ReviewShare, String> {
    if completed.linked != current.linked {
        return Err(ACCOUNT_CHANGED.into());
    }
    if current.linked.is_none() {
        return Err("Connect phone review before sharing this job.".into());
    }
    let job = current
        .jobs
        .iter()
        .find(|job| job.id == id)
        .ok_or("This coding job was not found in the worker's phone-review status.")?;
    // Check the action's report too; a failed/foreign adoption must never be
    // mistaken for success just because a previous receipt exists locally.
    let previous = completed
        .jobs
        .iter()
        .find(|job| job.id == id)
        .ok_or(INVALID_STATUS)?;
    for state in [&previous.state, &job.state] {
        match state.as_str() {
            "needs_link" => return Err("Connect phone review and explicitly share this job before it can sync.".into()),
            "other_account" => return Err("This review belongs to a different AMOS account or company. Reconnect with its original account; it has not been reassigned.".into()),
            "conflict" => return Err("AMOS already has a different review with this job ID. The saved review was not overwritten.".into()),
            "rejected" => return Err("AMOS rejected this review. It remains on this computer; check the worker before trying again.".into()),
            "error" => return Err("The worker could not read this review's local delivery state. Check the saved job before trying again.".into()),
            _ => {}
        }
    }
    Ok(ReviewShare {
        state: job.state.clone(),
    })
}

async fn share_with<F, Fut>(id: &str, mut run: F) -> Result<ReviewShare, String>
where
    F: FnMut(Vec<String>, u64) -> Fut,
    Fut: Future<Output = Result<HarnessOutput, String>>,
{
    let args = share_args(id)?;
    let action = run(args, SHARE_WAIT).await;
    let current = read_status(&mut run).await?;
    let completed = completed_action(action?, "share")?;
    share_result(id, &completed, &current)
}

#[tauri::command]
pub async fn coding_review_connection() -> Result<ReviewConnection, String> {
    let status = read_status(&mut run_captured).await?;
    Ok(ReviewConnection {
        linked: status.linked.is_some(),
    })
}

#[tauri::command]
pub async fn coding_review_connect() -> Result<ReviewConnection, String> {
    let _guard = SETUP_ACTION.try_lock().map_err(
        |_| "A phone-review setup action is already running. Finish it before trying again.",
    )?;
    connect_with(run_captured).await
}

#[tauri::command]
pub async fn coding_review_share(id: String) -> Result<ReviewShare, String> {
    let _guard = SETUP_ACTION.try_lock().map_err(
        |_| "A phone-review setup action is already running. Finish it before trying again.",
    )?;
    share_with(&id, run_captured).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::future::{Ready, ready};
    use std::rc::Rc;

    const ID: &str = "abcd1234beef";

    fn destination() -> Value {
        json!({"origin":"https://private.example", "user_id":"private-user", "tenant_id":"private-company"})
    }

    fn output(success: bool, jobs: Value) -> HarnessOutput {
        HarnessOutput {
            success,
            stdout: serde_json::to_vec(&json!({
                "linked": destination(), "jobs": jobs,
                "ignored_private_field": "must never reach the webview"
            }))
            .unwrap(),
        }
    }

    type Calls = Rc<RefCell<Vec<(Vec<String>, u64)>>>;

    fn scripted(
        outputs: Vec<HarnessOutput>,
    ) -> (
        impl FnMut(Vec<String>, u64) -> Ready<Result<HarnessOutput, String>>,
        Calls,
    ) {
        let calls = Rc::new(RefCell::new(Vec::new()));
        let captured = calls.clone();
        let mut outputs = VecDeque::from(outputs);
        (
            move |args, seconds| {
                captured.borrow_mut().push((args, seconds));
                ready(Ok(outputs.pop_front().expect("unexpected worker call")))
            },
            calls,
        )
    }

    #[tokio::test]
    async fn connection_status_is_local_and_allows_an_unrelated_rejected_review() {
        let (mut run, calls) = scripted(vec![output(
            false,
            json!([
                {"id":ID,"state":"rejected","detail":"private failure detail"}
            ]),
        )]);
        let status = read_status(&mut run).await.unwrap();
        let response = ReviewConnection {
            linked: status.linked.is_some(),
        };
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({"linked":true})
        );
        assert_eq!(
            *calls.borrow(),
            vec![(vec!["coding".into(), "sync".into(), "--status".into()], 30)]
        );
    }

    #[tokio::test]
    async fn unlinked_status_does_not_open_sign_in_or_invent_a_connection() {
        let (mut run, calls) = scripted(vec![HarnessOutput {
            success: true,
            stdout: br#"{"linked":null,"jobs":[]}"#.to_vec(),
        }]);
        let status = read_status(&mut run).await.unwrap();
        assert_eq!(
            serde_json::to_value(ReviewConnection {
                linked: status.linked.is_some()
            })
            .unwrap(),
            json!({"linked":false})
        );
        assert_eq!(*calls.borrow(), vec![(status_args(), STATUS_WAIT)]);
    }

    #[tokio::test]
    async fn connect_checks_private_status_after_success_with_unrelated_delivery_failure() {
        let rows = json!([{"id":ID,"state":"conflict"}]);
        let (run, calls) = scripted(vec![output(false, rows.clone()), output(false, rows)]);
        let response = connect_with(run).await.unwrap();
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({"linked":true})
        );
        assert_eq!(
            *calls.borrow(),
            vec![(connect_args(), 600), (status_args(), 30)]
        );
    }

    #[tokio::test]
    async fn failed_connect_cannot_reuse_an_old_connection_as_confirmation() {
        let (run, calls) = scripted(vec![
            HarnessOutput {
                success: false,
                stdout: Vec::new(),
            },
            output(true, json!([])),
        ]);
        let error = connect_with(run).await.err().unwrap();
        assert!(error.contains("did not return a confirmed result"));
        assert!(!error.contains("private-user"));
        assert_eq!(calls.borrow().len(), 2);
    }

    #[tokio::test]
    async fn share_returns_only_the_requested_jobs_verified_state() {
        for state in ["synced", "pending", "running"] {
            let rows = json!([
                {"id":"111111111111","state":"rejected","detail":"private failure"},
                {"id":ID,"state":state}
            ]);
            let (run, calls) = scripted(vec![output(false, rows.clone()), output(false, rows)]);
            let response = share_with(ID, run).await.unwrap();
            assert_eq!(
                serde_json::to_value(response).unwrap(),
                json!({"state":state})
            );
            assert_eq!(
                *calls.borrow(),
                vec![
                    (
                        vec!["coding".into(), "sync".into(), "--adopt".into(), ID.into()],
                        120
                    ),
                    (status_args(), 30)
                ]
            );
        }
    }

    #[tokio::test]
    async fn wrong_account_adopt_failure_cannot_reuse_an_old_synced_receipt() {
        let (run, _) = scripted(vec![
            HarnessOutput {
                success: false,
                stdout: Vec::new(),
            },
            output(true, json!([{"id":ID,"state":"synced"}])),
        ]);
        let error = share_with(ID, run).await.err().unwrap();
        assert!(error.contains("original AMOS account and company"));
    }

    #[tokio::test]
    async fn only_current_status_can_confirm_delivery() {
        let (run, _) = scripted(vec![
            output(true, json!([{"id":ID,"state":"synced"}])),
            output(true, json!([{"id":ID,"state":"pending"}])),
        ]);
        assert_eq!(share_with(ID, run).await.unwrap().state, "pending");
    }

    #[tokio::test]
    async fn offline_delivery_remains_pending_but_an_identity_failure_is_rejected() {
        for (error, expected) in [
            ("Network unavailable: PRIVATE diagnostics", Some("pending")),
            (ACCOUNT_MISMATCH, None),
        ] {
            let rows = json!([{"id":ID,"state":"pending"}]);
            let mut action = output(false, rows.clone());
            let mut value: Value = serde_json::from_slice(&action.stdout).unwrap();
            value["error"] = json!(error);
            action.stdout = serde_json::to_vec(&value).unwrap();
            let (run, _) = scripted(vec![action, output(true, rows)]);
            let result = share_with(ID, run).await;
            match expected {
                Some(state) => assert_eq!(
                    serde_json::to_value(result.unwrap()).unwrap(),
                    json!({"state":state})
                ),
                None => assert_eq!(result.err().unwrap(), ACCOUNT_CHANGED),
            }
        }
    }

    #[tokio::test]
    async fn sharing_reports_ownership_and_delivery_problems_without_private_details() {
        for (state, message) in [
            ("needs_link", "explicitly share"),
            ("other_account", "different AMOS account"),
            ("conflict", "not overwritten"),
            ("rejected", "remains on this computer"),
            ("error", "local delivery state"),
        ] {
            let rows = json!([{"id":ID,"state":state,"detail":"SECRET raw diagnostic"}]);
            let (run, _) = scripted(vec![output(false, rows.clone()), output(false, rows)]);
            let error = share_with(ID, run).await.err().unwrap();
            assert!(error.contains(message), "{error}");
            assert!(!error.contains("SECRET"));
        }
    }

    #[tokio::test]
    async fn changed_private_destination_is_not_silently_accepted() {
        let first = output(true, json!([{"id":ID,"state":"pending"}]));
        let mut second = output(true, json!([{"id":ID,"state":"synced"}]));
        let mut value: Value = serde_json::from_slice(&second.stdout).unwrap();
        value["linked"]["tenant_id"] = json!("different-company");
        second.stdout = serde_json::to_vec(&value).unwrap();
        let (run, _) = scripted(vec![first, second]);
        assert_eq!(share_with(ID, run).await.err().unwrap(), ACCOUNT_CHANGED);
    }

    #[tokio::test]
    async fn invalid_job_identifier_never_invokes_worker() {
        for id in [
            "--connect",
            "../../secret",
            "ABCD1234BEEF",
            "abcd1234beef extra",
        ] {
            let (run, calls) = scripted(vec![]);
            assert!(share_with(id, run).await.is_err());
            assert!(calls.borrow().is_empty());
        }
    }

    #[test]
    fn malformed_or_ambiguous_worker_reports_fail_closed() {
        let examples = [
            json!({"jobs":[]}),
            json!({"linked":true,"jobs":[]}),
            json!({"linked":{"origin":"x","user_id":"","tenant_id":"y"},"jobs":[]}),
            json!({"linked":null}),
            json!({"linked":null,"jobs":[{"id":ID,"state":"success_maybe"}]}),
            json!({"linked":null,"jobs":[{"id":ID,"state":"pending"},{"id":ID,"state":"synced"}]}),
        ];
        for value in examples {
            assert_eq!(
                report(&serde_json::to_vec(&value).unwrap()).err().unwrap(),
                INVALID_STATUS
            );
        }
        assert!(report(b"raw non-JSON output").is_err());
    }

    #[tokio::test]
    async fn missing_requested_job_is_not_a_success() {
        let rows = json!([{"id":"111111111111","state":"synced"}]);
        let (run, _) = scripted(vec![output(true, rows.clone()), output(true, rows)]);
        assert!(
            share_with(ID, run)
                .await
                .err()
                .unwrap()
                .contains("not found")
        );
    }
}
