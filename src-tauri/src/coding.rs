//! The coding bridge only invokes the locally installed AMOS harness. It never
//! interprets a command from the webview or searches PATH for an executable.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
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
    let executable = harness_path()?;
    let mut child = Command::new(executable)
        .args(args)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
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

async fn run(args: Vec<String>, seconds: u64) -> Result<Vec<u8>, String> {
    let result = run_captured(args, seconds).await?;
    if !result.success {
        // Raw subprocess errors can contain provider secrets or source text.
        return Err("The coding harness could not complete this request. Check its local setup and repository status.".into());
    }
    Ok(result.stdout)
}

#[tauri::command]
pub async fn coding_start(request: StartRequest) -> Result<StartedJob, String> {
    let bytes = run(start_args(request)?, 60).await?;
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
    let bytes = run(vec!["coding".into(), "show".into(), id.clone()], 30).await?;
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

    #[tokio::test]
    async fn rejects_excess_output_without_reading_it_all() {
        assert!(bounded_output(&b"too much"[..], 3).await.is_err());
        assert_eq!(bounded_output(&b"ok"[..], 3).await.unwrap(), b"ok");
    }
}
