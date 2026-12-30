//! Explicit Settings check. No thread, turn, tool call or access change.
use super::*;
use tokio_util::codec::{FramedRead, LinesCodec};

pub async fn discover(tools: &Tools, root: &Path) -> Result<Value> {
    let Ok(chosen) = tools.harness("codex", "", root).await else {
        return Ok(json!({"harness":"codex","state":"missing","servers":[]}));
    };
    let rosetta = crate::chip::needs_rosetta(&chosen.exe, &chosen.path);
    let mut command = Command::new(chosen.exe);
    crate::harness::clean_env(&mut command);
    let mut child = command
        .arg("app-server")
        .env("PATH", chosen.path)
        .current_dir(root)
        .process_group(0)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Could not start Codex.")?;
    let group = stream::Group::of(&child);
    let snapshot = time::timeout(
        Duration::from_secs(30),
        list(
            child.stdin.take().ok_or(GONE)?,
            child.stdout.take().ok_or(GONE)?,
        ),
    )
    .await;
    drop(group);
    let _ = child.wait().await;
    let mut view = snapshot.map_err(|_| "Codex inventory timed out.")??;
    view["workspace"] = crate::local::workspace_id(root)
        .map_err(|_| "Workspace unavailable.")?
        .into();
    view["rosetta"] = rosetta.into();
    Ok(view)
}

async fn list(mut out: impl AsyncWrite + Unpin, input: impl AsyncRead + Unpin) -> Result<Value> {
    let mut lines = FramedRead::new(input, LinesCodec::new_with_max_length(4 * 1024 * 1024));
    let mut servers = Servers::default();
    let mut expected = 1_u64;
    write(
        &mut out,
        request(
            expected,
            "initialize",
            json!({"capabilities":{"experimentalApi":true,"requiredHumanApproval":true},
        "clientInfo":{"name":"heldout_desktop","title":"Heldout","version":crate::VERSION}}),
        ),
    )
    .await?;
    let mut bytes = 0;
    while let Some(line) = lines.try_next().await.map_err(|_| GONE)? {
        bytes += line.len();
        if bytes > 16 * 1024 * 1024 {
            return Err("Codex inventory exceeded the size limit.".into());
        }
        let reply: Value = serde_json::from_str(&line).map_err(|_| GONE)?;
        if reply.get("id").is_none() {
            continue;
        }
        if reply["id"] != expected || reply.get("method").is_some() || !reply["result"].is_object()
        {
            return Err("Codex inventory unavailable. Check the native client.".into());
        }
        let mut params = json!({"detail":"toolsAndAuthOnly"});
        if expected == 1 {
            write(&mut out, json!({"method":"initialized"})).await?;
        } else if let Some(cursor) = servers.page(&reply) {
            params["cursor"] = cursor.into();
        } else {
            return Ok(servers.event()["servers"].take());
        }
        expected += 1;
        write(&mut out, request(expected, "mcpServerStatus/list", params)).await?;
    }
    Err(GONE.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn reports_pages_without_opening_a_thread_or_answering_prompts() {
        let input = concat!(
            "{\"id\":1,\"result\":{}}\n",
            "{\"id\":2,\"result\":{\"data\":[],\"nextCursor\":\"second\"}}\n",
            "{\"id\":3,\"result\":{\"data\":[{\"name\":\"docs\",\"tools\":{\"read\":{\"description\":\"PRIVATE\"}}}]}}\n"
        );
        let mut sent = Vec::new();
        let view = list(&mut sent, input.as_bytes()).await.unwrap();
        let requests = String::from_utf8(sent).unwrap();
        assert_eq!(view["servers"][0]["name"], "docs");
        assert!(!view.to_string().contains("PRIVATE"));
        assert_eq!(requests.matches("mcpServerStatus/list").count(), 2);
        assert!(!requests.contains("thread/"));
        let prompt = br#"{"method":"mcpServer/elicitation/request","id":1,"params":{}}
"#;
        assert!(list(Vec::new(), &prompt[..]).await.is_err());
    }
}
