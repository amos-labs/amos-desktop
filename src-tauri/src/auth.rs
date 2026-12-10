//! Signing in to AMOS, and the approval key.
//!
//! The app signs in the way the platform's OAuth expects of a desktop app:
//! it registers itself as a public client with a one-time loopback callback,
//! opens the browser to the consent screen with PKCE, and sends the public
//! half of an Ed25519 approval key, which the person binds to themselves on
//! that screen. The private half never leaves this machine; it signs approval
//! challenges. Tokens and the key live in the OS keychain.

use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signer, SigningKey};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

static SERVICE: OnceLock<String> = OnceLock::new();
const CALLBACK_PATH: &str = "/oauth/callback";
const SIGN_IN_WAIT: Duration = Duration::from_secs(600);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// Unix seconds.
    pub expires_at: i64,
    pub client_id: String,
}

impl Tokens {
    pub fn fresh(&self) -> bool {
        self.expires_at - 60 > now()
    }
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn current_unix_time() -> i64 {
    now()
}

/// Validate a structured `AMOS-DESKTOP-APPROVAL-V1` challenge before signing with Ed25519.
pub fn validate_approval_challenge(
    message: &str,
    expected_challenge_id: Option<&str>,
    expected_approval_id: &str,
    expected_decision: &str,
    expected_scope: Option<(Uuid, Uuid)>,
    now_unix: i64,
) -> Result<(), String> {
    if !matches!(expected_decision, "approve" | "deny") {
        return Err("invalid approval decision".into());
    }
    let mut lines = message.split('\n');
    if lines.next() != Some("AMOS-DESKTOP-APPROVAL-V1") {
        return Err("invalid approval challenge header".into());
    }
    let mut fields = std::collections::HashMap::<&str, &str>::new();
    for line in lines {
        let Some((key, value)) = line.split_once('=') else {
            return Err("malformed approval challenge line".into());
        };
        if key.is_empty() || value.is_empty() {
            return Err("empty approval challenge field".into());
        }
        if fields.insert(key, value).is_some() {
            return Err(format!("duplicate approval challenge field: {key}"));
        }
    }
    let challenge_id = fields
        .get("challenge_id")
        .copied()
        .ok_or("approval challenge missing challenge_id")?;
    if let Some(expected_cid) = expected_challenge_id
        && challenge_id != expected_cid
    {
        return Err("approval challenge_id mismatch".into());
    }
    if fields
        .get("nonce")
        .is_none_or(|nonce| nonce.trim().is_empty())
    {
        return Err("approval challenge missing nonce".into());
    }
    let pending_id = fields
        .get("pending_id")
        .copied()
        .ok_or("approval challenge missing pending_id")?;
    if pending_id != expected_approval_id {
        return Err("approval challenge pending_id mismatch".into());
    }
    let decision = fields
        .get("decision")
        .copied()
        .ok_or("approval challenge missing decision")?;
    if !matches!(decision, "approve" | "deny") || decision != expected_decision {
        return Err("approval challenge decision mismatch".into());
    }
    let tenant_raw = fields
        .get("tenant_id")
        .copied()
        .ok_or("approval challenge missing tenant_id")?;
    let tenant_id = Uuid::parse_str(tenant_raw)
        .map_err(|_| "approval challenge has invalid tenant_id".to_string())?;
    let user_raw = fields
        .get("user_id")
        .copied()
        .ok_or("approval challenge missing user_id")?;
    let user_id = Uuid::parse_str(user_raw)
        .map_err(|_| "approval challenge has invalid user_id".to_string())?;
    if let Some((expected_tenant, expected_user)) = expected_scope
        && (tenant_id != expected_tenant || user_id != expected_user)
    {
        return Err("approval challenge tenant or user does not match active company".into());
    }
    let expires_raw = fields
        .get("expires_at")
        .copied()
        .ok_or("approval challenge missing expires_at")?;
    let expires_at: i64 = expires_raw
        .parse()
        .map_err(|_| "approval challenge has invalid expires_at".to_string())?;
    if expires_at <= now_unix {
        return Err("approval challenge has expired".into());
    }
    Ok(())
}

fn entry(account: &str) -> Result<keyring::Entry, String> {
    let service = SERVICE
        .get()
        .ok_or("credential namespace is not configured")?;
    keyring::Entry::new(service, account).map_err(|e| format!("keychain: {e}"))
}

/// Select the compiled app's namespace without reading or changing any credential.
/// Production retains com.amoslabs.desktop; separately identified previews do not
/// access that app's tokens or approval key.
pub fn configure_service(identifier: &str, origin: &str) -> Result<(), &'static str> {
    if origin == "https://app.amoslabs.com" {
        return configure_namespace(&SERVICE, identifier);
    }
    use sha2::Digest;
    let digest = sha2::Sha256::digest(origin.as_bytes());
    configure_namespace(&SERVICE, &format!("{identifier}.{digest:x}"))
}

