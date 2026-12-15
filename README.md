# SurgiSafe-RT

[![CI](https://github.com/ChrisChantszto/surgisafe/actions/workflows/ci.yml/badge.svg)](https://github.com/ChrisChantszto/surgisafe/actions/workflows/ci.yml)
![QNX 8.0](https://img.shields.io/badge/QNX-8.0-blue)
![target](https://img.shields.io/badge/target-aarch64le%20QEMU-lightgrey)
![license](https://img.shields.io/badge/license-MIT-green)

**A QNX 8.0 safety monitor for an AI-guided medical robot arm. AI proposes, QNX decides.**

A sonographer in another city scans a patient through a robot arm. They steer the ultrasound probe with hand gestures (webcam hand tracking), or let an AI auto-scan. The probe must press on the skin gently (at most 5 N) and must never enter a fresh surgical wound. Neither the AI nor the network is trusted: a small QNX process checks every move before it happens, and stops the arm if a rule is broken or the commands go silent.

Educational simulation: not for clinical use or a physical robot.

| Dashboard: QNX stopped the probe for pressing too hard | MuJoCo: two ultrasound robot arms over the patient |
|---|---|
| ![Dashboard showing a contact-force safe stop](docs/images/dashboard-safe-stop.png) | ![MuJoCo robot arm after a safe stop](docs/images/mujoco-arm.png) |

## Where QNX is used (for reviewers)

Everything below runs on **QNX OS 8.0 (aarch64le) under QEMU**, built with the **QNX SDP 8.0 `q++` toolchain**.

| What | QNX feature | Where in the code | How to see it |
|---|---|---|---|
| Safety monitor process, sole owner of the arm position | `name_attach`, `MsgReceive`, `MsgReply` | [`safety_monitor.cpp:187`](safety_monitor.cpp#L187), [`:262`](safety_monitor.cpp#L262) | `make qnx-live` prints `Safety monitor ready (profile qemu, deadline 50 ms)` |
| Watchdog: stops the arm if no approved move arrives in time | `timer_create` + `SIGEV_PULSE_INIT` pulse, armed with `TIMER_ABSTIME` | [`safety_monitor.cpp:103`](safety_monitor.cpp#L103) (`WatchdogTimer`) | Click **Crash the controller**: QNX prints `WATCHDOG TIMEOUT: SAFE_STOP` |
| Gateway: the untrusted controller, asks permission for every 10 ms step | `name_open`, `MsgSend` | [`qnx_gateway.cpp:77`](qnx_gateway.cpp#L77) (`MonitorLink`) | Dashboard header: *"decisions by QNX 8.0 safety monitor"*; every stop in the log starts with `SAFE_STOP by QNX safety_monitor` |
| Operator attention: the arm may move only while the operator watches | `AttentionReport` message; the timer is aimed at the earliest of the heartbeat and attention deadlines | [`safety_monitor.cpp`](safety_monitor.cpp) (`rearm`), [`safety_core.cpp`](safety_core.cpp) (`on_attention`) | Turn on eye tracking, look away: **HOLD**, then after 3 s QNX prints `operator inattentive: SAFE_STOP` |
| Only the operator can restart the arms after a stop, after a countdown | `ConnectClientInfo` (sender's uid and pid from the kernel); gateway runs as `qnxuser` via `on -u`; the restart is scheduled on the monitor's own QNX timer | [`safety_monitor.cpp:319`](safety_monitor.cpp#L319), [`operator_console.cpp`](operator_console.cpp) | Click **Request restart** in the browser: QNX prints `RESET REQUESTED … (uid 1000)`; type `r` + Enter in the operator console: `RESTARTING IN 3 s`, then `OPERATOR RESET` |
| Reaction time: how fast QNX stops the arms once a deadline is missed | Timer pulse at priority 60; the core records deadline → stop time (`SafetyCore::reaction_ns`) | [`safety_core.cpp`](safety_core.cpp) (`latch_late`), [`safety_monitor.cpp`](safety_monitor.cpp) (`report_new_stop`) | QNX prints `WATCHDOG TIMEOUT: SAFE_STOP, reacted 1.4 ms after the deadline`; the dashboard shows it as its headline number; `make qnx-report` plots every stop |
| Priority A/B: QNX starves the controller, never the safety layer | Load threads at priority 55 (`pthread_setschedparam`), between the gateway (50) and the monitor (60); they end by themselves | [`cpu_stress.cpp`](cpu_stress.cpp), [`qnx_gateway.cpp`](qnx_gateway.cpp) | **Load at priority 55 (2 s)**: the dashboard shows "CONTROLLER STARVED", then the monitor's stop with its reaction time |
| Priorities: safety first | `on -p 60` / `on -p 50`, `pthread_setschedparam(SCHED_RR, 5)` | [`Makefile`](Makefile) (`qnx-live`), [`cpu_stress.cpp:11`](cpu_stress.cpp#L11) | **Stress the CPU (60 s)**: 100% load at priority 5, no safety stop, timing chart |
| Fault-injection controller for 14 scenarios | `name_open`, `MsgSend` | [`controller.cpp`](controller.cpp) | `make qnx-scenarios`: one `RESULT,…` line per run |
| Unit and property tests, run on the QNX target | same code, built with `q++` | [`tests/`](tests) | `make qnx-test`: `91 tests, 0 failed` on QNX |

Results measured for **SurgiSafe-RT's own application** (`safety_monitor` and `qnx_gateway`) on QNX 8.0 under QEMU (details in [qnx/README.md](qnx/README.md)). *Note: All timings and counts evaluate SurgiSafe-RT's own application logic under software emulation—not a performance evaluation or benchmark of QNX OS/middleware, and no comparisons with other operating systems are made.*

| Application test on QNX 8.0 (QEMU) | Result |
|---|---|
| **SurgiSafe-RT `safety_monitor` reaction to a missed deadline** | **median 2.94 ms, worst 6.71 ms** after the deadline, over 18 watchdog stops (application-level measurement under QEMU emulation) |
| **Priority A/B: load at 5 vs 55** | Priority 5 for 60 s: 0 stops. Priority 55 for 2 s: the controller starves (2 s with no data), the monitor at 60 still stops the arms, 1.4–3.1 ms after the deadline |
| Unit and property tests | 91 / 91 pass |
| 14 fault scenarios × 8 repeats | 112 / 112 pass (latest run: 42 / 42) |
| Live demo: force, wound, crash, rogue commands | every one stopped by the QNX monitor (contact force at 16.4 N peak; crash seen ~60 ms after the last approved move) |
| Operator attention: look away 1 s / 4 s / tracker silent | hold and resume / `operator inattentive` stop / `attention sensor silent` stop, all decided by the QNX monitor |
| 60 s at 100% CPU load (priority 5) | 6,001 cycles, **0 safety stops**; worst decision 0.59 ms |

## How it works

```
Mac                                        QNX 8.0 (QEMU, aarch64le)
┌─────────────────────────┐                ┌─────────────────────────────────────────────┐
│ Browser dashboard       │                │ qnx_gateway      priority 50   (untrusted)  │
│  mouse / hand AI / auto │── WebSocket ──►│   proposes one small step every 10 ms       │
│ MuJoCo arm (physics)    │   :8088        │        │ MsgSend            ▲ MsgReply        │
│  moves only to approved │◄── approved ───│        ▼                    │                │
│  positions, sends force │    positions   │ safety_monitor   priority 60   (trusted)    │
└─────────────────────────┘                │   checks 9 rules, owns the position,        │
                                           │   QNX timer pulse = watchdog                │
                                           │ CPU stress threads  priority 5              │
                                           └─────────────────────────────────────────────┘
```

Three ideas carry the design:

1. **AI proposes, QNX decides.** The complex parts (AI, network, user interface) run outside the safety process. The monitor is small and owns the arm position; nothing moves without its reply.
2. **Silence is a fault.** Every approved move pushes an absolute deadline forward. If the next move doesn't arrive in time, a QNX timer pulse latches a stop by itself.
3. **Stop and stay stopped.** Every stop is latched; only an operator reset clears it.

The rules, checked on every move ([`safety_core.cpp`](safety_core.cpp), traced to hazards in [docs/HAZARDS.md](docs/HAZARDS.md)):

| Code | Stop reason | Rule |
|---|---|---|
| 1 | Watchdog timeout | No move within the deadline (15 ms on hardware, 50 ms under QEMU) |
| 2 | Out of workspace | Outside the 8 × 8 area, or not a finite number |
| 3 | Invalid sequence | Cycle skipped, repeated or out of order (replay) |
| 4 | Monitor fault | Watchdog could not be armed |
| 5 | Speed limit | Step longer than 0.1 units per cycle |
| 6 | Acceleration limit | Step changed by more than 0.02 per cycle |
| 7 | No-go zone | Path enters or crosses the wound |
| 8 | Contact force | Force above 5 N, or an invalid sensor reading |
| 9 | Operator inattentive | Eye tracking on, and the operator looked away for more than 3 s |
| 10 | Attention sensor silent | Eye tracking on, and no attention report for 500 ms |
| 11 | Arm collision | Two-arm mode: a step would bring one arm closer than 1 unit (5 cm) to the other |

## Build and run

**Tested setup:** QNX SDP 8.0 and QNX OS 8.0; toolchain `q++` with GCC 12.2 (`gcc_ntoaarch64le`); target QEMU 11.1.3 `virt` board (cortex-a57, software emulation), image built with `mkqnximage`; host macOS 15.5 on Apple M4, with the SDP inside an Ubuntu 22.04 Docker container. The `make` targets wrap every step.

### 1. Without QNX (any Mac or Linux machine)

```sh
make test          # 91 unit + property tests (ASan/UBSan)
make campaign      # 14 fault scenarios × 200 trials, simulated time
make demo          # dashboard + simulator: open http://localhost:8080
make mujoco-setup  # once: Python venv with MuJoCo
make mujoco        # second terminal: 3D arm following the simulator
```

### 2. On QNX 8.0

One-time setup (QNX SDP 8.0 in Docker, QEMU, the QNX image): see [qnx/README.md](qnx/README.md). Then, from the repository root:

```sh
make qnx-boot                 # terminal 1: boot QNX in QEMU (quit: Ctrl-A, X)
make qnx-test                 # build with q++, copy to QNX, run the 91 tests on QNX
make qnx-scenarios REPEATS=4  # all 14 fault scenarios through the real QNX processes
make qnx-report               # results → build/qnx-report.html
make qnx-live                 # terminal 2: monitor + gateway on QNX; this terminal
                              #   becomes the operator console (r + Enter = reset)
make qnx-live ATTENTION=1     # same, with operator attention made mandatory
make mujoco PORT=8088         # terminal 3: 3D arm; open http://localhost:8088
```

### 3. Direct build & test on any QNX 8.0 target (Linux host, Raspberry Pi, or x86_64/aarch64 QEMU)

If you already have QNX SDP 8.0 installed on Linux and a running QNX 8.0 target (hardware or QEMU), you don't need Docker or the macOS scripts:

```sh
# 1. Build all 5 QNX binaries on your host:
source ~/qnx800/qnxsdp-env.sh
make qnx QNX_VARIANT=gcc_ntoaarch64le   # or gcc_ntox86_64

# 2. Copy build/qnx/*, qnx/vm/scenarios_on_target.sh, and dashboard/ to the target (e.g. /data/surgisafe):
scp build/qnx/* qnx/vm/scenarios_on_target.sh root@<target-ip>:/data/surgisafe/
scp -r dashboard root@<target-ip>:/data/surgisafe/

# 3. Run the test suite & fault scenarios on QNX:
ssh root@<target-ip> '/data/surgisafe/safety_core_test'                  # 91/91 unit + property tests
ssh root@<target-ip> '/data/surgisafe/scenarios_on_target.sh 3 qemu'     # 14 fault scenarios (use "hardware" on RPi)

# 4. Run the live demo on QNX (use --profile hardware on real hardware, --profile qemu in QEMU):
ssh -t root@<target-ip> 'cd /data/surgisafe && \
  (on -p 60 ./safety_monitor --profile qemu --arms 2 &) && sleep 1 && \
  (on -u qnxuser -p 50 ./qnx_gateway --profile qemu --dir dashboard &) && sleep 1 && \
  ./operator_console'
# Open http://<target-ip>:8080 in a browser (type r + Enter in the console above to confirm restarts)
```

### What to try in the dashboard

| Action | Expected |
|---|---|
| **Remote operator (mouse)** over the square | Probe follows: **MOTION OK** |
| Mouse leaves the square | **HOLD**: a calm pause, not a fault |
| Push into the pink **scan site** (with MuJoCo running) | **SAFE STOP: contact force**, probe lifts |
| **AI auto-scan with a bug**, wait ~20 s | **SAFE STOP: no-go zone** before it reaches the wound |
| **Network lag** / **Crash the controller** | **SAFE STOP: watchdog timeout** |
| **Hacked: rogue commands** | **SAFE STOP: acceleration** or **speed limit** |
| **Load at priority 5 (60 s)** while auto-scanning | Shaded band on the timing chart, no stop: the load is below both the controller and the monitor |
| **Load at priority 55 (2 s)** (QNX only) | The controller starves: **CONTROLLER STARVED** for 2 s, then **SAFE STOP: watchdog timeout** with "QNX reacted … ms after the deadline". The monitor at priority 60 never starved |
| **Real-time proof** card | Headline: QNX's reaction time after the last missed deadline. **Heartbeat budget**: longest gap between approved moves against the deadline, e.g. "worst 13.5 ms of 50 ms (27% used)" |
| **Hand gestures (camera AI)** | Index fingertip steers (MediaPipe, runs locally in the browser) |
| **Operator attention (eye tracking)** on, then look away | **HOLD: operator looking away** with a countdown; look back to continue, or after 3 s **SAFE STOP: operator inattentive** |
| **Download attention log (CSV)** | Per-100 ms trace: head turn/tilt, eye closure, gaze, blink rate, PERCLOS, what the monitor decided |
| **Two arms (both hands)** | Second arm on the right. Hand gestures: each hand steers its own arm. Mouse: hold Shift for the right arm. Dashed rings show the 5 cm keep-out distance |
| **Two arms** + **AI auto-scan with a bug** | The right arm drifts toward the left one: **SAFE STOP: arm collision (right arm)**, both arms stop and lift |
| **Operator reset** (Mac) / **Request restart** (QNX) | Mac simulator: a 3 s countdown, then motion re-enabled. **On QNX** the browser can only *ask*: the operator console shows the request, and the operator confirms with `r` + Enter |
| During a restart countdown | Big **3, 2, 1** over the workspace, the MuJoCo status lights flash amber, and **Cancel restart** (or `c` + Enter on the console) keeps the arms stopped |

## Repository map

| Path | What it is |
|---|---|
| `safety_core.hpp/.cpp` | The rules and the latched stop. Plain C++, no QNX, no heap after construction; shared by every build |
| `arm_system.hpp/.cpp` | One or two arms as one safety system: per-arm checks, minimum separation, one stop for all (SR-12) |
| `safety_monitor.cpp` | QNX process: IPC server + timer-pulse watchdog around the core; operator-only reset |
| `operator_console.cpp` | QNX process: the reset button, the only process allowed to clear a stop |
| `qnx_gateway.cpp` | QNX process: serves the dashboard, forwards every move, force reading and reset with `MsgSend` |
| `controller.cpp`, `scenarios.*` | QNX fault-injection controller and the 14 scenarios |
| `protocol.hpp` | QNX message layouts (size-checked) |
| `live_controller.*`, `motion_shaper.hpp` | Turns a target into smooth steps; demo faults |
| `cpu_stress.*` | Low-priority load for the stress test |
| `net/`, `sim/sim_server.cpp` | WebSocket server and the Mac simulator (same protocol as the gateway) |
| `dashboard/` | Browser UI: planner modes, hand tracking, timing chart |
| `sim/mujoco/` | MuJoCo arm: inverse kinematics, contact force, viewer |
| `tests/`, `tools/` | Tests, fault campaign, QNX report generator |
| `qnx/` | Docker SDP container, QEMU boot/image scripts, target helpers |
| `docs/HAZARDS.md` | Hazards H-1…H-11 → safety requirements SR-1…SR-12 → tests |

## Built during the QNX hackathon (Nov 2026)

The repository was created on 8 Nov 2026; the full history is in the commits.

- **8 Nov**: QNX monitor and controller over `MsgSend`; absolute-deadline timer watchdog; portable safety core with unit and property tests; CI; 2D envelope (speed, acceleration, no-go zones); 14-scenario fault campaign; browser dashboard with hand tracking and AI autopilot.
- **10 Nov**: first build and run on real QNX 8.0 (aarch64le, QEMU) from an Apple Silicon Mac; QEMU timing profile; QNX gateway so QNX makes the live decisions; MuJoCo arm with contact-force rule; QNX results report; remote-ultrasound scenario; CPU stress test with live timing chart.
- **24 Nov**: operator attention monitoring (SR-11): webcam eye and head tracking in the browser; the QNX monitor stops the arm if the operator looks away for more than 3 s or the tracker goes silent; fatigue trace (blink rate, PERCLOS) logged to CSV.
- **27 Nov**: security hardening: only the operator console can reset a stop (sender credentials checked with `ConnectClientInfo`, gateway runs unprivileged), origin and host checks against cross-site WebSocket hijacking and DNS rebinding, mandatory attention mode; [SECURITY.md](SECURITY.md).
- **3 Dec**: two robot arms (SR-12): each with its own checks and watchdog, kept at least 5 cm apart by the QNX monitor, one stop for both; both-hands control and a mirrored second arm in MuJoCo; a clearer eye-tracking warning on the workspace.
- **3 Dec (later)**: restart flow: the dashboard requests, the operator confirms on the QNX console, and a 3 s countdown (scheduled on the monitor's QNX timer, cancellable) warns everyone; more realistic MuJoCo robots, patient and operating room.
- **3 Dec (evening)**: real-time evidence: QNX reaction time after a missed deadline (console, dashboard, report), a priority A/B test (load at 5 vs 55) that starves the controller but never the safety monitor, and a heartbeat budget bar.

## Security

The design assumes everything except the ~800-line QNX monitor can be compromised: a hacked AI, gateway or web page can at worst stop the arm, never move it outside the envelope or restart it. Controls include QNX process isolation, operator-only reset checked with the sender's kernel credentials, origin and host checks against cross-site WebSocket hijacking and DNS rebinding, and mandatory attention (`--require-attention`). Threat model, controls, evidence and known gaps: **[SECURITY.md](SECURITY.md)**.

## Limitations

- **Timing comes from an emulator.** QEMU software emulation is not real-time; the `qemu` profile widens the deadline to 50 ms. The 15 ms `hardware` profile is the design target and needs real hardware (for example a Raspberry Pi 4) to be verified.
- The force reading and the attention signal reach the monitor through the gateway; a real system would wire sensors to the monitor directly.
- Webcam attention tracking is a heuristic (face present, eyes open, head and eyes towards the screen), not a validated vigilance measure; blink rate and PERCLOS are logged only.
- One controller is assumed; there is no hardware watchdog, physical reset button or independent safety circuit (see [SECURITY.md](SECURITY.md)).
- The motion limits are scaled up for a visible demo (0.5 m/s is far faster than a clinical robot).

## License

MIT, see [LICENSE](LICENSE). Hand tracking uses Google MediaPipe Tasks (Apache 2.0), loaded from a CDN at runtime.
