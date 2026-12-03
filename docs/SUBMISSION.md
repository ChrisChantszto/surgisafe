# Devpost submission kit

Draft answers for the submission form, a video script under 3 minutes, and a
final checklist against the hackathon's common mistakes. Edit freely: it
should sound like you.

---

## Form answers

**Project name:** SurgiSafe-RT

**Tagline:** AI proposes, QNX decides: a QNX 8.0 safety monitor for an
AI-guided remote ultrasound robot.

**Category:** Robotics & Medical

### Inspiration

Robots are starting to take commands from AI models and from operators far
away. Both can be wrong: a model can drift, a network can freeze, a
controller can be hacked. In medicine the result of a bad command is an
injured patient. We wanted to show how a real-time OS lets you keep the
clever, complex part (AI, networking, UI) away from a small, simple part
that has the final say over every move.

### What it does

A remote sonographer scans a patient through a simulated robot arm. They
steer the ultrasound probe with their mouse or with hand gestures (webcam
hand tracking), or let an AI auto-scan. Every 10 ms the controller proposes
one small step. A QNX process, `safety_monitor`, checks it against nine
rules before the arm may move:

- deadline met;
- inside the patient area;
- path stays out of the surgical wound;
- not too fast;
- no sudden jerk;
- commands in order;
- probe force at most 5 N;
- the operator is watching the screen;
- with two arms (one per hand), the arms stay at least 5 cm apart.

The last rule uses webcam eye and head tracking. If the operator looks away,
the arm holds. If they don't look back within 3 s, or the tracker stops
reporting, QNX stops the arm. Blink rate and PERCLOS (share of time with
eyes closed) are traced to a CSV for fatigue analysis, but never control the
arm. This is the same idea as driver monitoring in cars, applied to a
remote surgical console.

If any check fails, or if the commands simply stop arriving, the monitor
latches a safe stop: the probe lifts and stays stopped until a human resets
it. A MuJoCo physics simulation of the arm only moves to positions QNX
approved, and reports the real contact force back to QNX.

### How we built it (the QNX part)

- **QNX OS 8.0 on aarch64le, under QEMU**, built with the QNX SDP 8.0 `q++`
  toolchain (GCC 12.2). On an Apple Silicon Mac, the SDP runs in an
  Ubuntu 22.04 Docker container. `make` targets build, deploy and run
  everything on the target.
- **Message passing:** the monitor registers with `name_attach`. The
  untrusted gateway and the fault-injection controller connect with
  `name_open`, and ask permission for every step with `MsgSend`. The
  monitor answers with `MsgReply` (`safety_monitor.cpp`,
  `qnx_gateway.cpp`, `controller.cpp`).
- **Watchdog:** a QNX timer (`timer_create` with a `SIGEV_PULSE_INIT`
  pulse) armed with an absolute `TIMER_ABSTIME` deadline after every
  approved move. If the controller goes silent, the pulse arrives and the
  monitor stops the arm by itself.
- **Priorities:** monitor at 60, gateway at 50 (`on -p`). The "Stress the
  CPU" test fills every core with threads at priority 5
  (`pthread_setschedparam`). The live chart shows the safety path's timing
  while the CPU is 100% busy.
- **Security:** a compromised AI, gateway or web page can at worst stop
  the arm. The monitor checks each reset's sender with `ConnectClientInfo`
  (uid and pid from the kernel). The gateway runs as an unprivileged user,
  so only the operator console on QNX can restart the arm. The web server
  refuses other sites' pages (cross-site WebSocket hijacking, DNS
  rebinding). See `SECURITY.md`.
- **Portable core:** the rules live in plain C++ (`safety_core.cpp`) with
  91 unit and randomized property tests. The tests run on the Mac, in
  GitHub CI and on the QNX target.
- **Around it:** a browser dashboard (MediaPipe hand tracking, AI
  auto-scan, fault buttons, timing chart); a MuJoCo arm with inverse
  kinematics and contact force; a WebSocket gateway; a 14-scenario fault
  campaign; and an HTML report of the QNX runs.

### Challenges we ran into

- The QNX SDP 8.0 host tools don't run on macOS. We built an Ubuntu 22.04
  Docker container and installed the SDP with the command-line Software
  Center.
- Apple's hardware virtualisation can't boot QNX: the GICv3 assert in
  `startup-qemu-virt`. We run QNX under QEMU software emulation instead,
  with GICv2 pinned because QEMU 11 dropped `virt-4.2`.
