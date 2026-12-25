// Modified for OneTake: bounded control requests and deterministic connection shutdown.
use std::{
    collections::BTreeMap,
    io::{self},
    pin::Pin,
    sync::{
        Arc, Mutex, Weak,
        atomic::{self, AtomicBool, AtomicU32},
        mpsc::{Receiver, Sender, TryRecvError},
    },
    task::{Context, Poll},
    thread::JoinHandle,
    time::{Duration, Instant},
};

use futures::channel::oneshot;
use mio::net::UnixStream;

use crate::protocol::{self, DescriptorFlags};

use super::{ClientError, PlaybackSource, RecordSink};

type ReplyResult<'a> =
    Result<(&'a mut ReactorState, &'a mut dyn io::BufRead), protocol::PulseError>;
type ReplyHandler = Box<dyn FnOnce(ReplyResult<'_>) + Send + 'static>;

// Modified for OneTake: control deadlines invalidate the connection, never idle audio.
struct PendingReply {
    handler: ReplyHandler,
    deadline: Instant,
}

struct PlaybackStreamState {
    stream_info: protocol::CreatePlaybackStreamReply,
    source: Pin<Box<dyn PlaybackSource>>,

    requested_bytes: usize,
    done: bool,
    eof_notify: Option<oneshot::Sender<()>>,
}

pub(super) struct RecordStreamState {
    sink: Box<dyn RecordSink>,
    start_notify: Option<oneshot::Sender<()>>,
    start_deadline: Option<Instant>,
}

#[derive(Default)]
struct ReactorState {
    handlers: BTreeMap<u32, PendingReply>,
    playback_streams: BTreeMap<u32, PlaybackStreamState>,
    record_streams: BTreeMap<u32, RecordStreamState>,
}

struct SharedState {
    protocol_version: u16,
    next_seq: AtomicU32,
    _thread_handle: JoinHandle<super::Result<()>>,
    timed_out: Arc<AtomicBool>,
    shutdown: Sender<Option<(u32, protocol::Command)>>,
    waker: Arc<Waker>,
}

impl Drop for SharedState {
    fn drop(&mut self) {
        // Modified for OneTake: wake an idle reactor when its final owner is dropped.
        let _ = self.shutdown.send(None);
        let _ = self.waker.0.wake();
    }
}

// We need to wrap this to implement futures::task::ArcWake.
struct Waker(mio::Waker);

impl futures::task::ArcWake for Waker {
    fn wake_by_ref(arc_self: &Arc<Self>) {
        let _ = arc_self.0.wake();
    }
}

#[derive(Clone)]
pub(super) struct ReactorHandle {
    state: Weak<Mutex<ReactorState>>,
    shared: Arc<SharedState>,
    outgoing: Sender<Option<(u32, protocol::Command)>>,
    waker: Arc<Waker>,
    request_timeout: Duration,
}

impl ReactorHandle {
    pub(super) fn with_request_timeout(&self, timeout: Duration) -> Self {
        let mut handle = self.clone();
        handle.request_timeout = timeout.min(Duration::from_secs(u32::MAX.into()));
        handle
    }

    pub(super) fn disconnected_error(&self) -> ClientError {
        if self.shared.timed_out.load(atomic::Ordering::Acquire) {
            ClientError::Timeout
        } else {
            ClientError::Disconnected
        }
    }

    pub(super) fn arm_record_start(&self, channel: u32) -> Result<(), ClientError> {
        let state = self
            .state
            .upgrade()
            .ok_or_else(|| self.disconnected_error())?;
        let mut state = state.lock().unwrap();
        let stream = state
            .record_streams
            .get_mut(&channel)
            .ok_or(ClientError::Disconnected)?;
        if stream.start_notify.is_some() {
            stream
                .start_deadline
                .get_or_insert_with(|| Instant::now() + self.request_timeout);
        }
        self.waker.0.wake()?;
        Ok(())
    }
    pub(super) async fn roundtrip_reply<R: protocol::CommandReply + Send + 'static>(
        &self,
        cmd: protocol::Command,
    ) -> Result<R, ClientError> {
        let seq = self.next_seq();

        // Install a handler for the sequence number.
        let (tx, rx) = oneshot::channel();
        let protocol_version = self.shared.protocol_version;
        self.install_handler(seq, move |res: ReplyResult<'_>| {
            let _ = match res {
                Ok((_, buf)) => tx.send(read_tagstruct(buf, protocol_version)),
                Err(err) => tx.send(Err(ClientError::ServerError(err))),
            };
        })?;

        // Send the message.
        self.write_command(seq, cmd)?;

        // Wait for the response.
        rx.await.map_err(|_| self.disconnected_error())?
    }

    pub(super) async fn roundtrip_ack(&self, cmd: protocol::Command) -> Result<(), ClientError> {
        let seq = self.next_seq();

        // Install a handler for the sequence number.
        let (tx, rx) = oneshot::channel();
        self.install_handler(seq, move |res: ReplyResult<'_>| {
            let _ = match res {
                Ok(_) => tx.send(Ok(())),
                Err(err) => tx.send(Err(ClientError::ServerError(err))),
            };
        })?;

        // Send the message.
        self.write_command(seq, cmd)?;

        // Wait for the response.
        rx.await.map_err(|_| self.disconnected_error())?
    }

    pub(super) async fn insert_playback_stream(
        &self,
        params: protocol::PlaybackStreamParams,
        source: impl PlaybackSource,
        eof_notify: Option<oneshot::Sender<()>>,
    ) -> Result<protocol::CreatePlaybackStreamReply, ClientError> {
        // This is the seq for the CreatePlaybackStream command.
        let seq = self.next_seq();

        let protocol_version = self.shared.protocol_version;
        let handler = move |res: ReplyResult<'_>| {
            let (state, buf) = res.map_err(ClientError::ServerError)?;
            let stream_info: protocol::CreatePlaybackStreamReply =
                read_tagstruct(buf, protocol_version)?;

            let requested_bytes = stream_info.requested_bytes as usize;
            state.playback_streams.insert(
                stream_info.channel,
                PlaybackStreamState {
                    stream_info: stream_info.clone(),
                    source: Box::pin(source),

                    requested_bytes,
                    done: false,
                    eof_notify,
                },
            );

            Ok(stream_info)
        };

        let (tx, rx) = oneshot::channel();
        self.install_handler(seq, move |res: ReplyResult<'_>| {
            let _ = tx.send(handler(res));
        })?;

        // Send the message.
        self.write_command(seq, protocol::Command::CreatePlaybackStream(params))?;

        // Wait for the response.
        rx.await.map_err(|_| self.disconnected_error())?
    }

    pub(super) async fn delete_playback_stream(&self, channel: u32) -> Result<(), ClientError> {
        let seq = self.next_seq();

        let (tx, rx) = oneshot::channel();
        self.install_handler(seq, move |res| {
            if let Ok((state, _ack)) = res {
                state.playback_streams.remove(&channel);
            }

            let _ = tx.send(());
        })?;

        self.write_command(seq, protocol::Command::DeletePlaybackStream(channel))?;
        rx.await.map_err(|_| self.disconnected_error())
    }

    pub(super) fn mark_playback_stream_draining(&self, channel: u32) {
        if let Some(state) = self.state.upgrade()
            && let Some(stream) = state.lock().unwrap().playback_streams.get_mut(&channel)
        {
            stream.done = true;
        }
    }

    pub(super) async fn insert_record_stream(
        &self,
        params: protocol::RecordStreamParams,
        sink: impl RecordSink,
        start_notify: Option<oneshot::Sender<()>>,
    ) -> Result<protocol::CreateRecordStreamReply, ClientError> {
        let seq = self.next_seq();

        let protocol_version = self.shared.protocol_version;
        let handler = move |res: ReplyResult<'_>| {
            let (state, buf) = res.map_err(ClientError::ServerError)?;
            let stream_info: protocol::CreateRecordStreamReply =
                read_tagstruct(buf, protocol_version)?;

            state.record_streams.insert(
                stream_info.channel,
                RecordStreamState {
                    sink: Box::new(sink),
                    start_notify,
                    start_deadline: None,
                },
            );

            Ok(stream_info)
        };

        let (tx, rx) = oneshot::channel();
        self.install_handler(seq, move |res: ReplyResult<'_>| {
            let _ = tx.send(handler(res));
        })?;

        // Send the message.
        self.write_command(seq, protocol::Command::CreateRecordStream(params))?;

        // Wait for the response.
        rx.await.map_err(|_| self.disconnected_error())?
    }

    pub(super) async fn delete_record_stream(&self, channel: u32) -> Result<(), ClientError> {
        let seq = self.next_seq();

        let (tx, rx) = oneshot::channel();
        self.install_handler(seq, move |res| {
            if let Ok((state, _ack)) = res {
                state.record_streams.remove(&channel);
            }

            let _ = tx.send(());
        })?;

        self.write_command(seq, protocol::Command::DeleteRecordStream(channel))?;
        rx.await.map_err(|_| self.disconnected_error())
    }

    fn write_command(&self, seq: u32, cmd: protocol::Command) -> Result<(), ClientError> {
        self.outgoing
            .send(Some((seq, cmd)))
            .map_err(|_| self.disconnected_error())?;
        self.waker.0.wake()?;

        Ok(())
    }

    fn install_handler<F>(&self, seq: u32, handler: F) -> Result<(), ClientError>
    where
        F: FnOnce(ReplyResult<'_>) + Send + 'static,
    {
        self.state
            .upgrade()
            .ok_or_else(|| self.disconnected_error())?
            .lock()
            .unwrap()
            .handlers
            .insert(
                seq,
                PendingReply {
                    handler: Box::new(handler),
                    deadline: Instant::now() + self.request_timeout,
                },
            );

        Ok(())
    }

    fn next_seq(&self) -> u32 {
        self.shared.next_seq.fetch_add(1, atomic::Ordering::Relaxed)
    }
}

