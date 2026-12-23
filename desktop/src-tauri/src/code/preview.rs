//! What a file holds, read within fixed limits. Every byte here is untrusted. Archives are only
//! listed, or read into memory up to a cap, and nothing is ever written to disk.
use super::git;
use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::read::{DeflateDecoder, GzDecoder};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
};

pub const MEDIA_LIMIT: u64 = 32 * 1024 * 1024;
const ENTRIES: usize = 2000;
const ROWS: usize = 2000;
const COLUMNS: usize = 100;
// The listing of a tar needs a walk through all of it, so stop after this much.
const WALK: u64 = 256 * 1024 * 1024;
const DIRECTORY: u64 = 8 * 1024 * 1024;
const PART: u64 = 16 * 1024 * 1024;
const PARTS: u64 = 4 * PART;
// The viewer shows the first 500 characters of a cell.
const CELL: usize = 2048;
const NAME: u64 = 4096;
const HEX: usize = 256;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    /// The webview draws the bytes itself, under this kind and media type.
    Media(&'static str, &'static str),
    Zip,
    Tar,
    Gzip,
}
use Kind::{Gzip, Media, Tar, Zip};

pub fn by_extension(ext: &str) -> Option<Kind> {
    Some(match ext {
        "png" | "apng" => Media("image", "image/png"),
        "jpg" | "jpeg" | "jfif" => Media("image", "image/jpeg"),
        "gif" => Media("image", "image/gif"),
        "webp" => Media("image", "image/webp"),
        "avif" => Media("image", "image/avif"),
        "bmp" => Media("image", "image/bmp"),
        "ico" | "cur" => Media("image", "image/x-icon"),
        "heic" | "heif" => Media("image", "image/heic"),
        "tif" | "tiff" => Media("image", "image/tiff"),
        "svg" => Media("image", "image/svg+xml"),
        "pdf" => Media("pdf", "application/pdf"),
        "mp3" => Media("audio", "audio/mpeg"),
        "m4a" | "aac" => Media("audio", "audio/mp4"),
        "wav" => Media("audio", "audio/wav"),
        "flac" => Media("audio", "audio/flac"),
        "ogg" | "oga" | "opus" => Media("audio", "audio/ogg"),
        "aif" | "aiff" => Media("audio", "audio/aiff"),
        "mp4" | "m4v" => Media("video", "video/mp4"),
        "mov" => Media("video", "video/quicktime"),
        "webm" => Media("video", "video/webm"),
        "ogv" => Media("video", "video/ogg"),
        "ttf" => Media("font", "font/ttf"),
        "otf" => Media("font", "font/otf"),
        "woff" => Media("font", "font/woff"),
        "woff2" => Media("font", "font/woff2"),
        "zip" | "jar" | "war" | "ear" | "apk" | "ipa" | "aar" | "whl" | "egg" | "nupkg"
        | "vsix" | "xpi" | "crx" | "epub" | "docx" | "docm" | "pptx" | "pptm" | "xlsx" | "xlsm"
        | "odt" | "ods" | "odp" | "sketch" | "usdz" | "mcpb" | "skill" => Zip,
        "tar" => Tar,
        "gz" | "tgz" => Gzip,
        _ => return None,
    })
}

