//! AMOS Desktop: a thin client for the hosted AMOS assistant.
//!
//! Conversations happen on the platform. Coding jobs use the installed local
//! harness through a bounded native bridge. This app signs in,
//! holds one conversation socket, plays voice, shows what the platform sends,
//! and signs approvals with a key that never leaves the machine.

mod auth;
mod coding;
mod coding_review;
mod continuity;
mod conversation;

use serde_json::{Value, json};
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

/// The platform this app talks to. `AMOS_BASE_URL` overrides it for testing.
fn base_url() -> String {
    std::env::var("AMOS_BASE_URL")
        .ok()
        .map(|url| url.trim().trim_end_matches('/').to_string())
        .filter(|url| !url.is_empty())
        .unwrap_or_else(|| "https://app.amoslabs.com".to_string())
}

#[derive(Default)]
struct AppState {
    conversation: Mutex<Option<conversation::Conversation>>,
    microphone_request: std::sync::Mutex<Option<std::time::Instant>>,
}

async fn bearer() -> Result<String, String> {
    auth::access_token(&base_url()).await
}

/// Read a platform reply: JSON on success, the platform's own sentence on error.
async fn reply(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if matches!(status.as_u16(), 401 | 403) {
        let detail = body["error"]
            .as_str()
            .unwrap_or("AMOS could not verify this session.");
        let label = if status.as_u16() == 401 {
            "Sign-in unavailable"
        } else {
            "Membership unavailable"
        };
        return Err(format!("{label} (HTTP {}): {detail}", status.as_u16()));
    }
    if status.is_success() {
        Ok(body)
    } else {
        Err(body["error"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| format!("AMOS answered {}", status.as_u16())))
    }
}

fn unreachable_error(error: reqwest::Error) -> String {
    format!("could not reach AMOS: {error}")
}

#[tauri::command]
fn auth_status() -> Value {
    json!({ "signed_in": auth::load_tokens().is_some(), "base_url": base_url() })
}

#[tauri::command]
async fn sign_in(app: tauri::AppHandle) -> Result<(), String> {
    let opener = app.opener();
    auth::sign_in(&base_url(), |url| {
        opener
            .open_url(url, None::<&str>)
            .map_err(|e| e.to_string())
    })
    .await
    .map(|_| ())
}

#[tauri::command]
async fn sign_out(state: State<'_, AppState>) -> Result<(), String> {
    if let Some(open) = state.conversation.lock().await.take() {
        open.close();
    }
    auth::clear_tokens();
    Ok(())
}

#[tauri::command]
async fn list_companies() -> Result<Value, String> {
    auth::list_tenants(&base_url()).await
}

#[tauri::command]
async fn switch_company(state: State<'_, AppState>, tenant_id: String) -> Result<Value, String> {
    let target = uuid::Uuid::parse_str(tenant_id.trim())
        .map_err(|_| "Invalid company ID".to_string())?;
    if let Some(open) = state.conversation.lock().await.take() {
        open.close();
    }
    auth::switch_tenant(&base_url(), target).await
}

#[tauri::command]
async fn close_conversation(state: State<'_, AppState>, session: String) -> Result<(), String> {
    let mut current = state.conversation.lock().await;
    if current.as_ref().is_some_and(|c| c.session_id == session) {
        if let Some(old) = current.take() {
            old.close();
        }
    }
    Ok(())
}

