//! Downloads that survive a busy server, and the last good copy to fall back on.

use std::path::Path;
use std::time::Duration;

const MAX_ATTEMPTS: u32 = 3;
const MAX_RETRY_WAIT: Duration = Duration::from_secs(10);

fn retry_wait(attempt: u32, retry_after: Option<&str>) -> Duration {
    retry_after
        .and_then(|value| value.trim().parse::<f64>().ok())
        .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
        .unwrap_or(Duration::from_secs(1 << attempt))
        .min(MAX_RETRY_WAIT)
}

/// Rate limits, server errors and dropped connections are tried again. A timeout
/// is not, because the user has already waited for it once.
pub async fn get_bytes(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    let mut attempt = 0;
    loop {
        let (error, wait) = match client.get(url).send().await {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    match response.bytes().await {
                        Ok(bytes) => return Ok(bytes.to_vec()),
                        Err(error) if error.is_timeout() => return Err(error.to_string()),
                        Err(error) => (error.to_string(), retry_wait(attempt, None)),
                    }
                } else {
                    let error = format!("HTTP {status}");
                    if status.as_u16() != 429 && !status.is_server_error() {
                        return Err(error);
                    }
                    let retry_after = response
                        .headers()
                        .get("retry-after")
                        .and_then(|value| value.to_str().ok());
                    (error, retry_wait(attempt, retry_after))
                }
            }
            Err(error) if error.is_timeout() => return Err(error.to_string()),
            Err(error) => (error.to_string(), retry_wait(attempt, None)),
        };

        attempt += 1;
        if attempt >= MAX_ATTEMPTS {
            return Err(error);
        }
        tokio::time::sleep(wait).await;
    }
}

/// Writes beside the target first, so an interrupted write keeps the old copy.
pub fn save_copy(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Cache folder is missing")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let temporary = path.with_extension("tmp");
    std::fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&temporary, path).map_err(|error| error.to_string())
}

/// Returns fresh items, or the saved ones when the download failed or came back
/// empty. The second value describes the failure even when a copy covered it.
pub fn items_or_saved_copy(
    path: &Path,
    fresh: Result<Vec<serde_json::Value>, String>,
    is_worth_saving: impl Fn(&serde_json::Value) -> bool,
) -> (Option<Vec<serde_json::Value>>, Option<String>) {
    let error = match fresh {
        Ok(items) if !items.is_empty() => {
            let kept = items
                .iter()
                .filter(|item| is_worth_saving(item))
                .collect::<Vec<_>>();
            if !kept.is_empty() {
                let saved = serde_json::to_vec(&kept)
                    .map_err(|error| error.to_string())
                    .and_then(|bytes| save_copy(path, &bytes));
                if let Err(error) = saved {
                    eprintln!("Could not save {}: {error}", path.display());
                }
            }
            return (Some(items), None);
        }
        Ok(_) => "the list came back empty".to_string(),
        Err(error) => error,
    };

    let saved = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<serde_json::Value>>(&bytes).ok())
        .filter(|items| !items.is_empty());
    match saved {
        Some(items) => (
            Some(items),
            Some(format!("{error}; using the last saved list")),
        ),
        None => (None, Some(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};

    /// Answers one request per entry, then stops listening.
    fn serve(responses: Vec<&'static str>) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            for response in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let _ = stream.read(&mut [0; 2048]);
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        (url, handle)
    }

    const LIMITED: &str =
        "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0.01\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]";
    const MISSING: &str =
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    #[tokio::test]
    async fn rate_limited_download_is_tried_again() {
        let (url, server) = serve(vec![LIMITED, LIMITED, OK]);
        assert_eq!(get_bytes(&client(), &url).await.unwrap(), b"[]");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn download_gives_up_after_three_attempts_and_at_once_on_404() {
        let (url, server) = serve(vec![LIMITED, LIMITED, LIMITED]);
        assert!(get_bytes(&client(), &url)
            .await
            .unwrap_err()
            .contains("429"));
        server.join().unwrap();

        let (url, server) = serve(vec![MISSING]);
        assert!(get_bytes(&client(), &url)
            .await
            .unwrap_err()
            .contains("404"));
        server.join().unwrap();
    }

    #[test]
    fn retry_wait_follows_the_server_within_a_limit() {
        assert_eq!(retry_wait(0, None), Duration::from_secs(1));
        assert_eq!(retry_wait(1, Some("broken")), Duration::from_secs(2));
        assert_eq!(retry_wait(0, Some("2.5")), Duration::from_millis(2500));
        assert_eq!(retry_wait(0, Some("3600")), MAX_RETRY_WAIT);
        assert_eq!(retry_wait(0, Some("-1")), Duration::from_secs(1));
    }

    #[test]
    fn failed_or_empty_source_uses_the_saved_list() {
        let dir = std::env::temp_dir().join(format!("dqh-online-{}", std::process::id()));
        let path = dir.join("quests.json");
        let active = |item: &serde_json::Value| item["active"] == true;

        let (items, error) = items_or_saved_copy(&path, Err("HTTP 429".into()), active);
        assert!(items.is_none());
        assert_eq!(error.unwrap(), "HTTP 429");

        let list = vec![
            json!({"id": 1, "active": true}),
            json!({"id": 2, "active": false}),
        ];
        let (items, error) = items_or_saved_copy(&path, Ok(list), active);
        assert_eq!(items.unwrap().len(), 2);
        assert!(error.is_none());

        for fresh in [Err("HTTP 429".to_string()), Ok(Vec::new())] {
            let (items, error) = items_or_saved_copy(&path, fresh, active);
            assert_eq!(items.unwrap(), vec![json!({"id": 1, "active": true})]);
            assert!(error.unwrap().contains("last saved list"));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
