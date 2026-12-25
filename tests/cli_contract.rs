//! Runs the built `onetake-cli` and checks its output against `desktop/docs/TOOL-CONTRACT.md`.
//!
//! Tests that open the real default microphone run only with `ONETAKE_DEVICE_TESTS=1`. Every
//! run sees an empty models folder unless a test gives it one, so the tests never read, hash or
//! write the machine's installed speech models.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Output, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::Value;

const TOOL: &str = env!("CARGO_BIN_EXE_onetake-cli");

/// The tool, with an empty models folder of its own.
fn tool() -> Command {
    let empty: PathBuf = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("no-models");
    std::fs::create_dir_all(&empty).unwrap();
    let mut command: Command = Command::new(TOOL);
    command
        .env("ONETAKE_MODELS", empty)
        .env_remove("ONETAKE_MODEL_TABLE");
    command
}

fn run(args: &[&str]) -> Output {
    tool().args(args).stdin(Stdio::null()).output().unwrap()
}

fn run_paths(args: &[&std::ffi::OsStr]) -> Output {
    tool().args(args).stdin(Stdio::null()).output().unwrap()
}

/// Parses a one-shot answer: exactly one JSON document on stdout.
fn document(output: &Output) -> Value {
    let text: &str = std::str::from_utf8(&output.stdout).unwrap();
    assert!(text.ends_with('\n') && !text.contains('\r'), "{text:?}");
    assert_eq!(text.trim_end().lines().count(), 1, "{text:?}");
    serde_json::from_str(text.trim_end()).unwrap()
}

fn os(path: &Path) -> &std::ffi::OsStr {
    path.as_os_str()
}

/// Checks a finished event stream against the contract's framing rules.
fn check_stream(lines: &[String]) -> Vec<Value> {
    assert!(!lines.is_empty());
    let events: Vec<Value> = lines
        .iter()
        .map(|line: &String| -> Value {
            assert!(!line.contains('\r') && line.len() < 1024 * 1024);
            serde_json::from_str(line).unwrap_or_else(|e: serde_json::Error| -> Value {
                panic!("not JSON: {line:?}: {e}")
            })
        })
        .collect();
    let mut last_t: u64 = 0;
    for (seq, event) in events.iter().enumerate() {
        assert_eq!(event["seq"].as_u64(), Some(seq as u64), "{event}");
        let t: u64 = event["t_ms"].as_u64().unwrap();
        assert!(t >= last_t, "time went backwards at {event}");
        last_t = t;
        assert!(event["type"].is_string());
    }
    assert_eq!(events[0]["type"], "hello");
    assert_eq!(events[0]["schema"], "onetake-events");
    assert_eq!(events[0]["schema_version"], "1.0");
    assert_eq!(events[0]["tool"], "onetake-cli");
    assert_eq!(events[0]["tool_version"], env!("CARGO_PKG_VERSION"));
    let terminal = |e: &Value| -> bool {
        matches!(e["type"].as_str(), Some("result" | "error" | "cancelled"))
    };
    assert_eq!(
        events
            .iter()
            .filter(|e: &&Value| -> bool { terminal(e) })
            .count(),
        1
    );
    assert!(terminal(events.last().unwrap()));
    events
}

/// A running streaming call with line-by-line access to its events.
struct Stream {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: mpsc::Receiver<String>,
    seen: Vec<String>,
}

impl Stream {
    fn start(args: &[&std::ffi::OsStr]) -> Self {
        let mut command: Command = tool();
        command.args(args);
        Self::spawn(command)
    }

    fn spawn(mut command: Command) -> Self {
        let mut child: Child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout: std::process::ChildStdout = child.stdout.take().unwrap();
        let (sender, lines): (mpsc::Sender<String>, mpsc::Receiver<String>) = mpsc::channel();
        std::thread::spawn(move || -> () {
            let mut reader: BufReader<std::process::ChildStdout> = BufReader::new(stdout);
            loop {
                let mut line: String = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => return,
                    Ok(_) => {
                        assert!(line.ends_with('\n'));
                        if sender.send(line.trim_end_matches('\n').to_owned()).is_err() {
                            return;
                        }
                    }
                }
            }
        });
        let stdin: Option<ChildStdin> = child.stdin.take();
        Self {
            child,
            stdin,
            lines,
            seen: Vec::new(),
        }
    }

    /// Waits for the next event that satisfies `wanted`, keeping every line seen.
    fn until(&mut self, wanted: impl Fn(&Value) -> bool, limit: Duration) -> Value {
        let deadline: Instant = Instant::now() + limit;
        loop {
            let left: Duration = deadline.saturating_duration_since(Instant::now());
            let line: String = self.lines.recv_timeout(left).unwrap_or_else(
                |_: mpsc::RecvTimeoutError| -> String {
                    panic!("timed out; seen so far: {:#?}", self.seen)
                },
            );
            self.seen.push(line.clone());
            let event: Value = serde_json::from_str(&line).unwrap();
            if wanted(&event) {
                return event;
            }
        }
    }

    fn send(&mut self, command: &str) -> () {
        let stdin: &mut ChildStdin = self.stdin.as_mut().unwrap();
        stdin.write_all(command.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn close_stdin(&mut self) -> () {
        self.stdin = None;
    }

    /// Collects the rest of the stream and the exit code.
    fn finish(mut self, limit: Duration) -> (Vec<Value>, i32) {
        let deadline: Instant = Instant::now() + limit;
        loop {
            match self
                .lines
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(line) => self.seen.push(line),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let _ = self.child.kill();
                    panic!("stream did not end; seen: {:#?}", self.seen);
                }
            }
        }
        let status: std::process::ExitStatus = self.child.wait().unwrap();
        (check_stream(&self.seen), status.code().unwrap())
    }
}

fn stage(name: &'static str) -> impl Fn(&Value) -> bool {
    move |event: &Value| -> bool { event["type"] == "stage" && event["stage"] == name }
}

fn files_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder)
        .unwrap()
        .map(|e: std::io::Result<std::fs::DirEntry>| -> String {
            e.unwrap().file_name().to_string_lossy().into_owned()
        })
        .collect();
    names.sort();
    names
}