/// Start a conversation and open its socket. `model` is `included` or
/// `frontier`; `speak` asks the platform to voice replies.
#[tauri::command]
async fn start_conversation(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    model: String,
    speak: bool,
    voice: Option<conversation::Voice>,
    shared: Option<String>,
    clear_after: Option<i64>,
    expected_conversation: Option<String>,
) -> Result<Value, String> {
    let base = base_url();
    let http = reqwest::Client::new();
    let token = bearer().await?;
    let mut current = state.conversation.lock().await;
    if let Some(previous) = current.take() {
        previous.close();
    }
    let mut coding_stream_pending = false;
    let mut fallback_tenant: Option<uuid::Uuid> = None;
    let mut fallback_tenant_name: Option<String> = None;
    let scope = if let Some(kind) = shared.as_deref() {
        match continuity::Scope::resolve_stream(
            &http,
            &base,
            &token,
            kind,
            auth::approval_key()?.id,
        )
        .await?
        {
            continuity::StreamResolution::Scoped(s) => Some(s),
            continuity::StreamResolution::UnscopedCoding {
                tenant,
                tenant_name,
            } => {
                coding_stream_pending = true;
                fallback_tenant = tenant;
                fallback_tenant_name = tenant_name;
                None
            }
        }
    } else {
        None
    };
    if let Some(expected) = expected_conversation
        && !coding_stream_pending
    {
        if !scope
            .as_ref()
            .is_some_and(|s| s.conversation.to_string() == expected)
        {
            return Err("Membership unavailable (conversation changed)".into());
        }
    }
    let tenants_info = auth::list_tenants(&base).await.ok();
    let create = http
        .post(format!("{base}/api/v1/companion/sessions"))
        .bearer_auth(&token);
    let voice = voice.unwrap_or_default();
    let mut body = match &scope {
        Some(s) => s.session_body(&model, clear_after.unwrap_or(0).max(0)),
        None => json!({"mode":"conversation","model":model}),
    };
    body["voice"] = json!(voice);
    let create = match &scope {
        Some(s) => s.pin(create),
        None => create,
    }
    .json(&body);
    let mut created = reply(create.send().await.map_err(unreachable_error)?).await?;
    let session_id = created["session_id"]
        .as_str()
        .ok_or("AMOS did not start a conversation")?
        .to_string();
    let resolved_tid = scope
        .as_ref()
        .map(|s| s.tenant.to_string())
        .or_else(|| fallback_tenant.map(|t| t.to_string()))
        .or_else(|| {
            tenants_info
                .as_ref()
                .and_then(|info| info["current_tenant_id"].as_str().map(str::to_string))
        });
    if let Some(s) = &scope {
        created["continuity_id"] = json!(s.conversation);
    }
    if let Some(tid) = &resolved_tid {
        created["tenant_id"] = json!(tid);
    }
    let resolved_name = scope
        .as_ref()
        .and_then(|s| s.tenant_name.clone())
        .or(fallback_tenant_name)
        .or_else(|| {
            let info = tenants_info.as_ref()?;
            if let Some(tid) = resolved_tid.as_deref()
                && let Some(found) = info["tenants"]
                    .as_array()
                    .and_then(|items| {
                        items
                            .iter()
                            .find(|item| item["tenant_id"].as_str() == Some(tid))
                    })
                    .and_then(|item| item["tenant_name"].as_str())
            {
                return Some(found.to_string());
            }
            info["tenant_name"].as_str().map(str::to_string)
        });
    if let Some(name) = resolved_name {
        created["tenant_name"] = json!(name);
    }
    if let Some(info) = tenants_info
        && info["tenants"].is_array()
    {
        created["tenants"] = info["tenants"].clone();
    }
    if coding_stream_pending {
        created["coding_stream_pending"] = json!(true);
    }
    *current = Some(conversation::open(
        app, base, session_id, speak, voice, scope,
    ));
    Ok(created)
}

#[tauri::command]
async fn send_event(
    state: State<'_, AppState>,
    kind: String,
    payload: Value,
    expected_session: Option<String>,
) -> Result<(), String> {
    let current = state.conversation.lock().await;
    let session = current.as_ref().ok_or("no conversation is open")?;
    if expected_session.is_some_and(|id| id != session.session_id) {
        return Err("The conversation changed".into());
    }
    session.send(&kind, payload)
}

async fn session_request(
    state: &State<'_, AppState>,
) -> Result<(String, Option<continuity::Scope>), String> {
    state
        .conversation
        .lock()
        .await
        .as_ref()
        .map(|c| (c.session_id.clone(), c.scope.clone()))
        .ok_or_else(|| "no conversation is open".into())
}

#[tauri::command]
async fn shared_history(
    state: State<'_, AppState>,
    session: String,
    after: i64,
) -> Result<Value, String> {
    let (current, scope) = session_request(&state).await?;
    if session != current {
        return Err("The conversation changed".into());
    }
    let s = scope.ok_or("Choose a shared conversation")?;
    s.read(
        &reqwest::Client::new(),
        &base_url(),
        &bearer().await?,
        &format!(
            "continuity/events?conversation_id={}&after={}",
            s.conversation,
            after.max(0)
        ),
    )
    .await
}

