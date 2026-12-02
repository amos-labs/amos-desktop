//! The coding bridge only invokes the locally installed AMOS harness. It never
//! interprets a command from the webview or searches PATH for an executable.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const OUTPUT_LIMIT: u64 = 8 * 1024 * 1024;

#[derive(Deserialize)]
pub struct StartRequest {
    repo: String,
    provider: String,
    task: String,
    share_patch: bool,
    check: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct StartedJob {
    id: String,
    status: String,
}

#[derive(Serialize, Deserialize)]
pub struct JobCheck {
    command: String,
    status: String,
}

#[derive(Serialize, Deserialize)]
pub struct JobReview {
    id: String,
    title: String,
    provider: String,
    status: String,
    summary: String,
    checks: Vec<JobCheck>,
    patch: Option<String>,
    review_state: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct WorkerQuestion {
    owner: String,
    job: String,
    question: String,
    text: String,
    task: String,
    agent: String,
    assignment: Option<String>,
    #[serde(default)]
    shared: bool,
}

#[derive(Serialize, Deserialize)]
pub struct WorkerAnswer {
    #[serde(flatten)]
    question: WorkerQuestion,
    answer: String,
}

#[derive(Serialize, Deserialize)]
pub struct WorkerDecision {
    action: String,
    job: String,
    owner: String,
    company: Option<String>,
    status: String,
    summary: String,
    shared: bool,
}

#[derive(Serialize, Deserialize)]
pub struct WorkerInbox {
    #[serde(default)]
    decisions: Vec<WorkerDecision>,
    questions: Vec<WorkerQuestion>,
    #[serde(default)]
    answers: Vec<WorkerAnswer>,
}

fn harness_path() -> Result<PathBuf, String> {
    // This path is the installer's supported launcher. Do not accept executable
    // paths, shell fragments, or environment overrides through the webview.
    let home = std::env::var_os("HOME").ok_or("Could not find your home folder")?;
    let executable = PathBuf::from(home).join(".local/bin/amos-coding-agent");
    if !executable.is_file() {
        return Err(
            "Install the AMOS coding harness at ~/.local/bin/amos-coding-agent, then try again."
                .into(),
        );
    }
    Ok(executable)
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 12
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn start_args(request: StartRequest) -> Result<Vec<String>, String> {
    if !matches!(request.provider.as_str(), "amos-local" | "amos-qwen") {
        return Err("Choose Home Qwen or AMOS Intelligence".into());
    }
    let task = request.task.trim();
    if task.is_empty() || task.chars().count() > 4_000 || task.contains('\0') {
        return Err("Enter a task of at most 4,000 characters".into());
    }
    let path = Path::new(&request.repo);
    if !path.is_absolute() {
        return Err("Choose an absolute repository folder".into());
    }
    let repo = path
        .canonicalize()
        .map_err(|_| "The selected folder is no longer available")?;
    if !repo.is_dir() || !repo.join(".git").exists() {
        return Err("Choose the root folder of a Git repository".into());
    }
    let mut args = vec![
        "coding".into(),
        "start".into(),
        "--repo".into(),
        repo.to_str()
            .ok_or("The folder name is not supported")?
            .into(),
        "--provider".into(),
        request.provider,
        "--task".into(),
        task.into(),
    ];
    if request.share_patch {
        args.push("--share-patch".into());
    }
    if let Some(check) = request.check {
        let check = check.trim();
        if check.is_empty() || check.len() > 1_024 || check.contains('\0') {
            return Err("Enter an approved check of at most 1,024 bytes".into());
        }
        args.extend(["--check".into(), check.into()]);
    }
    Ok(args)
}

async fn bounded_output(reader: impl AsyncRead + Unpin, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| "Could not read the coding harness response")?;
    if bytes.len() as u64 > limit {
        return Err("The coding harness response was too large".into());
    }
    Ok(bytes)
}

pub(crate) struct HarnessOutput {
    pub(crate) success: bool,
    pub(crate) stdout: Vec<u8>,
}

/// Capture a bounded result without exposing raw output to the webview. Some
/// sync commands finish their local action before an unrelated upload fails.
pub(crate) async fn run_captured(args: Vec<String>, seconds: u64) -> Result<HarnessOutput, String> {
    capture_at(&harness_path()?, args, None, seconds).await
}

async fn capture_at(
    executable: &Path,
    args: Vec<String>,
    input: Option<String>,
    seconds: u64,
) -> Result<HarnessOutput, String> {
    let mut child = Command::new(executable)
        .args(args)
        .current_dir(std::env::temp_dir())
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(
            |_| "Could not start the installed AMOS coding harness. Check its installation.",
        )?;
    let stdout = child
        .stdout
        .take()
        .ok_or("The coding harness did not open its response stream")?;
    let stderr = child
        .stderr
        .take()
        .ok_or("The coding harness did not open its error stream")?;
    let stdin = child.stdin.take();
    let result = tokio::time::timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(
            async {
                child
                    .wait()
                    .await
                    .map_err(|_| "Could not wait for the coding harness".to_string())
            },
            bounded_output(stdout, OUTPUT_LIMIT),
            bounded_output(stderr, 64 * 1024),
            async move {
                if let (Some(mut pipe), Some(answer)) = (stdin, input) {
                    pipe.write_all(answer.as_bytes()).await.map_err(|_| {
                        "Could not send the answer to the coding harness".to_string()
                    })?;
                }
                Ok(())
            },
        )
    })
    .await
    .map_err(
        |_| "The coding harness took too long to respond. Check local jobs before starting again.",
    )??;
    Ok(HarnessOutput {
        success: result.0.success(),
        stdout: result.1,
    })
}