/// A settings file whose output folder has a Unicode name.
fn settings_with_folder(root: &Path) -> (PathBuf, PathBuf) {
    let folder: PathBuf = root.join("Takes テイク");
    std::fs::create_dir(&folder).unwrap();
    let settings: PathBuf = root.join("data").join("config.yaml");
    let pair: std::ffi::OsString = {
        let mut pair: std::ffi::OsString = "output_directory=".into();
        pair.push(folder.as_os_str());
        pair
    };
    let output: Output = run_paths(&[
        "config".as_ref(),
        "set".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
        &pair,
    ]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    (settings, folder)
}

#[test]
fn capabilities_describe_the_tool() -> () {
    let output: Output = run(&["--capabilities"]);
    assert_eq!(output.status.code(), Some(0));
    let caps: Value = document(&output);
    assert_eq!(caps["schema"], "onetake-capabilities");
    assert_eq!(caps["schema_version"], "1.0");
    assert_eq!(caps["tool"], "onetake-cli");
    assert_eq!(caps["tool_version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(caps["events"], serde_json::json!([1]));
    for feature in ["record", "play", "inputs", "config", "recover", "standby"] {
        assert!(
            caps["features"]
                .as_array()
                .unwrap()
                .contains(&Value::from(feature))
        );
    }
    assert!(caps["audio"]["host"].is_string());
    assert!(caps["audio"]["available"].is_boolean());
    #[cfg(windows)]
    assert_eq!(caps["audio"]["host"], "WASAPI");
}

#[test]
fn version_is_2_and_help_and_usage_errors_use_their_exit_codes() -> () {
    assert!(env!("CARGO_PKG_VERSION").starts_with("2."));
    let help: Output = run(&["--help"]);
    assert_eq!(help.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&help.stdout).contains("onetake-cli record"));
    assert_eq!(run(&["dance"]).status.code(), Some(2));
    assert_eq!(run(&[]).status.code(), Some(2));
    let json: Output = run(&["config", "get", "--json", "--bogus"]);
    assert_eq!(json.status.code(), Some(2));
    assert_eq!(document(&json)["error"]["code"], "USAGE");
    let events: Output = run(&["record", "--events", "2"]);
    assert_eq!(events.status.code(), Some(2));
    let lines: Vec<String> = String::from_utf8(events.stdout)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    let stream: Vec<Value> = check_stream(&lines);
    assert_eq!(stream.last().unwrap()["code"], "USAGE");
}

#[test]
fn config_get_reports_a_missing_file_as_a_first_run() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let settings: PathBuf = temp.path().join("none").join("config.yaml");
    let output: Output = run_paths(&[
        "config".as_ref(),
        "get".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
    ]);
    assert_eq!(output.status.code(), Some(0));
    let doc: Value = document(&output);
    assert_eq!(doc["schema"], "onetake-config");
    assert_eq!(doc["schema_version"], "1.0");
    assert_eq!(doc["state"], "missing");
    assert_eq!(doc["problem"], Value::Null);
    assert_eq!(doc["config"]["output_directory"], Value::Null);
    assert_eq!(doc["config"]["timer_seconds"], "5.25");
    assert_eq!(doc["config"]["mono_channel"], 1);
    assert_eq!(doc["config"]["channel_mode"], "mono");
    assert_eq!(doc["config"]["count_in_seconds"], 0);
    assert_eq!(doc["derived"]["destination_problem"], "DESTINATION_UNSET");
    assert!(
        !settings.parent().unwrap().exists(),
        "get must not create anything"
    );
}

#[test]
fn config_set_applies_keys_together_and_refuses_without_writing() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let (settings, folder): (PathBuf, PathBuf) = settings_with_folder(temp.path());
    let output: Output = run_paths(&[
        "config".as_ref(),
        "set".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
        "timer_enabled=true".as_ref(),
        "timer_seconds=1.5".as_ref(),
        "session_name_override=Narración".as_ref(),
        "count_in_seconds=2".as_ref(),
    ]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let doc: Value = document(&output);
    assert_eq!(doc["state"], "ok");
    assert_eq!(doc["config"]["timer_enabled"], true);
    assert_eq!(doc["config"]["timer_seconds"], "1.5");
    assert_eq!(doc["config"]["count_in_seconds"], 2);
    assert_eq!(doc["derived"]["destination_name"], "Takes テイク");
    assert_eq!(doc["derived"]["destination_problem"], Value::Null);
    assert_eq!(doc["derived"]["session_name"], "Narración");
    let next: &str = doc["derived"]["next_take_name"].as_str().unwrap();
    assert!(
        next.starts_with("Narración-") && next.ends_with("-1.wav"),
        "{next}"
    );
    assert_eq!(
        dunce::canonicalize(doc["config"]["output_directory"].as_str().unwrap()).unwrap(),
        dunce::canonicalize(&folder).unwrap()
    );
    let before: Vec<u8> = std::fs::read(&settings).unwrap();
    let refused: Output = run_paths(&[
        "config".as_ref(),
        "set".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
        "mono_channel=2".as_ref(),
        "count_in_seconds=99".as_ref(),
    ]);
    assert_eq!(refused.status.code(), Some(1));
    let error: Value = document(&refused);
    assert_eq!(error["error"]["code"], "TIMER_INVALID");
    assert!(error["error"]["message"].is_string());
    assert_eq!(std::fs::read(&settings).unwrap(), before);
    let gone: PathBuf = temp.path().join("gone");
    let mut pair: std::ffi::OsString = "output_directory=".into();
    pair.push(gone.as_os_str());
    let missing: Output = run_paths(&[
        "config".as_ref(),
        "set".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
        &pair,
    ]);
    assert_eq!(missing.status.code(), Some(1));
    let error: Value = document(&missing);
    assert_eq!(error["error"]["code"], "DESTINATION_MISSING");
    assert!(!error["error"]["message"].as_str().unwrap().contains("gone"));
    assert_eq!(std::fs::read(&settings).unwrap(), before);
}

#[test]
fn config_set_with_no_keys_creates_the_first_run_file() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let settings: PathBuf = temp.path().join("fresh").join("config.yaml");
    let output: Output = run_paths(&[
        "config".as_ref(),
        "set".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
    ]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    assert_eq!(document(&output)["state"], "ok");
    let yaml: String = std::fs::read_to_string(&settings).unwrap();
    assert!(yaml.contains("schema_version: 1"), "{yaml}");
    assert!(yaml.contains("output_directory: null"), "{yaml}");
}

#[test]
fn a_broken_file_is_a_state_left_untouched_until_reset_moves_it_aside() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let settings: PathBuf = temp.path().join("config.yaml");
    let broken: &str = "schema_version: [this is not yaml";
    std::fs::write(&settings, broken).unwrap();
    let args = |command: &'static str| -> Output {
        run_paths(&[
            "config".as_ref(),
            command.as_ref(),
            "--json".as_ref(),
            "--config".as_ref(),
            os(&settings),
        ])
    };
    let get: Output = args("get");
    assert_eq!(get.status.code(), Some(0));
    let doc: Value = document(&get);
    assert_eq!(doc["state"], "broken");
    assert_eq!(doc["problem"]["code"], "CONFIG_BROKEN");
    assert!(doc["problem"]["message"].is_string());
    assert_eq!(doc["config"], Value::Null);
    assert!(
        !doc["problem"]["message"]
            .as_str()
            .unwrap()
            .contains(&temp.path().display().to_string())
    );
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), broken);
    let set: Output = args("set");
    assert_eq!(set.status.code(), Some(1));
    assert_eq!(document(&set)["error"]["code"], "CONFIG_BROKEN");
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), broken);
    let reset: Output = args("reset");
    assert_eq!(reset.status.code(), Some(0), "{reset:?}");
    assert_eq!(document(&reset)["state"], "ok");
    let names: Vec<String> = files_in(temp.path());
    let aside: Vec<&String> = names
        .iter()
        .filter(|n: &&String| -> bool { n.starts_with("config.yaml.broken-") })
        .collect();
    assert_eq!(aside.len(), 1, "{names:?}");
    let stamp: &str = aside[0].strip_prefix("config.yaml.broken-").unwrap();
    assert!(stamp.len() == 10 && stamp.bytes().all(|b: u8| -> bool { b.is_ascii_digit() }));
    assert_eq!(
        std::fs::read_to_string(temp.path().join(aside[0])).unwrap(),
        broken
    );
    assert_eq!(document(&args("get"))["state"], "ok");
}