#[tauri::command]
async fn forget_shared_message(
    state: State<'_, AppState>,
    session: String,
    target: String,
) -> Result<(), String> {
    let (current, scope) = session_request(&state).await?;
    if session != current {
        return Err("The conversation changed".into());
    }
    let scope = scope.ok_or("Choose a shared conversation")?;
    let target = uuid::Uuid::parse_str(&target).map_err(|_| "Invalid message ID")?;
    let req = reqwest::Client::new()
        .post(format!("{}/api/v1/continuity/events", base_url()))
        .bearer_auth(bearer().await?);
    reply(
        scope
            .pin(req)
            .json(&scope.forget(target))
            .send()
            .await
            .map_err(unreachable_error)?,
    )
    .await?;
    Ok(())
}

#[tauri::command]
async fn shared_jobs(state: State<'_, AppState>, session: String) -> Result<Value, String> {
    let (current, scope) = session_request(&state).await?;
    if session != current {
        return Err("The conversation changed".into());
    }
    let s = scope.ok_or("Choose a shared conversation")?;
    s.read(
        &reqwest::Client::new(),
        &base_url(),
        &bearer().await?,
        &format!("continuity/jobs?conversation_id={}", s.conversation),
    )
    .await
}

async fn scoped_bearer(
    request: reqwest::RequestBuilder,
    scope: Option<continuity::Scope>,
) -> Result<reqwest::RequestBuilder, String> {
    let authorized = request.bearer_auth(bearer().await?);
    Ok(match scope {
        Some(s) => s.pin(authorized),
        None => authorized,
    })
}

/// Attach a file from disk to the open conversation.
#[tauri::command]
async fn attach_file(state: State<'_, AppState>, path: String) -> Result<Value, String> {
    let (session, scope) = session_request(&state).await?;
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|e| format!("could not read the file: {e}"))?;
    let name = std::path::Path::new(&path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(bytes).file_name(name),
    );
    reply(
        scoped_bearer(
            reqwest::Client::new().post(format!(
                "{}/api/v1/companion/sessions/{session}/files",
                base_url()
            )),
            scope,
        )
        .await?
        .multipart(form)
        .send()
        .await
        .map_err(unreachable_error)?,
    )
    .await
}

/// The person spoke: send one clip (24 kHz mono signed-16 PCM, as the raw
/// invoke body) for transcription. Desktop decides whether to submit the words.
#[tauri::command]
async fn transcribe_clip(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<Value, String> {
    let tauri::ipc::InvokeBody::Raw(pcm) = request.body() else {
        return Err("the clip must be sent as raw bytes".into());
    };
    let pcm = pcm.clone();
    let (session, scope) = {
        let current = state.conversation.lock().await;
        let c = current.as_ref().ok_or("no conversation is open")?;
        if request
            .headers()
            .get("x-amos-session")
            .and_then(|id| id.to_str().ok())
            != Some(c.session_id.as_str())
        {
            return Err("The conversation changed".into());
        }
        (c.session_id.clone(), c.scope.clone())
    };
    reply(
        scoped_bearer(
            reqwest::Client::new().post(format!(
                "{}/api/v1/companion/sessions/{session}/dictation",
                base_url()
            )),
            scope,
        )
        .await?
        .header("x-sample-rate", "24000")
        .header("x-channels", "1")
        .header("x-encoding", "pcm_s16le")
        .body(pcm)
        .send()
        .await
        .map_err(unreachable_error)?,
    )
    .await
}

/// Append one diagnostic line to the app log (`~/Library/Logs/com.amoslabs.desktop/amos.log`
/// on a Mac). Nothing said or heard is written here, only what the app did.
#[tauri::command]
fn log_line(app: tauri::AppHandle, line: String) {
    use std::io::Write;
    let Ok(dir) = app.path().app_log_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("amos.log"))
    {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let line: String = line.chars().take(500).collect();
        let _ = writeln!(file, "{now} {line}");
    }
}