- Emulation isn't real-time: wake-ups up to 15 ms late caused false
  watchdog stops with a 15 ms deadline. We added a `qemu` timing profile
  (50 ms deadline, scenarios with margins). We also fixed our host test
  campaign, which had assumed messages arrive instantly.
- Small things: `_QNX_SOURCE` to expose the timer APIs; a missing
  `sshd-auth` in the image; replying `EOK` to `_IO_CONNECT`.

### Accomplishments that we're proud of

- 91/91 tests and 112/112 fault-scenario runs pass on QNX 8.0.
- QNX reacts to a missed deadline in a median of 2.94 ms (worst 6.71 ms,
  18 watchdog stops, under QEMU emulation), measured by the monitor itself.
- Priority A/B test: a load at priority 55 starves the controller for 2 s,
  yet the safety monitor at 60 still stops the arms within a few ms of the
  deadline.
- A threat model where a hacked AI or gateway can stop the arm but never
  restart it: enforced with QNX client credentials, not just the UI.
- Real QNX makes every live safety decision for a physics-simulated arm:
  force, wound, crash, rogue commands, all stopped by the QNX monitor.
- 60 s at 100% CPU load caused zero safety stops.
- A hazard → requirement → test table (`docs/HAZARDS.md`), in the style of
  medical-device risk analysis.

### What we learned

- QNX message passing makes "ask permission for every move" natural: the
  controller is blocked until the monitor answers.
- An absolute deadline is safer than a resettable timeout, because nothing
  else can extend it.
- Emulator timing can't stand in for real-time evidence, and our tests have
  to model delivery delays honestly.

### What's next for SurgiSafe-RT

- Run on real hardware (Raspberry Pi 4 with QNX 8.0) and verify the 15 ms
  hardware deadline.
- Validate the attention heuristic with real users, and add a dedicated
  eye tracker wired to the monitor.
- Wire the force sensor to the monitor directly, and authenticate the
  controller.
- Add a supervisor that restarts a crashed gateway without restarting the
  monitor.

### Built with

QNX SDP 8.0, QNX OS 8.0, C++17, q++ (GCC 12.2), QEMU, Docker, MuJoCo,
Python, JavaScript, MediaPipe, WebSocket, GitHub Actions.

### Where reviewers can see QNX (paste into the description)

> The QNX code is in `safety_monitor.cpp` (`name_attach`, `MsgReceive`,
> `MsgReply`, and the `timer_create` + `SIGEV_PULSE_INIT` watchdog in
> `WatchdogTimer`), `qnx_gateway.cpp` (`MsgSend` for every move) and
> `controller.cpp` (fault scenarios). It's built with the QNX SDP 8.0 `q++`
> toolchain for aarch64le and run on QNX OS 8.0 under QEMU (`make qnx-test`,
> `make qnx-scenarios`, `make qnx-live`). The README has a table that maps
> each QNX feature to the file, line and visible output. In the video, the
> QNX terminal is on screen from 0:15 and prints the monitor's own
> `SAFE_STOP` messages.

---

## Video script (about 2:50, must be under 3:00)

### Before you record

1. Close heavy apps: it makes emulator timing stalls less likely mid-take.
2. Turn on Do Not Disturb.
3. Start everything, each in its own terminal: `make qnx-boot`, then
   `make qnx-live`, then `make mujoco PORT=8088`.
4. Open Chrome at http://localhost:8088 and check the header says
   *"decisions by QNX 8.0 safety monitor"*.
5. Layout: Chrome on the left (about 60%), the MuJoCo window at the top
   right, and the `make qnx-live` terminal at the bottom right, with a large
   font (Cmd +).
6. Do one practice run of every scene.

**Restarts on QNX:** the browser can only request a restart (**Request
restart**). Confirm it by typing `r` + Enter in the `make qnx-live`
terminal (the operator console), then a 3 s countdown runs on the
dashboard, the console and the robots' status lights. Keep that terminal
on screen.

**Recording:** press Cmd-Shift-5, choose *Record Entire Screen*, and pick
your microphone under *Options*. Record one scene at a time and join the
clips in iMovie. If an unexpected stop happens mid-scene (an emulator
stall), click Operator reset and record that scene again.

### Scenes