#[test]
fn inputs_answer_with_the_contract_shape() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let settings: PathBuf = temp.path().join("config.yaml");
    let output: Output = run_paths(&[
        "inputs".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
    ]);
    let doc: Value = document(&output);
    if output.status.code() == Some(1) {
        // A machine without an audio service answers with a code, never a crash.
        assert!(doc["error"]["code"].as_str().unwrap().starts_with("INPUT_"));
        return;
    }
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(doc["schema"], "onetake-inputs");
    assert_eq!(doc["schema_version"], "1.0");
    let inputs: &Vec<Value> = doc["inputs"].as_array().unwrap();
    assert!(
        inputs
            .iter()
            .filter(|i: &&Value| -> bool { i["is_default"] == true })
            .count()
            <= 1
    );
    for input in inputs {
        assert!(
            input["key"]
                .as_str()
                .is_some_and(|k: &str| -> bool { !k.is_empty() })
        );
        assert!(input["name"].is_string());
        assert!(input["channels"].is_u64() || input["channels"].is_null());
        assert!(input["sample_rate"].is_u64() || input["sample_rate"].is_null());
    }
    let selection: &Value = &doc["selection"];
    assert_eq!(selection["mode"], "default");
    assert!(selection["stereo_available"].is_boolean());
    match selection["problem"].as_str() {
        None => {
            let default: &Value = inputs
                .iter()
                .find(|i: &&Value| -> bool { i["is_default"] == true })
                .unwrap();
            assert_eq!(selection["key"], default["key"]);
        }
        Some(code) => assert!(
            [
                "INPUT_NONE",
                "INPUT_PINNED_MISSING",
                "INPUT_CHANNEL_INVALID",
                "INPUT_OPEN_FAILED"
            ]
            .contains(&code)
        ),
    }
}

/// A crash-left take: a valid 24-bit mono header that still says zero data bytes.
fn crashed_partial(path: &Path, frames: u32) -> () {
    let rate: u32 = 48_000;
    let mut bytes: Vec<u8> = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&36_u32.to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16_u32.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&rate.to_le_bytes());
    bytes.extend_from_slice(&(rate * 3).to_le_bytes());
    bytes.extend_from_slice(&3_u16.to_le_bytes());
    bytes.extend_from_slice(&24_u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&0_u32.to_le_bytes());
    for i in 0..frames {
        bytes.extend_from_slice(&(i * 1000).to_le_bytes()[..3]);
    }
    // A torn final frame, as a crash mid-write leaves it.
    bytes.extend_from_slice(&[0x11, 0x22]);
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn recover_repairs_a_truncated_partial_and_names_only_files() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let (settings, folder): (PathBuf, PathBuf) = settings_with_folder(temp.path());
    let partial: PathBuf = folder.join("Takes テイク-1127261432-2.partial.wav");
    crashed_partial(&partial, 101);
    let junk: PathBuf = folder.join("Takes テイク-1127261432-3.partial.wav");
    std::fs::write(&junk, b"not a wav").unwrap();
    std::fs::write(folder.join("someone-else.partial.wav"), b"leave me").unwrap();
    let output: Output = run_paths(&[
        "recover".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
    ]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let doc: Value = document(&output);
    assert_eq!(
        doc,
        serde_json::json!({
            "schema": "onetake-recovery", "schema_version": "1.0",
            "repaired": ["Takes テイク-1127261432-2.partial.wav"],
            "active": [],
            "unrecoverable": [{"name": "Takes テイク-1127261432-3.partial.wav", "code": "RECOVERY_FAILED"}]
        })
    );
    assert_eq!(hound::WavReader::open(&partial).unwrap().duration(), 101);
    assert_eq!(std::fs::read(&junk).unwrap(), b"not a wav");
    assert_eq!(
        std::fs::read(folder.join("someone-else.partial.wav")).unwrap(),
        b"leave me"
    );
    let unset: Output = run_paths(&[
        "recover".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&temp.path().join("missing.yaml")),
    ]);
    assert_eq!(unset.status.code(), Some(0));
    let empty: Value = document(&unset);
    assert_eq!(empty["repaired"], serde_json::json!([]));
    assert_eq!(empty["unrecoverable"], serde_json::json!([]));
}

#[test]
fn record_to_a_missing_destination_fails_with_its_code_and_no_path() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let settings: PathBuf = temp.path().join("config.yaml");
    let gone: PathBuf = temp.path().join("vanished folder");
    let stream: Stream = Stream::start(&[
        "record".as_ref(),
        "--events".as_ref(),
        "1".as_ref(),
        "--config".as_ref(),
        os(&settings),
        "--output-dir".as_ref(),
        os(&gone),
    ]);
    let (events, code): (Vec<Value>, i32) = stream.finish(Duration::from_secs(20));
    assert_eq!(code, 1);
    assert_eq!(events[1]["type"], "stage");
    assert_eq!(events[1]["stage"], "preparing");
    let error: &Value = events.last().unwrap();
    assert_eq!(error["type"], "error");
    assert_eq!(error["code"], "DESTINATION_MISSING");
    assert!(error["details"].is_object());
    let text: String = serde_json::to_string(&events).unwrap();
    assert!(!text.contains("vanished folder"), "{text}");
    assert!(!gone.exists());
    let unset: Stream = Stream::start(&[
        "record".as_ref(),
        "--events".as_ref(),
        "1".as_ref(),
        "--config".as_ref(),
        os(&settings),
    ]);
    let (events, code): (Vec<Value>, i32) = unset.finish(Duration::from_secs(20));
    assert_eq!(code, 1);
    assert_eq!(events.last().unwrap()["code"], "DESTINATION_UNSET");
}

fn standby(settings: &Path) -> Stream {
    let mut stream: Stream = Stream::start(&[
        "record".as_ref(),
        "--events".as_ref(),
        "1".as_ref(),
        "--config".as_ref(),
        os(settings),
        "--standby".as_ref(),
    ]);
    stream.until(stage("standby"), Duration::from_secs(20));
    stream
}

#[test]
fn a_standby_waits_for_go_and_reads_the_settings_then() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let settings: PathBuf = temp.path().join("config.yaml");
    let folder: PathBuf = temp.path().join("Takes");
    std::fs::create_dir(&folder).unwrap();

    // The end of its input before go is a cancel; nothing is opened or written.
    let mut closed: Stream = standby(&settings);
    closed.close_stdin();
    let (events, code): (Vec<Value>, i32) = closed.finish(Duration::from_secs(10));
    assert_eq!(code, 130);
    let kinds: Vec<&str> = events
        .iter()
        .map(|e: &Value| -> &str { e["stage"].as_str().unwrap_or(e["type"].as_str().unwrap()) })
        .collect();
    assert_eq!(kinds, ["hello", "standby", "cancelled"]);
    assert_eq!(events[2]["reason"], "stdin_closed");

    let mut cancelled: Stream = standby(&settings);
    cancelled.send("stop");
    let (events, code): (Vec<Value>, i32) = cancelled.finish(Duration::from_secs(10));
    assert_eq!(code, 130);
    assert_eq!(events.last().unwrap()["reason"], "command");

    // A go line it cannot read is a usage error.
    let mut bad: Stream = standby(&settings);
    bad.send("go --loud");
    let (events, code): (Vec<Value>, i32) = bad.finish(Duration::from_secs(10));
    assert_eq!(code, 2);
    assert_eq!(events.last().unwrap()["code"], "USAGE");

    // The settings are read at go: no folder was chosen when the standby started, nor at go.
    let mut unset: Stream = standby(&settings);
    unset.send("go --untimed");
    let (events, code): (Vec<Value>, i32) = unset.finish(Duration::from_secs(10));
    assert_eq!(code, 1);
    assert_eq!(events[2]["stage"], "preparing");
    assert_eq!(events.last().unwrap()["code"], "DESTINATION_UNSET");

    // A folder chosen while the standby waits is the one the take uses; the go line's timer
    // is checked like --seconds.
    let mut timed: Stream = standby(&settings);
    let pair: std::ffi::OsString = {
        let mut pair: std::ffi::OsString = "output_directory=".into();
        pair.push(folder.as_os_str());
        pair
    };
    let output: Output = run_paths(&[
        "config".as_ref(),
        "set".as_ref(),
        "--json".as_ref(),
        "--config".as_ref(),
        os(&settings),
        &pair,
    ]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    timed.send("go --seconds 0");
    let (events, code): (Vec<Value>, i32) = timed.finish(Duration::from_secs(10));
    assert_eq!(code, 1);
    assert_eq!(events.last().unwrap()["code"], "TIMER_INVALID");
    assert!(files_in(&folder).is_empty());
}

