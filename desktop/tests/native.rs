// Only the opt-in live test bundle contains these hooks.
fn guard_native_test() {
    use std::{env, path::PathBuf};
    let home = PathBuf::from(env::var_os("FERN_HOME").expect("missing test home"));
    assert!(home.is_absolute());
    assert_eq!(
        std::fs::read_to_string(home.join(".native-test")).unwrap(),
        env!("CARGO_MANIFEST_DIR")
    );
    assert_eq!(
        env::var_os("FERN_WORKSPACE").unwrap(),
        home.join("workspace").as_os_str()
    );
    assert_eq!(env::current_dir().unwrap(), home.join("repo"));
    assert!(matches!(
        env::var("FERN_TEST_HARNESS").as_deref(),
        Ok("claude" | "codex" | "agy")
    ));
    for name in ["FERN_HTTP_PORT", "FERN_OTLP_PORT"] {
        assert!(env::var(name).unwrap().parse::<u16>().unwrap() >= 49152);
    }
}

#[tauri::command]
fn native_event(event: serde_json::Value) -> serde_json::Value {
    println!("NATIVE {event}");
    serde_json::json!({
        "harness":std::env::var("FERN_TEST_HARNESS").unwrap(),
        "firstTool":std::env::var_os("FERN_TEST_FIRST_TOOL").is_some()
    })
}
