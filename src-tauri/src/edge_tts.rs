use msedge_tts::error::Error as TtsError;
use msedge_tts::tts::{
    stream::{tokio_runtime::msedge_tts_split_async, SynthesizedResponse},
    SpeechConfig,
};
use std::{error::Error, future::Future, io, time::Duration};
use tauri::ipc::Response;
use tokio::time::{timeout_at, Instant};

const IDLE_TIMEOUT: Duration = Duration::from_secs(20);

// Retry only the handshake: no synthesis request has been sent at this point.
async fn connect_with_retry<T, F: Future<Output = Result<T, TtsError>>>(
    mut connect: impl FnMut() -> F,
) -> Result<T, String> {
    let deadline = Instant::now() + IDLE_TIMEOUT;
    let mut delays = [Duration::from_millis(200), Duration::from_millis(500)].into_iter();
    loop {
        let error = match timeout_at(deadline, connect())
            .await
            .map_err(|_| "request_timeout")?
        {
            Ok(connection) => return Ok(connection),
            Err(error) => error,
        };
        let transient = match &error {
            TtsError::TungsteniteError(ws) => ws
                .source()
                .and_then(|cause| cause.downcast_ref::<io::Error>())
                .is_some_and(|e| {
                    matches!(
                        e.kind(),
                        io::ErrorKind::UnexpectedEof
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::ConnectionAborted
                    )
                }),
            _ => false,
        };
        match delays.next() {
            Some(delay) if transient => {
                timeout_at(deadline, tokio::time::sleep(delay))
                    .await
                    .map_err(|_| "request_timeout")?;
            }
            _ => return Err(error.to_string()),
        }
    }
}

#[tauri::command]
pub async fn edge_tts(voice: String, chunks: Vec<String>) -> Result<Response, String> {
    // The client interpolates both values into SSML.
    let config = SpeechConfig {
        voice_name: voice
            .replace('&', "&amp;")
            .replace('\'', "&apos;")
            .replace('<', "&lt;"),
        audio_format: "audio-24khz-48kbitrate-mono-mp3".into(),
        pitch: 0,
        rate: 0,
        volume: 0,
    };
    let (mut sender, mut receiver) = connect_with_retry(msedge_tts_split_async).await?;
    let mut audio = Vec::new();
    for chunk in chunks {
        let text = chunk
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        timeout_at(Instant::now() + IDLE_TIMEOUT, sender.send(&text, &config))
            .await
            .map_err(|_| "request_timeout")?
            .map_err(|e| e.to_string())?;
        let start = audio.len();
        let mut deadline = Instant::now() + IDLE_TIMEOUT;
        while receiver.can_read().await {
            if Instant::now() >= deadline {
                return Err("request_timeout".into());
            }
            match timeout_at(deadline, receiver.read())
                .await
                .map_err(|_| "request_timeout")?
                .map_err(|e| e.to_string())?
            {
                Some(SynthesizedResponse::AudioBytes(bytes)) => {
                    audio.extend(bytes);
                    deadline = Instant::now() + IDLE_TIMEOUT;
                }
                Some(SynthesizedResponse::AudioMetadata(_)) => {
                    deadline = Instant::now() + IDLE_TIMEOUT
                }
                // read() can also return None on an exhausted socket.
                None if receiver.can_read().await => {
                    tokio::time::sleep(Duration::from_millis(5)).await
                }
                None => {}
            }
        }
        if audio.len() == start {
            return Err("no_audio_data".into());
        }
    }
    Ok(Response::new(audio))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

    #[test]
    fn handshake_retry_recovers_and_is_bounded() {
        tauri::async_runtime::block_on(async {
            for (kind, failures, expected_calls) in [
                (io::ErrorKind::UnexpectedEof, 1, 2),
                (io::ErrorKind::UnexpectedEof, 3, 3),
                (io::ErrorKind::InvalidData, 1, 1),
            ] {
                let mut calls = 0;
                let result = connect_with_retry(|| {
                    calls += 1;
                    ready(if calls <= failures {
                        Err(TtsError::TungsteniteError(
                            io::Error::new(kind, "handshake").into(),
                        ))
                    } else {
                        Ok(())
                    })
                })
                .await;
                assert_eq!(calls, expected_calls);
                assert_eq!(result.is_ok(), expected_calls > failures);
            }
        });
    }
}