/// Starts a take with a count-in, or returns None when this machine has no usable input.
fn count_in_stream(settings: &Path, folder: &Path) -> Option<Stream> {
    let mut stream: Stream = Stream::start(&[
        "record".as_ref(),
        "--events".as_ref(),
        "1".as_ref(),
        "--config".as_ref(),
        os(settings),
        "--output-dir".as_ref(),
        os(folder),
        "--count-in".as_ref(),
        "3".as_ref(),
    ]);
    let event: Value = stream.until(
        |e: &Value| -> bool { e["type"] == "count_in" || e["type"] == "error" },
        Duration::from_secs(20),
    );
    if event["type"] == "error" {
        let code: &str = event["code"].as_str().unwrap();
        assert!(code.starts_with("INPUT_"), "{event}");
        eprintln!("skipping count-in cancel: no usable input ({code})");
        return None;
    }
    assert_eq!(event["remaining"], 3);
    Some(stream)
}

#[test]
fn cancel_or_eof_during_count_in_leaves_no_file() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let settings: PathBuf = temp.path().join("config.yaml");
    let folder: PathBuf = temp.path().join("Takes");
    std::fs::create_dir(&folder).unwrap();
    let Some(mut stream): Option<Stream> = count_in_stream(&settings, &folder) else {
        return;
    };
    stream.send("cancel");
    let (events, code): (Vec<Value>, i32) = stream.finish(Duration::from_secs(5));
    assert_eq!(code, 130);
    let kinds: Vec<&str> = events
        .iter()
        .map(|e: &Value| -> &str { e["stage"].as_str().unwrap_or(e["type"].as_str().unwrap()) })
        .collect();
    assert_eq!(
        kinds[..4],
        ["hello", "preparing", "count_in", "count_in"],
        "{kinds:?}"
    );
    assert_eq!(events[2]["seconds"], 3);
    assert_eq!(events.last().unwrap()["type"], "cancelled");
    assert_eq!(events.last().unwrap()["reason"], "command");
    assert!(!kinds.contains(&"opening"));
    assert!(files_in(&folder).is_empty());

    let Some(mut closed): Option<Stream> = count_in_stream(&settings, &folder) else {
        return;
    };
    closed.close_stdin();
    let (events, code): (Vec<Value>, i32) = closed.finish(Duration::from_secs(5));
    assert_eq!(code, 130);
    assert_eq!(events.last().unwrap()["reason"], "stdin_closed");
    assert!(files_in(&folder).is_empty());
    assert!(!settings.exists(), "record never writes settings");
}

#[test]
fn play_reports_a_missing_take() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let take: PathBuf = temp.path().join("gone take.wav");
    let stream: Stream = Stream::start(&[
        "play".as_ref(),
        "--events".as_ref(),
        "1".as_ref(),
        "--".as_ref(),
        os(&take),
    ]);
    let (events, code): (Vec<Value>, i32) = stream.finish(Duration::from_secs(10));
    assert_eq!(code, 1);
    assert_eq!(events.last().unwrap()["code"], "TAKE_MISSING");
    assert!(
        !serde_json::to_string(&events)
            .unwrap()
            .contains("gone take")
    );
}

#[cfg(windows)]
#[test]
fn transcribe_never_replaces_a_file_beside_the_take() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let take: PathBuf = temp.path().join("t-1224261200-1.wav");
    // A real take (a second of silence), so a tool that ignored the taken name would transcribe it.
    let spec: hound::WavSpec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut wav: hound::WavWriter<std::io::BufWriter<std::fs::File>> =
        hound::WavWriter::create(&take, spec).unwrap();
    for _ in 0..16_000 {
        wav.write_sample(0_i16).unwrap();
    }
    wav.finalize().unwrap();
    let notes: PathBuf = temp.path().join("t-1224261200-1.txt");
    std::fs::write(&notes, b"the person's own notes").unwrap();
    let stream: Stream = Stream::start(&[
        "transcribe".as_ref(),
        "--events".as_ref(),
        "1".as_ref(),
        "--".as_ref(),
        os(&take),
    ]);
    let (events, code): (Vec<Value>, i32) = stream.finish(Duration::from_secs(30));
    assert_eq!(code, 1);
    assert_eq!(
        events.last().unwrap()["code"],
        "TRANSCRIPT_EXISTS",
        "{events:?}"
    );
    assert_eq!(std::fs::read(&notes).unwrap(), b"the person's own notes");
    assert_eq!(
        files_in(temp.path()),
        ["t-1224261200-1.txt", "t-1224261200-1.wav"]
    );
}

// ---- Awkward paths -------------------------------------------------------------------------

/// Output folders a person can pick: spaces, a quote, a leading dash, non-Latin and emoji names,
/// and one whose full path is over 260 characters (Windows' old MAX_PATH). Each is made under `root`.
fn awkward_folders(root: &Path) -> Vec<(&'static str, PathBuf)> {
    let long: PathBuf = root
        .join("long")
        .join("a".repeat(90))
        .join("b".repeat(90))
        .join("c".repeat(90))
        // The folder's name is the session name, which is at most 80 characters.
        .join("Long takes");
    vec![
        ("spaces", root.join("My  Takes and   more spaces")),
        // Windows allows no double quote in a name; a person's folder has apostrophes.
        ("quote", root.join("Someone's 'best' takes")),
        ("leading dash", root.join("-takes --not-a-flag")),
        ("non-Latin", root.join("日本語 テイク")),
        ("emoji", root.join("Takes 🎙️ live")),
        ("over 260 characters", long),
    ]
}

/// Runs the tool in `cwd`, for paths given relative to it.
fn run_in(cwd: &Path, args: &[&std::ffi::OsStr]) -> Output {
    tool()
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .unwrap()
}

