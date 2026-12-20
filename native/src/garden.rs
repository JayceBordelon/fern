//! Compact viewer. State follows the wire, independently of animation and terminal speed.
use anyhow::{Context, Result};
use crossterm::{
    event::{Event, EventStream, KeyCode, KeyModifiers},
    terminal,
};
use flate2::read::GzDecoder;
use futures_util::{StreamExt, TryStreamExt};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::{self, IsTerminal, Write},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    signal::unix::{SignalKind, signal},
    sync::{mpsc, watch},
    time::Instant,
};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

const DAY: i64 = 86_400_000;
const LINGER: i64 = 180_000;
#[derive(Default)]
struct Member {
    title: Option<String>,
    role: Option<String>,
    full: bool,
    started: Option<i64>,
    end: Option<i64>,
    failed: bool,
    progress: Option<(u64, u64)>,
    color: usize,
}
#[derive(Default)]
struct Run {
    last: i64,
    fill: Option<u64>,
    prunes: u64,
    crew: BTreeMap<String, Member>,
}
#[derive(Default)]
struct Board {
    runs: BTreeMap<String, Run>,
    current: String,
}
impl Board {
    fn apply(&mut self, msg: &Value) {
        let Some((kind, item)) = msg.as_object().and_then(|m| m.iter().next()) else {
            return;
        };
        let Some(id) = item["run_id"].as_str() else {
            return;
        };
        let prev = self.runs.get(&self.current).map(|r| r.last);
        let run = self.runs.entry(id.to_owned()).or_default();
        if run.last == 0 {
            run.last = ["started_ms", "first_ms", "ts_ms"]
                .iter()
                .find_map(|k| item[*k].as_i64())
                .unwrap_or_default();
        }
        if kind == "event" {
            run.last = run.last.max(item["recv_ms"].as_i64().unwrap_or_default());
        }
        if prev.is_none_or(|last| run.last > last) {
            self.current = id.to_owned();
        }
        let Some(agent) = item["agent_id"].as_str() else {
            return;
        };
        if agent == "main" {
            if kind != "event" {
                return;
            }
            let fill = item["fill_pm"].as_u64().map(|p| p.min(1000));
            match item["kind"].as_str() {
                Some("clear") => {
                    run.prunes += 1;
                    run.fill = Some(0);
                }
                Some(k @ ("usage" | "compaction")) if fill.is_some() => {
                    if k == "compaction"
                        || (item["harness"] == "codex"
                            && run
                                .fill
                                .zip(fill)
                                .is_some_and(|(old, next)| next * 5 < old * 3))
                    {
                        run.prunes += 1;
                    }
                    run.fill = fill;
                }
                _ => (),
            }
            return;
        }
        if kind == "agent" {
            let next = run.crew.len() % 8;
            let m = run.crew.entry(agent.to_owned()).or_insert_with(|| Member {
                color: next,
                ..Member::default()
            });
            if let Some(t) = item["title"].as_str() {
                m.title = Some(t.to_string())
            }
            if let Some(r) = item["role"].as_str() {
                m.role = Some(r.to_string())
            }
            m.full = item["access"] == "full";
            return;
        }
        let Some(m) = run.crew.get_mut(agent) else {
            return;
        };
        match kind.as_str() {
            "milestone" => {
                m.progress = item["done"]
                    .as_u64()
                    .zip(item["total"].as_u64())
                    .filter(|(n, t)| *t > 0 && n <= t)
            }
            "event" if item["kind"] == "agent_start" => {
                m.started = item["ts_ms"].as_i64();
                m.end = None;
                m.failed = false;
            }
            "event" if item["kind"] == "agent_end" => {
                m.end = item["ts_ms"].as_i64();
                m.failed = item["ok"] == 0;
            }
            _ => (),
        }
    }
}

