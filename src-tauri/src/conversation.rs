//! One conversation with AMOS: the Companion session socket.
//!
//! The socket runs here, not in the web view, because a browser socket cannot
//! carry the sign-in header. Every event the platform sends is handed to the
//! interface as an `amos-event`; the interface sends events back through
//! `send`. A dropped socket reconnects and resumes after the last event seen,
//! so nothing stored is missed (live audio is not replayed).

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, mpsc};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub enum Voice {
    #[default]
    Amos,
    Ames,
    Ryan,
    #[serde(rename = "af_bella")]
    Bella,
    #[serde(rename = "bm_george")]
    George,
}

#[derive(Clone, Copy)]
struct Speech {
    voice: Voice,
    speak: bool,
}

impl Speech {
    fn handshake(self, last_seq: i64) -> Value {
        json!({"schema_version": 1, "type": if last_seq == 0 { "session.start" } else { "session.resume" },
               "payload": {"last_server_seq": last_seq, "voice": self.voice, "speak": self.speak}})
    }
}

pub struct Conversation {
    pub session_id: String,
    pub scope: Option<crate::continuity::Scope>,
    speech: tokio::sync::watch::Sender<Speech>,
    outbox: mpsc::UnboundedSender<String>,
    stop: tokio::sync::watch::Sender<bool>,
}

impl Conversation {
    pub fn send(&self, kind: &str, payload: Value) -> Result<(), String> {
        if kind == "voice.set" {
            let voice = payload
                .get("voice")
                .map(|v| serde_json::from_value::<Voice>(v.clone()))
                .transpose()
                .map_err(|_| "Unknown assistant voice".to_string())?;
            self.speech.send_modify(|settings| {
                if let Some(voice) = voice {
                    settings.voice = voice;
                }
                if let Some(speak) = payload["speak"].as_bool() {
                    settings.speak = speak;
                }
            });
        }
        let event = json!({ "schema_version": 1, "type": kind, "payload": payload });
        self.outbox
            .send(event.to_string())
            .map_err(|_| "the conversation is closed".to_string())
    }

    pub fn close(&self) {
        let _ = self.send("session.end", json!({}));
        let _ = self.stop.send(true);
    }
}

fn socket_url(base: &str, session_id: &str) -> String {
    let ws = base
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    format!("{ws}/api/v1/companion/sessions/{session_id}/events")
}

pub(crate) fn socket_request(
    base: &str,
    id: &str,
    token: &str,
    scope: Option<&crate::continuity::Scope>,
) -> Option<tokio_tungstenite::tungstenite::http::Request<()>> {
    let mut req = socket_url(base, id).into_client_request().ok()?;
    req.headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().ok()?);
    if let Some(s) = scope {
        req.headers_mut()
            .insert("x-amos-tenant", s.tenant.to_string().parse().ok()?);
        req.headers_mut()
            .insert("x-amos-user", s.user.to_string().parse().ok()?);
    }
    Some(req)
}

