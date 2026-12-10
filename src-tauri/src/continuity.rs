//! The membership and journal selected when the operator opts into a shared conversation.
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Clone)]
pub struct Scope {
    pub tenant: Uuid,
    pub tenant_name: Option<String>,
    pub user: Uuid,
    pub conversation: Uuid,
    device: Uuid,
}

pub enum StreamResolution {
    Scoped(Scope),
    UnscopedCoding {
        tenant: Option<Uuid>,
        tenant_name: Option<String>,
    },
}

fn identity_tenant_name(identity: &Value) -> Option<String> {
    identity["tenant_name"]
        .as_str()
        .or_else(|| identity["company_name"].as_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

impl Scope {
    #[cfg(test)]
    pub async fn resolve(
        http: &Client,
        base: &str,
        token: &str,
        kind: &str,
        device: Uuid,
    ) -> Result<Self, String> {
        let response = http
            .get(format!("{base}/api/v1/continuity/identity"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(super::unreachable_error)?;
        Self::from_identity(&super::reply(response).await?, kind, device)
    }

    pub async fn resolve_stream(
        http: &Client,
        base: &str,
        token: &str,
        kind: &str,
        device: Uuid,
    ) -> Result<StreamResolution, String> {
        let response = http
            .get(format!("{base}/api/v1/continuity/identity"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(super::unreachable_error)?;
        Self::resolve_from_identity(&super::reply(response).await?, kind, device)
    }

    pub fn resolve_from_identity(
        identity: &Value,
        kind: &str,
        device: Uuid,
    ) -> Result<StreamResolution, String> {
        if kind == "coding"
            && identity["coding_conversation_id"]
                .as_str()
                .is_none_or(|raw| raw.trim().is_empty())
        {
            let tenant = identity["tenant_id"]
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok());
            return Ok(StreamResolution::UnscopedCoding {
                tenant,
                tenant_name: identity_tenant_name(identity),
            });
        }
        Self::from_identity(identity, kind, device).map(StreamResolution::Scoped)
    }

    pub fn from_identity(identity: &Value, kind: &str, device: Uuid) -> Result<Self, String> {
        let field = match kind {
            "company" => "company_conversation_id",
            "personal" => "personal_conversation_id",
            "coding" => "coding_conversation_id",
            _ => return Err("Choose a Work, Home or Coding stream".into()),
        };
        if kind == "coding" && identity[field].is_null() {
            return Err("This AMOS server hasn't enabled the Coding conversation yet. Local coding is available.".into());
        }
        let id = |name: &str| {
            identity[name]
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| format!("AMOS did not return a valid {name}"))
        };
        Ok(Self {
            tenant: id("tenant_id")?,
            tenant_name: identity_tenant_name(identity),
            user: id("user_id")?,
            conversation: id(field)?,
            device,
        })
    }

    pub fn pin(&self, request: RequestBuilder) -> RequestBuilder {
        request
            .header("x-amos-tenant", self.tenant.to_string())
            .header("x-amos-user", self.user.to_string())
    }

    pub fn session_body(&self, model: &str, after: i64) -> Value {
        json!({"mode":"conversation","model":model,"continuity_id":self.conversation,
               "device_id":self.device,"clear_after":after,"shared_context":true})
    }

    pub fn forget(&self, target: Uuid) -> Value {
        json!({"event_id":Uuid::new_v4(),"kind":"forget","conversation_id":self.conversation,
               "device_id":self.device,"topic_id":"desktop","target":target})
    }

    pub async fn read(
        &self,
        http: &Client,
        base: &str,
        token: &str,
        path: &str,
    ) -> Result<Value, String> {
        let response = self
            .pin(http.get(format!("{base}/api/v1/{path}")).bearer_auth(token))
            .send()
            .await
            .map_err(super::unreachable_error)?;
        super::reply(response).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    #[test]
    fn membership_selects_the_stream_and_pins_every_request() {
        let tenant = Uuid::new_v4();
        let user = Uuid::new_v4();
        let device = Uuid::new_v4();
        let company = Uuid::new_v4();
        let personal = Uuid::new_v4();
        let coding = Uuid::new_v4();
        let identity = json!({"tenant_id":tenant,"user_id":user,"company_conversation_id":company,"personal_conversation_id":personal,"coding_conversation_id":coding});
        for (kind, id) in [
            ("company", company),
            ("personal", personal),
            ("coding", coding),
        ] {
            let scope = Scope::from_identity(&identity, kind, device).unwrap();
            let body = scope.session_body("included", 12);
            assert_eq!(body["continuity_id"], json!(id));
            assert_eq!(body["device_id"], json!(device));
            assert_eq!(body["clear_after"], 12);
            assert_eq!(body["shared_context"], true);
            let http = scope
                .pin(Client::new().get("http://localhost"))
                .build()
                .unwrap();
            let socket = crate::conversation::socket_request(
                "http://localhost",
                "session",
                "test",
                Some(&scope),
            )
            .unwrap();
            for (key, expected) in [("x-amos-user", user), ("x-amos-tenant", tenant)] {
                assert_eq!(http.headers()[key].to_str().unwrap(), expected.to_string());
                assert_eq!(
                    socket.headers()[key].to_str().unwrap(),
                    expected.to_string()
                );
            }
        }
        assert!(Scope::from_identity(&identity, "unknown", device).is_err());
        assert!(Scope::from_identity(&json!({}), "company", device).is_err());

        // Absent coding_conversation_id degrades gracefully to UnscopedCoding while preserving tenant_name
        let legacy_identity = json!({
            "tenant_id": tenant,
            "tenant_name": "Amos Labs",
            "user_id": user,
            "company_conversation_id": company,
            "personal_conversation_id": personal
        });
        match Scope::resolve_from_identity(&legacy_identity, "coding", device).unwrap() {
            StreamResolution::UnscopedCoding {
                tenant: resolved_tenant,
                tenant_name,
            } => {
                assert_eq!(resolved_tenant, Some(tenant));
                assert_eq!(tenant_name.as_deref(), Some("Amos Labs"));
            }
            StreamResolution::Scoped(_) => panic!("expected unscoped coding fallback"),
        }
    }

    // Invoked with an ephemeral membership by the platform workstation handoff fixture.
    #[tokio::test]
    #[ignore = "requires the CLI worker and platform handoff fixture"]
    async fn desktop_workstation_handoff() {
        let base = std::env::var("HANDOFF_TEST_ORIGIN").unwrap();
        let token = std::env::var("HANDOFF_TEST_TOKEN").unwrap();
        assert!(base.starts_with("http://127.0.0.1:"));
        let http = Client::new();
        let scope = Scope::resolve(&http, &base, &token, "company", Uuid::new_v4())
            .await
            .unwrap();
        let history = scope
            .read(
                &http,
                &base,
                &token,
                &format!(
                    "continuity/events?conversation_id={}&after=0",
                    scope.conversation
                ),
            )
            .await
            .unwrap();
        let events = history["events"].as_array().unwrap();
        assert!(events.iter().any(|e| e["event"]["text"]
            == "Change Friday to Tuesday. Keep it a draft."
            && e["event"]["supersedes"].is_string()));
        let reports = scope
            .read(
                &http,
                &base,
                &token,
                &format!("continuity/jobs?conversation_id={}", scope.conversation),
            )
            .await
            .unwrap();
        assert!(
            reports["jobs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|j| j["status"] == "running")
        );
        let create = scope
            .pin(
                http.post(format!("{base}/api/v1/companion/sessions"))
                    .bearer_auth(&token),
            )
            .json(&scope.session_body("included", 0));
        let session = crate::reply(create.send().await.unwrap()).await.unwrap();
        let id = session["session_id"].as_str().unwrap();
        let connect = || {
            tokio_tungstenite::connect_async(
                crate::conversation::socket_request(&base, id, &token, Some(&scope)).unwrap(),
            )
        };
        let (mut ws, _) = connect().await.unwrap();
        let message = |kind: &str, payload: Value| {
            Message::Text(json!({"type":kind,"schema_version":1,"payload":payload}).to_string())
        };
        ws.send(message("session.start", json!({"speak":false})))
            .await
            .unwrap();
        for input in [
            "Where were we, and what's still running?",
            "Add a short risks section to that draft.",
        ] {
            ws.send(message("turn.commit", json!({"text":input})))
                .await
                .unwrap();
            let mut reconnect = input.starts_with("Add");
            tokio::time::timeout(std::time::Duration::from_secs(12), async {
                loop {
                    let frame = ws.next().await.unwrap().unwrap();
                    if !frame.is_text() {
                        continue;
                    }
                    let event: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    if reconnect && event["type"] == "response.begin" {
                        ws.close(None).await.unwrap();
                        ws = connect().await.unwrap().0;
                        ws.send(message(
                            "session.resume",
                            json!({"speak":false,"last_server_seq":event["seq"]}),
                        ))
                        .await
                        .unwrap();
                        reconnect = false;
                    } else if event["type"] == "response.done" {
                        assert_eq!(event["payload"]["status"], "completed");
                        break;
                    }
                }
            })
            .await
            .unwrap();
        }
    }
}