/// A readable name for bytes that no text or preview fits, and how to draw them if we can after all.
pub fn by_content(head: &[u8]) -> (&'static str, Option<Kind>) {
    let at = |offset: usize, magic: &[u8]| head.get(offset..offset + magic.len()) == Some(magic);
    let media = |ext| by_extension(ext);
    let known: &[(usize, &[u8], &str, Option<Kind>)] = &[
        (0, b"\x89PNG\r\n", "PNG image", media("png")),
        (0, b"\xff\xd8\xff", "JPEG image", media("jpg")),
        (0, b"GIF8", "GIF image", media("gif")),
        (8, b"WEBP", "WebP image", media("webp")),
        (0, b"%PDF-", "PDF document", media("pdf")),
        (0, b"PK\x03\x04", "Zip archive", Some(Zip)),
        (257, b"ustar", "Tar archive", Some(Tar)),
        (0, b"\x1f\x8b", "Gzip data", Some(Gzip)),
        (0, b"wOF2", "Web font", media("woff2")),
        (0, b"wOFF", "Web font", media("woff")),
        (0, b"OTTO", "OpenType font", media("otf")),
        (0, b"SQLite format 3\0", "SQLite database", None),
        (0, b"bplist", "Binary property list", None),
        (0, b"\x7fELF", "ELF executable", None),
        (0, b"\xcf\xfa\xed\xfe", "Mach-O executable", None),
        (0, b"\xce\xfa\xed\xfe", "Mach-O executable", None),
        (
            0,
            b"\xca\xfe\xba\xbe",
            "Universal binary or Java class",
            None,
        ),
        (0, b"MZ", "Windows executable", None),
        (0, b"\0asm", "WebAssembly module", None),
        (0, b"BZh", "Bzip2 archive", None),
        (0, b"\xfd7zXZ\0", "XZ archive", None),
        (0, b"\x28\xb5\x2f\xfd", "Zstandard archive", None),
        (0, b"7z\xbc\xaf\x27\x1c", "7-Zip archive", None),
        (0, b"Rar!", "RAR archive", None),
        (0, b"!<arch>\n", "Static library or package", None),
        (0, b"\xd0\xcf\x11\xe0", "Older Office document", None),
        (0, b"icns", "Apple icon", None),
        (0, b"8BPS", "Photoshop document", None),
        (0, b"PAR1", "Parquet data", None),
        (0, b"glTF", "glTF model", None),
        (4, b"ftyp", "MPEG-4 media", None),
    ];
    known
        .iter()
        .find(|(offset, magic, ..)| at(*offset, magic))
        .map_or(("Binary file", None), |(_, _, name, kind)| (name, *kind))
}

/// Text in the encodings that source files use. A capped read can end inside a character.
pub fn text(mut bytes: Vec<u8>, capped: bool) -> Result<(String, Option<&'static str>), Vec<u8>> {
    if bytes.starts_with(b"\xff\xfe") || bytes.starts_with(b"\xfe\xff") {
        let little = bytes[0] == 0xff;
        let units = bytes[2..].chunks_exact(2).map(|pair| {
            let pair = [pair[0], pair[1]];
            if little {
                u16::from_le_bytes(pair)
            } else {
                u16::from_be_bytes(pair)
            }
        });
        let text: String = char::decode_utf16(units)
            .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
            .collect();
        return if text.contains('\0') {
            Err(bytes)
        } else {
            Ok((text, Some("UTF-16")))
        };
    }
    if bytes.contains(&0) {
        return Err(bytes);
    }
    if capped && let Some(end) = bytes.iter().rposition(|b| *b == b'\n') {
        bytes.truncate(end + 1);
    }
    let cut = std::str::from_utf8(&bytes)
        .err()
        .filter(|e| capped && e.error_len().is_none())
        .map(|e| e.valid_up_to());
    if let Some(end) = cut {
        bytes.truncate(end);
    }
    match String::from_utf8(bytes) {
        Ok(text) => Ok(match text.strip_prefix('\u{feff}') {
            Some(rest) => (rest.to_owned(), None),
            None => (text, None),
        }),
        // Old sources are often Latin-1. Control characters mean that this is not text at all.
        Err(error) => {
            let bytes = error.into_bytes();
            let odd = |b: &u8| matches!(b, 0..=6 | 14..=26 | 28..=31 | 127..=159);
            if bytes.iter().any(odd) {
                Err(bytes)
            } else {
                Ok((bytes.into_iter().map(char::from).collect(), Some("Latin-1")))
            }
        }
    }
}

pub fn binary(name: &str, head: &[u8]) -> Value {
    json!({"kind":"binary","type":name,"hex":STANDARD.encode(&head[..head.len().min(HEX)])})
}

/// What a preview may still take of the parts it is built from. A few bytes of a file can stand for
/// gigabytes, so all of them share the limit of one text file.
struct Room {
    text: usize,
    read: u64,
    cut: bool,
}

impl Room {
    fn new() -> Self {
        Self {
            text: git::LIMIT,
            read: PARTS,
            cut: false,
        }
    }

    /// The start of a text that still fits. After the first one that does not, none does.
    fn fit<'a>(&mut self, text: &'a str) -> &'a str {
        let start = until(text, self.text);
        self.text -= start.len();
        if start.len() < text.len() {
            (self.text, self.cut) = (0, true);
        }
        start
    }

    fn full(&self) -> bool {
        self.cut && self.text == 0
    }
}

