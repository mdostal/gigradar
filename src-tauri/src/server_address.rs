//! Reads the server's address from its own output (PANT-4783).
//!
//! The server picks its port (server/start.mjs) and prints one line on stdout
//! once it can answer. Choosing a port here first would mean guessing which
//! one the server ends up on, and maybe showing another program's page.
//! electron/server-ready.ts does the same for the Electron window.

const READY_PREFIX: &str = "GIGRADAR_READY ";
const DIRECT_PREFIX: &str = "http://127.0.0.1:";

/// The direct address in a ready line, or `None` for any other line. Only an
/// address on this computer counts: the window opens whatever this returns.
pub fn parse_ready_line(line: &str) -> Option<String> {
    let json = line.trim_end().strip_prefix(READY_PREFIX)?;
    let ready: serde_json::Value = serde_json::from_str(json).ok()?;
    let direct = ready.get("direct")?.as_str()?;
    let port = direct.strip_prefix(DIRECT_PREFIX)?;
    if !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    port.parse::<u16>().ok()?;
    Some(direct.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_the_direct_address_not_the_local_name() {
        let line = "GIGRADAR_READY {\"url\":\"http://gigradar.localhost\",\"named\":true,\"direct\":\"http://127.0.0.1:41234\",\"name\":\"gigradar\"}\n";
        assert_eq!(parse_ready_line(line).as_deref(), Some("http://127.0.0.1:41234"));
    }

    #[test]
    fn ignores_every_other_line() {
        for line in [
            "gigradar: open http://gigradar.localhost",
            "GIGRADAR_READY not json",
            "GIGRADAR_READY {\"url\":\"http://127.0.0.1:41234\"}",
            "GIGRADAR_READY {\"direct\":\"http://example.com:80\"}",
            "GIGRADAR_READY {\"direct\":\"http://127.0.0.1:41234@example.com\"}",
            "GIGRADAR_READY {\"direct\":\"http://127.0.0.1:99999\"}",
            "log GIGRADAR_READY {\"direct\":\"http://127.0.0.1:41234\"}",
        ] {
            assert_eq!(parse_ready_line(line), None, "{line}");
        }
    }
}