fn configure_namespace(service: &OnceLock<String>, identifier: &str) -> Result<(), &'static str> {
    if identifier.is_empty() {
        return Err("credential namespace must not be empty");
    }
    service
        .set(identifier.to_string())
        .map_err(|_| "credential namespace is already configured")
}

pub fn load_tokens() -> Option<Tokens> {
    let raw = entry("tokens").ok()?.get_password().ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_tokens(tokens: &Tokens) -> Result<(), String> {
    let raw = serde_json::to_string(tokens).map_err(|e| e.to_string())?;
    entry("tokens")?
        .set_password(&raw)
        .map_err(|e| format!("keychain: {e}"))
}

pub fn clear_tokens() {
    if let Ok(entry) = entry("tokens") {
        let _ = entry.delete_credential();
    }
}

/// The approval key: an id and an Ed25519 signing key, made once per machine.
pub struct ApprovalKey {
    pub id: Uuid,
    key: SigningKey,
}

impl ApprovalKey {
    pub fn public_b64(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.key.verifying_key().to_bytes())
    }

    /// Sign an approval challenge's exact text.
    pub fn sign(&self, message: &str) -> String {
        URL_SAFE_NO_PAD.encode(self.key.sign(message.as_bytes()).to_bytes())
    }
}

#[derive(Serialize, Deserialize)]
struct StoredKey {
    id: Uuid,
    secret: String,
}

pub fn approval_key() -> Result<ApprovalKey, String> {
    let stored = entry("approval-key")?;
    if let Ok(raw) = stored.get_password()
        && let Ok(saved) = serde_json::from_str::<StoredKey>(&raw)
        && let Ok(bytes) = URL_SAFE_NO_PAD.decode(&saved.secret)
        && let Ok(secret) = <[u8; 32]>::try_from(bytes.as_slice())
    {
        return Ok(ApprovalKey {
            id: saved.id,
            key: SigningKey::from_bytes(&secret),
        });
    }
    let mut secret = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut secret);
    let key = ApprovalKey {
        id: Uuid::new_v4(),
        key: SigningKey::from_bytes(&secret),
    };
    let raw = serde_json::to_string(&StoredKey {
        id: key.id,
        secret: URL_SAFE_NO_PAD.encode(secret),
    })
    .map_err(|e| e.to_string())?;
    stored
        .set_password(&raw)
        .map_err(|e| format!("keychain: {e}"))?;
    Ok(key)
}

fn random_b64(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buffer);
    URL_SAFE_NO_PAD.encode(buffer)
}

/// Sign in through the browser. `open` opens a URL in the person's browser.
pub async fn sign_in(
    base: &str,
    open: impl Fn(&str) -> Result<(), String>,
) -> Result<Tokens, String> {
    let http = reqwest::Client::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("could not listen for the sign-in callback: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");

    let registration: Value = http
        .post(format!("{base}/oauth/register"))
        .json(&json!({
            "client_name": "AMOS Desktop",
            "redirect_uris": [redirect_uri],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
        }))
        .send()
        .await
        .map_err(|e| format!("could not reach AMOS: {e}"))?
        .json()
        .await
        .map_err(|e| format!("unexpected registration reply: {e}"))?;
    let client_id = registration["client_id"]
        .as_str()
        .ok_or("AMOS did not register this app")?
        .to_string();

    let verifier = random_b64(32);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = random_b64(16);
    let key = approval_key()?;
    let mut url = url::Url::parse(&format!("{base}/oauth/authorize")).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &state)
        .append_pair("desktop_approval_key_id", &key.id.to_string())
        .append_pair("desktop_approval_public_key", &key.public_b64());
    open(url.as_str())?;

    let code = tokio::time::timeout(SIGN_IN_WAIT, wait_for_code(&listener, &state))
        .await
        .map_err(|_| "sign-in timed out".to_string())??;

    let reply: Value = http
        .post(format!("{base}/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", verifier.as_str()),
            ("client_id", client_id.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("could not reach AMOS: {e}"))?
        .json()
        .await
        .map_err(|e| format!("unexpected token reply: {e}"))?;
    let tokens = tokens_from(&reply, &client_id, None)?;
    save_tokens(&tokens)?;
    Ok(tokens)
}