#[test]
fn awkward_folder_and_file_paths_work_end_to_end() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    for (what, folder) in awkward_folders(temp.path()) {
        if what == "over 260 characters" {
            assert!(folder.as_os_str().len() > 260, "{}", folder.display());
        }
        std::fs::create_dir_all(&folder).unwrap();
        // The settings file lives in the awkward folder too.
        let settings: PathBuf = folder.join("data").join("config.yaml");
        let mut pair: std::ffi::OsString = "output_directory=".into();
        pair.push(folder.as_os_str());
        let set: Output = run_paths(&[
            "config".as_ref(),
            "set".as_ref(),
            "--json".as_ref(),
            "--config".as_ref(),
            os(&settings),
            &pair,
        ]);
        assert_eq!(set.status.code(), Some(0), "{what}: {set:?}");
        let get: Output = run_paths(&[
            "config".as_ref(),
            "get".as_ref(),
            "--json".as_ref(),
            "--config".as_ref(),
            os(&settings),
        ]);
        assert_eq!(get.status.code(), Some(0), "{what}: {get:?}");
        let doc: Value = document(&get);
        assert_eq!(doc["state"], "ok", "{what}: {doc}");
        assert_eq!(
            doc["derived"]["destination_problem"],
            Value::Null,
            "{what}: {doc}"
        );
        assert_eq!(
            doc["derived"]["destination_name"],
            folder.file_name().unwrap().to_string_lossy().as_ref(),
            "{what}"
        );
        assert_eq!(
            dunce::canonicalize(doc["config"]["output_directory"].as_str().unwrap()).unwrap(),
            dunce::canonicalize(&folder).unwrap(),
            "{what}"
        );

        // A crashed take in the folder is found and repaired.
        let session: &str = doc["derived"]["session_name"].as_str().unwrap();
        let partial_name: String = format!("{session}-1127261432-2.partial.wav");
        let partial: PathBuf = folder.join(&partial_name);
        crashed_partial(&partial, 101);
        let recover: Output = run_paths(&[
            "recover".as_ref(),
            "--json".as_ref(),
            "--config".as_ref(),
            os(&settings),
        ]);
        assert_eq!(recover.status.code(), Some(0), "{what}: {recover:?}");
        let recovered: Value = document(&recover);
        assert_eq!(
            recovered["repaired"],
            serde_json::json!([partial_name]),
            "{what}: {recovered}"
        );
        assert_eq!(
            hound::WavReader::open(&partial).unwrap().duration(),
            101,
            "{what}"
        );

        // A take path in the folder: missing, it is TAKE_MISSING, and no path is printed.
        let take: PathBuf = folder.join("gone take.wav");
        let play: Stream = Stream::start(&[
            "play".as_ref(),
            "--events".as_ref(),
            "1".as_ref(),
            "--".as_ref(),
            os(&take),
        ]);
        let (events, code): (Vec<Value>, i32) = play.finish(Duration::from_secs(10));
        assert_eq!(code, 1, "{what}");
        assert_eq!(events.last().unwrap()["code"], "TAKE_MISSING", "{what}");
        assert!(
            !serde_json::to_string(&events)
                .unwrap()
                .contains("gone take"),
            "{what}"
        );

        // A take to a folder under it that has gone: its code, before any device is opened.
        let gone: PathBuf = folder.join("vanished");
        let record: Stream = Stream::start(&[
            "record".as_ref(),
            "--events".as_ref(),
            "1".as_ref(),
            "--config".as_ref(),
            os(&settings),
            "--output-dir".as_ref(),
            os(&gone),
        ]);
        let (events, code): (Vec<Value>, i32) = record.finish(Duration::from_secs(20));
        assert_eq!(code, 1, "{what}");
        assert_eq!(
            events.last().unwrap()["code"],
            "DESTINATION_MISSING",
            "{what}"
        );
        assert!(!gone.exists(), "{what}");
    }
}

#[test]
fn relative_paths_with_a_leading_dash_are_paths_not_flags() -> () {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    // `--config` takes the next argument whatever it starts with.
    let get: Output = run_in(
        temp.path(),
        &[
            "config".as_ref(),
            "get".as_ref(),
            "--json".as_ref(),
            "--config".as_ref(),
            "-settings.yaml".as_ref(),
        ],
    );
    assert_eq!(get.status.code(), Some(0), "{get:?}");
    assert_eq!(document(&get)["state"], "missing");
    let set: Output = run_in(
        temp.path(),
        &[
            "config".as_ref(),
            "set".as_ref(),
            "--json".as_ref(),
            "--config=-settings.yaml".as_ref(),
        ],
    );
    assert_eq!(set.status.code(), Some(0), "{set:?}");
    assert!(temp.path().join("-settings.yaml").is_file());
    // After `--`, every argument is a take, even one that looks like a flag.
    let play: Output = run_in(
        temp.path(),
        &[
            "play".as_ref(),
            "--events".as_ref(),
            "1".as_ref(),
            "--".as_ref(),
            "--help.wav".as_ref(),
        ],
    );
    assert_eq!(play.status.code(), Some(1), "{play:?}");
    let lines: Vec<String> = String::from_utf8(play.stdout)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(check_stream(&lines).last().unwrap()["code"], "TAKE_MISSING");
}

// ---- Real microphone, opt-in -------------------------------------------------------------

fn device_tests() -> bool {
    std::env::var_os("ONETAKE_DEVICE_TESTS")
        .is_some_and(|v: std::ffi::OsString| -> bool { v == "1" })
}

struct DeviceTake {
    events: Vec<Value>,
    code: i32,
}

/// Records from the default input and ends the take with `end` once `after` frames exist.
fn device_take(
    folder: &Path,
    settings: &Path,
    extra: &[&str],
    end: &str,
    after: f64,
) -> DeviceTake {
    let mut args: Vec<&std::ffi::OsStr> = vec![
        "record".as_ref(),
        "--events".as_ref(),
        "1".as_ref(),
        "--config".as_ref(),
        os(settings),
        "--output-dir".as_ref(),
        os(folder),
    ];
    args.extend(
        extra
            .iter()
            .map(|a: &&str| -> &std::ffi::OsStr { a.as_ref() }),
    );
    let mut stream: Stream = Stream::start(&args);
    let recording: Value = stream.until(stage("recording"), Duration::from_secs(20));
    let input: Value = stream
        .seen
        .iter()
        .map(|l: &String| -> Value { serde_json::from_str(l).unwrap() })
        .find(|e: &Value| -> bool { e["type"] == "input" })
        .unwrap();
    let rate: f64 = input["sample_rate"].as_f64().unwrap();
    assert!(recording["take_name"].as_str().unwrap().ends_with(".wav"));
    stream.until(
        |e: &Value| -> bool {
            e["type"] == "level" && e["frames"].as_f64().unwrap() >= after * rate
        },
        Duration::from_secs(10),
    );
    if end == "eof" {
        stream.close_stdin();
    } else {
        stream.send(end);
    }
    let (events, code): (Vec<Value>, i32) = stream.finish(Duration::from_secs(10));
    DeviceTake { events, code }
}

fn levels(events: &[Value]) -> Vec<&Value> {
    events
        .iter()
        .filter(|e: &&Value| -> bool { e["type"] == "level" })
        .collect()
}

fn check_levels(events: &[Value]) -> () {
    let levels: Vec<&Value> = levels(events);
    assert!(levels.len() >= 5, "only {} level events", levels.len());
    let mut last: u64 = 0;
    let mut gaps: Vec<u64> = Vec::new();
    for pair in levels.windows(2) {
        gaps.push(pair[1]["t_ms"].as_u64().unwrap() - pair[0]["t_ms"].as_u64().unwrap());
    }
    for level in &levels {
        let frames: u64 = level["frames"].as_u64().unwrap();
        assert!(frames >= last, "frames decreased");
        last = frames;
        let peak: f64 = level["peak"].as_f64().unwrap();
        assert!((0.0..=1.0).contains(&peak));
    }
    gaps.sort_unstable();
    let median: u64 = gaps[gaps.len() / 2];
    assert!(
        (25..=50).contains(&median),
        "level cadence median {median} ms"
    );
}

fn result_take(take: &DeviceTake) -> &Value {
    assert_eq!(take.code, 0, "{:#?}", take.events);
    let result: &Value = take.events.last().unwrap();
    assert_eq!(result["type"], "result");
    &result["take"]
}

