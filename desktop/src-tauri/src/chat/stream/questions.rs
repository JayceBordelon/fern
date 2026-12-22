//! Claude's AskUserQuestion uses can_use_tool, with answers keyed by the original question text.
use super::{HashMap, HashSet, LIMIT, Value, activity, control, json};

pub(super) const TOOL: &str = "AskUserQuestion";

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.trim().is_empty()
            && s.len() <= 4096
            && !s
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    })
}

// Only send the display fields to the page. Keep the original input in the pending request.
pub(super) fn view(request: &Value, token: u64) -> Option<Value> {
    if request["tool_name"] != TOOL {
        return None;
    }
    let rows = request["input"]["questions"].as_array()?;
    if !(1..=16).contains(&rows.len()) {
        return None;
    }
    let mut questions = Vec::new();
    let mut keys = HashSet::new();
    let mut interactive = request["subtype"] == "can_use_tool";
    for (i, row) in rows.iter().enumerate() {
        let question = text(&row["question"])?;
        if row["isSecret"] == true {
            return None;
        }
        interactive &= keys.insert(question);
        let header = text(&row["header"]).unwrap_or_default();
        let choices = row["options"].as_array()?;
        if choices.len() > 32 {
            return None;
        }
        let mut options = Vec::new();
        for choice in choices {
            let label = text(&choice["label"]).or_else(|| text(choice))?;
            let description = text(&choice["description"]).unwrap_or_default();
            let preview = text(&choice["preview"]).map(activity::redact);
            options.push(json!({"label":label,"description":description,"preview":preview}));
        }
        questions.push(
            json!({"id":i.to_string(),"header":header,"question":question,"options":options,
            "multiSelect":row["multiSelect"]==true}),
        );
    }
    if interactive {
        return Some(
            json!({"type":"questions","claude":true,"request":token,"questions":questions}),
        );
    }
    // A dictionary cannot carry two different answers to the same question.
    let mut body = String::new();
    for field in questions {
        if let Some(header) = text(&field["header"]) {
            body.push_str(header);
            body.push('\n');
        }
        body.push_str(field["question"].as_str()?);
        body.push('\n');
        for option in field["options"].as_array()? {
            body.push_str(&format!(
                "- {} {}\n",
                option["label"].as_str()?,
                option["description"].as_str()?
            ));
            if let Some(preview) = option["preview"].as_str() {
                body.push_str(preview);
                body.push('\n');
            }
        }
        body.push('\n');
    }
    Some(
        json!({"type":"item","item":{"role":"assistant","id":format!("question-{token}"),"text":body}}),
    )
}

pub(super) fn decline(row: &Value, message: &str) -> Value {
    let mut reply = control(row, false);
    reply["response"]["response"]["message"] = message.into();
    reply
}

pub(super) fn respond(mut row: Value, answers: HashMap<String, String>) -> Value {
    let input = &mut row["request"]["input"];
    let mut fields = json!({});
    for (i, q) in input["questions"].as_array().unwrap().iter().enumerate() {
        let Some(answer) = answers.get(&i.to_string()) else {
            continue;
        };
        if answer.trim().is_empty() || answer.len() > LIMIT {
            return decline(&row, "Invalid answer.");
        }
        fields[q["question"].as_str().unwrap()] = answer.clone().into();
    }
    if fields.as_object().unwrap().is_empty() {
        return decline(&row, "The user skipped the questions.");
    }
    input["answers"] = fields;
    control(&row, true)
}
