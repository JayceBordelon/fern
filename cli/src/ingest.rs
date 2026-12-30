use anyhow::{Context, Result, anyhow, bail};
use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};
use flate2::read::MultiGzDecoder;
use serde::Deserialize;
use serde_json::{Number, Value, json};
use sha1::{Digest, Sha1};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read};
use std::sync::{Arc, OnceLock};

const CLAUDE_MAPPING: &str = include_str!("../mappings/claude-code.json");
const CODEX_MAPPING: &str = include_str!("../mappings/codex.json");
const ANTIGRAVITY_MAPPING: &str = include_str!("../mappings/antigravity.json");
const COMMON_KEYS: [&str; 6] = [
    "heldout.auth",
    "service.name",
    "service.version",
    "heldout.run",
    "heldout.agent",
    "error_code",
];
const MAIN: &str = "main";
/// What a later record for a known agent can fill in. A field it omits or sets to null keeps its value.
const LATER_FIELDS: [&str; 8] = [
    "parent_id",
    "task_id",
    "model",
    "effort",
    "effort_source",
    "role",
    "title",
    "access",
];
const DEFAULT_SUBAGENT: &str = "general-purpose";
const PENDING_TTL_MS: i64 = 30_000;
const MAX_GZIP_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Deserialize)]
struct Mapping {
    harness: String,
    family: String,
    service_prefix: String,
    event: String,
    time: Option<String>,
    session: String,
    agent: Option<String>,
    model: String,
    effort: Option<String>,
    #[serde(default)]
    events: HashMap<String, Spec>,
}

#[derive(Clone, Deserialize)]
struct Spec {
    kind: String,
    when: Option<HashMap<String, Vec<String>>>,
    main_when: Option<HashMap<String, Vec<String>>>,
    tokens: Option<Tokens>,
    fill: Option<Vec<String>>,
    window: Option<String>,
    tool: Option<String>,
    duration: Option<String>,
    ok: Option<String>,
    r#ref: Option<String>,
    effort: Option<String>,
}

#[derive(Clone, Deserialize)]
struct Tokens {
    r#in: Option<String>,
    out: Option<String>,
}

#[derive(Clone)]
struct RunState {
    harness: String,
    started_ms: i64,
}

#[derive(Clone)]
struct SessionOwner {
    run: String,
    agent: String,
}

struct Pending {
    kind: String,
    title: String,
    /// The agent that made the call, or `lead`.
    parent: String,
    at: i64,
}

#[derive(Debug)]
struct Record {
    name: String,
    resource: Arc<HashMap<String, Value>>,
    attrs: HashMap<String, Value>,
}

fn mappings() -> &'static [Mapping] {
    static MAPPINGS: OnceLock<Vec<Mapping>> = OnceLock::new();
    MAPPINGS.get_or_init(|| {
        [CLAUDE_MAPPING, CODEX_MAPPING, ANTIGRAVITY_MAPPING]
            .into_iter()
            .map(|source| serde_json::from_str(source).expect("valid bundled harness mapping"))
            .collect()
    })
}

fn allowlist() -> HashSet<String> {
    let mut keys = COMMON_KEYS
        .into_iter()
        .map(str::to_owned)
        .collect::<HashSet<_>>();
    for mapping in mappings() {
        for key in [
            Some(&mapping.event),
            mapping.time.as_ref(),
            Some(&mapping.session),
            mapping.agent.as_ref(),
            Some(&mapping.model),
            mapping.effort.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            keys.insert(key.clone());
        }
        for spec in mapping.events.values() {
            for conditions in [&spec.when, &spec.main_when].into_iter().flatten() {
                keys.extend(conditions.keys().cloned());
            }
            if let Some(tokens) = &spec.tokens {
                keys.extend(tokens.r#in.iter().cloned());
                keys.extend(tokens.out.iter().cloned());
            }
            if let Some(fill) = &spec.fill {
                keys.extend(fill.iter().cloned());
            }
            for key in [
                spec.window.as_ref(),
                spec.duration.as_ref(),
                spec.tool.as_ref(),
                spec.ok.as_ref(),
                spec.r#ref.as_ref(),
                spec.effort.as_ref(),
            ]
            .into_iter()
            .flatten()
            {
                keys.insert(key.clone());
            }
        }
    }
    keys
}

#[derive(Clone, Copy)]
enum FieldValue<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

#[derive(Clone, Copy)]
struct Field<'a> {
    number: u32,
    value: FieldValue<'a>,
}

fn read_varint(input: &[u8], offset: &mut usize) -> Result<u64> {
    let mut result = 0u64;
    for index in 0..10 {
        let byte = *input
            .get(*offset)
            .ok_or_else(|| anyhow!("truncated protobuf varint"))?;
        *offset += 1;
        if index == 9 && byte > 1 {
            bail!("invalid protobuf varint");
        }
        result |= u64::from(byte & 0x7f) << (index * 7);
        if byte & 0x80 == 0 {
            return Ok(result);
        }
    }
    bail!("invalid protobuf varint")
}

fn fields(input: &[u8]) -> Result<Vec<Field<'_>>> {
    let mut result = Vec::new();
    let mut offset = 0;
    while offset < input.len() {
        let key = read_varint(input, &mut offset)?;
        let number = u32::try_from(key >> 3).context("invalid protobuf field number")?;
        let wire = (key & 7) as u8;
        if number == 0 {
            bail!("invalid protobuf field number 0");
        }
        let value = match wire {
            0 => FieldValue::Varint(read_varint(input, &mut offset)?),
            1 => {
                let end = offset
                    .checked_add(8)
                    .ok_or_else(|| anyhow!("field overflow"))?;
                let bytes = input
                    .get(offset..end)
                    .ok_or_else(|| anyhow!("truncated protobuf fixed64"))?;
                offset = end;
                FieldValue::Bytes(bytes)
            }
            2 => {
                let len = usize::try_from(read_varint(input, &mut offset)?)
                    .context("protobuf length is too large")?;
                let end = offset
                    .checked_add(len)
                    .ok_or_else(|| anyhow!("field overflow"))?;
                let bytes = input
                    .get(offset..end)
                    .ok_or_else(|| anyhow!("truncated protobuf field"))?;
                offset = end;
                FieldValue::Bytes(bytes)
            }
            5 => {
                let end = offset
                    .checked_add(4)
                    .ok_or_else(|| anyhow!("field overflow"))?;
                let bytes = input
                    .get(offset..end)
                    .ok_or_else(|| anyhow!("truncated protobuf fixed32"))?;
                offset = end;
                FieldValue::Bytes(bytes)
            }
            _ => bail!("unsupported protobuf wire type {wire}"),
        };
        result.push(Field { number, value });
    }
    Ok(result)
}

fn submessages<'a>(all: &[Field<'a>], number: u32) -> Result<Vec<Vec<Field<'a>>>> {
    all.iter()
        .filter(|field| field.number == number)
        .map(|field| match field.value {
            FieldValue::Bytes(bytes) => fields(bytes),
            FieldValue::Varint(_) => bail!("expected protobuf message"),
        })
        .collect()
}

fn string_field<'a>(all: &[Field<'a>], number: u32) -> Result<Option<String>> {
    let Some(field) = all.iter().find(|field| field.number == number) else {
        return Ok(None);
    };
    let FieldValue::Bytes(bytes) = field.value else {
        bail!("expected protobuf string");
    };
    Ok(Some(String::from_utf8_lossy(bytes).into_owned()))
}