pub(super) const WAKER: mio::Token = mio::Token(0);
pub(super) const SOCKET: mio::Token = mio::Token(1);

pub(super) struct Reactor {
    socket: UnixStream,
    poll: mio::Poll,
    waker: Arc<Waker>,
    state: Arc<Mutex<ReactorState>>,
    outgoing: Receiver<Option<(u32, protocol::Command)>>,
    protocol_version: u16,

    write_buf: Vec<u8>,
    read_buf: Vec<u8>,
    in_progress_read: Option<protocol::Descriptor>,
    timed_out: Arc<AtomicBool>,
}

impl Reactor {
    pub(super) fn spawn(
        mut socket: UnixStream,
        protocol_version: u16,
    ) -> Result<ReactorHandle, ClientError> {
        let poll = mio::Poll::new()?;
        let waker = Arc::new(Waker(mio::Waker::new(poll.registry(), WAKER)?));
        poll.registry().register(
            &mut socket,
            SOCKET,
            mio::Interest::READABLE | mio::Interest::WRITABLE,
        )?;

        let state = Arc::new(Mutex::new(ReactorState::default()));
        let timed_out = Arc::new(AtomicBool::new(false));

        let (cmd_tx, cmd_rx) = std::sync::mpsc::channel();
        let mut reactor = Self {
            socket,
            poll,
            waker: waker.clone(),
            state: state.clone(),
            outgoing: cmd_rx,
            protocol_version,

            write_buf: Vec::new(),
            read_buf: Vec::new(),
            in_progress_read: None,
            timed_out: timed_out.clone(),
        };

        let reactor_thread = std::thread::spawn(move || match reactor.run() {
            Ok(_) => Ok(()),
            Err(err) => {
                log::error!("Reactor error: {err}");
                Err(err)
            }
        });

        Ok(ReactorHandle {
            state: Arc::downgrade(&state),
            outgoing: cmd_tx.clone(),
            waker: waker.clone(),
            request_timeout: super::CONTROL_TIMEOUT,
            shared: Arc::new(SharedState {
                protocol_version,
                next_seq: AtomicU32::new(1024),
                _thread_handle: reactor_thread,
                timed_out,
                shutdown: cmd_tx,
                waker,
            }),
        })
    }