/// The start of a text in at most this many bytes, never ending inside a character.
fn until(text: &str, len: usize) -> &str {
    let mut end = len.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn listing(entries: Vec<Value>, total: usize, partial: bool) -> Value {
    json!({"kind":"archive","entries":entries,"total":total,"partial":partial})
}

fn number(bytes: &[u8], at: usize, len: usize) -> Option<u64> {
    let mut wide = [0; 8];
    wide[..len].copy_from_slice(bytes.get(at..at + len)?);
    Some(u64::from_le_bytes(wide))
}

struct Entry {
    name: String,
    method: u64,
    packed: u64,
    size: u64,
    offset: u64,
}

struct Directory {
    entries: Vec<Entry>,
    total: usize,
}

fn directory(file: &mut (impl Read + Seek)) -> Option<Directory> {
    let len = file.seek(SeekFrom::End(0)).ok()?;
    let start = len.saturating_sub(65_557);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut tail = Vec::new();
    file.take(65_557).read_to_end(&mut tail).ok()?;
    let end = tail.windows(4).rposition(|w| w == b"PK\x05\x06")?;
    let end = &tail[end..];
    let total = number(end, 10, 2)? as usize;
    let size = number(end, 12, 4)?;
    let offset = number(end, 16, 4)?;
    if offset.checked_add(size)? > len {
        return None;
    }
    file.seek(SeekFrom::Start(offset)).ok()?;
    let mut table = Vec::new();
    file.take(size.min(DIRECTORY))
        .read_to_end(&mut table)
        .ok()?;
    let mut entries = Vec::new();
    let mut at = 0;
    while entries.len() < ENTRIES && table.get(at..at + 4) == Some(b"PK\x01\x02") {
        let [name, extra, note] = [28, 30, 32].map(|i| number(&table, at + i, 2));
        let (name, extra, note) = (name? as usize, extra? as usize, note? as usize);
        entries.push(Entry {
            name: String::from_utf8_lossy(table.get(at + 46..at + 46 + name.min(NAME as usize))?)
                .into(),
            method: number(&table, at + 10, 2)?,
            packed: number(&table, at + 20, 4)?,
            size: number(&table, at + 24, 4)?,
            offset: number(&table, at + 42, 4)?,
        });
        at += 46 + name + extra + note;
    }
    (total == 0 || !entries.is_empty()).then_some(Directory { entries, total })
}

pub fn zip(file: &mut (impl Read + Seek), ext: &str) -> Option<Value> {
    let found = directory(file)?;
    let office = match ext {
        "docx" | "docm" => words(file, &found, &["word/document.xml"], "w:p", "w:t"),
        "odt" => words(file, &found, &["content.xml"], "text:p", ""),
        "pptx" | "pptm" => slides(file, &found),
        "xlsx" | "xlsm" => sheet(file, &found),
        _ => None,
    };
    if office.is_some() {
        return office;
    }
    let total = found.total.max(found.entries.len());
    let (mut entries, mut room) = (Vec::new(), Room::new());
    for entry in &found.entries {
        let name = room.fit(&entry.name);
        if room.cut {
            break;
        }
        entries.push(json!([name, entry.size]));
    }
    let partial = total > entries.len();
    Some(listing(entries, total, partial))
}

/// One file of a zip, inflated in memory up to a cap.
fn part(
    file: &mut (impl Read + Seek),
    found: &Directory,
    name: &str,
    room: &mut Room,
) -> Option<String> {
    let entry = found.entries.iter().find(|e| e.name == name)?;
    file.seek(SeekFrom::Start(entry.offset)).ok()?;
    let mut head = [0; 30];
    file.read_exact(&mut head).ok()?;
    if !head.starts_with(b"PK\x03\x04") {
        return None;
    }
    let skip = number(&head, 26, 2)? + number(&head, 28, 2)?;
    file.seek(SeekFrom::Current(skip as i64)).ok()?;
    let packed = file.take(entry.packed);
    let cap = PART.min(room.read);
    let mut out = Vec::new();
    match entry.method {
        0 => packed.take(cap + 1).read_to_end(&mut out).ok()?,
        8 => DeflateDecoder::new(packed)
            .take(cap + 1)
            .read_to_end(&mut out)
            .ok()?,
        _ => return None,
    };
    room.cut |= out.len() as u64 > cap;
    out.truncate(cap as usize);
    room.read -= out.len() as u64;
    Some(String::from_utf8_lossy(&out).into())
}

/// The tags of an XML file, each with the text after it. Entities outside the five of XML itself
/// stay as they are, so a document can never expand.
fn tags(xml: &str) -> impl Iterator<Item = (&str, String)> {
    xml.split('<').skip(1).filter_map(|piece| {
        let (tag, text) = piece.split_once('>')?;
        let text = if text.contains('&') {
            text.replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&apos;", "'")
                .replace("&amp;", "&")
        } else {
            text.to_owned()
        };
        Some((tag, text))
    })
}

fn is(tag: &str, name: &str) -> bool {
    tag.strip_prefix(name)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with([' ', '/', '\n', '\r', '\t']))
}

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    tag.split_once(&format!(" {name}=\""))?.1.split('"').next()
}

