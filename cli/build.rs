//! Prepare the palette, driver picker and indexed braille artwork without a JS toolchain.
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde_json::Value;
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    path::Path,
};

fn main() {
    let out = std::path::PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for asset in ["palette.json", "garden.tsv.gz", "help.txt"] {
        println!("cargo:rerun-if-changed=assets/{asset}");
    }
    println!("cargo:rerun-if-changed=models.json");
    let help = include_str!("assets/help.txt").replace("{version}", env!("CARGO_PKG_VERSION"));
    fs::write(out.join("help.txt"), help.trim_end()).unwrap();
    picker(&out);
    colors(&out);
    artwork(&out);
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
    let escapes: Vec<_> = palette["order"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| {
            let (r, g, b, ansi) = color(name.as_str().unwrap());
            [
                format!("\x1b[38;5;{ansi}m"),
                format!("\x1b[38;2;{r};{g};{b}m"),
            ]
        })
        .collect();
    fs::write(
        out.join("colors.json"),
        serde_json::to_vec(&escapes).unwrap(),
    )
    .unwrap();
    let mut arms = String::from("match tone {");
    for key in ["Frond", "Secondary", "Dim", "Ember", "Crozier", "Moss"] {
        arms += &format!("Tone::{key} => {:?},", color(&key.to_lowercase()));
    }
    fs::write(out.join("tones.rs"), arms + "}").unwrap();
}

// Compress each action separately. A viewer only loads one animation at a time.
fn artwork(out: &Path) {
    let source = fs::File::open("assets/garden.tsv.gz").unwrap();
    let reader = BufReader::new(GzDecoder::new(source));
    let mut archive = Vec::new();
    let mut index = String::from("&[");
    for line in reader.lines() {
        let line = line.unwrap();
        let mut fields = line.splitn(5, '\t');
        let mut number = || fields.next().unwrap().parse::<usize>().unwrap();
        let (width, height, level) = (number(), number(), number());
        let name = fields.next().unwrap();
        let frames = fields.next().unwrap();
        let offset = archive.len();
        let mut block = GzEncoder::new(&mut archive, Compression::new(5));
        block.write_all(frames.as_bytes()).unwrap();
        block.finish().unwrap();
        let end = archive.len();
        index += &format!(
            "Clip{{width:{width},height:{height},level:{level},action:{name:?},start:{offset},end:{end}}},\n"
        );
    }
    fs::write(out.join("animation.bin"), archive).unwrap();
    fs::write(out.join("clips.rs"), index + "]").unwrap();
}