    pub(super) fn run(&mut self) -> Result<(), ClientError> {
        let mut events = mio::Events::with_capacity(1024);

        loop {
            let timeout = self.next_timeout()?;
            self.poll.poll(&mut events, timeout)?;
            self.next_timeout()?;
            self.recv()?;

            // Handle any requested writes.
            self.write_streams()?;
            self.write_commands()?;
        }
    }

    fn next_timeout(&self) -> Result<Option<Duration>, ClientError> {
        let state = self.state.lock().unwrap();
        let next = state
            .handlers
            .values()
            .map(|pending| pending.deadline)
            .chain(
                state
                    .record_streams
                    .values()
                    .filter_map(|stream| stream.start_deadline),
            )
            .min();
        if let Some(deadline) = next {
            let now = Instant::now();
            if deadline <= now {
                self.timed_out.store(true, atomic::Ordering::Release);
                let _ = self.socket.shutdown(std::net::Shutdown::Both);
                return Err(ClientError::Timeout);
            }
            Ok(Some(deadline - now))
        } else {
            Ok(None)
        }
    }

    fn recv(&mut self) -> Result<(), ClientError> {
        use io::Read;

        'read: loop {
            self.next_timeout()?;
            let off = self.read_buf.len();
            self.read_buf.resize(off + 1024 * 1024, 0);

            match self.socket.read(&mut self.read_buf[off..]) {
                Ok(0) => return Err(ClientError::Disconnected),
                Ok(n) => self.read_buf.truncate(off + n),
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    self.read_buf.truncate(off);
                    return Ok(());
                }
                Err(err) => return Err(err.into()),
            };

