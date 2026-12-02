//! The membership and journal selected when the operator opts into a shared conversation.
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Clone)]
pub struct Scope {
    pub tenant: Uuid,
    pub user: Uuid,
    pub conversation: Uuid,
    device: Uuid,
}

impl Scope {
    pub fn from_identity(identity: &Value, kind: &str, device: Uuid) -> Result<Self, String> {
        let field = match kind {
            "company" => "company_conversation_id",
            "personal" => "personal_conversation_id",
            _ => return Err("Choose a company or personal stream".into()),
        };
        let id = |name: &str| {
            identity[name]
                .as_str()
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| format!("AMOS did not return a valid {name}"))
        };
        Ok(Self {
            tenant: id("tenant_id")?,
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
               "device_id":self.device,"clear_after":after})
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
