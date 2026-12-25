//! Commands arriving on stdin while a stream runs.

use std::io::BufRead;
use std::sync::mpsc;
use std::thread;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Control {
    /// Start the take a `record --standby` is holding, with this take's timer choice, or
    /// the reason the line could not be read.
    Go(Result<Go, String>),
    Stop,
    Cancel,
    /// End of file or a read error: the host went away.
    Closed,
}

/// Reads stdin lines on a detached thread. A person's Enter is Stop; machine callers send
/// `stop`, `cancel` or (to a standby) `go`, and other lines are ignored.
pub fn spawn(human: bool) -> mpsc::Receiver<Control> {
    let (sender, receiver): (mpsc::Sender<Control>, mpsc::Receiver<Control>) = mpsc::channel();
    let spawned: std::io::Result<thread::JoinHandle<()>> = thread::Builder::new()
        .name("onetake-stdin".into())
        .spawn(move || -> () {
            let stdin: std::io::Stdin = std::io::stdin();
            let mut reader: std::io::StdinLock<'static> = stdin.lock();
            let mut buffer: Vec<u8> = Vec::new();
            loop {
                buffer.clear();
                match reader.read_until(b'\n', &mut buffer) {
                    Ok(0) | Err(_) => {
                        // The receiver may already be gone when the tool is finishing.
                        let _ = sender.send(Control::Closed);
                        return;
                    }
                    Ok(_) => {
                        if let Some(control) = parse(&String::from_utf8_lossy(&buffer), human)
                            && sender.send(control).is_err()
                        {
                            return;
                        }
                    }
                }
            }
        });
    if spawned.is_err() {
        // Without a reader nothing can ever stop the take; behave as if the host left.
        let (fallback, receiver): (mpsc::Sender<Control>, mpsc::Receiver<Control>) =
            mpsc::channel();
        let _ = fallback.send(Control::Closed);
        return receiver;
    }
    receiver
}

/// The timer choice a `go` line may carry: `go`, `go --untimed` or `go --seconds 5.25`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Go {
    pub seconds: Option<String>,
    pub untimed: bool,
}

fn parse_go(rest: &str) -> Result<Go, String> {
    let mut go: Go = Go::default();
    let mut words: std::str::SplitWhitespace<'_> = rest.split_whitespace();
    while let Some(word) = words.next() {
        if word == "--untimed" {
            go.untimed = true;
        } else if word == "--seconds" {
            let value: &str = words
                .next()
                .ok_or_else(|| -> String { "--seconds needs a value".into() })?;
            go.seconds = Some(value.to_owned());
        } else if let Some(value) = word.strip_prefix("--seconds=") {
            go.seconds = Some(value.to_owned());
        } else {
            return Err(format!("Unknown go option {word}"));
        }
    }
    if go.untimed && go.seconds.is_some() {
        return Err("Use either --seconds or --untimed".into());
    }
    Ok(go)
}

pub fn parse(line: &str, human: bool) -> Option<Control> {
    let line: String = line.trim().to_ascii_lowercase();
    if !human
        && let Some(rest) = line.strip_prefix("go")
        && (rest.is_empty() || rest.starts_with(char::is_whitespace))
    {
        return Some(Control::Go(parse_go(rest)));
    }
    match line.as_str() {
        "stop" => Some(Control::Stop),
        "cancel" => Some(Control::Cancel),
        _ if human => Some(Control::Stop),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_lines_are_exact_commands_and_people_stop_with_enter() -> () {
        assert_eq!(parse("stop\n", false), Some(Control::Stop));
        assert_eq!(parse("cancel\r\n", false), Some(Control::Cancel));
        assert_eq!(parse(" STOP ", false), Some(Control::Stop));
        assert_eq!(parse("pause\n", false), None);
        assert_eq!(parse("\n", false), None);
        assert_eq!(parse("\n", true), Some(Control::Stop));
        assert_eq!(parse("anything\n", true), Some(Control::Stop));
        assert_eq!(parse("cancel\n", true), Some(Control::Cancel));
    }

    #[test]
    fn go_lines_carry_the_takes_timer() -> () {
        assert_eq!(parse("go\n", false), Some(Control::Go(Ok(Go::default()))));
        assert_eq!(
            parse("go --untimed\r\n", false),
            Some(Control::Go(Ok(Go {
                untimed: true,
                ..Go::default()
            })))
        );
        let timed: Go = Go {
            seconds: Some("5.25".into()),
            untimed: false,
        };
        assert_eq!(
            parse("go --seconds 5.25", false),
            Some(Control::Go(Ok(timed.clone())))
        );
        assert_eq!(
            parse("GO --seconds=5.25", false),
            Some(Control::Go(Ok(timed)))
        );
        assert!(matches!(
            parse("go --seconds", false),
            Some(Control::Go(Err(_)))
        ));
        assert!(matches!(
            parse("go --untimed --seconds 2", false),
            Some(Control::Go(Err(_)))
        ));
        assert!(matches!(
            parse("go --loud", false),
            Some(Control::Go(Err(_)))
        ));
        assert_eq!(parse("gopher", false), None);
        assert_eq!(parse("go\n", true), Some(Control::Stop));
    }
}
