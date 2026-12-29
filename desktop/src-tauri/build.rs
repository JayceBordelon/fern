fn main() {
    use std::{fs, path::Path};
    let vendor = Path::new("../ui/vendor");
    fs::create_dir_all(vendor).unwrap();
    for (file, name) in [
        ("@xterm/xterm/lib/xterm.mjs", "xterm.mjs"),
        ("@xterm/xterm/css/xterm.css", "xterm.css"),
        ("@xterm/addon-fit/lib/addon-fit.mjs", "fit.mjs"),
        ("@xterm/xterm/LICENSE", "LICENSE-xterm.txt"),
        ("@xterm/addon-fit/LICENSE", "LICENSE-fit.txt"),
        ("temml/dist/temml.mjs", "temml.mjs"),
        ("temml/dist/Temml-Local.css", "temml.css"),
        ("temml/dist/Temml.woff2", "Temml.woff2"),
        ("temml/LICENSE", "LICENSE-temml.txt"),
    ] {
        let source = format!("../node_modules/{file}");
        println!("cargo:rerun-if-changed={source}");
        let content = fs::read(source).expect("Run npm ci --prefix desktop first");
        let target = vendor.join(name);
        if fs::read(&target).ok().as_ref() != Some(&content) {
            fs::write(target, content).unwrap();
        }
    }
    println!("cargo:rerun-if-changed=../ui");
    // Only there once FERN_DESKTOP_UI=react built it.
    if Path::new("../app/dist").exists() {
        println!("cargo:rerun-if-changed=../app/dist");
    }
    tauri_build::build()
}