fn tokens_from(
    reply: &Value,
    client_id: &str,
    old_refresh: Option<String>,
) -> Result<Tokens, String> {
    let access_token = reply["access_token"].as_str().ok_or_else(|| {
        reply["error_description"]
            .as_str()
            .or(reply["error"].as_str())
            .unwrap_or("AMOS refused the sign-in")
            .to_string()
    })?;
    Ok(Tokens {
        access_token: access_token.to_string(),
        refresh_token: reply["refresh_token"]
            .as_str()
            .map(str::to_string)
            .or(old_refresh),
        expires_at: now() + reply["expires_in"].as_i64().unwrap_or(3600),
        client_id: client_id.to_string(),
    })
}

async fn wait_for_code(
    listener: &tokio::net::TcpListener,
    expected_state: &str,
) -> Result<String, String> {
    loop {
        let (mut stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
        let mut buffer = vec![0u8; 8192];
        let read = stream.read(&mut buffer).await.unwrap_or(0);
        let request = String::from_utf8_lossy(&buffer[..read]).to_string();
        let target = request
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .unwrap_or("/");
        let url =
            url::Url::parse(&format!("http://127.0.0.1{target}")).map_err(|e| e.to_string())?;
        if url.path() != CALLBACK_PATH {
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                .await;
            continue;
        }
        let param = |name: &str| {
            url.query_pairs()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.to_string())
        };
        let (ok, body) = match (param("state"), param("code"), param("error")) {
            (Some(state), Some(code), _) if state == expected_state => (
                Ok(code),
                "Return to AMOS Desktop to finish signing in. You can close this window.",
            ),
            (_, _, Some(error)) => (
                Err(format!("sign-in was not completed ({error})")),
                "Sign-in was not completed. You can close this window.",
            ),
            _ => (
                Err("the sign-in reply did not match".to_string()),
                "That sign-in did not match. Please try again from the app.",
            ),
        };
        let page = format!(
            "<!doctype html><meta charset=utf-8><title>AMOS</title><body style=\"font:16px system-ui;margin:48px\">{body}</body>"
        );
        let _ = stream
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
                    page.len()
                )
                .as_bytes(),
            )
            .await;
        return ok;
    }
}

/// Get a fresh access token, refreshing when it is about to expire.
pub async fn access_token(base: &str) -> Result<String, String> {
    let tokens = load_tokens().ok_or("not signed in")?;
    if tokens.fresh() {
        return Ok(tokens.access_token);
    }
    let refresh = tokens.refresh_token.clone().ok_or("sign in again")?;
    let reply: Value = reqwest::Client::new()
        .post(format!("{base}/oauth/token"))
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.as_str()),
            ("client_id", tokens.client_id.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("could not reach AMOS: {e}"))?
        .json()
        .await
        .map_err(|e| format!("unexpected token reply: {e}"))?;
    match tokens_from(&reply, &tokens.client_id, Some(refresh)) {
        Ok(fresh) => {
            save_tokens(&fresh)?;
            Ok(fresh.access_token)
        }
        Err(_) => {
            clear_tokens();
            Err("sign in again".into())
        }
    }
}