type Reel = Vec<(u64, Vec<Vec<(usize, String)>>)>;
const SPRITES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/sprites.bin"));
const INDEX: &[(usize, usize)] = include!(concat!(env!("OUT_DIR"), "/offsets.rs"));
#[derive(Default)]
struct Scene {
    run: String,
    prunes: u64,
    size: usize,
    step: usize,
    cutting: bool,
    frames: Reel,
    pos: usize,
    due: Option<Instant>,
}
impl Scene {
    fn show(
        &mut self,
        id: &str,
        run: &Run,
        size: usize,
        still: bool,
        now: Instant,
    ) -> &[Vec<(usize, String)>] {
        let step = (run.fill.unwrap_or(0) as usize + 25) / 50;
        let reset = self.run != id || self.size != size || self.frames.is_empty();
        let prune = !reset && !still && self.prunes != run.prunes;
        let mut reload = reset || prune || (!self.cutting && step != self.step);
        if !reload && self.due.is_some_and(|d| now >= d) {
            self.pos = (self.pos + 1) % self.frames.len();
            reload = self.cutting && self.pos == 0;
            self.due = None;
        }
        if reload {
            self.run = id.to_owned();
            self.size = size;
            self.cutting = prune;
            self.prunes = run.prunes;
            if !prune {
                self.step = step
            }
            let (start, end) = INDEX[(size * 21 + self.step) * 2 + usize::from(prune)];
            self.frames = serde_json::from_reader(GzDecoder::new(&SPRITES[start..end]))
                .expect("invalid built-in sprite data");
            self.pos = 0;
            self.due = None;
        }
        let (ms, frame) = &self.frames[self.pos];
        if !still {
            self.due.get_or_insert(now + Duration::from_millis(*ms));
        }
        frame
    }
}

fn fit(s: &str, width: usize) -> String {
    let clean: String = s.chars().filter(|c| !c.is_control()).collect();
    if clean.width() <= width {
        return clean;
    }
    let mut left = width.saturating_sub(1);
    let mut t = String::new();
    for c in clean.chars() {
        let Some(rest) = left.checked_sub(c.width().unwrap_or(0)) else {
            break;
        };
        t.push(c);
        left = rest;
    }
    if width > 0 {
        t.push('…')
    }
    t
}