#[test]
fn device_takes_pad_stop_and_survive_eof() -> () {
    if !device_tests() {
        eprintln!("set ONETAKE_DEVICE_TESTS=1 to record from the default input");
        return;
    }
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let folder: PathBuf = temp.path().join("Takes");
    std::fs::create_dir(&folder).unwrap();
    let settings: PathBuf = temp.path().join("config.yaml");

    // A timed 1.5 s take stopped early at about 0.5 s is padded with silence to exactly 1.5 s.
    let timed: DeviceTake = device_take(&folder, &settings, &["--seconds", "1.5"], "stop", 0.5);
    check_levels(&timed.events);
    let take: &Value = result_take(&timed);
    let rate: u64 = take["sample_rate"].as_u64().unwrap();
    let target: u64 = (rate * 3).div_ceil(2);
    let recording: &Value = timed
        .events
        .iter()
        .find(|e: &&Value| -> bool { e["stage"] == "recording" })
        .unwrap();
    assert_eq!(recording["target_frames"].as_u64(), Some(target));
    assert_eq!(recording["target_seconds"].as_f64(), Some(1.5));
    let finalizing: &Value = timed
        .events
        .iter()
        .find(|e: &&Value| -> bool { e["stage"] == "finalizing" })
        .unwrap();
    let padded: u64 = take["padded_frames"].as_u64().unwrap();
    assert_eq!(finalizing["padding_frames"].as_u64(), Some(padded));
    assert_eq!(take["frames"].as_u64(), Some(target));
    assert_eq!(take["seconds"].as_f64(), Some(1.5));
    let captured: u64 = target - padded;
    let last_level: u64 = levels(&timed.events).last().unwrap()["frames"]
        .as_u64()
        .unwrap();
    assert!(
        captured >= last_level && padded > 0,
        "captured {captured}, padded {padded}"
    );
    let file: PathBuf = PathBuf::from(take["file"].as_str().unwrap());
    assert_eq!(
        file.file_name().unwrap().to_string_lossy(),
        take["name"].as_str().unwrap()
    );
    let mut reader: hound::WavReader<std::io::BufReader<std::fs::File>> =
        hound::WavReader::open(&file).unwrap();
    let channels: u64 = u64::from(reader.spec().channels);
    assert_eq!(reader.spec().bits_per_sample, 24);
    assert_eq!(u64::from(reader.spec().sample_rate), rate);
    assert_eq!(channels, take["channels"].as_u64().unwrap());
    assert_eq!(u64::from(reader.duration()), target);
    let samples: Vec<i32> = reader.samples::<i32>().map(Result::unwrap).collect();
    let tail: &[i32] = &samples[(captured * channels) as usize..];
    assert_eq!(tail.len() as u64, padded * channels);
    assert!(
        tail.iter().all(|s: &i32| -> bool { *s == 0 }),
        "padding is not silent"
    );
    drop(reader);
    eprintln!(
        "timed: rate {rate} Hz, channels {channels}, target {target}, captured {captured}, padded {padded}"
    );

    // An untimed take ends at the last captured frame.
    let untimed: DeviceTake = device_take(&folder, &settings, &["--untimed"], "stop", 0.5);
    check_levels(&untimed.events);
    let take: &Value = result_take(&untimed);
    let frames: u64 = take["frames"].as_u64().unwrap();
    assert_eq!(take["padded_frames"].as_u64(), Some(0));
    assert!(frames >= rate / 2, "{frames}");
    let untimed_file: PathBuf = PathBuf::from(take["file"].as_str().unwrap());
    assert_eq!(
        u64::from(hound::WavReader::open(&untimed_file).unwrap().duration()),
        frames
    );
    eprintln!("untimed: rate {rate} Hz, frames {frames}");

    // The host going away after capture began keeps the take.
    let closed: DeviceTake = device_take(&folder, &settings, &["--untimed"], "eof", 0.5);
    let take: &Value = result_take(&closed);
    let eof_frames: u64 = take["frames"].as_u64().unwrap();
    assert!(eof_frames >= rate / 2);
    let eof_file: PathBuf = PathBuf::from(take["file"].as_str().unwrap());
    assert_eq!(
        u64::from(hound::WavReader::open(&eof_file).unwrap().duration()),
        eof_frames
    );
    eprintln!("eof: frames {eof_frames}");

    let names: Vec<String> = files_in(&folder);
    assert_eq!(names.len(), 3, "{names:?}");
    assert!(
        names
            .iter()
            .all(|n: &String| -> bool { !n.contains(".partial.") })
    );
    for name in names {
        std::fs::remove_file(folder.join(name)).unwrap();
    }
    drop(temp);
}

// ---- Speech models -------------------------------------------------------------------------

/// What the test server sends for one path.
#[derive(Clone)]
struct Route {
    body: Vec<u8>,
    /// Answer with this status and no body instead.
    status: Option<u16>,
    /// A pause after every 4 KiB, to make a download slow enough to stop part-way.
    pause: Duration,
}

/// Every request the test server answered: its path and its Range header.
type Seen = std::sync::Arc<std::sync::Mutex<Vec<(String, Option<String>)>>>;
type Routes = std::sync::Arc<Vec<(&'static str, Route)>>;

/// A small HTTP server on the loopback address that honours `Range: bytes=N-`, closes each
/// connection after its answer, and keeps the path and the Range header of every request.
struct Server {
    base: String,
    seen: Seen,
}

fn serve(routes: Vec<(&'static str, Route)>) -> Server {
    use std::io::Read;
    let listener: std::net::TcpListener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base: String = format!("http://{}", listener.local_addr().unwrap());
    let seen: Seen = std::sync::Arc::default();
    let log: Seen = std::sync::Arc::clone(&seen);
    let routes: Routes = std::sync::Arc::new(routes);
    std::thread::spawn(move || -> () {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let routes: Routes = std::sync::Arc::clone(&routes);
            let log: Seen = std::sync::Arc::clone(&log);
            std::thread::spawn(move || -> () {
                let mut head: Vec<u8> = Vec::new();
                let mut byte: [u8; 1] = [0];
                while !head.ends_with(b"\r\n\r\n") {
                    if stream.read(&mut byte).unwrap_or(0) == 0 {
                        return;
                    }
                    head.push(byte[0]);
                }
                let head: String = String::from_utf8_lossy(&head).into_owned();
                let path: String = head.split(' ').nth(1).unwrap_or("").to_owned();
                let range: Option<String> = head.lines().find_map(|l: &str| -> Option<String> {
                    l.to_ascii_lowercase()
                        .strip_prefix("range: bytes=")
                        .map(|r: &str| -> String { r.trim().to_owned() })
                });
                log.lock().unwrap().push((path.clone(), range.clone()));
                let Some((_, route)) = routes.iter().find(|(p, _)| -> bool { *p == path }) else {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    return;
                };
                if let Some(status) = route.status {
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    return;
                }
                let total: usize = route.body.len();
                let start: usize = range
                    .as_deref()
                    .and_then(|r: &str| -> Option<usize> { r.strip_suffix('-')?.parse().ok() })
                    .unwrap_or(0)
                    .min(total);
                let head: String = if range.is_some() {
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{}/{total}\r\nConnection: close\r\n\r\n",
                        total - start,
                        total.saturating_sub(1)
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                    )
                };
                if stream.write_all(head.as_bytes()).is_err() {
                    return;
                }
                for piece in route.body[start..].chunks(4096) {
                    if stream.write_all(piece).is_err() {
                        return;
                    }
                    std::thread::sleep(route.pause);
                }
            });
        }
    });
    Server { base, seen }
}

/// Bytes that differ from offset to offset, so a misplaced range changes the hash.
fn pattern(length: usize, seed: u8) -> Vec<u8> {
    (0..length)
        .map(|i: usize| -> u8 { (i as u8).wrapping_mul(31).wrapping_add(seed) ^ (i >> 8) as u8 })
        .collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|b: &u8| -> String { format!("{b:02x}") })
        .collect()
}

/// A models folder and a test table naming two small models served by `server`.
struct Models {
    _temp: tempfile::TempDir,
    folder: PathBuf,
    table: PathBuf,
    live: Vec<u8>,
    second: Vec<u8>,
}

const LIVE_FILE: &str = "live-test.gguf";
const FINAL_FILE: &str = "final-test.gguf";

