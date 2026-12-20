//! Feed a synthetic session into the original miniature scene for the README artwork.
use super::{Board, Duration, full::Full};
use serde_json::{Value, json};

const TICK: i64 = 125;
const START: i64 = 1_800_000_000_000;
const WORKERS: [(&str, &str, i64, i64, &[&str]); 10] = [
    (
        "implementer",
        "Restyle the countdown",
        2000,
        26000,
        &[
            "Read the component",
            "Restyle the digits",
            "Fix the tick",
            "Run the tests",
            "Write it up",
        ],
    ),
    ("reviewer", "Review the diff", 4000, 30000, &[]),
    ("explorer", "Map the styles", 6000, 17000, &[]),
    (
        "researcher",
        "Find the timer API",
        9000,
        22000,
        &["Search the docs", "Read the API"],
    ),
    (
        "tester",
        "Cover the tick",
        9500,
        24000,
        &["Write cases", "Run them", "Fix flakes"],
    ),
    ("designer", "Pick the digits font", 10000, 23000, &[]),
    (
        "writer",
        "Update the README",
        10500,
        25000,
        &["Draft", "Trim"],
    ),
    ("linter", "Find dead styles", 11000, 21000, &[]),
    ("planner", "Plan the pause button", 11500, 27000, &[]),
    ("profiler", "Profile the tick", 12000, 28000, &[]),
];
const ROUTES: [(&str, &str, &str); 3] = [
    ("openai", "gpt-6.3-astra", "xhigh"),
    ("anthropic", "claude-sonnet-5-5", "high"),
    ("neutral", "gemini-4-neon", "high"),
];

fn update(board: &mut Board, ms: i64) {
    let mut record = |item: &Value| board.apply_at(item, START + ms);
    if ms == 0 {
        record(&json!({"run":{"run_id":"demo","started_ms":START,"harness":"claude-code"}}));
        record(
            &json!({"agent":{"run_id":"demo","agent_id":"main","model":"claude-opus-5-5","family":"anthropic","effort":"high","first_ms":START}}),
        );
        record(
            &json!({"event":{"run_id":"demo","agent_id":"main","kind":"usage","ts_ms":START,"recv_ms":START,"fill_pm":600}}),
        );
    }
    for (i, &(role, title, start, end, steps)) in WORKERS.iter().enumerate() {
        if !(start..=end).contains(&ms) {
            continue;
        }
        let id = format!("w{}", i + 1);
        let ts = START + ms;
        if ms == start {
            let (family, model, effort) = ROUTES[i % ROUTES.len()];
            record(
                &json!({"agent":{"run_id":"demo","agent_id":id,"family":family,"model":model,"effort":effort,"role":role,"title":title,"first_ms":ts}}),
            );
            record(
                &json!({"event":{"run_id":"demo","agent_id":id,"kind":"agent_start","ts_ms":ts,"recv_ms":ts}}),
            );
        }
        if !steps.is_empty() {
            let reached = |t: i64| {
                (t - start - 1000).max(0) as usize * steps.len() / (end - start - 1000) as usize
            };
            let done = reached(ms);
            if ms == start || done > reached(ms - TICK) {
                record(
                    &json!({"milestone":{"run_id":"demo","agent_id":id,"done":done,"total":steps.len(),"label":steps.get(done).unwrap_or(&"")}}),
                );
            }
        }
        if ms == end {
            record(
                &json!({"event":{"run_id":"demo","agent_id":id,"kind":"agent_end","ts_ms":ts,"recv_ms":ts,"ok":if i==2{0}else{1}}}),
            );
        }
    }
}

fn segments(row: &str, inks: &[String], names: &[Value]) -> Vec<Value> {
    let mut result = Vec::new();
    let mut color = None;
    let mut rest = row;
    while !rest.is_empty() {
        let (text, tail) = rest.split_once("\x1b[").unwrap_or((rest, ""));
        if !text.is_empty() {
            result.push(json!([text, color]));
        }
        let Some((code, next)) = tail.split_once('m') else {
            break;
        };
        color = inks
            .iter()
            .position(|s| s.strip_prefix("\x1b[").and_then(|s| s.strip_suffix('m')) == Some(code))
            .map(|i| &names[i]);
        rest = next;
    }
    result
}

pub async fn export(cols: usize, rows: usize, at: Option<f64>) -> Value {
    let palette: Value = serde_json::from_str(include_str!("../../assets/palette.json")).unwrap();
    let names = palette["order"].as_array().unwrap();
    let mut board = Board::default();
    let mut view = Full::new(false, true);
    let inks = super::palette(true);
    let mut frames = Vec::new();
    let end = at.map_or(44_000 - TICK, |s| (s * 1000.) as i64 / TICK * TICK);
    for ms in (0..=end).step_by(TICK as usize) {
        update(&mut board, ms);
        let (lines, _) = view.render(&board, None, cols, rows, "", START + ms);
        if at.is_none() || ms == end {
            frames.push(
                lines
                    .iter()
                    .map(|row| segments(row, &inks, names))
                    .collect::<Vec<_>>(),
            );
        }
        tokio::time::advance(Duration::from_millis(TICK as u64)).await;
    }
    json!({"tick":TICK,"frames":frames})
}