struct View {
    palette: Vec<String>,
    scene: Scene,
    still: bool,
}
impl View {
    fn new(still: bool, rgb: bool) -> Self {
        let colors: Vec<[String; 2]> =
            serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/colors.json"))).unwrap();
        Self {
            palette: colors
                .into_iter()
                .map(|pair| pair[rgb as usize].clone())
                .collect(),
            scene: Scene::default(),
            still,
        }
    }
    fn render(
        &mut self,
        board: &Board,
        attach: Option<&str>,
        cols: usize,
        rows: usize,
        note: &str,
        ms: i64,
    ) -> (Vec<String>, Option<Instant>) {
        let mut out = Vec::new();
        if cols == 0 || rows == 0 {
            return (out, None);
        }
        let now = Instant::now();
        let id = attach.unwrap_or(&board.current);
        let empty = Run::default();
        let run = board.runs.get(id).unwrap_or(&empty);
        let mut crew: Vec<_> = run
            .crew
            .iter()
            .filter(|(_, m)| {
                m.started.is_some() && m.end.is_none_or(|end| ms < end.saturating_add(LINGER))
            })
            .collect();
        crew.sort_by_key(|(_, m)| {
            (
                if m.failed {
                    0
                } else if m.end.is_none() {
                    1
                } else {
                    2
                },
                m.started,
            )
        });
        let mut wake = crew.iter().filter_map(|(_, m)| m.end).min().map(|end| {
            now + Duration::from_millis(
                end.saturating_add(LINGER).saturating_sub(ms).clamp(0, DAY) as u64
            )
        });
        let gutter = usize::from(cols >= 10);
        let room = cols - 2 * gutter;
        let indent = " ".repeat(gutter);
        let ink = &self.palette;
        let fill = run
            .fill
            .map(|x| format!("{}%", (x + 5) / 10))
            .unwrap_or("--".into());
        let context = if room >= 17 {
            format!("{fill} context")
        } else {
            fill
        };
        let label = if room >= context.len() + 5 {
            "fern"
        } else {
            ""
        };
        let remaining = room.saturating_sub(label.len());
        if rows > 1 || crew.is_empty() {
            out.push(format!(
                "{indent}{}{label}{}{:>remaining$}",
                ink[0],
                ink[1],
                fit(&context, remaining)
            ));
        }
        let footer =
            usize::from(!note.is_empty() && rows > out.len() + usize::from(!crew.is_empty()));
        let available = rows - out.len() - footer;
        let height = available.saturating_sub(crew.len().min(4));
        let size = if room >= 16 && height >= 7 {
            Some(if room < 18 || height == 7 {
                0
            } else if room < 22 {
                1
            } else if room < 26 {
                2
            } else {
                3
            })
        } else {
            None
        };
        if let Some(size) = size {
            let width = [16, 18, 22, 26][size];
            let art = self.scene.show(id, run, size, self.still, now);
            for row in art {
                let mut line = " ".repeat((cols - width) / 2);
                for (color, text) in row {
                    line += &ink[*color];
                    line += text
                }
                out.push(line);
            }
            if let Some(due) = self.scene.due {
                wake = Some(wake.map_or(due, |w| w.min(due)))
            }
        } else if height > 0 && room >= 2 {
            out.push(format!("{indent}{}⢞⡳", ink[0]));
        }
        if rows - out.len() - footer > crew.len() && !crew.is_empty() && size.is_some() {
            out.push(String::new())
        }
        let slots = rows - out.len() - footer;
        let count = if slots < crew.len() {
            slots.saturating_sub(1)
        } else {
            crew.len()
        };
        for (key, m) in &crew[..count] {
            let mark = if m.failed {
                "✗"
            } else if m.end.is_some() {
                "✓"
            } else {
                "•"
            };
            let color = if m.failed { 3 } else { 5 + m.color };
            let name = m
                .title
                .as_deref()
                .filter(|s| !s.is_empty())
                .or(m.role.as_deref())
                .unwrap_or(key);
            let mut suffix = if m.full {
                "! full".to_string()
            } else {
                String::new()
            };
            if !m.full
                && m.end.is_none()
                && let Some((n, t)) = m.progress
            {
                let ratio = format!("{n}/{t}");
                if name.width() + ratio.len() + 3 <= room {
                    suffix = ratio
                }
            }
            if room < 3 + suffix.len() {
                out.push(format!(
                    "{indent}{}{}",
                    ink[3],
                    fit(if m.full { "! full" } else { mark }, room)
                ));
                continue;
            }
            let name = fit(
                name,
                room - 2 - suffix.len() - usize::from(!suffix.is_empty()),
            );
            let pad = if suffix.is_empty() {
                0
            } else {
                room - name.width() - 2 - suffix.len()
            };
            out.push(format!(
                "{indent}{}{mark} {name}{}{}{suffix}",
                ink[color],
                " ".repeat(pad),
                ink[if m.full { 3 } else { 1 }]
            ));
        }
        if count < crew.len() && slots > 0 {
            let hidden = &crew[count..];
            let failed = hidden.iter().any(|(_, m)| m.failed);
            let full = hidden.iter().any(|(_, m)| m.full);
            let extra = format!(
                "{}{}+{} more",
                if failed { "✗ " } else { "" },
                if full { "! full " } else { "" },
                hidden.len()
            );
            out.push(format!(
                "{indent}{}{}",
                ink[if failed || full { 3 } else { 1 }],
                fit(&extra, room)
            ));
        }
        if footer != 0 {
            out.push(format!("{indent}{}{}", ink[1], fit(note, room)))
        }
        (out, wake)
    }
}

