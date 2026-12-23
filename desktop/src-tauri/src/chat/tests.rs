use super::*;

#[test]
fn diagnostics_ignore_stderr_when_classifying_the_failure() {
    assert_eq!(
        failure_code("Chat disconnected.\nInvalid response timed out"),
        ("transport", "connection_closed")
    );
}

#[tokio::test]
async fn only_the_open_session_has_a_workspace_to_read() {
    let chat = Chat::default();
    assert!(chat.workspace("run-a").await.is_err());
    for (workspace, folder) in [
        (json!("/orchid"), Some("/orchid".into())),
        (json!(null), None),
    ] {
        let session = json!({"type":"session","run":"run-a","workspace":workspace});
        *chat.shown.lock().await = Shown::of(&session);
        assert_eq!(chat.workspace("run-a").await.unwrap(), folder);
        assert!(chat.workspace("run-b").await.is_err());
    }
}