            // Decode messages (there may be multiple).
            while !self.read_buf.is_empty() {
                self.next_timeout()?;
                // Continue the previous read, if it was unfinished.
                let desc = if let Some(desc) = self.in_progress_read.take() {
                    desc
                } else if self.read_buf.len() >= protocol::DESCRIPTOR_SIZE {
                    protocol::read_descriptor(&mut io::Cursor::new(&self.read_buf))?
                } else {
                    log::trace!("very short read ({} bytes)", self.read_buf.len());
                    continue 'read;
                };

                // If we don't have all the message, poll until we do.
                let len = desc.length as usize + protocol::DESCRIPTOR_SIZE;
                if self.read_buf.len() < len {
                    self.in_progress_read = Some(desc);
                    log::trace!("partial read ({}/{} bytes)", self.read_buf.len(), len);
                    continue 'read;
                }

                if desc.channel == u32::MAX {
                    self.handle_command(len);
                } else {
                    // Stream data for a record stream.
                    let mut guard = self.state.lock().unwrap();
                    if let Some(RecordStreamState {
                        sink,
                        start_notify,
                        start_deadline,
                    }) = guard.record_streams.get_mut(&desc.channel)
                    {
                        log::trace!("reading {len} bytes from stream {}", desc.channel,);
                        if len > protocol::DESCRIPTOR_SIZE
                            && let Some(start_notify) = start_notify.take()
                        {
                            *start_deadline = None;
                            let _ = start_notify.send(());
                        }

                        sink.write(&self.read_buf[protocol::DESCRIPTOR_SIZE..len])
                    } else {
                        log::warn!("Received data for unknown record stream {}", desc.channel);
                    }
                }

                self.read_buf.drain(..len);
            }
        }
    }

    fn handle_command(&mut self, len: usize) {
        let mut cursor = io::Cursor::new(&self.read_buf[protocol::DESCRIPTOR_SIZE..len]);
        let (seq, cmd) =
            match protocol::Command::read_tag_prefixed(&mut cursor, self.protocol_version) {
                Ok((seq, cmd)) => (seq, cmd),
                Err(err) => {
                    log::error!("failed to read command message: {err}");
                    return;
                }
            };

        let mut state = self.state.lock().unwrap();

        log::debug!("SERVER [{}]: {cmd:?}", seq as i32);
        if matches!(cmd, protocol::Command::Reply | protocol::Command::Error(_)) {
            let Some(handler) = state.handlers.remove(&seq) else {
                log::warn!("no reply handler found for sequence {seq}");
                return;
            };

            match cmd {
                protocol::Command::Reply => (handler.handler)(Ok((&mut state, &mut cursor))),
                protocol::Command::Error(err) => (handler.handler)(Err(err)),
                _ => unreachable!(),
            }
            return;
        }

        match cmd {
            protocol::Command::Started(channel) => {
                if state.playback_streams.contains_key(&channel) {
                    log::debug!("stream started: {channel}");
                } else {
                    log::error!("unknown stream: {channel}");
                }
            }
            protocol::Command::Request(protocol::Request { channel, length }) => {
                if let Some(stream) = state.playback_streams.get_mut(&channel) {
                    stream.requested_bytes += length as usize;
                } else {
                    log::error!("unknown stream: {channel}");
                }
            }
            _ => log::debug!("ignoring unexpected command: {cmd:?}"),
        }
    }

    fn write_commands(&mut self) -> Result<(), ClientError> {
        loop {
            self.next_timeout()?;
            // Drain the write buffer...
            if !drain_buf(&mut self.write_buf, &mut self.socket)? {
                return Ok(());
            }

            // ...and encode new command messages into it.
            match self.outgoing.try_recv() {
                Ok(Some((seq, cmd))) => {
                    log::debug!("CLIENT [{seq}]: {cmd:?}");
                    protocol::encode_command_message(
                        &mut self.write_buf,
                        seq,
                        &cmd,
                        self.protocol_version,
                    )?;
                }
                Ok(None) => return Err(ClientError::Disconnected),
                Err(TryRecvError::Empty) => return Ok(()),
                Err(TryRecvError::Disconnected) => return Err(ClientError::Disconnected),
            };
        }
    }

    fn write_streams(&mut self) -> Result<(), ClientError> {
        if !drain_buf(&mut self.write_buf, &mut self.socket)? {
            return Ok(());
        }

        let mut state = self.state.lock().unwrap();
        for stream in state.playback_streams.values_mut() {
            if stream.done {
                continue;
            }

            while stream.requested_bytes > 0 {
                let requested = stream.requested_bytes;

                self.write_buf
                    .resize(protocol::DESCRIPTOR_SIZE + requested, 0);

                let waker = futures::task::waker(self.waker.clone());
                let mut cx = Context::from_waker(&waker);
                let buf = &mut self.write_buf[protocol::DESCRIPTOR_SIZE..];
                let len = match PlaybackSource::poll_read(stream.source.as_mut(), &mut cx, buf) {
                    Poll::Ready(0) => {
                        log::debug!(
                            "source for stream {} reached EOF",
                            stream.stream_info.channel
                        );

                        stream.done = true;
                        stream.eof_notify.take().map(|done| done.send(()));
                        self.write_buf.clear();
                        break;
                    }
                    Poll::Pending => {
                        self.write_buf.clear();
                        break;
                    }
                    Poll::Ready(n) => n,
                };

                let len = len.min(requested);
                if len == 0 {
                    log::debug!(
                        "callback for stream {} returned no data",
                        stream.stream_info.channel
                    );

                    self.write_buf.clear();
                    break;
                }

                log::trace!(
                    "writing {len} bytes to stream {} (requested {})",
                    stream.stream_info.channel,
                    stream.requested_bytes
                );

                self.write_buf.truncate(protocol::DESCRIPTOR_SIZE + len);
                stream.requested_bytes -= len;

                let desc = protocol::Descriptor {
                    length: len as u32,
                    channel: stream.stream_info.channel,
                    offset: 0,
                    flags: DescriptorFlags::empty(),
                };

                protocol::encode_descriptor(
                    (&mut self.write_buf[..protocol::DESCRIPTOR_SIZE])
                        .try_into()
                        .unwrap(),
                    &desc,
                );

                if !drain_buf(&mut self.write_buf, &mut self.socket)? {
                    return Ok(());
                }
            }
        }

        Ok(())
    }
}