struct Screen;
impl Drop for Screen {
    fn drop(&mut self) {
        let _ = terminal::disable_raw_mode();
        let _ = io::stdout().write_all(b"\x1b[0m\x1b[?25h\x1b[?1049l");
        let _ = io::stdout().flush();
    }
}
fn patch(old: &[String], next: &[String], clear: bool) -> String {
    use std::fmt::Write;
    let mut bytes = String::new();
    if clear {
        bytes.push_str("\x1b[2J")
    }
    for i in 0..if clear {
        next.len()
    } else {
        next.len().max(old.len())
    } {
        if !clear && old.get(i) == next.get(i) {
            continue;
        }
        let _ = write!(
            bytes,
            "\x1b[{};1H\x1b[2K{}\x1b[0m",
            i + 1,
            next.get(i).map(String::as_str).unwrap_or("")
        );
    }
    bytes
}
enum Update {
    Msg(Value),
    Done(Result<()>),
}
async fn read_stream(
    attach: Option<String>,
    file: Option<String>,
    tx: &mpsc::Sender<Update>,
) -> Result<()> {
    let replay = file.is_some();
    let source: Box<dyn tokio::io::AsyncRead + Unpin + Send> = if let Some(path) = file {
        Box::new(
            tokio::fs::File::open(&path)
                .await
                .with_context(|| format!("cannot open replay {path}"))?,
        )
    } else {
        let mut url = url::Url::parse(&format!("{}/stream?after=0", crate::GARDEN_URL))?;
        if let Some(run) = attach {
            url.query_pairs_mut().append_pair("run", &run);
        }
        let body = crate::client()
            .get(url)
            .send()
            .await?
            .error_for_status()?
            .bytes_stream()
            .map_err(io::Error::other);
        Box::new(tokio_util::io::StreamReader::new(body))
    };
    let mut lines = BufReader::new(source).lines();
    let mut last = None;
    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = serde_json::from_str(&line).context("invalid garden record")?;
        if replay
            && let Some(t) = msg["event"]["recv_ms"].as_i64()
            && let Some(prev) = last.replace(t)
        {
            tokio::time::sleep(Duration::from_millis(
                t.saturating_sub(prev).clamp(0, 1000) as u64
            ))
            .await;
        }
        if tx.send(Update::Msg(msg)).await.is_err() {
            break;
        }
    }
    Ok(())
}
pub async fn garden(attach: Option<String>, file: Option<String>, mut note: String) -> Result<()> {
    use std::env::var;
    let replay = file.is_some();
    let (tx, mut rx) = mpsc::channel(256);
    let filter = attach.clone();
    let source = tokio::spawn(async move {
        let result = read_stream(filter, file, &tx).await;
        let _ = tx.send(Update::Done(result)).await;
    });
    let tty = io::stdin().is_terminal();
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut term = signal(SignalKind::terminate())?;
    let mut hup = signal(SignalKind::hangup())?;
    let _guard = Screen;
    if tty {
        terminal::enable_raw_mode()?
    }
    let mut keys = tty.then(EventStream::new);
    let mut dimensions = terminal::size().unwrap_or((80, 24));
    let mut board = Board::default();
    let rgb = match var("FERN_TRUECOLOR").as_deref() {
        Ok("0") => false,
        Ok("1") => true,
        _ => {
            let names = ["COLORTERM", "TERM", "TERM_PROGRAM"]
                .map(|k| var(k).unwrap_or_default().to_lowercase())
                .join(" ");
            [
                "truecolor",
                "24bit",
                "direct",
                "ghostty",
                "iterm.app",
                "wezterm",
                "vscode",
                "kitty",
                "alacritty",
                "warpterminal",
            ]
            .iter()
            .any(|s| names.contains(s))
        }
    };
    let mut view = View::new(var("FERN_REDUCED_MOTION").as_deref() == Ok("1"), rgb);
    let (frames, mut writer) = watch::channel((0u64, Vec::<String>::new()));
    let mut output = tokio::spawn(async move {
        use tokio::io::AsyncWriteExt;
        let mut out = tokio::io::stdout();
        out.write_all(b"\x1b[?1049h\x1b[?25l").await?;
        let mut last = (0, Vec::new());
        while writer.changed().await.is_ok() {
            let next = writer.borrow_and_update().clone();
            let text = patch(&last.1, &next.1, last.0 != next.0);
            if !text.is_empty() {
                out.write_all(text.as_bytes()).await?;
                out.flush().await?
            }
            last = next;
        }
        Ok::<_, io::Error>(())
    });
    let result=async{
        let mut generation=1;
        let mut ended=false;
        let mut prune=Instant::now()+Duration::from_secs(60);
        loop{
            let ms=crate::now_ms();
            if !replay && Instant::now()>=prune{
                board.runs.retain(|id,r|Some(id)==attach.as_ref() || r.last>ms-DAY);
                prune=Instant::now()+Duration::from_secs(60);
            }
            let (screen,wake)=view.render(&board,attach.as_deref(),dimensions.0.into(),dimensions.1.into(),&note,ms);
            frames.send_replace((generation,screen));
            let deadline=wake.unwrap_or(prune).min(prune);
            tokio::select!{
                _=interrupt.recv()=>break,
                _=term.recv()=>break,
                _=hup.recv()=>break,
                _=frames.closed()=>break,
                _=tokio::time::sleep_until(if replay{wake.unwrap_or_else(||Instant::now()+Duration::from_secs(86400))}else{deadline})=>{},
                event=async{keys.as_mut().unwrap().next().await}, if keys.is_some()=>match event{
                    Some(Ok(Event::Resize(c,r)))=>{dimensions=(c,r);generation+=1;},
                    Some(Ok(Event::Key(k))) if k.code==KeyCode::Char('q') || (k.code==KeyCode::Char('c')&&k.modifiers.contains(KeyModifiers::CONTROL))=>break,
                    Some(Err(e))=>return Err(e.into()),
                    None=>break,
                    _=>{}
                },
                msg=rx.recv(), if !ended=>{
                    let mut update=msg;
                    for i in 0..256 {
                        match update{
                            Some(Update::Msg(row))=>board.apply(&row),
                            Some(Update::Done(r))=>{
                                r?;
                                if !replay{return Ok(())}
                                note="replayed · q to quit".into();ended=true;break
                            }
                            None=>return Ok(()),
                        }
                        if i==255 || rx.is_empty(){break}
                        update=rx.try_recv().ok();
                    }
                }
            }
        }
        Ok::<_,anyhow::Error>(())
    }.await;
    source.abort();
    drop(frames);
    if let Ok(done) = tokio::time::timeout(Duration::from_secs(1), &mut output).await {
        done??
    } else {
        output.abort()
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn fixture() {
        let mut b = Board::default();
        for line in include_str!("../../cli/tests/fixtures/run.jsonl").lines() {
            b.apply(&serde_json::from_str(line).unwrap())
        }
        let r = &b.runs["rfixture"];
        assert_eq!(r.prunes, 1);
        assert_eq!(r.fill, Some(120));
        assert_eq!(r.crew.len(), 2);
        assert!(r.crew.values().all(|m| m.end.is_some() && !m.failed));
        for w in [16, 20, 24, 28, 120] {
            let mut v = View::new(true, true);
            let (s, _) = v.render(&b, None, w, 24, "", 1800000015000);
            assert!(s.iter().any(|r| r.contains("reviewer")));
            assert!(patch(&s, &s, false).is_empty());
            assert!(patch(&s, &s[..1], false).contains("\x1b[2K"));
        }
    }
    #[test]
    fn all_sprite_blocks_fit() {
        for &(lo, hi) in INDEX {
            let reel: Reel = serde_json::from_reader(GzDecoder::new(&SPRITES[lo..hi])).unwrap();
            assert!(!reel.is_empty());
            for (ms, frame) in reel {
                assert!(ms >= 125);
                for row in frame {
                    assert!(
                        [16, 18, 22, 26]
                            .contains(&row.iter().map(|(_, s)| s.width()).sum::<usize>())
                    )
                }
            }
        }
    }
    #[test]
    fn no_escape_in_titles_or_lost_privilege_warning() {
        let mut b = Board::default();
        for i in 0..8 {
            b.apply(&json!({"agent":{"run_id":"a","agent_id":i.to_string(),"title":"a\u{1b}[0ma long worker","access":"full"}}));
            b.apply(&json!({"event":{"run_id":"a","agent_id":i.to_string(),"ts_ms":10,"kind":"agent_start"}}))
        }
        let (s, _) = View::new(true, false).render(&b, None, 20, 3, "", 10);
        assert!(s.iter().any(|r| r.contains("! full")));
        assert!(s.iter().all(|r| !r.contains("a\x1b")));
        assert!(s.last().unwrap().contains("more"))
    }
}