fn any_value(all: &[Field<'_>]) -> Result<Option<Value>> {
    for field in all {
        match (field.number, field.value) {
            (1, FieldValue::Bytes(bytes)) => {
                return Ok(Some(Value::String(
                    String::from_utf8_lossy(bytes).into_owned(),
                )));
            }
            (2, FieldValue::Varint(value)) => return Ok(Some(Value::Bool(value != 0))),
            (3, FieldValue::Varint(value)) => {
                return Ok(json_number(value as i64 as f64).map(Value::Number));
            }
            (4, FieldValue::Bytes(bytes)) if bytes.len() == 8 => {
                let value = f64::from_le_bytes(bytes.try_into().expect("eight bytes"));
                return Ok(json_number(value).map(Value::Number));
            }
            (1..=4, _) => bail!("invalid OTLP AnyValue encoding"),
            _ => {}
        }
    }
    Ok(None)
}

fn proto_attrs(
    all: &[Field<'_>],
    number: u32,
    keep: &HashSet<String>,
) -> Result<HashMap<String, Value>> {
    let mut output = HashMap::new();
    for pair in submessages(all, number)? {
        let Some(key) = string_field(&pair, 1)? else {
            continue;
        };
        if !keep.contains(&key) {
            continue;
        }
        let Some(value) = submessages(&pair, 2)?.into_iter().next() else {
            continue;
        };
        if let Some(value) = any_value(&value)? {
            output.insert(key, value);
        }
    }
    Ok(output)
}

fn event_name(input: &str) -> bool {
    !input.is_empty()
        && input.len() <= 64
        && input
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_.".contains(&byte))
}

fn proto_records(input: &[u8], keep: &HashSet<String>) -> Result<Vec<Record>> {
    let mut output = Vec::new();
    for resource_logs in submessages(&fields(input)?, 1)? {
        let resource = match submessages(&resource_logs, 1)?.into_iter().next() {
            Some(resource) => proto_attrs(&resource, 1, keep)?,
            None => HashMap::new(),
        };
        let resource = Arc::new(resource);
        for scope_logs in submessages(&resource_logs, 2)? {
            for item in submessages(&scope_logs, 2)? {
                let mut name = string_field(&item, 12)?.unwrap_or_default();
                if name.is_empty()
                    && let Some(body) = submessages(&item, 5)?.into_iter().next()
                    && let Some(body) = body.iter().find(|field| field.number == 1)
                    && let FieldValue::Bytes(bytes) = body.value
                    && bytes.len() <= 64
                {
                    let candidate = String::from_utf8_lossy(bytes).into_owned();
                    if event_name(&candidate) {
                        name = candidate;
                    }
                }
                output.push(Record {
                    name,
                    resource: resource.clone(),
                    attrs: proto_attrs(&item, 6, keep)?,
                });
            }
        }
    }
    Ok(output)
}

fn text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(value) => value.as_f64(),
        Value::String(value) if decimal_number(value) => value.parse().ok(),
        _ => None,
    }
}

fn json_number(value: f64) -> Option<Number> {
    if !value.is_finite() {
        return None;
    }
    if value.fract() == 0.0 && value >= i64::MIN as f64 && value < i64::MAX as f64 {
        Some(Number::from(value as i64))
    } else {
        Number::from_f64(value)
    }
}

fn decimal_number(value: &str) -> bool {
    let digits = value.strip_prefix('-').unwrap_or(value);
    let (whole, fraction) = match digits.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (digits, None),
    };
    !whole.is_empty()
        && whole.bytes().all(|byte| byte.is_ascii_digit())
        && fraction.is_none_or(|fraction| {
            !fraction.is_empty() && fraction.bytes().all(|byte| byte.is_ascii_digit())
        })
}

fn flag(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Bool(true)) => Some(1),
        Some(Value::Bool(false)) => Some(0),
        Some(Value::String(value)) if value == "true" => Some(1),
        Some(Value::String(value)) if value == "false" => Some(0),
        _ => None,
    }
}

fn matches(
    attrs: &HashMap<String, Value>,
    conditions: Option<&HashMap<String, Vec<String>>>,
) -> bool {
    conditions.is_none_or(|conditions| {
        conditions.iter().all(|(key, allowed)| {
            let value = attrs.get(key).map_or("".to_owned(), |value| match value {
                Value::String(value) => value.clone(),
                _ => value.to_string(),
            });
            allowed.iter().any(|candidate| candidate == &value)
        })
    })
}

fn js_number(value: &Number) -> String {
    let number = value.as_f64().expect("JSON number is finite");
    if number == 0.0 {
        return "0".to_owned();
    }
    let negative = number.is_sign_negative();
    let raw = number.abs().to_string();
    let (mantissa, exponent) = raw
        .split_once('e')
        .or_else(|| raw.split_once('E'))
        .map_or((raw.as_str(), 0), |(mantissa, exponent)| {
            (mantissa, exponent.parse::<i32>().expect("valid exponent"))
        });
    let decimal_at = mantissa.find('.').unwrap_or(mantissa.len()) as i32;
    let mut digits = mantissa
        .bytes()
        .filter(|byte| *byte != b'.')
        .map(char::from)
        .collect::<String>();
    let leading = digits.bytes().take_while(|byte| *byte == b'0').count();
    digits.drain(..leading);
    let decimal_at = decimal_at + exponent - leading as i32;
    while digits.len() > 1 && digits.ends_with('0') {
        digits.pop();
    }
    let absolute = number.abs();
    let mut formatted = if (1e-6..1e21).contains(&absolute) {
        if decimal_at <= 0 {
            format!("0.{}{}", "0".repeat((-decimal_at) as usize), digits)
        } else if decimal_at as usize >= digits.len() {
            format!(
                "{}{}",
                digits,
                "0".repeat(decimal_at as usize - digits.len())
            )
        } else {
            format!(
                "{}.{}",
                &digits[..decimal_at as usize],
                &digits[decimal_at as usize..]
            )
        }
    } else {
        let exponent = decimal_at - 1;
        let fraction = &digits[1..];
        let sign = if exponent >= 0 { "+" } else { "" };
        if fraction.is_empty() {
            format!("{}e{}{}", &digits[..1], sign, exponent)
        } else {
            format!("{}.{}e{}{}", &digits[..1], fraction, sign, exponent)
        }
    };
    if negative {
        formatted.insert(0, '-');
    }
    formatted
}

fn json_stringify(value: &Value, output: &mut String) {
    match value {
        Value::Null => output.push_str("null"),
        Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
        Value::Number(value) => output.push_str(&js_number(value)),
        Value::String(value) => {
            output.push_str(&serde_json::to_string(value).expect("string serializes"));
        }
        Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                json_stringify(value, output);
            }
            output.push(']');
        }
        Value::Object(values) => {
            output.push('{');
            for (index, (key, value)) in values.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key).expect("key serializes"));
                output.push(':');
                json_stringify(value, output);
            }
            output.push('}');
        }
    }
}