fn drain_buf(buf: &mut Vec<u8>, w: &mut impl io::Write) -> Result<bool, io::Error> {
    while !buf.is_empty() {
        match w.write(buf) {
            Ok(0) => return Ok(false),
            Ok(n) => buf.drain(..n),
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => return Ok(false),
            Err(err) => return Err(err),
        };
    }

    Ok(true)
}

fn read_tagstruct<R: protocol::CommandReply>(
    buf: &mut dyn io::BufRead,
    protocol_version: u16,
) -> Result<R, ClientError> {
    protocol::TagStructReader::new(buf, protocol_version)
        .read()
        .map_err(Into::into)
}

#[cfg(test)]
mod control_timeout_tests {
    use super::*;
    use crate::client::{AsPlaybackSource, RecordStream};
    use futures::executor::block_on;
    use std::{io::Read, os::unix::net::UnixStream as StdUnixStream};

    fn pair() -> (ReactorHandle, StdUnixStream) {
        let (socket, peer) = StdUnixStream::pair().unwrap();
        socket.set_nonblocking(true).unwrap();
        let handle = Reactor::spawn(UnixStream::from_std(socket), protocol::MAX_VERSION)
            .unwrap()
            .with_request_timeout(Duration::from_millis(80));
        (handle, peer)
    }

