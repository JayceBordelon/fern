//! Prepare the palette, the driver picker and the version of the prompts.
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{env, fs, path::Path};

fn main() {
    let out = std::path::PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for asset in ["palette.json", "help.txt"] {
        println!("cargo:rerun-if-changed=assets/{asset}");
    }
    println!("cargo:rerun-if-changed=models.json");
    let help = include_str!("assets/help.txt").replace("{version}", env!("CARGO_PKG_VERSION"));
    fs::write(out.join("help.txt"), help.trim_end()).unwrap();
    picker(&out);
    colors(&out);
    prompt_version();
}

/// Names what the agents and the Orchestrator of this build read, so that results from before and after
/// a change can be compared.
fn prompt_version() {
    let mut hash = Sha256::new();
    for file in [
        "prompts/driver.txt",
        "prompts/worker.txt",
        "prompts/tools.json",
        "prompts/tools-orchestrator.json",
        "prompts/show-tool.json",
        "prompts/handoff-tool.json",
        "defaults/roles.default.json",
    ] {
        let path = Path::new("..").join(file);
        println!("cargo:rerun-if-changed={}", path.display());
        let text = fs::read(&path).unwrap_or_else(|e| panic!("{file}: {e}"));
        hash.update(file);
        hash.update(text.len().to_be_bytes());
        hash.update(text);
    }
    let version = format!("{:x}", hash.finalize());
    println!("cargo:rustc-env=HELDOUT_PROMPT_VERSION={}", &version[..6]);
}

fn picker(out: &Path) {
    let catalog: Value = serde_json::from_str(include_str!("models.json")).unwrap();
    let mut choices = String::from("&[");
    for (harness, recommended) in [
        ("claude", ["claude-opus-5-5", "claude-fable-5-2"]),
        ("codex", ["gpt-6.3-astra", "gpt-6.2-sol"]),
        ("agy", ["gemini-4-neon", "gemini-4-carbon"]),
    ] {
        let mut ids: Vec<_> = catalog["routes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["harness"] == harness && r["available"] != false)
            .map(|r| r["id"].as_str().expect("missing model id"))
            .collect();
        ids.sort_by_key(|id| {
            recommended
                .iter()
                .position(|r| r == id)
                .unwrap_or(recommended.len())
        });
        for id in ids {
            choices += &format!("({harness:?},{id:?},{}),", recommended.contains(&id));
        }
    }
    fs::write(out.join("models.rs"), choices + "]").unwrap();
}

fn colors(out: &Path) {
    let palette: Value = serde_json::from_str(include_str!("assets/palette.json")).unwrap();
    let color = |name: &str| {
        let tone = &palette["tones"][name];
        let hex = tone["hex"].as_str().expect("unknown color");
        let rgb: Vec<u8> = [1, 3, 5]
            .into_iter()
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();
        (
            rgb[0],
            rgb[1],
            rgb[2],
            u8::try_from(tone["ansi"].as_u64().unwrap()).unwrap(),
        )
    };
    let mut arms = String::from("match tone {");
    for key in ["Frond", "Secondary", "Dim", "Ember", "Crozier", "Moss"] {
        arms += &format!("Tone::{key} => {:?},", color(&key.to_lowercase()));
    }
    fs::write(out.join("tones.rs"), arms + "}").unwrap();
}