fn hash(value: &Value) -> String {
    let mut json = String::new();
    json_stringify(value, &mut json);
    let digest = Sha1::digest(json.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn clean_title(value: Option<&Value>) -> Option<String> {
    let value = value?.as_str()?;
    let title = value.split_whitespace().collect::<Vec<_>>().join(" ");
    (!title.is_empty()).then_some(title)
}

fn identifier(value: &str) -> bool {
    let mut bytes = value.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphanumeric())
        && value.len() <= 128
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_.:[]-".contains(&byte))
}

fn timestamp(value: Option<&Value>, recv: i64) -> i64 {
    let Some(value) = value.and_then(Value::as_str) else {
        return recv;
    };
    if let Ok(date) = DateTime::parse_from_rfc3339(value) {
        return date.timestamp_millis();
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"] {
        if let Ok(date) = NaiveDateTime::parse_from_str(value, format) {
            return Utc.from_utc_datetime(&date).timestamp_millis();
        }
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|date| Utc.from_utc_datetime(&date).timestamp_millis())
        .unwrap_or(recv)
}

#[expect(clippy::too_many_arguments)]
fn blank_event(
    run_id: &str,
    agent_id: &str,
    session_id: &str,
    harness: &str,
    kind: &str,
    ts_ms: i64,
    recv_ms: i64,
    dkey: String,
) -> Value {
    json!({
        "run_id": run_id,
        "agent_id": agent_id,
        "session_id": session_id,
        "harness": harness,
        "kind": kind,
        "ts_ms": ts_ms,
        "recv_ms": recv_ms,
        "dkey": dkey,
        "tool": null,
        "ok": null,
        "tok_in": null,
        "tok_out": null,
        "fill_pm": null,
    })
}

/// Parse untrusted wire data before acquiring the live event log.
pub(crate) struct Decoded(Vec<Record>);

impl Decoded {
    pub(crate) fn authorized(&self, key: &str) -> bool {
        !self.0.is_empty()
            && self.0.iter().all(|record| {
                record.resource.get("heldout.auth").and_then(Value::as_str) == Some(key)
            })
    }
}

pub(crate) fn decode_logs(bytes: &[u8], gzip: bool) -> Result<Decoded> {
    static KEEP: OnceLock<HashSet<String>> = OnceLock::new();
    let raw = if gzip {
        let mut decoder = MultiGzDecoder::new(Cursor::new(bytes));
        let mut raw = Vec::new();
        decoder
            .by_ref()
            .take((MAX_GZIP_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .context("decompressing OTLP gzip body")?;
        if raw.len() > MAX_GZIP_BYTES {
            bail!("OTLP gzip body exceeds 64 MiB");
        }
        Cow::Owned(raw)
    } else {
        Cow::Borrowed(bytes)
    };
    proto_records(&raw, KEEP.get_or_init(allowlist)).map(Decoded)
}

pub struct Ingest {
    windows: HashMap<String, i64>,
    sessions: HashMap<String, SessionOwner>,
    runs: HashMap<String, RunState>,
    run_order: Vec<String>,
    agents: HashMap<String, Value>,
    driver_versions: HashMap<String, String>,
    last_event_ms: HashMap<String, i64>,
    last_window: HashMap<String, f64>,
    pending: HashMap<String, Vec<Pending>>,
    worker_events: u64,
}

impl Ingest {
    pub fn new(windows: HashMap<String, i64>) -> Self {
        Self {
            windows,
            sessions: HashMap::new(),
            runs: HashMap::new(),
            run_order: Vec::new(),
            agents: HashMap::new(),
            driver_versions: HashMap::new(),
            last_event_ms: HashMap::new(),
            last_window: HashMap::new(),
            pending: HashMap::new(),
            worker_events: 0,
        }
    }

    fn run(&mut self, out: &mut Vec<Value>, run_id: &str, harness: Option<&str>, now: i64) {
        let was = self.runs.get(run_id).cloned();
        let next_harness = harness
            .map(str::to_owned)
            .or_else(|| was.as_ref().map(|run| run.harness.clone()))
            .unwrap_or_else(|| "unknown".to_owned());
        let next = RunState {
            harness: next_harness.clone(),
            started_ms: was.as_ref().map_or(now, |run| run.started_ms),
        };
        if was.as_ref().is_some_and(|run| run.harness == next_harness) {
            return;
        }
        if was.is_none() {
            self.run_order.push(run_id.to_owned());
        }
        self.runs.insert(run_id.to_owned(), next.clone());
        out.push(json!({"run": {
            "run_id": run_id,
            "harness": next.harness,
            "started_ms": next.started_ms,
        }}));
    }

    fn note_event(&mut self, run_id: &str, ts_ms: i64) {
        self.last_event_ms
            .entry(run_id.to_owned())
            .and_modify(|previous| *previous = (*previous).max(ts_ms))
            .or_insert(ts_ms);
    }

    #[expect(clippy::too_many_arguments)]
    fn hook_event(
        &mut self,
        out: &mut Vec<Value>,
        run_id: &str,
        session: &str,
        name: &str,
        kind: &str,
        agent_id: &str,
        recv: i64,
        ok: Option<i64>,
    ) {
        self.note_event(run_id, recv);
        let dkey = hash(&json!([run_id, session, name, agent_id, recv]));
        let mut event = blank_event(
            run_id,
            agent_id,
            session,
            "claude-code",
            kind,
            recv,
            recv,
            dkey,
        );
        if let Some(ok) = ok {
            event["ok"] = json!(ok);
        }
        out.push(json!({"event": event}));
    }

    fn agent(&mut self, out: &mut Vec<Value>, next: Value) {
        let Some(run_id) = next.get("run_id").and_then(Value::as_str) else {
            return;
        };
        let Some(agent_id) = next.get("agent_id").and_then(Value::as_str) else {
            return;
        };
        let key = agent_key(run_id, agent_id);
        let Some(was) = self.agents.get(&key) else {
            self.agents.insert(key, next.clone());
            out.push(json!({"agent": next}));
            return;
        };
        let mut merged = was.clone();
        for field in LATER_FIELDS {
            if let Some(value) = next.get(field).filter(|value| !value.is_null()) {
                merged[field] = value.clone();
            }
        }
        if LATER_FIELDS
            .iter()
            .all(|field| was.get(*field) == merged.get(*field))
        {
            return;
        }
        self.agents.insert(key, merged.clone());
        out.push(json!({"agent": merged}));
    }

    fn record(&mut self, record: Record, recv: i64) -> Vec<Value> {
        let mut out = Vec::new();
        let Some(service_name) = text(record.resource.get("service.name")) else {
            return out;
        };
        let Some(mapping) = mappings()
            .iter()
            .find(|mapping| service_name.starts_with(&mapping.service_prefix))
        else {
            return out;
        };
        let name = text(record.attrs.get(&mapping.event)).unwrap_or(&record.name);
        let Some(spec) = mapping.events.get(name) else {
            return out;
        };
        let Some(session) = text(record.attrs.get(&mapping.session)) else {
            return out;
        };
        if !matches(&record.attrs, spec.when.as_ref()) {
            return out;
        }
        let subagent = mapping
            .agent
            .as_ref()
            .and_then(|key| text(record.attrs.get(key)));
        let launch = text(record.resource.get("heldout.run"));
        let owner = self.sessions.get(session);
        let known = if launch.is_some_and(|launch| owner.is_none_or(|owner| launch != owner.run)) {
            None
        } else {
            owner
        };
        let run_id = known
            .map(|owner| owner.run.as_str())
            .or(launch)
            .unwrap_or(session)
            .to_owned();
        let worker = text(record.resource.get("heldout.agent"));
        let agent_id = subagent
            .or(worker)
            .or_else(|| known.map(|owner| owner.agent.as_str()))
            .unwrap_or(MAIN)
            .to_owned();
        if agent_id == MAIN && !matches(&record.attrs, spec.main_when.as_ref()) {
            return out;
        }
        if known.is_none()
            || worker.is_some_and(|worker| known.is_some_and(|known| worker != known.agent))
        {
            self.sessions.insert(
                session.to_owned(),
                SessionOwner {
                    run: run_id.clone(),
                    agent: worker.unwrap_or(MAIN).to_owned(),
                },
            );
        }
        if agent_id == MAIN {
            self.run(&mut out, &run_id, Some(&mapping.harness), recv);
        }
        let model = text(record.attrs.get(&mapping.model));
        let effort_key = spec.effort.as_deref().or(mapping.effort.as_deref());
        let effort = effort_key.and_then(|key| text(record.attrs.get(key)));
        self.agent(
            &mut out,
            json!({
                "run_id": run_id,
                "agent_id": agent_id,
                "role": null,
                "title": null,
                "family": mapping.family,
                "model": model,
                "effort": effort,
                "access": null,
                "first_ms": recv,
            }),
        );

        let stamp = mapping.time.as_ref().and_then(|key| record.attrs.get(key));
        let mut sorted_attrs = record.attrs.iter().collect::<Vec<_>>();
        sorted_attrs.sort_by(|(left, _), (right, _)| left.cmp(right));
        let attrs = sorted_attrs
            .into_iter()
            .map(|(key, value)| json!([key, value]))
            .collect::<Vec<_>>();
        let ref_value = spec
            .r#ref
            .as_ref()
            .and_then(|key| record.attrs.get(key))
            .cloned()
            .unwrap_or(Value::Null);
        let dkey = hash(&json!([
            run_id,
            agent_id,
            mapping.harness,
            session,
            name,
            stamp.cloned().unwrap_or(Value::Null),
            ref_value,
            attrs,
        ]));
        let ts_ms = timestamp(stamp, recv);
        let mut event = blank_event(
            &run_id,
            &agent_id,
            session,
            &mapping.harness,
            &spec.kind,
            ts_ms,
            recv,
            dkey,
        );
        let object = event.as_object_mut().expect("event object");
        let token_in_key = spec
            .tokens
            .as_ref()
            .and_then(|tokens| tokens.r#in.as_deref())
            .unwrap_or("");
        let token_out_key = spec
            .tokens
            .as_ref()
            .and_then(|tokens| tokens.out.as_deref())
            .unwrap_or("");
        object.insert(
            "tok_in".to_owned(),
            number(record.attrs.get(token_in_key))
                .and_then(json_number)
                .map(Value::Number)
                .unwrap_or(Value::Null),
        );
        object.insert(
            "tok_out".to_owned(),
            number(record.attrs.get(token_out_key))
                .and_then(json_number)
                .map(Value::Number)
                .unwrap_or(Value::Null),
        );
        object.insert(
            "tool".to_owned(),
            spec.tool
                .as_ref()
                .and_then(|key| text(record.attrs.get(key)))
                .map(|value| Value::String(value.to_owned()))
                .unwrap_or(Value::Null),
        );
        let event_ok = spec.ok.as_ref().and_then(|key| flag(record.attrs.get(key)));
        object.insert(
            "ok".to_owned(),
            event_ok.map_or(Value::Null, |value| json!(value)),
        );
        if let Some(duration) = spec
            .duration
            .as_ref()
            .and_then(|key| number(record.attrs.get(key)))
            .filter(|duration| duration.is_finite() && *duration >= 0.0)
            .and_then(json_number)
        {
            object.insert("duration_ms".to_owned(), Value::Number(duration));
        }
        let version = text(record.resource.get("service.version"))
            .filter(|version| identifier(version))
            .map(str::to_owned);
        object.insert(
            "harness_version".to_owned(),
            version.clone().map(Value::String).unwrap_or(Value::Null),
        );
        if agent_id == MAIN
            && let Some(version) = version
        {
            self.driver_versions.insert(run_id.clone(), version);
        }
        let error_code = if event_ok == Some(0) {
            text(record.attrs.get("error_code")).filter(|code| {
                [
                    "permission_denied",
                    "missing_dependency",
                    "invalid_arguments",
                    "test_failed",
                    "rate_limited",
                    "context_exhausted",
                    "timeout",
                    "provider_error",
                    "unknown",
                ]
                .contains(code)
            })
        } else {
            None
        };
        object.insert(
            "error_code".to_owned(),
            error_code
                .map(|code| Value::String(code.to_owned()))
                .unwrap_or(Value::Null),
        );
        let reported = spec
            .window
            .as_ref()
            .and_then(|key| number(record.attrs.get(key)));
        if let Some(reported) = reported {
            self.last_window.insert(session.to_owned(), reported);
        }
        let window = reported
            .or_else(|| self.last_window.get(session).copied())
            .or_else(|| model.and_then(|model| self.windows.get(model).map(|value| *value as f64)));
        if let (Some(fill), Some(window)) = (&spec.fill, window.filter(|window| *window > 0.0)) {
            let used = fill
                .iter()
                .filter_map(|key| number(record.attrs.get(key)))
                .sum::<f64>();
            let fill_pm = (1000.0 * used / window + 0.5).floor();
            if let Some(fill_pm) = json_number(fill_pm) {
                object.insert("fill_pm".to_owned(), Value::Number(fill_pm));
            }
        }
        self.note_event(&run_id, ts_ms);
        out.push(json!({"event": event}));
        out
    }

    #[cfg(test)]
    fn logs(&mut self, bytes: &[u8], encoding: &str, recv: i64) -> Result<Vec<Value>> {
        Ok(self.apply_logs(decode_logs(bytes, encoding == "gzip")?, recv))
    }

    pub(crate) fn apply_logs(&mut self, records: Decoded, recv: i64) -> Vec<Value> {
        records
            .0
            .into_iter()
            .flat_map(|record| self.record(record, recv))
            .collect()
    }

    #[cfg(test)]
    fn hook(&mut self, body: &Value, run: Option<&str>, recv: i64) -> Result<Vec<Value>> {
        self.hook_from(body, run, None, recv)
    }

    /// `worker` names the Heldout agent whose Claude process ran the hook. The Orchestrator has none.
    pub fn hook_from(
        &mut self,
        body: &Value,
        run: Option<&str>,
        worker: Option<&str>,
        recv: i64,
    ) -> Result<Vec<Value>> {
        let session = body.get("session_id").and_then(Value::as_str);
        let name = body.get("hook_event_name").and_then(Value::as_str);
        let (Some(session), Some(name)) = (session, name) else {
            bail!("hook post without session_id or hook_event_name");
        };
        let mut out = Vec::new();
        if name == "PreToolUse" {
            if body
                .get("tool_name")
                .and_then(Value::as_str)
                .is_some_and(|tool| tool == "Agent" || tool == "Task")
            {
                let parent = body
                    .get("agent_id")
                    .and_then(Value::as_str)
                    .filter(|agent| !agent.is_empty())
                    .or(worker)
                    .unwrap_or("lead");
                self.note_pending(session, body.get("tool_input"), parent, recv);
            }
            return Ok(out);
        }
        let launch = run.filter(|run| !run.is_empty());
        let owner = self.sessions.get(session);
        let known = if launch.is_some_and(|launch| owner.is_none_or(|owner| launch != owner.run)) {
            None
        } else {
            owner
        };
        let run_id = known
            .map(|owner| owner.run.as_str())
            .or(launch)
            .unwrap_or(session)
            .to_owned();
        if known.is_none() {
            self.sessions.insert(
                session.to_owned(),
                SessionOwner {
                    run: run_id.clone(),
                    agent: worker.unwrap_or(MAIN).to_owned(),
                },
            );
        }
        let subagent = body
            .get("agent_id")
            .and_then(Value::as_str)
            .filter(|agent| !agent.is_empty());
        // A worker's own process is not the Orchestrator and leaves the run as it is.
        if worker.is_none() {
            self.run(&mut out, &run_id, Some("claude-code"), recv);
            self.agent(
                &mut out,
                json!({
                    "run_id": run_id,
                    "agent_id": MAIN,
                    "role": null,
                    "title": null,
                    "family": "anthropic",
                    "model": null,
                    "effort": null,
                    "access": null,
                    "first_ms": recv,
                }),
            );
        }
        if name == "SessionStart" && body.get("source").and_then(Value::as_str) == Some("clear") {
            self.hook_event(&mut out, &run_id, session, name, "clear", MAIN, recv, None);
        } else if name == "SubagentStart" {
            if let Some(subagent) = subagent {
                let role = body
                    .get("agent_type")
                    .and_then(Value::as_str)
                    .filter(|role| !role.is_empty())
                    .map(str::to_owned);
                let pending = self.take_pending(session, role.as_deref(), recv);
                let (pending, parent) = pending.unzip();
                let parent = parent.unwrap_or_else(|| worker.unwrap_or("lead").to_owned());
                let title = clean_title(body.get("description")).or(pending);
                self.agent(
                    &mut out,
                    json!({
                        "run_id": run_id,
                        "agent_id": subagent,
                        "role": role,
                        "title": title,
                        "parent_id": parent,
                        "family": "anthropic",
                        "model": null,
                        "effort": null,
                        "access": null,
                        "first_ms": recv,
                    }),
                );
                self.hook_event(
                    &mut out,
                    &run_id,
                    session,
                    name,
                    "agent_start",
                    subagent,
                    recv,
                    None,
                );
            }
        } else if name == "SubagentStop"
            && let Some(subagent) = subagent
        {
            self.hook_event(
                &mut out,
                &run_id,
                session,
                name,
                "agent_end",
                subagent,
                recv,
                Some(1),
            );
        }
        Ok(out)
    }

    fn note_pending(&mut self, session: &str, input: Option<&Value>, parent: &str, now: i64) {
        let Some(title) = input.and_then(|input| clean_title(input.get("description"))) else {
            return;
        };
        let kind = input
            .and_then(|input| input.get("subagent_type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|kind| !kind.is_empty())
            .unwrap_or(DEFAULT_SUBAGENT)
            .to_owned();
        let pending = self.pending.entry(session.to_owned()).or_default();
        pending.retain(|entry| now.saturating_sub(entry.at) <= PENDING_TTL_MS);
        pending.push(Pending {
            kind,
            title,
            parent: parent.to_owned(),
            at: now,
        });
    }

    /// The title and parent noted by the call that spawned a subagent.
    fn take_pending(
        &mut self,
        session: &str,
        role: Option<&str>,
        now: i64,
    ) -> Option<(String, String)> {
        let entries = self.pending.get_mut(session)?;
        entries.retain(|entry| now.saturating_sub(entry.at) <= PENDING_TTL_MS);
        let wanted = role.unwrap_or(DEFAULT_SUBAGENT);
        let mut index = entries.iter().position(|entry| entry.kind == wanted);
        if index.is_none() && role.is_none() && !entries.is_empty() {
            index = Some(0);
        }
        let title = index.map(|index| {
            let entry = entries.remove(index);
            (entry.title, entry.parent)
        });
        if entries.is_empty() {
            self.pending.remove(session);
        }
        title
    }

    pub fn retitle(&mut self, run: &str, id: &str, title: &str) -> Vec<Value> {
        let Some(title) = clean_title(Some(&Value::String(title.to_owned()))) else {
            return Vec::new();
        };
        let key = agent_key(run, id);
        let Some(was) = self.agents.get(&key) else {
            return Vec::new();
        };
        if was.get("title").and_then(Value::as_str) == Some(&title) {
            return Vec::new();
        }
        let mut next = was.clone();
        next["title"] = Value::String(title);
        self.agents.insert(key, next.clone());
        vec![json!({"agent": next})]
    }

    pub fn worker_start(&mut self, agent: Value, harness: &str, now: i64) -> Vec<Value> {
        let Some(run_id) = agent.get("run_id").and_then(Value::as_str) else {
            return Vec::new();
        };
        let Some(agent_id) = agent.get("agent_id").and_then(Value::as_str) else {
            return Vec::new();
        };
        let run_id = run_id.to_owned();
        let agent_id = agent_id.to_owned();
        let mut out = Vec::new();
        self.run(&mut out, &run_id, None, now);
        self.agent(&mut out, agent);
        self.note_event(&run_id, now);
        let event_id = self.worker_events;
        self.worker_events += 1;
        let dkey = hash(&json!(["worker", run_id, agent_id, now, event_id]));
        let event = blank_event(
            &run_id,
            &agent_id,
            "",
            harness,
            "agent_start",
            now,
            now,
            dkey,
        );
        out.push(json!({"event": event}));
        out
    }

    pub fn worker_session(&mut self, run: &str, id: &str, session: &str) {
        self.sessions.insert(
            session.to_owned(),
            SessionOwner {
                run: run.to_owned(),
                agent: id.to_owned(),
            },
        );
    }

    pub fn worker_end(
        &mut self,
        run: &str,
        id: &str,
        harness: &str,
        error_code: Option<&'static str>,
        now: i64,
    ) -> Vec<Value> {
        self.note_event(run, now);
        let event_id = self.worker_events;
        self.worker_events += 1;
        let dkey = hash(&json!(["worker-end", run, id, now, event_id]));
        let mut event = blank_event(run, id, "", harness, "agent_end", now, now, dkey);
        event["ok"] = json!(i64::from(error_code.is_none()));
        event["error_code"] = json!(error_code);
        vec![json!({"event": event})]
    }

    pub fn prune(&mut self, now: i64, expired: &HashSet<String>) {
        for run in expired {
            self.runs.remove(run);
            self.last_event_ms.remove(run);
            self.driver_versions.remove(run);
        }
        self.run_order.retain(|run| !expired.contains(run));
        self.agents.retain(|_, agent| {
            !agent
                .get("run_id")
                .and_then(Value::as_str)
                .is_some_and(|run| expired.contains(run))
        });
        let expired_sessions = self
            .sessions
            .iter()
            .filter(|(_, owner)| expired.contains(&owner.run))
            .map(|(session, _)| session.clone())
            .collect::<Vec<_>>();
        for session in expired_sessions {
            self.sessions.remove(&session);
            self.last_window.remove(&session);
        }
        self.pending.retain(|_, entries| {
            entries.retain(|entry| now.saturating_sub(entry.at) <= PENDING_TTL_MS);
            !entries.is_empty()
        });
    }

    pub fn has_agent(&self, run: &str, id: &str) -> bool {
        self.agents.contains_key(&agent_key(run, id))
    }

    pub fn live_runs(&self) -> Vec<Value> {
        self.run_order
            .iter()
            .filter_map(|run_id| {
                let run = self.runs.get(run_id)?;
                let main = self.agents.get(&agent_key(run_id, MAIN));
                let model = main
                    .and_then(|agent| agent.get("model"))
                    .cloned()
                    .unwrap_or(Value::Null);
                Some(json!({
                    "run_id": run_id,
                    "harness": run.harness,
                    "model": model,
                    "last_ms": self.last_event_ms.get(run_id).copied().unwrap_or(run.started_ms),
                }))
            })
            .collect()
    }

    pub fn driver_of(&self, run: &str) -> Value {
        let run_state = self.runs.get(run);
        let main = self.agents.get(&agent_key(run, MAIN));
        if run_state.is_none() && main.is_none() {
            return Value::Null;
        }
        let harness = run_state.and_then(|run| match run.harness.as_str() {
            "claude" | "claude-code" => Some("claude"),
            "codex" => Some("codex"),
            "agy" | "antigravity" => Some("agy"),
            _ => None,
        });
        json!({
            "harness": harness,
            "harness_version": self.driver_versions.get(run),
            "model": main.and_then(|agent| agent.get("model")).cloned().unwrap_or(Value::Null),
            "effort": main.and_then(|agent| agent.get("effort")).cloned().unwrap_or(Value::Null),
        })
    }
}

fn agent_key(run: &str, agent: &str) -> String {
    format!("{run}/{agent}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn varint(mut value: u64) -> Vec<u8> {
        let mut bytes = Vec::new();
        while value >= 0x80 {
            bytes.push((value as u8) | 0x80);
            value >>= 7;
        }
        bytes.push(value as u8);
        bytes
    }

    fn bytes_field(number: u32, value: &[u8]) -> Vec<u8> {
        let mut bytes = varint(u64::from(number << 3 | 2));
        bytes.extend(varint(value.len() as u64));
        bytes.extend(value);
        bytes
    }

    fn string_field(number: u32, value: &str) -> Vec<u8> {
        bytes_field(number, value.as_bytes())
    }

    fn int_field(number: u32, value: i64) -> Vec<u8> {
        let mut bytes = varint(u64::from(number << 3));
        bytes.extend(varint(value as u64));
        bytes
    }

    fn string_pair(key: &str, value: &str) -> Vec<u8> {
        let any = string_field(1, value);
        let mut pair = string_field(1, key);
        pair.extend(bytes_field(2, &any));
        pair
    }

    fn int_pair(key: &str, value: i64) -> Vec<u8> {
        let any = int_field(3, value);
        let mut pair = string_field(1, key);
        pair.extend(bytes_field(2, &any));
        pair
    }

    fn attr_string(key: &str, value: &str) -> Vec<u8> {
        bytes_field(1, &string_pair(key, value))
    }

    fn log_attr_string(key: &str, value: &str) -> Vec<u8> {
        bytes_field(6, &string_pair(key, value))
    }

    fn log_attr_int(key: &str, value: i64) -> Vec<u8> {
        bytes_field(6, &int_pair(key, value))
    }

    fn log_record(name: Option<&str>, attrs: Vec<Vec<u8>>, body: Option<&str>) -> Vec<u8> {
        let mut item = Vec::new();
        if let Some(name) = name {
            item.extend(string_field(12, name));
        }
        if let Some(body) = body {
            item.extend(bytes_field(5, &string_field(1, body)));
        }
        for attr in attrs {
            item.extend(attr);
        }
        item
    }

    fn request(resource_attrs: Vec<Vec<u8>>, records: Vec<Vec<u8>>) -> Vec<u8> {
        let mut resource = Vec::new();
        for attr in resource_attrs {
            resource.extend(attr);
        }
        let mut scope = Vec::new();
        for record in records {
            scope.extend(bytes_field(2, &record));
        }
        let mut resource_logs = bytes_field(1, &resource);
        resource_logs.extend(bytes_field(2, &scope));
        bytes_field(1, &resource_logs)
    }

    fn claude_record() -> Vec<u8> {
        let record = log_record(
            Some(""),
            vec![
                log_attr_string("event.name", "api_request"),
                log_attr_string("event.timestamp", "2027-01-15T08:00:00.000Z"),
                log_attr_string("session.id", "session-1"),
                log_attr_string("model", "claude-opus-5-5"),
                log_attr_string("effort", "high"),
                log_attr_string("query_source", "repl_main_thread"),
                log_attr_int("input_tokens", 10),
                log_attr_int("output_tokens", 20),
                log_attr_int("cache_read_tokens", 49_990),
                log_attr_int("context_window_size", 200_000),
                log_attr_string("prompt", "private prompt"),
            ],
            Some("api_request"),
        );
        request(
            vec![
                attr_string("service.name", "claude-code"),
                attr_string("service.version", "2.1.352"),
                attr_string("heldout.run", "run-1"),
                attr_string("user.email", "private@example.test"),
            ],
            vec![record],
        )
    }

    fn events(messages: &[Value]) -> Vec<&Value> {
        messages
            .iter()
            .filter_map(|message| message.get("event"))
            .collect()
    }

    fn agents(messages: &[Value]) -> Vec<&Value> {
        messages
            .iter()
            .filter_map(|message| message.get("agent"))
            .collect()
    }

    #[test]
    fn otlp_allowlist_body_filter_and_dedupe_match_harness_mapping() {
        let payload = claude_record();
        let mut ingest = Ingest::new(HashMap::new());
        let output = ingest.logs(&payload, "", 1_800_000_000_000).unwrap();
        assert_eq!(output[0]["run"]["harness"], "claude-code");
        assert_eq!(agents(&output)[0]["model"], "claude-opus-5-5");
        assert_eq!(events(&output)[0]["fill_pm"], 250);
        assert_eq!(events(&output)[0]["ts_ms"], 1_800_000_000_000i64);
        assert_eq!(ingest.driver_of("run-1")["harness"], "claude");
        let again = Ingest::new(HashMap::new())
            .logs(&payload, "", 1_800_000_000_005)
            .unwrap();
        assert_eq!(events(&output)[0]["dkey"], events(&again)[0]["dkey"]);
        let encoded = serde_json::to_string(&output).unwrap();
        assert!(!encoded.contains("private"));
        assert!(!allowlist().contains("user.email"));
        assert!(!allowlist().contains("prompt"));
    }

    #[test]
    fn gzip_decode_is_bounded_and_accepts_gzip_records() {
        use flate2::{Compression, write::GzEncoder};

        let payload = claude_record();
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&payload).unwrap();
        let compressed = encoder.finish().unwrap();
        let mut ingest = Ingest::new(HashMap::new());
        assert_eq!(ingest.logs(&compressed, "gzip", 9).unwrap().len(), 3);
        let too_large = vec![b'a'; MAX_GZIP_BYTES + 1];
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&too_large).unwrap();
        let compressed = encoder.finish().unwrap();
        assert!(
            Ingest::new(HashMap::new())
                .logs(&compressed, "gzip", 9)
                .is_err()
        );
    }

    #[test]
    fn codex_fill_and_worker_session_attribution_follow_the_included_spec() {
        let record = log_record(
            Some("codex.sse_event"),
            vec![
                log_attr_string("event.kind", "response.completed"),
                log_attr_string("conversation.id", "worker-session"),
                log_attr_string("model", "gpt-6-luna"),
                log_attr_string("input_token_count", "27200"),
                log_attr_string("output_token_count", "5"),
            ],
            None,
        );
        let payload = request(
            vec![
                attr_string("service.name", "codex_exec"),
                attr_string("heldout.run", "run-2"),
            ],
            vec![record],
        );
        let mut windows = HashMap::new();
        windows.insert("gpt-6-luna".to_owned(), 272_000);
        let mut ingest = Ingest::new(windows);
        let start_agent = json!({
            "run_id":"run-2", "agent_id":"worker-1", "role":"reviewer",
            "title":"Review parser", "family":"openai", "model":"gpt-6-luna",
            "effort":"low", "access":null, "first_ms":3
        });
        ingest.worker_start(start_agent, "codex", 4);
        ingest.worker_session("run-2", "worker-1", "worker-session");
        let output = ingest.logs(&payload, "", 5).unwrap();
        assert_eq!(events(&output)[0]["agent_id"], "worker-1");
        assert_eq!(events(&output)[0]["fill_pm"], 100);
        assert_eq!(agents(&output).len(), 0);
    }

    #[test]
    fn claude_side_requests_are_skipped_and_subagent_requests_keep_their_id() {
        let base = vec![
            log_attr_string("event.name", "api_request"),
            log_attr_string("session.id", "session-1"),
            log_attr_string("model", "claude-haiku-5-5"),
        ];
        let mut side_attrs = base.clone();
        side_attrs.push(log_attr_string("query_source", "title"));
        let mut sub_attrs = base;
        sub_attrs.push(log_attr_string("query_source", "Explore"));
        sub_attrs.push(log_attr_string("agent_id", "sub-7"));
        let payload = request(
            vec![
                attr_string("service.name", "claude-code"),
                attr_string("heldout.run", "run-1"),
            ],
            vec![
                log_record(None, side_attrs, None),
                log_record(None, sub_attrs, None),
            ],
        );
        let output = Ingest::new(HashMap::new()).logs(&payload, "", 10).unwrap();
        assert_eq!(agents(&output).len(), 1);
        assert_eq!(agents(&output)[0]["agent_id"], "sub-7");
        assert_eq!(events(&output)[0]["agent_id"], "sub-7");
    }

    #[test]
    fn antigravity_response_references_split_same_count_events_and_normalize_driver() {
        let make_record = |response_id: &str| {
            log_record(
                Some("antigravity.gen_ai.usage"),
                vec![
                    log_attr_string("gen_ai.conversation.id", "conversation-1"),
                    log_attr_string("gen_ai.response.model", "gemini-4-carbon"),
                    log_attr_string("gen_ai.response.id", response_id),
                    log_attr_int("gen_ai.usage.input_tokens", 2209),
                    log_attr_int("gen_ai.usage.output_tokens", 55),
                ],
                None,
            )
        };
        let resource = vec![
            attr_string("service.name", "antigravity"),
            attr_string("service.version", "1.6.0"),
            attr_string("heldout.run", "run-3"),
        ];
        let mut ingest = Ingest::new(HashMap::new());
        let first = ingest
            .logs(
                &request(resource.clone(), vec![make_record("resp-1")]),
                "",
                20,
            )
            .unwrap();
        let second = ingest
            .logs(&request(resource, vec![make_record("resp-2")]), "", 21)
            .unwrap();
        assert_eq!(events(&first)[0]["tok_in"], 2209);
        assert_ne!(events(&first)[0]["dkey"], events(&second)[0]["dkey"]);
        assert_eq!(ingest.driver_of("run-3")["harness"], "agy");
        assert_eq!(ingest.driver_of("run-3")["harness_version"], "1.6.0");
    }

    #[test]
    fn hooks_pair_pending_agent_titles_and_worker_lifecycle_updates_state() {
        let mut ingest = Ingest::new(HashMap::new());
        assert!(ingest
            .hook(
                &json!({
                    "session_id":"s", "hook_event_name":"PreToolUse", "tool_name":"Agent",
                    "tool_input":{"description":"  Inspect   auth ", "subagent_type":"Explore", "prompt":"private"}
                }),
                Some("r"),
                100,
            )
            .unwrap()
            .is_empty());
        let start = ingest
            .hook(
                &json!({
                    "session_id":"s", "hook_event_name":"SubagentStart", "agent_id":"a1",
                    "agent_type":"Explore"
                }),
                Some("r"),
                101,
            )
            .unwrap();
        assert_eq!(agents(&start).last().unwrap()["title"], "Inspect auth");
        assert_eq!(events(&start)[0]["kind"], "agent_start");
        assert!(!serde_json::to_string(&start).unwrap().contains("private"));
        assert!(ingest.has_agent("r", "a1"));
        assert_eq!(
            ingest.retitle("r", "a1", "Fixed title")[0]["agent"]["title"],
            "Fixed title"
        );
        assert_eq!(ingest.retitle("r", "a1", "Fixed title").len(), 0);
        let end = ingest.worker_end("r", "a1", "claude-code", Some("timeout"), 200);
        assert_eq!(end[0]["event"]["ok"], 0);
        assert_eq!(end[0]["event"]["error_code"], "timeout");
        assert_eq!(ingest.live_runs()[0]["last_ms"], 200);
        ingest.prune(201, &HashSet::from(["r".to_owned()]));
        assert!(!ingest.has_agent("r", "a1"));
        assert_eq!(ingest.driver_of("r"), Value::Null);
    }

    #[test]
    fn malformed_protobuf_and_missing_hook_fields_return_errors() {
        assert!(
            Ingest::new(HashMap::new())
                .logs(&[0x0a, 0x80], "", 0)
                .is_err()
        );
        assert!(
            Ingest::new(HashMap::new())
                .hook(&json!({"hook_event_name":"SessionStart"}), None, 0)
                .is_err()
        );
    }

    #[test]
    fn dedupe_keys_hash_the_text_javascript_would_write() {
        let cases = [
            (json!(1e-6), "0.000001"),
            (json!(1e-7), "1e-7"),
            (json!(1e20), "100000000000000000000"),
            (json!(1e21), "1e+21"),
            (json!(-0.0), "0"),
            (
                json!(["r", null, [["ok", true], ["n", 1.0]], {"a": "\"", "b": []}]),
                r#"["r",null,[["ok",true],["n",1]],{"a":"\"","b":[]}]"#,
            ),
        ];
        for (value, wanted) in cases {
            let mut text = String::new();
            json_stringify(&value, &mut text);
            assert_eq!(text, wanted, "ingest.rs, dedupe text of {value}");
        }
    }

    fn claude_main_request(run: &str, session: &str) -> Vec<u8> {
        let record = log_record(
            Some("api_request"),
            vec![
                log_attr_string("event.name", "api_request"),
                log_attr_string("session.id", session),
                log_attr_string("model", "claude-opus-5-5"),
                log_attr_string("query_source", "repl_main_thread"),
                log_attr_int("input_tokens", 10),
                log_attr_int("output_tokens", 20),
            ],
            None,
        );
        request(
            vec![
                attr_string("service.name", "claude-code"),
                attr_string("heldout.run", run),
            ],
            vec![record],
        )
    }

    fn agy_usage(response_id: &str) -> Vec<u8> {
        log_record(
            Some("antigravity.gen_ai.usage"),
            vec![
                log_attr_string("gen_ai.conversation.id", "conversation-3"),
                log_attr_string("gen_ai.response.model", "gemini-4-carbon"),
                log_attr_string("gen_ai.response.id", response_id),
                log_attr_int("gen_ai.usage.input_tokens", 2209),
                log_attr_int("gen_ai.usage.output_tokens", 55),
            ],
            None,
        )
    }

    fn agy_resource(run: &str, agent: Option<&str>) -> Vec<Vec<u8>> {
        let mut resource = vec![
            attr_string("service.name", "antigravity"),
            attr_string("service.version", "1.6.0"),
            attr_string("heldout.run", run),
        ];
        if let Some(agent) = agent {
            resource.push(attr_string("heldout.agent", agent));
        }
        resource
    }

    fn codex_tool_output(version: &str, error_code: &str, success: &str) -> Vec<Value> {
        let record = log_record(
            Some("codex.tool_result"),
            vec![
                log_attr_string("conversation.id", "tool-session"),
                log_attr_string("tool_name", "exec_command"),
                log_attr_string("success", success),
                log_attr_string("error_code", error_code),
                log_attr_string("error", "private"),
            ],
            None,
        );
        let payload = request(
            vec![
                attr_string("service.name", "codex_exec"),
                attr_string("service.version", version),
                attr_string("heldout.run", "run-5"),
            ],
            vec![record],
        );
        Ingest::new(HashMap::new()).logs(&payload, "", 40).unwrap()
    }

    #[test]
    fn codex_tool_results_keep_plain_versions_and_known_failure_codes_only() {
        let failed = codex_tool_output("0.178.0", "timeout", "false");
        assert_eq!(events(&failed)[0]["kind"], "tool");
        assert_eq!(events(&failed)[0]["harness_version"], "0.178.0");
        assert_eq!(events(&failed)[0]["error_code"], "timeout");
        assert_eq!(events(&failed)[0]["ok"], 0);
        let passed = codex_tool_output("v1", "timeout", "true");
        assert_eq!(events(&passed)[0]["error_code"], Value::Null);
        let private = codex_tool_output("/private/build", "private error", "false");
        assert_eq!(events(&private)[0]["harness_version"], Value::Null);
        assert_eq!(events(&private)[0]["error_code"], Value::Null);
    }

    #[test]
    fn codex_model_outside_the_catalog_reports_no_fill() {
        let record = log_record(
            Some("codex.sse_event"),
            vec![
                log_attr_string("event.kind", "response.completed"),
                log_attr_string("conversation.id", "mystery-session"),
                log_attr_string("model", "mystery"),
                log_attr_string("input_token_count", "5"),
            ],
            None,
        );
        let payload = request(
            vec![
                attr_string("service.name", "codex_exec"),
                attr_string("heldout.run", "run-4"),
            ],
            vec![record],
        );
        let output = Ingest::new(HashMap::new()).logs(&payload, "", 30).unwrap();
        assert_eq!(events(&output)[0]["fill_pm"], Value::Null);
    }

    #[test]
    fn antigravity_usage_without_a_window_has_no_fill_and_tools_are_tools() {
        let tool = log_record(
            Some("antigravity.tool.execution"),
            vec![
                log_attr_string("gen_ai.conversation.id", "conversation-3"),
                log_attr_string("gen_ai.tool.name", "read_file"),
                log_attr_string("gen_ai.tool.call.id", "call_1"),
            ],
            None,
        );
        let payload = request(agy_resource("run-6", None), vec![agy_usage("resp-b"), tool]);
        let output = Ingest::new(HashMap::new()).logs(&payload, "", 50).unwrap();
        assert_eq!(agents(&output)[0]["family"], "neutral");
        assert_eq!(events(&output)[0]["fill_pm"], Value::Null);
        assert_eq!(events(&output)[1]["kind"], "tool");
        assert_eq!(events(&output)[1]["tool"], "read_file");
        assert_eq!(events(&output)[1]["ok"], Value::Null);
    }

    #[test]
    fn antigravity_events_before_the_session_is_named_belong_to_the_worker() {
        let mut ingest = Ingest::new(HashMap::new());
        let first = ingest
            .logs(
                &request(agy_resource("r3", Some("w1")), vec![agy_usage("resp-1")]),
                "",
                60,
            )
            .unwrap();
        let second = ingest
            .logs(
                &request(agy_resource("r3", None), vec![agy_usage("resp-2")]),
                "",
                61,
            )
            .unwrap();
        assert_eq!(events(&first)[0]["agent_id"], "w1");
        assert_eq!(events(&second)[0]["agent_id"], "w1");
        assert_eq!(ingest.driver_of("r3"), Value::Null);
        let third = ingest
            .logs(
                &request(agy_resource("r4", None), vec![agy_usage("resp-3")]),
                "",
                62,
            )
            .unwrap();
        assert_eq!(events(&third)[0]["agent_id"], MAIN);
        assert_eq!(events(&third)[0]["run_id"], "r4");
        assert_ne!(events(&first)[0]["dkey"], events(&third)[0]["dkey"]);
    }

    #[test]
    fn a_resumed_session_moves_to_the_new_launch_from_telemetry_and_hooks() {
        let mut ingest = Ingest::new(HashMap::new());
        let first = ingest
            .logs(&claude_main_request("r1", "s1"), "", 70)
            .unwrap();
        assert_eq!(events(&first)[0]["run_id"], "r1");
        let resumed = ingest
            .logs(&claude_main_request("r5", "s1"), "", 71)
            .unwrap();
        assert_eq!(events(&resumed)[0]["run_id"], "r5");
        let subagent = json!({
            "session_id": "s1", "hook_event_name": "SubagentStart", "agent_id": "a1", "agent_type": "Explore"
        });
        let hooked = ingest.hook(&subagent, Some("r6"), 72).unwrap();
        assert_eq!(events(&hooked)[0]["run_id"], "r6");
        let next = ingest
            .logs(&claude_main_request("r7", "s1"), "", 73)
            .unwrap();
        assert_eq!(events(&next)[0]["run_id"], "r7");
        assert_eq!(events(&next)[0]["agent_id"], MAIN);
    }

    #[test]
    fn a_hook_names_the_owner_of_a_new_session_and_keeps_a_known_one() {
        // Telemetry that names neither a run nor an agent.
        let bare = || {
            let attrs = vec![
                log_attr_string("event.name", "api_request"),
                log_attr_string("session.id", "s1"),
                log_attr_string("model", "claude-opus-5-5"),
                log_attr_string("query_source", "sdk"),
            ];
            let service = vec![attr_string("service.name", "claude-code")];
            request(service, vec![log_record(None, attrs, None)])
        };
        let hook = json!({"session_id":"s1","hook_event_name":"Stop"});
        for (name, known, worker, owner) in [
            ("the Orchestrator's hook", None, None, MAIN),
            ("an agent's hook", None, Some("w1"), "w1"),
            (
                "a hook of a session that has an owner",
                Some("w2"),
                None,
                "w2",
            ),
        ] {
            let mut ingest = Ingest::new(HashMap::new());
            if let Some(agent) = known {
                ingest.worker_session("r1", agent, "s1");
            }
            ingest.hook_from(&hook, Some("r1"), worker, 1).unwrap();
            let output = ingest.logs(&bare(), "", 2).unwrap();
            let event = events(&output)[0];
            assert_eq!(event["run_id"], "r1", "ingest.rs, run after {name}");
            assert_eq!(event["agent_id"], owner, "ingest.rs, agent after {name}");
        }
    }

    #[test]
    fn a_worker_heard_before_its_driver_names_the_run_when_the_driver_arrives() {
        let mut ingest = Ingest::new(HashMap::new());
        let worker = json!({
            "run_id": "r1", "agent_id": "w1", "role": "reviewer", "title": "Review diff",
            "family": "openai", "model": "gpt-6-luna", "effort": "low", "access": null, "first_ms": 90
        });
        let first = ingest.worker_start(worker, "codex", 90);
        assert_eq!(first[0]["run"]["harness"], "unknown");
        let driver = ingest
            .logs(&claude_main_request("r1", "s1"), "", 91)
            .unwrap();
        assert_eq!(driver[0]["run"]["harness"], "claude-code");
    }

    #[test]
    fn a_worker_keeps_the_role_it_started_with() {
        let worker = json!({
            "run_id": "r3", "agent_id": "w1",  "title": "Edit the parser",
            "family": "neutral", "model": "gemini-4-carbon", "effort": "high", "access": "full",
            "role": "tester", "first_ms": 59
        });
        let mut ingest = Ingest::new(HashMap::new());
        // Telemetry can arrive before the record that starts the worker, and it names no role.
        let heard = ingest
            .logs(
                &request(agy_resource("r3", Some("w1")), vec![agy_usage("resp-1")]),
                "",
                60,
            )
            .unwrap();
        assert_ne!(agents(&heard)[0]["role"], "tester");
        let started = ingest.worker_start(worker.clone(), "agy", 61);
        assert_eq!(agents(&started)[0]["role"], "tester");
        assert_eq!(agents(&started)[0]["access"], "full");

        assert_eq!(agents(&started)[0]["title"], "Edit the parser");
        // Later telemetry changes nothing.
        let later = ingest
            .logs(
                &request(agy_resource("r3", Some("w1")), vec![agy_usage("resp-2")]),
                "",
                62,
            )
            .unwrap();
        assert!(agents(&later).is_empty());
        // A resumed turn sends the same record again. It starts a turn and updates nothing.
        let resumed = ingest.worker_start(worker, "agy", 70);
        assert!(agents(&resumed).is_empty());
        assert_eq!(events(&resumed)[0]["kind"], "agent_start");
        // A record that omits the field or sends null keeps it, and one that names another replaces it.
        let mut out = Vec::new();
        ingest.agent(
            &mut out,
            json!({"run_id": "r3", "agent_id": "w1", "model": "gemini-4-neon"}),
        );
        ingest.agent(
            &mut out,
            json!({"run_id": "r3", "agent_id": "w1", "role": null, "effort": "low"}),
        );
        assert_eq!(agents(&out).len(), 2);
        for record in agents(&out) {
            assert_eq!(record["role"], "tester");
        }
        ingest.agent(
            &mut out,
            json!({"run_id": "r3", "agent_id": "w1", "role": "planner"}),
        );
        assert_eq!(agents(&out)[2]["role"], "planner");
        assert_eq!(agents(&out)[2]["model"], "gemini-4-neon");
    }

    #[test]
    fn a_worker_keeps_its_role_on_resume() {
        let mut ingest = Ingest::new(HashMap::new());
        let started = ingest.worker_start(
            json!({
                "run_id": "r1", "agent_id": "w1", "role": "reviewer", "title": "Review diff",
                "family": "openai", "model": "gpt-6-luna", "effort": "low", "access": null,
                "first_ms": 90
            }),
            "codex",
            90,
        );
        assert_eq!(agents(&started)[0]["role"], "reviewer");
        let again = ingest.worker_start(
            json!({
                "run_id": "r1", "agent_id": "w1", "role": "reviewer", "title": "Review diff",
                "family": "openai", "model": "gpt-6-luna", "effort": "low", "access": null,
                "first_ms": 91
            }),
            "codex",
            91,
        );
        assert!(agents(&again).is_empty());
    }

    #[test]
    fn claude_side_request_after_the_driver_is_known_changes_nothing() {
        let mut ingest = Ingest::new(HashMap::new());
        ingest
            .logs(&claude_main_request("r1", "s1"), "", 80)
            .unwrap();
        let side_record = log_record(
            Some("api_request"),
            vec![
                log_attr_string("event.name", "api_request"),
                log_attr_string("session.id", "s1"),
                log_attr_string("model", "claude-haiku-5-5"),
                log_attr_string("query_source", "title"),
                log_attr_int("input_tokens", 5),
            ],
            None,
        );
        let side = request(
            vec![
                attr_string("service.name", "claude-code"),
                attr_string("heldout.run", "r1"),
            ],
            vec![side_record],
        );
        assert!(ingest.logs(&side, "", 81).unwrap().is_empty());
        assert_eq!(ingest.driver_of("r1")["model"], "claude-opus-5-5");
    }

    #[test]
    fn subagents_hang_from_whoever_spawned_them() {
        let mut ingest = Ingest::new(HashMap::new());
        let spawn = |agent: Option<&str>, title: &str| {
            json!({"hook_event_name":"PreToolUse","session_id":"s","tool_name":"Task",
                "agent_id":agent,"tool_input":{"description":title,"subagent_type":"Explore"}})
        };
        let start = |agent: &str| {
            json!({"hook_event_name":"SubagentStart","session_id":"s","agent_id":agent,
                "agent_type":"Explore"})
        };
        let parent_of = |ingest: &mut Ingest, worker: Option<&str>, call: Value, id: &str| {
            ingest.hook_from(&call, Some("r"), worker, 1).unwrap();
            let rows = ingest.hook_from(&start(id), Some("r"), worker, 2).unwrap();
            // A worker's hooks never create the Orchestrator or change the run's harness.
            if worker.is_some() {
                assert!(rows.iter().all(|r| r.get("run").is_none()), "{rows:?}");
                assert!(rows.iter().all(|r| r["agent"]["agent_id"] != MAIN));
            }
            let agent = rows.iter().find(|r| r["agent"]["agent_id"] == id);
            agent.unwrap()["agent"]["parent_id"].clone()
        };
        let worker = Some("w3");
        assert_eq!(parent_of(&mut ingest, worker, spawn(None, "a"), "a1"), "w3");
        assert_eq!(
            parent_of(&mut ingest, worker, spawn(Some("a1"), "b"), "a2"),
            "a1"
        );
        assert_eq!(parent_of(&mut ingest, None, spawn(None, "c"), "a3"), "lead");
    }

    #[test]
    fn pending_titles_pair_with_agent_and_task_calls_and_expire() {
        let mut ingest = Ingest::new(HashMap::new());
        let agent_call = |description: &str, kind: &str| {
            json!({
                "session_id": "s1", "hook_event_name": "PreToolUse", "tool_name": "Agent",
                "tool_input": {"description": description, "subagent_type": kind, "prompt": "secret prompt"}
            })
        };
        let start = |agent: &str, kind: &str| {
            json!({
                "session_id": "s1", "hook_event_name": "SubagentStart", "agent_id": agent, "agent_type": kind
            })
        };
        assert!(
            ingest
                .hook(
                    &agent_call("Search auth middleware", "Explore"),
                    Some("r1"),
                    100
                )
                .unwrap()
                .is_empty()
        );
        let task = json!({
            "session_id": "s1", "hook_event_name": "PreToolUse", "tool_name": "Task",
            "tool_input": {"description": "Review retry loop", "prompt": "never kept"}
        });
        assert!(ingest.hook(&task, Some("r1"), 110).unwrap().is_empty());
        let first = ingest
            .hook(&start("a1", "Explore"), Some("r1"), 120)
            .unwrap();
        assert_eq!(
            agents(&first).last().unwrap()["title"],
            "Search auth middleware"
        );
        assert!(
            !serde_json::to_string(&first)
                .unwrap()
                .contains("secret prompt")
        );
        let second = ingest
            .hook(&start("a2", "general-purpose"), Some("r1"), 130)
            .unwrap();
        assert_eq!(
            agents(&second).last().unwrap()["title"],
            "Review retry loop"
        );
        ingest
            .hook(&agent_call("Stale call", "Explore"), Some("r1"), 200)
            .unwrap();
        let expired = ingest
            .hook(&start("a3", "Explore"), Some("r1"), 60_200)
            .unwrap();
        assert_eq!(agents(&expired).last().unwrap()["title"], Value::Null);
        ingest
            .hook(&agent_call("Pending title", "Explore"), Some("r1"), 60_300)
            .unwrap();
        let direct_start = json!({
            "session_id": "s1", "hook_event_name": "SubagentStart", "agent_id": "a4",
            "agent_type": "Explore", "description": "Direct title"
        });
        let direct = ingest.hook(&direct_start, Some("r1"), 60_310).unwrap();
        assert_eq!(agents(&direct).last().unwrap()["title"], "Direct title");
        let next = ingest
            .hook(&start("a5", "Explore"), Some("r1"), 60_320)
            .unwrap();
        assert_eq!(agents(&next).last().unwrap()["title"], Value::Null);
    }

    #[test]
    fn clear_and_subagent_stop_hooks_emit_their_events() {
        let mut ingest = Ingest::new(HashMap::new());
        let clear = json!({
            "session_id": "s1", "hook_event_name": "SessionStart", "source": "clear", "transcript_path": "/tmp/x"
        });
        let cleared = ingest.hook(&clear, Some("r1"), 100).unwrap();
        assert_eq!(events(&cleared)[0]["kind"], "clear");
        assert_eq!(events(&cleared)[0]["agent_id"], MAIN);
        let stop = json!({
            "session_id": "s1", "hook_event_name": "SubagentStop", "agent_id": "a1",
            "last_assistant_message": "never kept"
        });
        let stopped = ingest.hook(&stop, Some("r1"), 101).unwrap();
        assert_eq!(events(&stopped)[0]["kind"], "agent_end");
        assert_eq!(events(&stopped)[0]["ok"], 1);
        assert!(
            !serde_json::to_string(&stopped)
                .unwrap()
                .contains("never kept")
        );
        let missing = json!({"hook_event_name": "SubagentStop"});
        assert!(ingest.hook(&missing, None, 102).is_err());
    }

    #[test]
    fn body_text_that_is_not_an_event_name_is_never_kept() {
        let record = log_record(
            None,
            vec![log_attr_string("event.name", "api_request")],
            Some("a prompt the decoder must drop"),
        );
        let payload = request(
            vec![attr_string("service.name", "claude-code")],
            vec![record],
        );
        let decoded = proto_records(&payload, &allowlist()).unwrap();
        assert_eq!(decoded[0].name, "");
        let keep = allowlist();
        for key in [
            "user.email",
            "user.id",
            "organization.id",
            "user.account_id",
            "prompt",
            "response",
            "tool_input",
        ] {
            assert!(!keep.contains(key), "{key} must not be kept");
        }
    }
}