    fn read_command(peer: &mut StdUnixStream) -> u32 {
        let descriptor = protocol::read_descriptor(peer).unwrap();
        let mut payload = vec![0; descriptor.length as usize];
        peer.read_exact(&mut payload).unwrap();
        protocol::Command::read_tag_prefixed(&mut io::Cursor::new(payload), protocol::MAX_VERSION)
            .unwrap()
            .0
    }

    #[test]
    fn stalled_reply_and_ack_expire_all_waiters_and_close_socket() {
        let (handle, mut peer) = pair();
        let server = std::thread::spawn(move || {
            peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            let bytes = io::copy(&mut peer, &mut io::sink()).unwrap();
            assert!(bytes > 0);
        });
        let start = Instant::now();
        let (reply, ack) = block_on(futures::future::join(
            handle.roundtrip_reply::<protocol::ServerInfo>(protocol::Command::GetServerInfo),
            handle.roundtrip_ack(protocol::Command::FlushRecordStream(7)),
        ));
        assert!(matches!(reply, Err(ClientError::Timeout)));
        assert!(matches!(ack, Err(ClientError::Timeout)));
        assert!(start.elapsed() < Duration::from_millis(500));
        server.join().unwrap();
        assert!(matches!(
            block_on(handle.roundtrip_ack(protocol::Command::FlushRecordStream(7))),
            Err(ClientError::Timeout)
        ));
    }

    #[test]
    fn stalled_record_and_playback_creation_are_bounded() {
        let (handle, _peer) = pair();
        let source = (|buffer: &mut [u8]| buffer.len()).as_playback_source();
        let (record, playback) = block_on(futures::future::join(
            handle.insert_record_stream(
                protocol::RecordStreamParams::default(),
                |_: &[u8]| {},
                None,
            ),
            handle.insert_playback_stream(protocol::PlaybackStreamParams::default(), source, None),
        ));
        assert!(matches!(record, Err(ClientError::Timeout)));
        assert!(matches!(playback, Err(ClientError::Timeout)));
    }

    #[test]
    fn first_record_data_wait_expires_but_uncalled_started_has_no_idle_deadline() {
        let (handle, mut peer) = pair();
        let server = std::thread::spawn(move || {
            let seq = read_command(&mut peer);
            protocol::write_reply_message(
                &mut peer,
                seq,
                &protocol::CreateRecordStreamReply {
                    channel: 7,
                    ..Default::default()
                },
                protocol::MAX_VERSION,
            )
            .unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            io::copy(&mut peer, &mut io::sink()).unwrap();
        });
        let stream = block_on(RecordStream::new(
            handle.clone(),
            protocol::RecordStreamParams::default(),
            |_: &[u8]| {},
        ))
        .unwrap();
        std::thread::sleep(Duration::from_millis(160));
        assert!(handle.state.upgrade().is_some());
        let start = Instant::now();
        assert!(matches!(
            block_on(stream.started()),
            Err(ClientError::Timeout)
        ));
        assert!(start.elapsed() < Duration::from_millis(500));
        server.join().unwrap();
    }

    #[test]
    fn healthy_idle_connection_survives_longer_than_request_deadline() {
        let (handle, mut peer) = pair();
        let server = std::thread::spawn(move || {
            let seq = read_command(&mut peer);
            protocol::write_ack_message(&mut peer, seq).unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
            io::copy(&mut peer, &mut io::sink()).unwrap();
        });
        std::thread::sleep(Duration::from_millis(240));
        block_on(handle.roundtrip_ack(protocol::Command::FlushRecordStream(7))).unwrap();
        drop(handle);
        server.join().unwrap();
    }
}
