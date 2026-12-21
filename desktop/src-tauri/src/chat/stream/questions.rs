//! Claude's AskUserQuestion uses can_use_tool, with answers keyed by the original question text.
use super::{HashMap, HashSet, LIMIT, Value, control, json};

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
        let choices = row["options"].as_array()?;
        if choices.len() > 32 {
            return None;
        }
        let mut options = Vec::new();
        for choice in choices {
            let label = text(&choice["label"]).or_else(|| text(choice))?;
            let description = text(&choice["description"]).unwrap_or_default();
            options.push(json!({"label":label,"description":description}));
        }
        questions.push(
            json!({"id":i.to_string(),"question":question,"options":options,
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
        body.push_str(field["question"].as_str()?);
        body.push('\n');
        for option in field["options"].as_array()? {
            body.push_str(&format!(
                "- {} {}\n",
                option["label"].as_str()?,
                option["description"].as_str()?
            ));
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
        let Some(answer) = answers
            .get(&i.to_string())
            .filter(|s| !s.trim().is_empty() && s.len() <= LIMIT)
        else {
            return decline(&row, "The user skipped the question.");
        };
        fields[q["question"].as_str().unwrap()] = answer.clone().into();
    }
    input["answers"] = fields;
    control(&row, true)
}
