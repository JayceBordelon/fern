//! Export the README illustration as JSON with a simulated clock.
use anyhow::{Result, ensure};

#[tokio::main(flavor = "current_thread", start_paused = true)]
async fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let width = args.next().map(|s| s.parse()).transpose()?.unwrap_or(44);
    let height = args.next().map(|s| s.parse()).transpose()?.unwrap_or(38);
    let at = args.next().map(|s| s.parse::<f64>()).transpose()?;
    ensure!(
        (1..=512).contains(&width) && (1..=256).contains(&height),
        "invalid pane dimensions"
    );
    ensure!(
        at.is_none_or(|s| (0.0..44.0).contains(&s)),
        "expected seconds in [0,44)"
    );
    let frames = fern::garden::demo::export(width, height, at).await;
    serde_json::to_writer(std::io::stdout().lock(), &frames)?;
    Ok(())
}