fn models_for(server: &Server, live: Vec<u8>, second: Vec<u8>) -> Models {
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let folder: PathBuf = temp.path().join("models");
    let table: PathBuf = temp.path().join("table.json");
    let pin = |role: &str, file: &str, body: &[u8]| -> Value {
        serde_json::json!({
            "role": role,
            "file": file,
            "bytes": body.len(),
            "sha256": sha256_hex(body),
            "url": format!("{}/{file}", server.base),
        })
    };
    std::fs::write(
        &table,
        serde_json::to_string(&[
            pin("live", LIVE_FILE, &live),
            pin("final", FINAL_FILE, &second),
        ])
        .unwrap(),
    )
    .unwrap();
    Models {
        _temp: temp,
        folder,
        table,
        live,
        second,
    }
}

impl Models {
    fn command(&self, args: &[&str]) -> Command {
        let mut command: Command = tool();
        command
            .args(args)
            .env("ONETAKE_MODELS", &self.folder)
            .env("ONETAKE_MODEL_TABLE", &self.table);
        command
    }

    fn list(&self) -> Value {
        let output: Output = self
            .command(&["models", "--json"])
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(0), "{output:?}");
        document(&output)
    }

    fn download(&self) -> Stream {
        Stream::spawn(self.command(&["models", "download", "--events", "1"]))
    }
}