fn words(
    file: &mut (impl Read + Seek),
    found: &Directory,
    names: &[&str],
    paragraph: &str,
    run: &str,
) -> Option<Value> {
    let (mut text, mut room) = (String::new(), Room::new());
    for name in names {
        if room.full() {
            break;
        }
        let xml = part(file, found, name, &mut room)?;
        // An empty run name takes every text inside a paragraph.
        let mut inside = false;
        for (tag, after) in tags(&xml) {
            if is(tag, paragraph) {
                inside = !tag.ends_with('/');
            } else if tag.strip_prefix('/').is_some_and(|t| is(t, paragraph)) {
                inside = false;
                text.push_str(room.fit("\n"));
            }
            if is(tag, "w:tab") || is(tag, "text:tab") {
                text.push_str(room.fit("\t"));
            }
            if if run.is_empty() { inside } else { is(tag, run) } {
                text.push_str(room.fit(&after));
            }
            if room.full() {
                break;
            }
        }
        text.push_str(room.fit("\n"));
    }
    Some(json!({"kind":"document","text":text.trim_end(),"clipped":room.cut}))
}

fn slides(file: &mut (impl Read + Seek), found: &Directory) -> Option<Value> {
    let mut names: Vec<(u32, &str)> = found
        .entries
        .iter()
        .filter_map(|e| {
            let number = e.name.strip_prefix("ppt/slides/slide")?;
            Some((number.strip_suffix(".xml")?.parse().ok()?, e.name.as_str()))
        })
        .collect();
    names.sort_unstable();
    names.truncate(200);
    let names: Vec<_> = names.into_iter().map(|(_, name)| name).collect();
    if names.is_empty() {
        return None;
    }
    words(file, found, &names, "a:p", "a:t")
}

fn column(cell: &str) -> usize {
    let letters = cell.bytes().take_while(u8::is_ascii_uppercase).take(3);
    letters.fold(0, |n, b| n * 26 + usize::from(b - b'A') + 1)
}

/// The first sheet of a workbook as it was last calculated.
fn sheet(file: &mut (impl Read + Seek), found: &Directory) -> Option<Value> {
    let (mut shared, mut room) = (Vec::<String>::new(), Room::new());
    if let Some(xml) = part(file, found, "xl/sharedStrings.xml", &mut room) {
        for (tag, text) in tags(&xml) {
            if is(tag, "si") {
                shared.push(String::new());
            } else if is(tag, "t")
                && let Some(last) = shared.last_mut()
            {
                last.push_str(until(&text, CELL - last.len()));
            }
        }
    }
    let xml = part(file, found, "xl/worksheets/sheet1.xml", &mut room)?;
    let mut rows: Vec<Vec<String>> = Vec::new();
    let (mut total, mut at, mut lookup) = (0, 0, false);
    for (tag, text) in tags(&xml) {
        if is(tag, "row") {
            total += 1;
            if rows.len() < ROWS {
                rows.push(Vec::new());
            }
        } else if is(tag, "c") {
            at = attribute(tag, "r").map_or(at + 1, column);
            lookup = attribute(tag, "t") == Some("s");
        } else if (is(tag, "v") || is(tag, "t")) && at > 0 && total <= ROWS {
            if at > COLUMNS {
                room.cut = true;
                continue;
            }
            let value = if lookup {
                let shared = text.parse().ok().and_then(|i: usize| shared.get(i));
                shared.map_or("", String::as_str)
            } else {
                &text
            };
            let row = rows.last_mut()?;
            row.resize(row.len().max(at), String::new());
            let cell = &mut row[at - 1];
            cell.push_str(room.fit(until(value, CELL - cell.len())));
            if room.full() {
                break;
            }
        }
    }
    Some(json!({"kind":"table","rows":rows,"total":total,"clipped":room.cut}))
}

