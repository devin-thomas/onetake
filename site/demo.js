// The take on the home page. A sample voice reads the cue, and OneTake's own output for that
// recording plays along with it: the live words at the moments they arrived, then the transcript.
// The page makes no recording and never asks for the microphone. See audio/credits.txt.
(() => {
  const LENGTH = 7.6;
  // Seconds into the take, and the words that appeared then.
  const LIVE = [[1.2, "It is"], [1.91, "a truth"], [2.34, "universally"], [2.92, "acknowledged"], [3.4, "that a single"], [4.02, "man"], [4.6, "in possession of a"], [5.13, "good fortune"], [6.29, "must be"], [6.8, "in want of a"], [7.31, "wife"]];
  // The saved transcript: word, start and end in milliseconds.
  const WORDS = [["It", 320, 560], ["is", 560, 720], ["a", 720, 960], ["truth", 960, 1360], ["universally", 1360, 1920], ["acknowledged", 1920, 2560], ["that", 2640, 2880], ["a", 2880, 2960], ["single", 2960, 3360], ["man", 3360, 3520], ["in", 3520, 3680], ["possession", 3680, 4080], ["of", 4080, 4240], ["a", 4240, 4400], ["good", 4400, 4640], ["fortune", 4640, 5280], ["must", 5280, 5680], ["be", 5680, 5840], ["in", 5840, 6080], ["want", 6080, 6240], ["of", 6240, 6400], ["a", 6400, 6640], ["wife.", 6640, 7520]];
  // The loudest moment of each tenth of a second, as a percentage of full scale.
  const LEVELS = [1, 1, 1, 1, 1, 11, 27, 42, 32, 34, 20, 13, 10, 22, 16, 20, 27, 26, 15, 19, 6, 22, 6, 19, 15, 9, 5, 25, 30, 29, 11, 16, 22, 29, 24, 6, 15, 16, 37, 37, 16, 11, 6, 23, 11, 15, 17, 14, 7, 2, 1, 1, 3, 35, 56, 23, 17, 12, 15, 10, 25, 24, 20, 13, 12, 15, 3, 5, 3, 1, 1, 1, 1, 1, 1, 0];

  const get = (id) => document.getElementById(id);
  const recorder = get("recorder");
  const words = get("words");
  const clock = get("clock");
  const level = get("level");
  const record = get("record");
  const play = get("play");
  const status = get("take-status");
  const audio = new Audio("/audio/sample-take.mp3");
  audio.preload = "auto";

  let state = "ready"; // "ready", "recording", "saved" or "playing"
  let length = 0; // of the last take, in seconds
  let taken = { stamp: "", number: 0 };
  let startedAt = 0;
  let frame = 0;

  const two = (value) => String(value).padStart(2, "0");
  const time = (seconds) => `${Math.floor(seconds / 60)}:${(Math.floor((seconds % 60) * 10) / 10).toFixed(1).padStart(4, "0")}`;
  const position = () => (performance.now() - startedAt) / 1000;

  /** A name as the app makes it: the folder, the date and time, and a number. */
  function nameTake() {
    const now = new Date();
    const stamp = [now.getMonth() + 1, now.getDate(), now.getFullYear() % 100, now.getHours(), now.getMinutes()].map(two).join("");
    taken = { stamp, number: taken.stamp === stamp ? taken.number + 1 : 1 };
    for (const file of document.querySelectorAll("[data-file]")) file.textContent = `Takes-${stamp}-${taken.number}${file.dataset.file}`;
  }

  function show(next) {
    state = next;
    recorder.dataset.state = next;
    const recording = next === "recording";
    get("record-label").textContent = recording ? "Stop" : length > 0 ? "Record again" : "Record";
    get("record-mark").className = recording ? "square" : "dot";
    play.hidden = next !== "saved" && next !== "playing";
    play.textContent = next === "playing" ? "Stop playing" : "Play it back";
    if (next !== "recording" && next !== "playing") level.style.transform = "scaleX(0)";
  }

  /** Starts the voice. The clock waits for the sound, and runs without it when the browser can't play it. */
  async function start(draw) {
    cancelAnimationFrame(frame);
    const run = ++start.runs;
    audio.currentTime = 0;
    startedAt = performance.now();
    draw(0);
    await Promise.race([audio.play().catch(() => {}), new Promise((done) => setTimeout(done, 1500))]);
    if (run !== start.runs) return;
    startedAt = performance.now() - audio.currentTime * 1000;
    const tick = () => {
      const at = position();
      level.style.transform = `scaleX(${(LEVELS[Math.floor(at * 10)] ?? 0) / 100})`;
      if (draw(at)) frame = requestAnimationFrame(tick);
    };
    tick();
  }
  start.runs = 0;

  function halt() {
    start.runs += 1;
    cancelAnimationFrame(frame);
    audio.pause();
  }

  function beginTake() {
    halt();
    length = 0;
    nameTake();
    get("length").textContent = "";
    delete get("files").dataset.saved;
    delete words.dataset.heard;
    words.textContent = "Listening…";
    status.textContent = "Recording";
    show("recording");
    let shown = 0;
    void start((at) => {
      clock.textContent = time(Math.min(at, LENGTH));
      const count = LIVE.filter(([when]) => when <= at).length;
      if (count > shown) {
        shown = count;
        words.dataset.heard = "";
        words.textContent = LIVE.slice(0, count).map(([, text]) => text).join(" ");
      }
      if (at < LENGTH) return true;
      endTake(LENGTH);
      return false;
    });
  }

  function endTake(at) {
    halt();
    length = Math.max(0.1, Math.min(at, LENGTH));
    clock.textContent = time(length);
    const heard = WORDS.filter(([, begins]) => begins < length * 1000 - 100);
    words.replaceChildren(
      ...heard.flatMap(([text]) => {
        const word = document.createElement("span");
        word.textContent = text;
        return [word, " "];
      }),
    );
    if (heard.length === 0) {
      delete words.dataset.heard;
      words.textContent = "No words in this take.";
    } else words.dataset.heard = "";
    get("length").textContent = time(length);
    get("files").dataset.saved = "";
    status.textContent = `Take saved, ${length.toFixed(1)} seconds`;
    show("saved");
  }

  function endPlayback() {
    halt();
    for (const word of words.children) delete word.dataset.now;
    clock.textContent = time(length);
    status.textContent = "";
    show("saved");
  }

  function beginPlayback() {
    halt();
    status.textContent = "Playing the take";
    show("playing");
    void start((at) => {
      clock.textContent = time(Math.min(at, length));
      [...words.children].forEach((word, index) => {
        const [, begins, ends] = WORDS[index];
        word.toggleAttribute("data-now", at * 1000 >= begins && at * 1000 < ends);
      });
      if (at < length) return true;
      endPlayback();
      return false;
    });
  }

  record.addEventListener("click", () => (state === "recording" ? endTake(position()) : beginTake()));
  play.addEventListener("click", () => (state === "playing" ? endPlayback() : beginPlayback()));
  nameTake();
  taken.number = 0;
  get("actions").hidden = false;
})();
