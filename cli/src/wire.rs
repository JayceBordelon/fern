//! Bound individual JSON records, including partial lines on a stalled pipe.
use futures_util::StreamExt;
use serde::de::IgnoredAny;
use std::io::ErrorKind;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio_util::bytes::BytesMut;
use tokio_util::codec::{Decoder, FramedRead, LinesCodec, LinesCodecError};

// Match the largest request accepted by the local listeners. The cap is per
// record. An arbitrary number of records may travel over the same stream.
pub(crate) const LIMIT: usize = 8 * 1024 * 1024;
pub(crate) type Lines<R> = FramedRead<R, LinesCodec>;

pub(crate) fn lines<R: AsyncRead>(source: R) -> Lines<R> {
    FramedRead::new(source, LinesCodec::new_with_max_length(LIMIT))
}

/// The next line, past any that is too long or not text. One such line says nothing about the next.
pub(crate) async fn next<R: AsyncRead + Unpin>(
    lines: &mut Lines<R>,
) -> std::io::Result<Option<String>> {
    let mut skipped = false;
    loop {
        match lines.next().await {
            Some(Ok(line)) => return Ok(Some(line)),
            Some(Err(LinesCodecError::Io(e))) if e.kind() != ErrorKind::InvalidData => {
                return Err(e);
            }
            Some(Err(_)) => skipped = true,
            // A framed reader pauses once after each error.
            None if std::mem::take(&mut skipped) => {}
            None => return Ok(None),
        }
    }
}

/// The rows a chat client writes. A client that is killed can leave half a row, which is no answer.
pub(crate) struct Rows(LinesCodec);

impl Rows {
    pub(crate) fn of<R: AsyncRead>(source: R) -> FramedRead<R, Self> {
        let lines = LinesCodec::new_with_max_length(32 * 1024 * 1024);
        FramedRead::new(source, Self(lines))
    }
}

impl Decoder for Rows {
    type Item = String;
    type Error = LinesCodecError;

    fn decode(&mut self, buf: &mut BytesMut) -> Result<Option<String>, LinesCodecError> {
        self.0.decode(buf)
    }

    fn decode_eof(&mut self, buf: &mut BytesMut) -> Result<Option<String>, LinesCodecError> {
        if let Some(row) = self.0.decode(buf)? {
            return Ok(Some(row));
        }
        let rest = self.0.decode_eof(buf)?;
        Ok(rest.filter(|row| serde_json::from_str::<IgnoredAny>(row).is_ok()))
    }
}

pub(crate) async fn single(source: impl AsyncRead + Unpin) -> std::io::Result<String> {
    let mut data = Vec::new();
    source
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut data)
        .await?;
    if data.len() > LIMIT {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Heldout input exceeds 8 MiB",
        ));
    }
    String::from_utf8(data).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::TryStreamExt;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn cancellation_keeps_partial_records_and_eof_emits_the_tail() {
        let (mut writer, reader) = tokio::io::duplex(32);
        let mut stream = lines(reader);
        writer.write_all(b"abc").await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(5), stream.try_next())
                .await
                .is_err()
        );
        writer.write_all(b"def\r\ntail").await.unwrap();
        drop(writer);
        assert_eq!(stream.try_next().await.unwrap().as_deref(), Some("abcdef"));
        assert_eq!(stream.try_next().await.unwrap().as_deref(), Some("tail"));
        assert!(stream.try_next().await.unwrap().is_none());
    }
    #[tokio::test]
    async fn an_unterminated_record_cannot_grow_without_limit() {
        assert!(lines(tokio::io::repeat(b'a')).try_next().await.is_err());
        assert!(single(tokio::io::repeat(b'x')).await.is_err());
    }
}
