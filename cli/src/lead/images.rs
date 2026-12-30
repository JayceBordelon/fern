//! Check attached images and build the input each client expects.
//! Images stay in memory and no error quotes them.
use serde_json::{Value, json};

// Codex echoes a message on one line, which the chat caps at 32 MiB.
const MAX_IMAGES: usize = 5;
// Claude refuses an image above 5 MiB of base64.
const MAX_BASE64: usize = 5 * 1024 * 1024;
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Decode the first 12 bytes, enough to recognize every accepted format.
fn head(data: &str) -> Option<[u8; 12]> {
    let bits = data.bytes().take(16).try_fold(0_u128, |bits, c| {
        let value = ALPHABET.iter().position(|&a| a == c)?;
        Some((bits << 6) | value as u128)
    })?;
    bits.to_be_bytes()[4..].try_into().ok()
}

// Split a data URL into its type and base64. A remote URL never passes, so no
// client fetches anything on behalf of the webview.
fn parse(url: &str) -> Option<(&str, &str)> {
    let (mime, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
    let body = data.trim_end_matches('=');
    let encoded = data.len() <= MAX_BASE64
        && data.len().is_multiple_of(4)
        && data.len() - body.len() <= 2
        && body.bytes().all(|c| ALPHABET.contains(&c));
    let head = head(data)?;
    let signed = match mime {
        "image/png" => head.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => head.starts_with(b"\xff\xd8\xff"),
        "image/gif" => head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a"),
        "image/webp" => head.starts_with(b"RIFF") && head.ends_with(b"WEBP"),
        _ => false,
    };
    (encoded && signed).then_some((mime, data))
}

fn checked(images: &[String]) -> Result<Vec<(&str, &str)>, String> {
    if images.len() > MAX_IMAGES {
        return Err(format!("Attach up to {MAX_IMAGES} images."));
    }
    let parts = images.iter().map(|url| parse(url)).collect::<Option<_>>();
    parts.ok_or_else(|| {
        "Attach PNG, JPEG, GIF or WebP images that fit the 5 MiB encoded limit.".into()
    })
}

/// The `input` of a Codex `turn/start` request.
pub(super) fn codex(text: &str, images: &[String]) -> Result<Value, String> {
    checked(images)?;
    let text =
        (!text.trim().is_empty()).then(|| json!({"type":"text","text":text,"text_elements":[]}));
    let images = images.iter().map(|url| json!({"type":"image","url":url}));
    Ok(text.into_iter().chain(images).collect())
}

/// The `message.content` of a Claude Code `stream-json` user message.
pub(super) fn claude(text: &str, images: &[String]) -> Result<Value, String> {
    if images.is_empty() {
        return Ok(text.into());
    }
    let images = checked(images)?.into_iter().map(|(mime, data)| {
        json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
    });
    // Claude reads an image best before the text about it, and refuses blank text.
    let text = (!text.trim().is_empty()).then(|| json!({"type":"text","text":text}));
    Ok(images.chain(text).collect())
}

/// The `message.content` of an Antigravity message. Its stream only takes text,
/// so refuse images instead of dropping them.
pub(super) fn agy(text: &str, images: &[String]) -> Result<Value, String> {
    if images.is_empty() {
        return Ok(text.into());
    }
    Err("Antigravity cannot receive images. Remove them or use a Codex or Claude model.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    // The first 16 bytes of a file in each format.
    const SAMPLES: [(&str, &str); 5] = [
        ("image/png", "iVBORw0KGgoAAAANSUhEUg=="),
        ("image/jpeg", "/9j/4AAQSkZJRgABAQAAAQ=="),
        ("image/gif", "R0lGODdhAQABAIAAAAAAAA=="),
        ("image/gif", "R0lGODlhAQABAIAAAAAAAA=="),
        ("image/webp", "UklGRhoAAABXRUJQVlA4TA=="),
    ];

    fn url(mime: &str, data: &str) -> String {
        format!("data:{mime};base64,{data}")
    }

    #[test]
    fn text_alone_keeps_the_original_messages() {
        let text = "Heldout 🧭\nnext";
        let input = json!([{"type":"text","text":text,"text_elements":[]}]);
        assert_eq!(codex(text, &[]), Ok(input));
        assert_eq!(claude(text, &[]), Ok(text.into()));
        assert_eq!(agy(text, &[]), Ok(text.into()));
    }

    #[test]
    fn antigravity_refuses_images_instead_of_dropping_them() {
        let reason = agy("Look", &[url("image/png", SAMPLES[0].1)]).unwrap_err();
        assert!(reason.contains("Antigravity cannot receive images"));
    }

    #[test]
    fn each_client_gets_every_format_in_order_on_a_single_line() {
        let images = SAMPLES.map(|(mime, data)| url(mime, data));
        let text = "Compare\nthese";
        let input = codex(text, &images).unwrap();
        let content = claude(text, &images).unwrap();
        assert_eq!(
            input[0],
            json!({"type":"text","text":text,"text_elements":[]})
        );
        assert_eq!(content[5], json!({"type":"text","text":text}));
        for (i, (mime, data)) in SAMPLES.into_iter().enumerate() {
            assert_eq!(input[i + 1], json!({"type":"image","url":images[i]}));
            let source = json!({"type":"base64","media_type":mime,"data":data});
            assert_eq!(content[i], json!({"type":"image","source":source}));
        }
        for list in [input, content] {
            assert_eq!(list.as_array().unwrap().len(), 6);
            assert_eq!(list.to_string().lines().count(), 1);
        }
    }

    #[test]
    fn an_image_can_go_without_text() {
        let images = [url("image/png", SAMPLES[0].1)];
        for list in [codex(" \n", &images), claude("", &images)] {
            let list = list.unwrap();
            assert_eq!(list.as_array().unwrap().len(), 1);
            assert_eq!(list[0]["type"], "image");
        }
    }

    #[test]
    fn only_a_base64_image_with_a_matching_signature_reaches_a_client() {
        let png = SAMPLES[0].1;
        let mut refused = vec![
            String::new(),
            png.into(),
            "https://example.org/private.png".into(),
            "file:///private.png".into(),
            format!("data:image/png,{png}"),
            format!("data:image/png;charset=utf-8;base64,{png}"),
            format!(" {}", url("image/png", png)),
            url("", png),
            url("IMAGE/PNG", png),
            url("image/svg+xml", "PHN2ZyBvbmxvYWQ9IngiLz4="),
            url("image/png", "PHN2ZyBvbmxvYWQ9IngiLz4="),
            // A RIFF container can hold sound.
            url("image/webp", "UklGRhoAAABXQVZFZm10IA=="),
        ];
        for data in [
            "",
            "iVBORw0KGgo=",
            "iVBORw0KGgoAAAANSUhEUg",
            "iVBORw0KGgoAAAANSUhEUg=\n",
            "iVBORw0KGgoAAAANSUhE====",
            "iVBORw0KGgoAAAAN=UhEUg==",
            "iVBORw0KGgoAAAANSUhE-_==",
            "iVBORw0KGgoAAAANSUhE\"}==",
        ] {
            refused.push(url("image/png", data));
        }
        for (mime, _) in SAMPLES {
            for (other, data) in SAMPLES {
                if mime != other {
                    refused.push(url(mime, data));
                }
            }
        }
        let valid = url("image/png", png);
        for bad in refused {
            for client in [codex, claude] {
                // One bad image stops the whole message.
                let reason = client("Look", &[valid.clone(), bad.clone()]).unwrap_err();
                assert!(reason.contains("PNG, JPEG, GIF or WebP"), "{bad}");
            }
        }
    }

    #[test]
    fn limits_are_exact_and_errors_never_quote_an_image() {
        let image = |size: usize| {
            let head = "iVBORw0KGgoAAAAN";
            url("image/png", &(head.to_owned() + &"A".repeat(size - 16)))
        };
        for client in [codex, claude] {
            assert!(client("", &[image(MAX_BASE64)]).is_ok());
            let large = client("", &[image(MAX_BASE64 + 4)]).unwrap_err();
            let small = image(32);
            assert!(client("", &vec![small.clone(); MAX_IMAGES]).is_ok());
            let many = client("", &vec![small; MAX_IMAGES + 1]).unwrap_err();
            assert_ne!(large, many);
            for reason in [large, many] {
                assert!(reason.len() < 100 && !reason.contains("base64"));
            }
        }
    }
}