/// Reads at most `left` more bytes, so neither a bomb nor a huge archive can hold up a preview.
struct Walk<R> {
    inner: R,
    left: u64,
}

impl<R: Read> Walk<R> {
    fn take(&mut self, len: u64) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        self.left = self.left.checked_sub(len)?;
        let read = self.inner.by_ref().take(len).read_to_end(&mut out).ok()?;
        (read as u64 == len).then_some(out)
    }

    fn skip(&mut self, len: u64) -> Option<()> {
        self.left = self.left.checked_sub(len)?;
        let skipped = std::io::copy(&mut self.inner.by_ref().take(len), &mut std::io::sink());
        (skipped.ok()? == len).then_some(())
    }
}

fn octal(field: &[u8]) -> Option<u64> {
    if field[0] & 0x80 != 0 {
        return number(&field.iter().rev().copied().collect::<Vec<_>>(), 0, 8);
    }
    let digits = std::str::from_utf8(field).ok()?;
    let digits = digits.trim_matches(|c: char| c == '\0' || c == ' ');
    u64::from_str_radix(if digits.is_empty() { "0" } else { digits }, 8).ok()
}

pub fn tar(input: impl Read) -> Option<Value> {
    let mut walk = Walk {
        inner: input,
        left: WALK,
    };
    let plain = |bytes: &[u8]| {
        let end = bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[..end]).into_owned()
    };
    let (mut entries, mut room) = (Vec::new(), Room::new());
    let mut long: Option<String> = None;
    let mut complete = false;
    while entries.len() < ENTRIES {
        let Some(head) = walk.take(512) else { break };
        if head.iter().all(|b| *b == 0) {
            complete = true;
            break;
        }
        let Some(size) = octal(&head[124..136]).filter(|_| &head[257..262] == b"ustar") else {
            break;
        };
        let Some(padded) = size.checked_next_multiple_of(512) else {
            break;
        };
        match head[156] {
            // A long name comes in its own entry, before the one it belongs to.
            kind @ (b'L' | b'x') if size <= 16 * NAME => {
                let Some(body) = walk.take(padded) else { break };
                let body = plain(&body[..size as usize]);
                long = if kind == b'L' {
                    Some(body)
                } else {
                    let path = body
                        .lines()
                        .find_map(|line| line.split_once(" path=").map(|(_, path)| path.into()));
                    path.or(long)
                };
                continue;
            }
            b'g' | b'L' | b'x' => {}
            _ => {
                let (name, prefix) = (plain(&head[..100]), plain(&head[345..500]));
                let name = long.take().unwrap_or_else(|| {
                    if prefix.is_empty() || !head[257..].starts_with(b"ustar\0") {
                        name
                    } else {
                        format!("{prefix}/{name}")
                    }
                });
                let name = room.fit(until(&name, NAME as usize));
                if room.cut {
                    break;
                }
                entries.push(json!([name, size]));
            }
        }
        if walk.skip(padded).is_none() {
            break;
        }
    }
    let total = entries.len();
    (total > 0 || complete).then(|| listing(entries, total, !complete))
}

/// The start of whatever a gzip file holds. A tar inside is listed instead.
pub enum Unpacked {
    Listing(Value),
    Bytes(Vec<u8>, bool),
}

pub fn gzip(mut file: File, limit: usize) -> Option<Unpacked> {
    let mut head = Vec::new();
    GzDecoder::new(&file)
        .take(512)
        .read_to_end(&mut head)
        .ok()?;
    file.rewind().ok()?;
    if by_content(&head).1 == Some(Tar) {
        return tar(GzDecoder::new(file)).map(Unpacked::Listing);
    }
    let mut bytes = Vec::new();
    GzDecoder::new(file)
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let capped = bytes.len() > limit;
    bytes.truncate(limit);
    Some(Unpacked::Bytes(bytes, capped))
}

#[cfg(test)]
pub fn sizes(value: &Value) -> std::collections::HashMap<String, u64> {
    let rows = value["entries"].as_array().into_iter().flatten();
    rows.map(|row| (row[0].as_str().unwrap().into(), row[1].as_u64().unwrap()))
        .collect()
}