async fn run_at(
    executable: &Path,
    args: Vec<String>,
    input: Option<String>,
    seconds: u64,
) -> Result<Vec<u8>, String> {
    let result = capture_at(executable, args, input, seconds).await?;
    if !result.success {
        // Raw subprocess errors can contain provider secrets or source text.
        return Err("The coding harness could not complete this request. Check its local setup and repository status.".into());
    }
    Ok(result.stdout)
}

async fn run(args: Vec<String>, input: Option<String>, seconds: u64) -> Result<Vec<u8>, String> {
    run_at(&harness_path()?, args, input, seconds).await
}

fn answer_args(
    owner: &str,
    job: &str,
    question: &str,
    answer: &str,
) -> Result<Vec<String>, String> {
    if owner.is_empty()
        || owner.len() > 64
        || !owner.as_bytes()[0].is_ascii_alphanumeric()
        || !owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        || !valid_id(job)
        || !question.strip_prefix('q').is_some_and(|n| {
            !n.is_empty()
                && n.len() <= 12
                && !n.starts_with('0')
                && n.bytes().all(|b| b.is_ascii_digit())
        })
    {
        return Err("Refresh the worker inbox and choose a current question.".into());
    }
    if answer.trim().is_empty() || answer.chars().count() > 4_000 || answer.contains('\0') {
        return Err("Enter an answer of 1–4,000 characters.".into());
    }
    Ok(vec![
        "coding".into(),
        "answer".into(),
        "--owner".into(),
        owner.into(),
        "--job".into(),
        job.into(),
        "--question".into(),
        question.into(),
    ])
}

#[tauri::command]
pub async fn coding_inbox() -> Result<WorkerInbox, String> {
    let bytes = run(vec!["coding".into(), "inbox".into()], None, 30).await?;
    serde_json::from_slice(&bytes)
        .map_err(|_| "Update the installed harness to load worker questions.".into())
}

#[tauri::command]
pub async fn coding_answer(
    owner: String,
    job: String,
    question: String,
    answer: String,
) -> Result<StartedJob, String> {
    let args = answer_args(&owner, &job, &question, &answer)?;
    let bytes = run(args, Some(answer), 30).await?;
    let receipt: StartedJob = serde_json::from_slice(&bytes).map_err(|_| {
        "The harness returned an invalid answer receipt. Refresh the inbox.".to_string()
    })?;
    if receipt.id != job {
        return Err("The answer receipt belongs to a different job. Refresh the inbox.".into());
    }
    Ok(receipt)
}

#[tauri::command]
pub async fn coding_start(request: StartRequest) -> Result<StartedJob, String> {
    let bytes = run(start_args(request)?, None, 60).await?;
    let job: StartedJob = serde_json::from_slice(&bytes)
        .map_err(|_| "The installed harness does not support the coding job protocol")?;
    if !valid_id(&job.id) {
        return Err("The coding harness returned an invalid job identifier".into());
    }
    Ok(job)
}