| Time | Do this | Say this |
|---|---|---|
| 0:00–0:15 | **AI auto-scan** running, arm moving | "This robot arm is scanning a patient with ultrasound. The person steering it is in another city, or it's an AI. Either one can be wrong. So who decides if a move is safe? In SurgiSafe-RT, QNX does." |
| 0:15–0:35 | Point the cursor at the header, then the QNX terminal | "Every 10 milliseconds, the controller asks a small QNX 8.0 process, the safety monitor, for permission, using QNX message passing. It checks eight rules and answers *yes* or *stop*. It runs at a higher priority than anything else, and nothing moves without its reply." |
| 0:35–0:50 | **Hand gestures (camera AI)**, steer with your finger (fall back to the mouse if tracking is shaky) | "A remote sonographer steers with hand gestures, tracked by the webcam right in the browser. The arm follows, within the limits." |
| 0:50–1:10 | Steer into the pink scan site, watch the force bar, stop, probe lifts; point at the QNX terminal line; click **Request restart** in the browser, then type `r` + Enter in the QNX terminal; the 3-2-1 countdown runs | "The probe may touch the skin, but if it presses harder than five newtons, QNX stops it. The probe lifts, and stays stopped. The dashboard can only ask for a restart: the operator confirms at the console, and a countdown warns everyone before the arms move." |
| 1:10–1:25 | **AI auto-scan with a bug** (cut the ~20 s drift down to 5 s in the edit) | "Now an AI scan with a bug drifts toward a fresh surgical wound. QNX refuses the move before the probe gets there." |
| 1:25–1:40 | Reset, then **Crash the controller**; point at `WATCHDOG TIMEOUT: SAFE_STOP` in the terminal | "If the controller crashes, or the network freezes, nothing arrives at all. A QNX timer notices the silence and stops the arm on its own. That's the monitor's own message, here." |
| 1:40–2:05 | Reset, tick eye tracking, AI auto-scan; look away 1 s (HOLD with countdown), look back (resumes), look away 3 s (stop) | "The operator has to be watching. When I look away, the arm holds. If I don't look back within three seconds, QNX stops it. It's the same idea as driver monitoring in a car. Blink rate and eye closure are logged for fatigue analysis, but they never control the arm." |
| 2:05–2:30 | Restart, AI auto-scan. Click **Load at priority 5**: nothing changes. Stop it, click **Load at priority 55 (2 s)**: "CONTROLLER STARVED", then the stop with "QNX reacted … ms after the deadline"; point at the reaction-time headline | "Why QNX? Load at priority 5 sits below everything: nothing changes. Load at 55 sits above the controller but below the safety monitor. The controller starves completely, but QNX still runs the monitor, which stops the arms a few milliseconds after the deadline. QNX sacrifices the controller, never the safety layer." |
| 2:30–2:50 | Scroll the README on GitHub: the "Where QNX is used" table and the results | "Everything is built with the QNX SDP 8.0 toolchain and runs on QNX 8.0 in QEMU. Ninety-one tests and every fault run pass on QNX, and its median reaction to a missed deadline is about three milliseconds. Our timing comes from emulation, so real hardware is our next step. AI proposes, QNX decides." |

### Tips

- **Show QNX on screen often:** point at the QNX terminal each time it
  prints a `SAFE_STOP` line, and zoom in on it in iMovie (Crop, Ken Burns).
- **Speak slowly and simply.** Reading the script is fine. Record in a quiet
  room, close to the mic.
- **Music:** none, or only royalty-free (iMovie's built-in soundtracks are
  fine). Don't show logos you don't own.
- **Title card** at the start (*"SurgiSafe-RT: QNX 8.0 safety monitor for an
  AI-guided ultrasound robot"*), and the GitHub link in a caption at the end.
- **Before uploading:** check the length is under 3:00, upload to YouTube as
  **Public**, and open the link in a private window to make sure it plays.
- **Timestamps in the Devpost description**, for example *"QNX terminal
  visible from 0:15; watchdog stop at 1:30"*, so reviewers find the QNX
  evidence quickly.

---

## Final checklist (from the hackathon's common mistakes)

| Requirement | Status |
|---|---|
| Shows it builds/runs on QNX 8.0, and says where | README "Where QNX is used" table; paste the block above into the description |
| Public repository | Done: github.com/ChrisChantszto/surgisafe is public |
| Open-source license shown in the About section | Done: MIT, detected by GitHub. Also add an About description and topics on the repo page (gear icon) |
| Build and run instructions with QNX version, target, toolchain | README "Build and run" + `qnx/README.md` |
| Not a fork | Done: an original repository |
| New project, or significant updates during the period | Repository created 8 Nov 2026 (period started 2 Nov); README "Built during the QNX hackathon". If any of the code existed before 2 Nov, say what changed |
| Video under 3 minutes, public on YouTube, shows it working, no copyrighted music | To do: follow the script above |
| All materials in English | Done |
| Submission form | To do: start a draft early to see every question |