/// Open the socket for a session and keep it open until closed.
pub fn open(
    app: AppHandle,
    base: String,
    session_id: String,
    speak: bool,
    voice: Voice,
    scope: Option<crate::continuity::Scope>,
) -> Conversation {
    let (outbox, inbox) = mpsc::unbounded_channel::<String>();
    let (stop, mut stopped) = tokio::sync::watch::channel(false);
    let inbox = Arc::new(Mutex::new(inbox));
    let last_seq = Arc::new(AtomicI64::new(0));
    let (speech, preferences) = tokio::sync::watch::channel(Speech { voice, speak });
    let id = session_id.clone();
    let pinned = scope.clone();
    tauri::async_runtime::spawn(async move {
        let mut attempt = 0u32;
        loop {
            if *stopped.borrow() {
                break;
            }
            let token = match crate::auth::access_token(&base).await {
                Ok(token) => token,
                Err(error) => {
                    let _ = app.emit(
                        "amos-connection",
                        json!({ "session_id": id, "state": "signed_out", "error": error }),
                    );
                    break;
                }
            };
            let Some(request) = socket_request(&base, &id, &token, pinned.as_ref()) else {
                break;
            };
            match tokio_tungstenite::connect_async(request).await {
                Ok((socket, _)) => {
                    attempt = 0;
                    let _ = app.emit(
                        "amos-connection",
                        json!({ "session_id": id, "state": "open" }),
                    );
                    let (mut sink, mut source) = socket.split();
                    let start = preferences
                        .borrow()
                        .handshake(last_seq.load(Ordering::SeqCst));
                    if sink.send(Message::Text(start.to_string())).await.is_err() {
                        continue;
                    }
                    let mut ping = tokio::time::interval(Duration::from_secs(20));
                    loop {
                        let mut guard = inbox.lock().await;
                        tokio::select! {
                            _ = stopped.changed() => {
                                drop(guard);
                                let _ = sink.close().await;
                                break;
                            }
                            outgoing = guard.recv() => {
                                drop(guard);
                                let Some(text) = outgoing else { break };
                                if sink.send(Message::Text(text)).await.is_err() { break; }
                            }
                            incoming = source.next() => {
                                drop(guard);
                                match incoming {
                                    Some(Ok(Message::Text(text))) => {
                                        if let Ok(mut event @ Value::Object(_)) = serde_json::from_str::<Value>(&text) {
                                            event["session_id"] = json!(id);
                                            if let Some(seq) = event["seq"].as_i64() {
                                                last_seq.fetch_max(seq, Ordering::SeqCst);
                                            }
                                            let _ = app.emit("amos-event", event);
                                        }
                                    }
                                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                                    _ => {}
                                }
                            }
                            _ = ping.tick() => {
                                drop(guard);
                                let ping = json!({ "schema_version": 1, "type": "session.ping", "payload": {} });
                                if sink.send(Message::Text(ping.to_string())).await.is_err() { break; }
                            }
                        }
                    }
                }
                Err(error) => {
                    if let tokio_tungstenite::tungstenite::Error::Http(response) = &error
                        && matches!(response.status().as_u16(), 401 | 403)
                    {
                        let _ = app.emit(
                            "amos-connection",
                            json!({"session_id":id,"state":"signed_out"}),
                        );
                        return;
                    }
                    let _ = app.emit(
                        "amos-connection",
                        json!({ "session_id": id, "state": "retrying", "error": error.to_string() }),
                    );
                }
            }
            if *stopped.borrow() {
                break;
            }
            let _ = app.emit(
                "amos-connection",
                json!({ "session_id": id, "state": "reconnecting" }),
            );
            attempt = (attempt + 1).min(6);
            tokio::time::sleep(Duration::from_millis(500 * 2u64.pow(attempt))).await;
        }
        let _ = app.emit(
            "amos-connection",
            json!({ "session_id": id, "state": "closed" }),
        );
    });
    Conversation {
        scope,
        speech,
        session_id,
        outbox,
        stop,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_muted_session_restores_its_selected_voice_on_reconnect() {
        let (speech, _) = tokio::sync::watch::channel(Speech {
            voice: Voice::Ryan,
            speak: true,
        });
        let (outbox, _inbox) = mpsc::unbounded_channel();
        let (stop, _) = tokio::sync::watch::channel(false);
        let session = Conversation {
            session_id: "test".into(),
            scope: None,
            speech,
            outbox,
            stop,
        };
        assert_eq!(
            session.speech.borrow().handshake(0)["payload"]["voice"],
            "Ryan"
        );
        session
            .send("voice.set", json!({"voice":"af_bella"}))
            .unwrap();
        session.send("voice.set", json!({"speak":false})).unwrap();
        session
            .send("voice.set", json!({"voice":"bm_george"}))
            .unwrap();
        assert!(
            session
                .send("voice.set", json!({"voice":"unknown"}))
                .is_err()
        );
        let resume = session.speech.borrow().handshake(8);
        assert_eq!(resume["type"], "session.resume");
        assert_eq!(
            resume["payload"],
            json!({"voice":"bm_george","speak":false,"last_server_seq":8})
        );
    }

    #[test]
    fn the_socket_address_follows_the_platform_address() {
        assert_eq!(
            socket_url("https://app.amoslabs.com", "abc"),
            "wss://app.amoslabs.com/api/v1/companion/sessions/abc/events"
        );
        assert_eq!(
            socket_url("http://localhost:3000", "abc"),
            "ws://localhost:3000/api/v1/companion/sessions/abc/events"
        );
    }
}