#[tauri::command]
pub async fn coding_show(id: String) -> Result<JobReview, String> {
    if !valid_id(&id) {
        return Err("Enter a valid coding job identifier".into());
    }
    let bytes = run(vec!["coding".into(), "show".into(), id.clone()], None, 30).await?;
    let job: JobReview = serde_json::from_slice(&bytes)
        .map_err(|_| "The coding harness returned an invalid review")?;
    if job.id != id {
        return Err("The coding harness returned a different job".into());
    }
    Ok(job)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_argument_shaped_or_path_identifiers() {
        for id in [
            "",
            "--help",
            "../../job",
            "job/name",
            "job\nother",
            "$(touch x)",
        ] {
            assert!(!valid_id(id), "accepted {id:?}");
        }
        assert!(!valid_id("012345ABCDEF"));
        assert!(valid_id("012345abcdef"));
    }

    #[test]
    fn arguments_keep_task_text_as_one_literal_argument() {
        let dir = std::env::temp_dir().join(format!("amos-coding-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        let task = "Fix the issue; $(touch /tmp/not-a-command)\n--provider other";
        let args = start_args(StartRequest {
            repo: dir.to_string_lossy().into(),
            provider: "amos-local".into(),
            task: task.into(),
            share_patch: false,
            check: None,
        })
        .unwrap();
        assert_eq!(&args[args.len() - 2..], &["--task", task]);
        assert!(!args.iter().any(|a| a == "--share-patch"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_unknown_provider_and_relative_repository() {
        for (provider, repo) in [("other", "/tmp"), ("amos-local", "repo")] {
            assert!(
                start_args(StartRequest {
                    repo: repo.into(),
                    provider: provider.into(),
                    task: "Fix it".into(),
                    share_patch: true,
                    check: None
                })
                .is_err()
            );
        }
    }

    #[test]
    fn optional_approved_check_is_one_argument_and_patch_is_opt_in() {
        let dir = std::env::temp_dir().join(format!("amos-coding-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        let check = "python -m unittest test_example; printf 'done'";
        let args = start_args(StartRequest {
            repo: dir.to_string_lossy().into(),
            provider: "amos-qwen".into(),
            task: "Fix it".into(),
            share_patch: true,
            check: Some(check.into()),
        })
        .unwrap();
        assert_eq!(&args[args.len() - 2..], &["--check", check]);
        assert!(args.iter().any(|a| a == "--share-patch"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn answers_only_address_an_existing_question_shape() {
        for (owner, job, question, answer) in [
            ("--other", "012345abcdef", "q1", "rows"),
            ("team", "012345abcdeg", "q1", "rows"),
            ("team", "012345abcdef", "2", "rows"),
            ("team", "012345abcdef", "q0", "rows"),
            ("team", "012345abcdef", "q1", "   "),
        ] {
            assert!(answer_args(owner, job, question, answer).is_err());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sends_answer_through_stdin_with_only_the_address_in_argv() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("amos-inbox-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let mock = dir.join("launcher");
        std::fs::write(&mock, "#!/bin/sh\nprintf '%s\\n' \"$@\"\ncat\n").unwrap();
        std::fs::set_permissions(&mock, std::fs::Permissions::from_mode(0o700)).unwrap();
        let answer = "use rows\nkeep \"--owner\" literally";
        let args = answer_args("team.alpha", "012345abcdef", "q12", answer).unwrap();
        let output = run_at(&mock, args, Some(answer.into()), 5).await.unwrap();
        assert_eq!(
            String::from_utf8(output).unwrap(),
            format!(
                "coding\nanswer\n--owner\nteam.alpha\n--job\n012345abcdef\n--question\nq12\n{answer}"
            )
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn review_opens_the_linked_staging_decision_only() {
        let id = uuid::Uuid::new_v4();
        let parse = |url: String| {
            review_destination(
                &serde_json::to_vec(&serde_json::json!({"url":url})).unwrap(),
                &id.simple().to_string(),
            )
        };
        let url = format!("https://staging.example/worker-decisions/{id}");
        assert_eq!(parse(url.clone()).unwrap().as_str(), url);
        assert!(parse(format!("http://127.0.0.1:8080/worker-decisions/{id}")).is_ok());
        assert!(parse(format!("http://staging.example/worker-decisions/{id}")).is_err());
        assert!(parse(format!("{url}?token=x")).is_err());
        assert!(
            parse(format!(
                "https://staging.example/worker-decisions/{}",
                uuid::Uuid::new_v4()
            ))
            .is_err()
        );
    }

    #[tokio::test]
    async fn rejects_excess_output_without_reading_it_all() {
        assert!(bounded_output(&b"too much"[..], 3).await.is_err());
        assert_eq!(bounded_output(&b"ok"[..], 3).await.unwrap(), b"ok");
    }
}

fn valid_decision(owner: &str, job: &str, action: &str) -> bool {
    valid_id(job)
        && action.len() == 32
        && action.bytes().all(|c| c.is_ascii_hexdigit())
        && !owner.is_empty()
        && owner.len() <= 64
        && owner
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
}

fn review_destination(raw: &[u8], action: &str) -> Result<reqwest::Url, String> {
    #[derive(Deserialize)]
    struct Review {
        url: String,
    }
    let message = "The harness returned an invalid decision review destination.";
    let review: Review = serde_json::from_slice(raw).map_err(|_| message)?;
    let url = reqwest::Url::parse(&review.url).map_err(|_| message)?;
    let id = uuid::Uuid::parse_str(action).map_err(|_| message)?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback && url.port().is_some()))
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != format!("/worker-decisions/{id}")
    {
        return Err(message.into());
    }
    Ok(url)
}

#[tauri::command]
pub async fn coding_open_decision(
    app: tauri::AppHandle,
    owner: String,
    job: String,
    action: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !valid_decision(&owner, &job, &action) {
        return Err("Select a current worker decision.".into());
    }
    let raw = run(
        vec![
            "coding".into(),
            "review-decision".into(),
            "--owner".into(),
            owner,
            "--job".into(),
            job,
            "--action".into(),
            action.clone(),
        ],
        None,
        15,
    )
    .await?;
    let url = review_destination(&raw, &action)?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn coding_decide(
    owner: String,
    job: String,
    action: String,
    choice: String,
) -> Result<(), String> {
    if !valid_decision(&owner, &job, &action) || !matches!(choice.as_str(), "approve" | "decline") {
        return Err("Select a current worker decision.".into());
    }
    run(
        vec![
            "coding".into(),
            "decide".into(),
            "--owner".into(),
            owner,
            "--job".into(),
            job,
            "--action".into(),
            action,
            "--choice".into(),
            choice,
        ],
        None,
        15,
    )
    .await?;
    Ok(())
}