/// Save a file the assistant made to `path`.
#[tauri::command]
async fn download_file(
    state: State<'_, AppState>,
    file_id: String,
    path: String,
) -> Result<(), String> {
    let (session, scope) = session_request(&state).await?;
    let response = scoped_bearer(
        reqwest::Client::new().get(format!(
            "{}/api/v1/companion/sessions/{session}/files/{file_id}",
            base_url()
        )),
        scope,
    )
    .await?
    .send()
    .await
    .map_err(unreachable_error)?;
    if !response.status().is_success() {
        return Err(reply(response).await.err().unwrap_or_default());
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    tokio::fs::write(&path, &bytes)
        .await
        .map_err(|e| format!("could not save: {e}"))
}

/// Approve or decline a step, signed with this machine's approval key, then
/// tell the conversation to pick up the outcome.
#[tauri::command]
async fn decide_approval(
    state: State<'_, AppState>,
    approval_id: String,
    approve: bool,
) -> Result<Value, String> {
    let http = reqwest::Client::new();
    let token = bearer().await?;
    let decision = if approve { "approve" } else { "deny" };
    let challenge = reply(
        http.post(format!(
            "{}/api/v1/approvals/{approval_id}/challenge",
            base_url()
        ))
        .bearer_auth(&token)
        .json(&json!({ "decision": decision }))
        .send()
        .await
        .map_err(unreachable_error)?,
    )
    .await?;
    let message = challenge["message"]
        .as_str()
        .ok_or("AMOS sent no challenge")?;
    let expected_scope = state
        .conversation
        .lock()
        .await
        .as_ref()
        .and_then(|c| c.scope.as_ref().map(|s| (s.tenant, s.user)));
    auth::validate_approval_challenge(
        message,
        challenge["challenge_id"].as_str(),
        &approval_id,
        decision,
        expected_scope,
        auth::current_unix_time(),
    )?;
    let signature = auth::approval_key()?.sign(message);
    let result = reply(
        http.post(format!(
            "{}/api/v1/approvals/{approval_id}/{decision}",
            base_url()
        ))
        .bearer_auth(&token)
        .json(&json!({ "challenge_id": challenge["challenge_id"], "signature": signature }))
        .send()
        .await
        .map_err(unreachable_error)?,
    )
    .await?;
    if let Some(open) = state.conversation.lock().await.as_ref() {
        let _ = open.send("approval.settled", json!({ "approval_id": approval_id }));
    }
    Ok(result)
}

/// WebKitGTK otherwise denies getUserMedia by default. Arm a single audio
/// permission request when the user starts listening in the main window.
#[tauri::command]
fn request_microphone(state: State<'_, AppState>) {
    *state.microphone_request.lock().unwrap() = Some(std::time::Instant::now());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "linux")]
    let builder = builder.on_permission_request(|webview, kind| {
        use tauri::webview::{PermissionKind, PermissionResponse};
        if webview.label() == "main" && matches!(kind, PermissionKind::Microphone) {
            let state = webview.state::<AppState>();
            let armed = state.microphone_request.lock().unwrap().take();
            if armed.is_some_and(|time| time.elapsed().as_secs() < 20) {
                return PermissionResponse::Allow;
            }
            return PermissionResponse::Deny;
        }
        PermissionResponse::Default
    });
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            auth::configure_service(&app.config().identifier, &base_url())
                .map_err(std::io::Error::other)?;
            app.manage(AppState::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            auth_status,
            sign_in,
            sign_out,
            list_companies,
            switch_company,
            start_conversation,
            close_conversation,
            shared_history,
            shared_jobs,
            forget_shared_message,
            send_event,
            attach_file,
            transcribe_clip,
            request_microphone,
            log_line,
            download_file,
            decide_approval,
            coding::coding_start,
            coding::coding_show,
            coding::coding_inbox,
            coding::coding_answer,
            coding::coding_decide,
            coding::coding_open_decision,
            coding_review::coding_review_connection,
            coding_review::coding_review_connect,
            coding_review::coding_review_share
        ])
        .run(tauri::generate_context!())
        .expect("error while running AMOS Desktop");
}