fn states(list: &Value) -> Vec<String> {
    list["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m: &Value| -> String { m["state"].as_str().unwrap().to_owned() })
        .collect()
}

#[test]
fn models_lists_the_pinned_models_and_what_is_installed() -> () {
    let output: Output = run(&["models", "--json"]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let list: Value = document(&output);
    assert_eq!(list["schema"], "onetake-models");
    assert_eq!(list["schema_version"], "1.0");
    assert_eq!(list["supported"], cfg!(windows));
    let models: &Vec<Value> = list["models"].as_array().unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["role"], "live");
    assert_eq!(
        models[0]["file"],
        "nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf"
    );
    assert_eq!(models[0]["bytes"], 751_094_240_u64);
    assert_eq!(models[0]["license"], "OpenMDW-1.1");
    assert_eq!(models[1]["role"], "final");
    assert_eq!(models[1]["file"], "parakeet-tdt-0.6b-v3-Q8_0.gguf");
    assert_eq!(models[1]["bytes"], 739_508_576_u64);
    assert_eq!(models[1]["license"], "CC-BY-4.0");
    for model in models {
        assert_eq!(model["state"], "missing");
        assert_eq!(model["partial_bytes"], 0);
        assert!(
            model["license_url"]
                .as_str()
                .unwrap()
                .starts_with("https://")
        );
        assert!(
            model["source_url"]
                .as_str()
                .unwrap()
                .starts_with("https://huggingface.co/")
        );
    }
    let caps: Value = document(&run(&["--capabilities"]));
    let features: &Vec<Value> = caps["features"].as_array().unwrap();
    assert!(features.contains(&Value::from("models")));
    assert!(!features.contains(&Value::from("transcribe")));
    assert!(!features.contains(&Value::from("live_transcript")));
}

#[cfg(windows)]
#[test]
fn a_download_streams_progress_and_puts_both_models_in_place() -> () {
    let live: Vec<u8> = pattern(300_000, 1);
    let second: Vec<u8> = pattern(200_000, 2);
    let server: Server = serve(vec![
        (
            "/live-test.gguf",
            Route {
                body: live.clone(),
                status: None,
                pause: Duration::ZERO,
            },
        ),
        (
            "/final-test.gguf",
            Route {
                body: second.clone(),
                status: None,
                pause: Duration::ZERO,
            },
        ),
    ]);
    let models: Models = models_for(&server, live, second);
    let (events, code): (Vec<Value>, i32) = models.download().finish(Duration::from_secs(60));
    assert_eq!(code, 0, "{events:?}");
    let downloading: Vec<&Value> = events
        .iter()
        .filter(|e: &&Value| -> bool { e["type"] == "stage" })
        .collect();
    assert_eq!(downloading.len(), 2);
    assert_eq!(downloading[0]["stage"], "downloading");
    assert_eq!(downloading[0]["model"], "live");
    assert_eq!(downloading[1]["model"], "final");
    let progress: Vec<&Value> = events
        .iter()
        .filter(|e: &&Value| -> bool { e["type"] == "progress" })
        .collect();
    assert!(!progress.is_empty());
    let mut last: u64 = 0;
    for event in &progress {
        assert_eq!(event["total"], 500_000);
        let bytes: u64 = event["bytes"].as_u64().unwrap();
        assert!(bytes >= last, "progress went back: {progress:?}");
        last = bytes;
    }
    assert_eq!(last, 500_000);
    let result: &Value = events.last().unwrap();
    assert_eq!(result["type"], "result");
    assert_eq!(
        result["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m: &Value| -> &Value { &m["state"] })
            .collect::<Vec<_>>(),
        ["ready", "ready"]
    );
    assert_eq!(
        std::fs::read(models.folder.join(LIVE_FILE)).unwrap(),
        models.live
    );
    assert_eq!(
        std::fs::read(models.folder.join(FINAL_FILE)).unwrap(),
        models.second
    );
    // The hash is kept beside each model, so its first load does not read it again.
    assert_eq!(
        files_in(&models.folder),
        [
            "final-test.gguf",
            "final-test.gguf.sha256.json",
            "live-test.gguf",
            "live-test.gguf.sha256.json"
        ]
    );
    assert_eq!(states(&models.list()), ["ready", "ready"]);
    // Nothing left to fetch: a second download asks the server for nothing.
    let asked: usize = server.seen.lock().unwrap().len();
    let (again, code): (Vec<Value>, i32) = models.download().finish(Duration::from_secs(30));
    assert_eq!(code, 0, "{again:?}");
    assert_eq!(again.last().unwrap()["type"], "result");
    assert_eq!(server.seen.lock().unwrap().len(), asked);
    let caps: Value = document(
        &models
            .command(&["--capabilities"])
            .stdin(Stdio::null())
            .output()
            .unwrap(),
    );
    let features: &Vec<Value> = caps["features"].as_array().unwrap();
    assert!(features.contains(&Value::from("transcribe")));
    assert!(features.contains(&Value::from("live_transcript")));
}

#[cfg(windows)]
#[test]
fn a_stopped_download_resumes_from_its_part_file() -> () {
    let live: Vec<u8> = pattern(1_000_000, 3);
    let second: Vec<u8> = pattern(10_000, 4);
    let server: Server = serve(vec![
        // About 2.5 s for the whole file, so it is stopped part-way.
        (
            "/live-test.gguf",
            Route {
                body: live.clone(),
                status: None,
                pause: Duration::from_millis(10),
            },
        ),
        (
            "/final-test.gguf",
            Route {
                body: second.clone(),
                status: None,
                pause: Duration::ZERO,
            },
        ),
    ]);
    let models: Models = models_for(&server, live, second);
    let mut stream: Stream = models.download();
    stream.until(
        |e: &Value| -> bool { e["type"] == "progress" && e["bytes"].as_u64().unwrap_or(0) > 0 },
        Duration::from_secs(20),
    );
    stream.close_stdin();
    let (events, code): (Vec<Value>, i32) = stream.finish(Duration::from_secs(10));
    assert_eq!(code, 130, "{events:?}");
    assert_eq!(events.last().unwrap()["type"], "cancelled");
    assert_eq!(events.last().unwrap()["reason"], "stdin_closed");
    let part: PathBuf = models.folder.join(format!("{LIVE_FILE}.part"));
    let kept: u64 = std::fs::metadata(&part).unwrap().len();
    assert!(kept > 0 && kept < 1_000_000, "{kept}");
    assert!(!models.folder.join(LIVE_FILE).exists());
    let list: Value = models.list();
    assert_eq!(states(&list), ["missing", "missing"]);
    assert_eq!(list["models"][0]["partial_bytes"], kept);

    let (events, code): (Vec<Value>, i32) = models.download().finish(Duration::from_secs(60));
    assert_eq!(code, 0, "{events:?}");
    let first: &Value = events
        .iter()
        .find(|e: &&Value| -> bool { e["type"] == "progress" })
        .unwrap();
    assert!(
        first["bytes"].as_u64().unwrap() >= kept,
        "resumed bytes count as done: {first}"
    );
    let ranges: Vec<Option<String>> = server
        .seen
        .lock()
        .unwrap()
        .iter()
        .filter(|(path, _)| -> bool { path == "/live-test.gguf" })
        .map(|(_, range)| -> Option<String> { range.clone() })
        .collect();
    assert_eq!(ranges.first(), Some(&None));
    let resumed: u64 = ranges
        .last()
        .cloned()
        .flatten()
        .and_then(|r: String| -> Option<u64> { r.strip_suffix('-')?.parse().ok() })
        .expect("the second download asked for the rest");
    assert!(resumed >= kept, "asked from {resumed}, {kept} were kept");
    assert_eq!(
        std::fs::read(models.folder.join(LIVE_FILE)).unwrap(),
        models.live
    );
    assert!(!part.exists());
}

#[cfg(windows)]
#[test]
fn bytes_that_are_not_the_pinned_file_are_discarded() -> () {
    let live: Vec<u8> = pattern(50_000, 5);
    let second: Vec<u8> = pattern(40_000, 6);
    let mut served: Vec<u8> = live.clone();
    served[25_000] ^= 0xFF;
    let server: Server = serve(vec![
        (
            "/live-test.gguf",
            Route {
                body: served,
                status: None,
                pause: Duration::ZERO,
            },
        ),
        (
            "/final-test.gguf",
            Route {
                body: second.clone(),
                status: None,
                pause: Duration::ZERO,
            },
        ),
    ]);
    let models: Models = models_for(&server, live, second);
    let (events, code): (Vec<Value>, i32) = models.download().finish(Duration::from_secs(30));
    assert_eq!(code, 1, "{events:?}");
    assert_eq!(events.last().unwrap()["code"], "DOWNLOAD_MISMATCH");
    assert!(
        files_in(&models.folder).is_empty(),
        "{:?}",
        files_in(&models.folder)
    );
}

#[cfg(windows)]
#[test]
fn a_file_of_another_size_is_refused_without_looping() -> () {
    let live: Vec<u8> = pattern(50_000, 13);
    let server: Server = serve(vec![(
        "/live-test.gguf",
        Route {
            body: live[..40_000].to_vec(),
            status: None,
            pause: Duration::ZERO,
        },
    )]);
    let models: Models = models_for(&server, live, pattern(1000, 14));
    let (events, code): (Vec<Value>, i32) = models.download().finish(Duration::from_secs(30));
    assert_eq!(code, 1, "{events:?}");
    assert_eq!(events.last().unwrap()["code"], "DOWNLOAD_MISMATCH");
    assert!(files_in(&models.folder).is_empty());
}

#[cfg(windows)]
#[test]
fn a_refused_download_says_so_and_leaves_nothing_at_the_name() -> () {
    let server: Server = serve(vec![(
        "/live-test.gguf",
        Route {
            body: Vec::new(),
            status: Some(403),
            pause: Duration::ZERO,
        },
    )]);
    let models: Models = models_for(&server, pattern(1000, 7), pattern(1000, 8));
    let (events, code): (Vec<Value>, i32) = models.download().finish(Duration::from_secs(30));
    assert_eq!(code, 1, "{events:?}");
    assert_eq!(events.last().unwrap()["code"], "DOWNLOAD_FAILED");
    assert!(
        !events.last().unwrap()["message"]
            .as_str()
            .unwrap()
            .contains(&*models.folder.to_string_lossy())
    );
    assert!(!models.folder.join(LIVE_FILE).exists());
}

#[cfg(windows)]
#[test]
fn a_damaged_model_is_never_loaded_and_a_download_replaces_it() -> () {
    let live: Vec<u8> = pattern(30_000, 9);
    let second: Vec<u8> = pattern(20_000, 10);
    let server: Server = serve(vec![
        (
            "/live-test.gguf",
            Route {
                body: live.clone(),
                status: None,
                pause: Duration::ZERO,
            },
        ),
        (
            "/final-test.gguf",
            Route {
                body: second.clone(),
                status: None,
                pause: Duration::ZERO,
            },
        ),
    ]);
    let models: Models = models_for(&server, live, second.clone());
    std::fs::create_dir_all(&models.folder).unwrap();
    let mut wrong: Vec<u8> = second.clone();
    wrong[0] ^= 1;
    std::fs::write(models.folder.join(FINAL_FILE), &wrong).unwrap();
    assert_eq!(states(&models.list()), ["missing", "damaged"]);

    // The second pass refuses the file before loading it.
    let temp: tempfile::TempDir = tempfile::tempdir().unwrap();
    let take: PathBuf = temp.path().join("t-1224261200-1.wav");
    let spec: hound::WavSpec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut wav: hound::WavWriter<std::io::BufWriter<std::fs::File>> =
        hound::WavWriter::create(&take, spec).unwrap();
    for _ in 0..1600 {
        wav.write_sample(0_i16).unwrap();
    }
    wav.finalize().unwrap();
    let mut transcribe: Command =
        models.command(&["transcribe", "--events", "1", "--", take.to_str().unwrap()]);
    let (events, code): (Vec<Value>, i32) = Stream::spawn({
        transcribe.env_remove("ONETAKE_TRANSCRIBE");
        transcribe
    })
    .finish(Duration::from_secs(30));
    assert_eq!(code, 1, "{events:?}");
    assert_eq!(events.last().unwrap()["code"], "MODEL_DAMAGED");
    assert_eq!(files_in(temp.path()), ["t-1224261200-1.wav"]);
    let warm: Output = models
        .command(&["warm", "--json"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(document(&warm), serde_json::json!({"warmed": []}));

    let (events, code): (Vec<Value>, i32) = models.download().finish(Duration::from_secs(30));
    assert_eq!(code, 0, "{events:?}");
    assert_eq!(
        std::fs::read(models.folder.join(FINAL_FILE)).unwrap(),
        second
    );
    assert_eq!(states(&models.list()), ["ready", "ready"]);
}

#[cfg(windows)]
#[test]
fn a_kept_hash_vouches_only_for_the_file_it_was_taken_from() -> () {
    let server: Server = serve(Vec::new());
    let live: Vec<u8> = pattern(10_000, 11);
    let models: Models = models_for(&server, live.clone(), pattern(10_000, 12));
    std::fs::create_dir_all(&models.folder).unwrap();
    let file: PathBuf = models.folder.join(LIVE_FILE);
    std::fs::write(&file, &live).unwrap();
    assert_eq!(states(&models.list())[0], "ready");
    assert!(
        models
            .folder
            .join(format!("{LIVE_FILE}.sha256.json"))
            .is_file()
    );
    // Other contents, same size, a new modified time: hashed again and refused.
    let mut other: Vec<u8> = live.clone();
    other[9_999] ^= 1;
    std::fs::write(&file, &other).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(std::time::SystemTime::now() + Duration::from_secs(5))
        .unwrap();
    assert_eq!(states(&models.list())[0], "damaged");
}
