//! Check both terminal palettes against the contrast and separation rules in DESIGN.md.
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
fn lab(rgb: Rgb) -> [f64; 3] {
    let [r, g, b] = linear(rgb);
    let [x, y, z] = [
        (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047,
        luminance(rgb),
        (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883,
    ]
    .map(|t| {
        if t > 0.008856 {
            t.cbrt()
        } else {
            7.787 * t + 16. / 116.
        }
    });
    [116. * y - 16., 500. * (x - y), 200. * (y - z)]
}
// CIEDE2000 in D65 Lab with unit weighting.
fn difference(a: Rgb, b: Rgb) -> f64 {
    let [l1, a1, b1] = lab(a);
    let [l2, a2, b2] = lab(b);
    let chroma = |c: f64| (c.powi(7) / (c.powi(7) + 25_f64.powi(7))).sqrt();
    let scale = 1. + 0.5 * (1. - chroma((a1.hypot(b1) + a2.hypot(b2)) * 0.5));
    let polar = |x: f64, y: f64| {
        (
            (x * scale).hypot(y),
            y.atan2(x * scale).to_degrees().rem_euclid(360.),
        )
    };
    let (c1, h1) = polar(a1, b1);
    let (c2, h2) = polar(a2, b2);
    let delta = (h2 - h1 + 180.).rem_euclid(360.) - 180.;
    let h = (h1 + delta / 2.).rem_euclid(360.);
    let c = (c1 + c2) / 2.;
    let l = (l1 + l2) / 2.;
    let cos = |v: f64| v.to_radians().cos();
    let t = 1. - 0.17 * cos(h - 30.) + 0.24 * cos(2. * h) + 0.32 * cos(3. * h + 6.)
        - 0.2 * cos(4. * h - 63.);
    let rotation = -2.
        * chroma(c)
        * (60. * (-((h - 275.) / 25.).powi(2)).exp())
            .to_radians()
            .sin();
    let dl = (l2 - l1) / (1. + 0.015 * (l - 50.).powi(2) / (20. + (l - 50.).powi(2)).sqrt());
    let dc = (c2 - c1) / (1. + 0.045 * c);
    let dh = 2. * (c1 * c2).sqrt() * (delta / 2.).to_radians().sin() / (1. + 0.015 * c * t);
    (dl * dl + dc * dc + dh * dh + rotation * dc * dh).sqrt()
}
#[test]
fn crew_colors_read_apart() {
    let palette: Value = serde_json::from_str(include_str!("../assets/palette.json")).unwrap();
    let tones = &palette["tones"];
    let crew = palette["crew"].as_array().unwrap();
    assert_eq!(crew.len(), 8);
    for indexed in [true, false] {
        let rgb = |name: &str| color(&tones[name], indexed);
        let bg = luminance(rgb("background"));
        for (i, member) in crew.iter().enumerate() {
            let a = rgb(member.as_str().unwrap());
            let contrast = (luminance(a) + 0.05) / (bg + 0.05);
            assert!(
                contrast >= if indexed { 5.5 } else { 6. },
                "{member} {contrast}"
            );
            for (j, other) in crew.iter().enumerate().take(i) {
                let b = rgb(other.as_str().unwrap());
                let min = if !indexed && i < 4 && j < 4 { 20. } else { 13. };
                assert!(difference(a, b) >= min, "{member} {other}");
            }
            if !indexed {
                for other in ["frond", "sprout", "buddy", "ember", "crozier"] {
                    assert!(difference(a, rgb(other)) >= 14., "{member} {other}");
                }
            }
        }
    }
}
