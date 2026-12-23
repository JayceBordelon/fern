//! Which processor programs were built for. Apple silicon runs Intel ones only through Rosetta, up to
//! macOS 27, and warns about them in the name of the app that starts them.
use std::{env, ffi::OsStr, fs::File, io::Read, path::Path};

const INTEL: u32 = 0x0100_0007;
const ARM: u32 = 0x0100_000c;

/// Whether this is an Intel build that Rosetta runs on Apple silicon.
#[cfg(target_os = "macos")]
pub fn translated() -> bool {
    let mut value: libc::c_int = 0;
    let mut size = size_of_val(&value);
    // SAFETY: the name ends in NUL, and the kernel writes at most `size` bytes to `value`.
    let status = unsafe {
        libc::sysctlbyname(
            c"sysctl.proc_translated".as_ptr(),
            (&raw mut value).cast(),
            &raw mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    status == 0 && value == 1
}
#[cfg(not(target_os = "macos"))]
pub fn translated() -> bool {
    false
}

/// Whether this Mac needs Rosetta to run `exe`. Reads one block of the file and starts nothing.
pub fn needs_rosetta(exe: &Path, path: &OsStr) -> bool {
    (cfg!(all(target_os = "macos", target_arch = "aarch64")) || translated())
        && intel_only(exe, Some(path))
}

fn intel_only(exe: &Path, path: Option<&OsStr>) -> bool {
    let mut head = Vec::new();
    if File::open(exe)
        .and_then(|file| file.take(4096).read_to_end(&mut head))
        .is_err()
    {
        return false;
    }
    if let Some(script) = head.strip_prefix(b"#!") {
        // npm installs a script, so its interpreter decides. An interpreter is never a script itself.
        let line = String::from_utf8_lossy(script.split(|b| *b == b'\n').next().unwrap_or(script));
        let mut words = line.split_whitespace();
        let Some((path, first)) = path.zip(words.next()) else {
            return false;
        };
        if !first.ends_with("/env") {
            return intel_only(Path::new(first), None);
        }
        return words.next().is_some_and(|name| {
            env::split_paths(path)
                .map(|dir| dir.join(name))
                .find(|file| file.is_file())
                .is_some_and(|file| intel_only(&file, None))
        });
    }
    let cpus = cpus(&head);
    cpus.contains(&INTEL) && !cpus.contains(&ARM)
}

/// The processors a Mach-O file names in its header. Empty for any other file.
fn cpus(head: &[u8]) -> Vec<u32> {
    let word = |at: usize| Some(<[u8; 4]>::try_from(head.get(at..at + 4)?).unwrap());
    match head.get(..4) {
        Some([0xcf, 0xfa, 0xed, 0xfe]) => word(4).map(u32::from_le_bytes).into_iter().collect(),
        // A universal file lists every build it holds.
        Some([0xca, 0xfe, 0xba, kind @ (0xbe | 0xbf)]) => {
            let entry = if *kind == 0xbe { 20 } else { 32 };
            let count = word(4).map_or(0, u32::from_be_bytes).min(16) as usize;
            (0..count)
                .filter_map(|i| word(8 + i * entry).map(u32::from_be_bytes))
                .collect()
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_intel_programs_and_scripts_they_run_need_rosetta() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            fs::write(&path, bytes).unwrap();
            path
        };
        let thin = |cpu: u32| [&[0xcf, 0xfa, 0xed, 0xfe], &cpu.to_le_bytes()[..]].concat();
        let fat = |kind: u8, entry: usize, cpus: &[u32]| {
            let mut bytes = vec![0xca, 0xfe, 0xba, kind];
            bytes.extend((cpus.len() as u32).to_be_bytes());
            for cpu in cpus {
                let start = bytes.len();
                bytes.extend(cpu.to_be_bytes());
                bytes.resize(start + entry, 0);
            }
            bytes
        };
        let direct = format!("#!{}\n", file("intel", &thin(INTEL)).display());
        for (name, bytes, intel) in [
            ("arm", thin(ARM), false),
            ("universal", fat(0xbe, 20, &[INTEL, ARM]), false),
            ("universal-64", fat(0xbf, 32, &[INTEL, ARM]), false),
            ("fat-intel", fat(0xbe, 20, &[INTEL]), true),
            ("cut-off", vec![0xca, 0xfe, 0xba, 0xbe, 0, 0], false),
            ("elf", b"\x7fELF".to_vec(), false),
            ("empty", Vec::new(), false),
            ("env-script", b"#!/usr/bin/env intel\n".to_vec(), true),
            ("arm-script", b"#!/usr/bin/env arm\n".to_vec(), false),
            ("lost-script", b"#!/usr/bin/env gone\n".to_vec(), false),
            ("direct-script", direct.into_bytes(), true),
            ("bare-script", b"#!".to_vec(), false),
        ] {
            let path = file(name, &bytes);
            assert_eq!(
                intel_only(&path, Some(dir.path().as_os_str())),
                intel,
                "{name}"
            );
        }
        assert!(!intel_only(&dir.path().join("missing"), None));
        assert!(!needs_rosetta(&env::current_exe().unwrap(), OsStr::new("")));
        assert!(!translated());
    }
}