pub fn normalize_tenants_payload(payload: &Value, userinfo: Option<&Value>) -> Value {
    let mut current_tenant_id = payload["current_tenant_id"]
        .as_str()
        .or_else(|| userinfo.and_then(|u| u["tenant_id"].as_str()))
        .unwrap_or("")
        .to_string();
    let mut active_tenants: Vec<Value> = payload["tenants"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|item| item["is_active"].as_bool() != Some(false))
                .filter_map(|item| {
                    let tid = item["tenant_id"].as_str()?.trim();
                    if tid.is_empty() {
                        return None;
                    }
                    let name = item["tenant_name"]
                        .as_str()
                        .or_else(|| item["company"].as_str())
                        .or_else(|| item["name"].as_str())
                        .or_else(|| item["tenant_slug"].as_str())
                        .unwrap_or(tid)
                        .trim();
                    Some(json!({
                        "tenant_id": tid,
                        "tenant_name": if name.is_empty() { tid } else { name },
                        "tenant_slug": item["tenant_slug"].as_str().unwrap_or(""),
                        "role": item["role"].as_str().unwrap_or(""),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    if current_tenant_id.is_empty()
        && let Some(first) = active_tenants.first()
        && let Some(tid) = first["tenant_id"].as_str()
    {
        current_tenant_id = tid.to_string();
    }

    let mut current_tenant_name = active_tenants
        .iter()
        .find(|item| item["tenant_id"].as_str() == Some(current_tenant_id.as_str()))
        .and_then(|item| item["tenant_name"].as_str())
        .map(str::to_string);

    if current_tenant_name.is_none()
        && let Some(info) = userinfo
        && let Some(name) = info["tenant_name"]
            .as_str()
            .or_else(|| info["company_name"].as_str())
            .or_else(|| info["organization_name"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        current_tenant_name = Some(name.to_string());
        if active_tenants.is_empty() && !current_tenant_id.is_empty() {
            active_tenants.push(json!({
                "tenant_id": current_tenant_id,
                "tenant_name": name,
                "tenant_slug": info["tenant_slug"].as_str().unwrap_or(""),
                "role": info["role"].as_str().unwrap_or(""),
            }));
        }
    }

    json!({
        "current_tenant_id": if current_tenant_id.is_empty() { Value::Null } else { json!(current_tenant_id) },
        "tenant_name": current_tenant_name,
        "tenants": active_tenants,
    })
}

/// Fetch active company memberships and current `tenant_name` from `/oauth/tenants`
/// (with optional `/oauth/userinfo` enrichment when available).
pub async fn list_tenants(base: &str) -> Result<Value, String> {
    let token = access_token(base).await?;
    let http = reqwest::Client::new();
    let tenants_resp = http
        .get(format!("{base}/oauth/tenants"))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| format!("could not reach AMOS: {e}"))?;
    let tenants_json: Value = if tenants_resp.status().is_success() {
        tenants_resp.json().await.unwrap_or(Value::Null)
    } else {
        Value::Null
    };

    let needs_userinfo = tenants_json.is_null()
        || tenants_json["tenants"]
            .as_array()
            .is_none_or(std::vec::Vec::is_empty);
    let userinfo_json = if needs_userinfo {
        match http
            .get(format!("{base}/oauth/userinfo"))
            .bearer_auth(&token)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => resp.json::<Value>().await.ok(),
            _ => None,
        }
    } else {
        None
    };

    Ok(normalize_tenants_payload(
        &tenants_json,
        userinfo_json.as_ref(),
    ))
}

/// Switch the signed-in OAuth bearer token to another active company membership.
pub async fn switch_tenant(base: &str, tenant_id: Uuid) -> Result<Value, String> {
    let saved = load_tokens().ok_or("not signed in")?;
    let token = access_token(base).await?;
    let http = reqwest::Client::new();
    let response = http
        .post(format!("{base}/oauth/switch-tenant"))
        .bearer_auth(&token)
        .json(&json!({ "tenant_id": tenant_id }))
        .send()
        .await
        .map_err(|e| format!("could not reach AMOS: {e}"))?;
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = body["error_description"]
            .as_str()
            .or_else(|| body["error"].as_str())
            .unwrap_or("could not switch company");
        return Err(msg.to_string());
    }
    let fresh = tokens_from(&body, &saved.client_id, saved.refresh_token)?;
    save_tokens(&fresh)?;
    list_tenants(base).await.or_else(|_| {
        Ok(json!({
            "current_tenant_id": tenant_id,
            "tenant_name": Value::Null,
            "tenants": [],
        }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier};

    #[test]
    fn production_and_preview_keep_separate_credential_namespaces() {
        let production = OnceLock::new();
        let preview = OnceLock::new();
        configure_namespace(&production, "com.amoslabs.desktop").unwrap();
        configure_namespace(&preview, "com.amoslabs.desktop.codingpreview").unwrap();
        assert_eq!(production.get().unwrap(), "com.amoslabs.desktop");
        assert_eq!(preview.get().unwrap(), "com.amoslabs.desktop.codingpreview");
        assert!(configure_namespace(&preview, "com.amoslabs.desktop").is_err());
        assert_eq!(preview.get().unwrap(), "com.amoslabs.desktop.codingpreview");
    }

    #[test]
    fn an_approval_signature_verifies_against_the_public_key_sent_at_sign_in() {
        let key = ApprovalKey {
            id: Uuid::new_v4(),
            key: SigningKey::from_bytes(&[7u8; 32]),
        };
        let message = "AMOS-DESKTOP-APPROVAL-V1\nchallenge_id=x\ndecision=approve";
        let signature = URL_SAFE_NO_PAD.decode(key.sign(message)).unwrap();
        let public = URL_SAFE_NO_PAD.decode(key.public_b64()).unwrap();
        assert_eq!(public.len(), 32, "the platform expects exactly 32 bytes");
        let verifying =
            ed25519_dalek::VerifyingKey::from_bytes(&public.try_into().unwrap()).unwrap();
        assert!(
            verifying
                .verify(
                    message.as_bytes(),
                    &Signature::from_slice(&signature).unwrap()
                )
                .is_ok()
        );
    }

    #[test]
    fn a_token_reply_is_read_or_its_error_explained() {
        let ok = tokens_from(
            &json!({ "access_token": "a", "refresh_token": "r", "expires_in": 3600 }),
            "c",
            None,
        )
        .unwrap();
        assert!(ok.fresh());
        assert_eq!(ok.refresh_token.as_deref(), Some("r"));
        let kept = tokens_from(
            &json!({ "access_token": "a", "expires_in": 10 }),
            "c",
            Some("old".into()),
        )
        .unwrap();
        assert_eq!(kept.refresh_token.as_deref(), Some("old"));
        assert!(!kept.fresh());
        let refused = tokens_from(&json!({ "error": "invalid_grant" }), "c", None).unwrap_err();
        assert_eq!(refused, "invalid_grant");
    }

    #[test]
    fn approval_challenge_validation_enforces_header_binding_scope_and_expiry() {
        let cid = Uuid::new_v4().to_string();
        let pid = Uuid::new_v4().to_string();
        let tid = Uuid::new_v4();
        let uid = Uuid::new_v4();
        let valid = format!(
            "AMOS-DESKTOP-APPROVAL-V1\nchallenge_id={cid}\nnonce=abcdef012345\npending_id={pid}\ndecision=approve\ntenant_id={tid}\nuser_id={uid}\nexpires_at=2000"
        );
        assert!(
            validate_approval_challenge(
                &valid,
                Some(&cid),
                &pid,
                "approve",
                Some((tid, uid)),
                1999,
            )
            .is_ok()
        );

        // Wrong header prefix
        assert!(
            validate_approval_challenge(
                &valid.replace("AMOS-DESKTOP-APPROVAL-V1", "AMOS-DESKTOP-MISSION-DECISION-V1"),
                Some(&cid),
                &pid,
                "approve",
                Some((tid, uid)),
                1999,
            )
            .is_err()
        );
        // Mismatched pending_id
        assert!(
            validate_approval_challenge(
                &valid,
                Some(&cid),
                &Uuid::new_v4().to_string(),
                "approve",
                Some((tid, uid)),
                1999,
            )
            .is_err()
        );
        // Mismatched decision
        assert!(
            validate_approval_challenge(
                &valid,
                Some(&cid),
                &pid,
                "deny",
                Some((tid, uid)),
                1999,
            )
            .is_err()
        );
        // Mismatched tenant_id against active conversation scope
        assert!(
            validate_approval_challenge(
                &valid,
                Some(&cid),
                &pid,
                "approve",
                Some((Uuid::new_v4(), uid)),
                1999,
            )
            .is_err()
        );
        // Expired challenge
        assert!(
            validate_approval_challenge(
                &valid,
                Some(&cid),
                &pid,
                "approve",
                Some((tid, uid)),
                2000,
            )
            .is_err()
        );
    }

    #[test]
    fn normalize_tenants_preserves_company_names_and_filters_inactive_memberships() {
        let t1 = Uuid::new_v4();
        let t2 = Uuid::new_v4();
        let t3 = Uuid::new_v4();
        let payload = json!({
            "current_tenant_id": t2,
            "tenants": [
                { "tenant_id": t1, "tenant_name": "Amos Labs", "tenant_slug": "amos-labs", "role": "owner", "is_active": true },
                { "tenant_id": t2, "tenant_name": "Northwind Studio", "tenant_slug": "northwind", "role": "admin", "is_active": true },
                { "tenant_id": t3, "tenant_name": "Archived Co", "tenant_slug": "archived", "role": "member", "is_active": false }
            ]
        });
        let out = normalize_tenants_payload(&payload, None);
        assert_eq!(out["current_tenant_id"], json!(t2.to_string()));
        assert_eq!(out["tenant_name"], json!("Northwind Studio"));
        assert_eq!(out["tenants"].as_array().unwrap().len(), 2);
    }
}
