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
one small step. A QNX process, `safety_monitor`, checks it against seven
rules before the arm may move:

- deadline met;
- inside the patient area;
- path stays out of the surgical wound;
- not too fast;
- no sudden jerk;
- commands in order;
- probe force at most 5 N.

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
- **Portable core:** the rules live in plain C++ (`safety_core.cpp`) with
  60 unit and randomized property tests. The tests run on the Mac, in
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

- 60/60 tests and 112/112 fault-scenario runs pass on QNX 8.0.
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
> QNX terminal is on screen from 0:30 and prints the monitor's own
> `SAFE_STOP` messages.

---

## Video script (target 2:45, must be under 3:00)

Record with QNX in charge: QEMU running, `make qnx-live`, the dashboard at
`localhost:8088`, and `make mujoco PORT=8088`. Layout: browser on the left,
MuJoCo window top right, QNX terminal bottom right. Use no music, or music
you made yourself; avoid logos you don't own. Upload to YouTube as
**Public**.

| Time | On screen | Say |
|---|---|---|
| 0:00–0:20 | Dashboard and arm | "A sonographer in another city scans a patient through this robot arm. The commands come from a person's hand, or from an AI, over a network. Any of those can fail." |
| 0:20–0:40 | Terminal: `make qnx-live` output; dashboard header "decisions by QNX 8.0 safety monitor" | "So every move goes through a tiny QNX 8.0 process, the safety monitor. Every 10 milliseconds the controller asks permission with MsgSend, and QNX answers yes or stop." |
| 0:40–1:00 | Mouse mode, then hand gestures; arm follows | "When everything is fine, the arm follows the operator smoothly. Here I'm steering with my hand through the webcam." |
| 1:00–1:20 | Push into the pink scan site; force bar; stop; probe lifts; QNX terminal line | "The probe may touch the skin, but if it presses harder than 5 newtons, QNX stops it and the probe lifts." |
| 1:20–1:40 | Operator reset; AI auto-scan with a bug drifts; no-go zone stop | "Now an AI scan with a bug drifts toward the surgical wound. QNX refuses the move before it gets there." |
| 1:40–2:00 | Reset, then Crash the controller; `WATCHDOG TIMEOUT` in the QNX terminal | "If the controller crashes or the network freezes, nothing is sent at all. A QNX timer notices the silence and stops the arm by itself." |
| 2:00–2:25 | Reset, AI auto-scan, Stress the CPU; shaded band on the chart, no stop | "Why QNX? Here I fill every CPU with busy work at low priority. The safety monitor runs at higher priority, so QNX keeps running it on time: no false stops." |
| 2:25–2:45 | README "Where QNX is used" table, test results | "Built with the QNX SDP 8.0 toolchain, running on QNX 8.0 in QEMU: 60 tests and 112 fault runs pass on QNX. AI proposes, QNX decides." |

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
