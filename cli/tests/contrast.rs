//! Check both terminal palettes against the contrast rules in DESIGN.md.
use serde_json::Value;

type Rgb = [f64; 3];
fn color(tone: &Value, indexed: bool) -> Rgb {
    if indexed {
        let n = tone["ansi"].as_u64().unwrap();
        assert!((16..=255).contains(&n));
        if n >= 232 {
            return [((n - 232) * 10 + 8) as f64; 3];
        }
        let x = (n - 16) as usize;
        [x / 36, x / 6 % 6, x % 6].map(|i| [0., 95., 135., 175., 215., 255.][i])
    } else {
        let hex = tone["hex"].as_str().unwrap();
        [1, 3, 5].map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap() as f64)
    }
}
fn linear(rgb: Rgb) -> Rgb {
    rgb.map(|v| {
        let c = v / 255.;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    })
}
fn luminance(rgb: Rgb) -> f64 {
    let [r, g, b] = linear(rgb);
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

#[test]
fn every_tone_reads_on_a_dark_terminal() {
    let palette: Value = serde_json::from_str(include_str!("../assets/palette.json")).unwrap();
    for (name, least) in [
        ("accent", 6.),
        ("secondary", 6.),
        ("warning", 6.),
        ("failed", 6.),
        ("dim", 3.5),
        ("track", 2.),
    ] {
        for indexed in [true, false] {
            let [tone, ground] =
                [name, "background"].map(|name| luminance(color(&palette[name], indexed)));
            let contrast = (tone + 0.05) / (ground + 0.05);
            assert!(contrast >= least, "{name} {contrast}");
        }
    }
}
