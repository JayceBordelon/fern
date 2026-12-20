//! Launch the test in a clean subprocess so PATH can never resolve a real harness.
use super::*;
use crate::client;
use std::{env, fs, os::unix::fs::PermissionsExt};

#[test]
fn isolated_worker_lifecycle() {
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("claude");
    fs::write(
        &bin,
        r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
echo '{"type":"system","subtype":"init","session_id":"test-session"}'
case "$*" in
  *--resume*) echo '{"type":"result","result":"corrected"}' ;;
  *linger*) exec /bin/sleep 30 ;;
  *reject*) echo '{"type":"result","result":"permission denied","is_error":true}'; exit 1 ;;
  *) echo '{"type":"result","result":"first"}' ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    let output = std::process::Command::new(env::current_exe().unwrap())
        .args(["--exact", "daemon::integration::loopback", "--nocapture"])
        .current_dir(home.path())
        .env_clear()
        .env("PATH", home.path())
        .env("HOME", home.path())
        .env("FERN_HOME", home.path())
        .env("FERN_ISOLATED", "1")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
}
async fn rpc_at(base: &str, name: &str, args: Value) -> Value {
    let response=client().post(format!("{base}/mcp")).header("x-fern-run","r1")
        .json(&json!({"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":name,"arguments":args}}))
        .send().await.unwrap().error_for_status().unwrap().json::<Value>().await.unwrap();
    assert_ne!(response["result"]["isError"], true, "{response}");
    serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}
async fn status_at(base: &str, id: &str) -> Value {
    loop {
        let v = rpc_at(base, "worker_status", json!({"worker":id})).await;
        if v["status"] != "working" {
            return v;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
#[tokio::test]
async fn loopback() {
    if env::var("FERN_ISOLATED").as_deref() != Ok("1") {
        return;
    }
    assert_eq!(env::var_os("PATH"), env::var_os("FERN_HOME"));
    tokio::time::timeout(Duration::from_secs(12),async{
        let http=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let logs=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base=format!("http://{}",http.local_addr().unwrap());
        let app=Daemon::new(Store::open(":memory:".as_ref()).await.unwrap(),HashMap::new(),None);
        let server=tokio::spawn(serve(app.clone(),logs,http));
        let request=|prompt:&str|json!({"task":"implement","title":prompt,"prompt":prompt,"model":"claude-sonnet-5-5"});
        let w=rpc_at(&base,"worker_start",request("edit")).await;
        assert_eq!(w["worker"],"w1");
        let first=status_at(&base,"w1").await;
        assert_eq!(first["reply"],"first","{first}");
        assert_eq!(first["access"],"workspace");
        assert_eq!(first["session"],"test-session");
        assert!(call(&app,Some("other"),None,"worker_status",&json!({"worker":"w1"})).await.is_err());
        let failure=rpc_at(&base,"report_failure",json!({"worker":"w1","blame":"orchestrator","kind":"incomplete","explanation":"missing detail"})).await;
        assert_eq!(failure["shared"],false);
        rpc_at(&base,"worker_send",json!({"worker":"w1","message":"correction"})).await;
        assert_eq!(status_at(&base,"w1").await["reply"],"corrected");
        rpc_at(&base,"worker_start",request("reject")).await;
        assert_eq!(status_at(&base,"w2").await["status"],"failed");
        rpc_at(&base,"worker_start",request("linger")).await;
        let stop=||client().post(format!("{base}/stop")).header("x-fern-stop","1").header("x-fern-if-idle",VERSION);
        assert_eq!(stop().send().await.unwrap().status(),409);
        let result=rpc_at(&base,"worker_stop",json!({"worker":"w3"})).await;
        assert_eq!(result["status"],"stopped");
        assert!(app.workers.list().iter().all(|w|w["pid"].is_null()));
        assert_eq!(stop().send().await.unwrap().status(),204);
        server.await.unwrap().unwrap();
    }).await.unwrap();
}
