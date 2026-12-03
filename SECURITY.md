# Security design

SurgiSafe-RT is an educational simulation. This document explains how it is
built to stay safe when parts of it are wrong, slow or hostile, and what it
does not protect against. To report a problem, open an issue on GitHub.

## Threat model

We assume **everything except one small QNX process can fail or be
compromised**: the AI planner, hand and eye tracking, the browser, the
network, the gateway that forwards commands, and the sensors' path to the
monitor. The trusted part is `safety_monitor` with the portable rules in
`safety_core` (about 800 lines in total).

The design goal: **a compromised component can at worst stop the arm. It
cannot move it outside the safety envelope, and it cannot restart it after a
stop.**

| Component | Trusted | Runs as (QNX live demo) |
|---|---|---|
| `safety_monitor` + `safety_core` | **Yes** | root, priority 60 |
| `operator_console` (the reset button) | Yes: a human operator at the QNX console | root, the operator's user |
| `qnx_gateway` (network + controller) | No | `qnxuser` (uid 1000), priority 50 |
| Browser dashboard, AI, hand and eye tracking | No | your browser |
| MuJoCo arm (physics, force readings) | No (readings arrive through the gateway) | your Mac |

## Controls

| Threat | Control | Where | Evidence |
|---|---|---|---|
| A crash or bug in the AI or gateway corrupts the safety logic | **QNX process isolation**: the monitor has its own address space; it is reached only through messages | `name_attach` / `MsgReceive` in `safety_monitor.cpp` | Gateway crash ends in a watchdog stop; the monitor keeps running |
| Dangerous commands (too fast, jerky, out of bounds, into the wound, NaN) | **The monitor owns the position** and checks every step against the envelope | `SafetyCore::check` | `rogue_ai` scenario: random hostile commands, 0 envelope breaches |
| Two arms driven into each other, or a fault on one arm only | Separation check on every step's path, one stop for both arms, per-arm sequence numbers and watchdogs; an unknown arm index is a monitor fault | `ArmSystem` in `arm_system.cpp` (SR-12) | `sr12_*` tests incl. 300 trials of hostile random moves; buggy two-arm autopilot stopped on QNX with `arm collision` |
| Replayed or skipped commands | Sequence numbers (SR-3) | `SafetyCore::check` | `replay`, `skip_cycle` scenarios |
| Malformed messages | Exact size and type checks on every QNX message (`EBADMSG`, `ENOSYS`); wire layouts checked at compile time | `safety_monitor.cpp`, `protocol.hpp` | Unit tests; `static_assert`s |
| Freeze, crash, network cut | **Silence is a fault**: an absolute deadline that no message can extend; a QNX timer pulse stops the arm by itself; forged or stale pulses can't stop a healthy controller | `WatchdogTimer`, `SafetyCore::on_tick` | `freeze_*`, `crash` scenarios |
| **A compromised gateway or web page restarts the arm after a stop** | **Only the operator may reset.** The monitor asks the QNX kernel who sent each reset (`ConnectClientInfo`: effective uid and pid, which a client cannot fake) and refuses it with `EPERM` unless the sender runs as the operator's user (`--operator-uid`, default root) **and** is not the process that sends moves. The gateway runs as `qnxuser`, so neither the network nor the browser can reset: the operator types `r` + Enter in `operator_console`. The browser can only *request* a restart, which the console shows. A confirmed restart runs a 3 s countdown on the monitor's own timer while the arms stay stopped; anyone may cancel it, because cancelling keeps the arms stopped | `safety_monitor.cpp` (reset branch), `operator_console.cpp`, `Makefile` (`qnx-live`) | Live test on QNX: dashboard reset refused (`RESET REFUSED from pid … (uid 1000)`); console as `qnxuser` refused; console as root accepted |
| **Another web site drives the arm through your browser** (cross-site WebSocket hijacking) | Every WebSocket handshake must carry `Origin: http://<this server>`; other origins get HTTP 403. Non-browser local tools (no Origin) are allowed | `net/origin_policy.hpp`, `WsServer::handle_http` | `origin_*` unit tests; live test: `Origin: https://evil.example` refused |
| **DNS rebinding** (a hostile domain resolves to 127.0.0.1) | Every HTTP request must be addressed to `localhost`, `127.0.0.1` or `[::1]` | `net/origin_policy.hpp` | Unit tests; live test: `Host: evil.example` refused |
| **Attention monitoring switched off remotely** | With `--require-attention` (`make qnx-live ATTENTION=1`), it is part of the monitor's configuration: "off" messages are ignored, and the arm may not move until the attention sensor has reported | `Envelope::attention_required`, `SafetyCore::on_attention` | `sr11_required_*` unit tests; live test on QNX: "off" then a move ends in `attention sensor silent` |
| Operator not watching, or the tracker frozen | Attention reports must keep coming (500 ms) and the operator may look away for at most 3 s | SR-11 | `sr11_*` tests; live tests |
| CPU overload (denial of service) | Priority isolation: monitor 60 > gateway 50 > load 5 | `on -p`, `cpu_stress.cpp` | Stress test: 60 s at 100% load, 0 false stops |
| A fault silently clears | Latched stop; only the operator reset clears it | SR-4 | `sr4_*` tests |
| Exposure to the network | The Mac simulator listens on 127.0.0.1 only; QEMU forwards QNX ports to 127.0.0.1 only | `sim_server.cpp`, `qnx/vm/boot.sh` | Configuration |
| Web server attacks | Request and frame size limits, path-traversal blocking, clients must mask frames, input parsed as untrusted | `net/ws_server.cpp`, `net/json_util.hpp` | Code review |
| Camera privacy | Video is processed in the browser and never sent; only a yes/no "attentive" signal leaves the page; the CSV log is saved locally on request | `dashboard/app.js` | Code review |
| Secrets in the repository | None committed; the VM's SSH key is stored outside the repository; myQNX credentials are entered by the user at install time | `qnx/vm/` | Repository contents |
| Memory errors | `-Werror`, AddressSanitizer and UndefinedBehaviorSanitizer on every test run, `cppcheck` in CI, randomized property tests with hostile input | `Makefile`, CI | CI |

## Known limitations

- **Sensors travel through the untrusted gateway.** A compromised gateway can
  report 0 N of force, or "attentive" while nobody is there. A real system
  wires sensors to the safety processor directly.
- **The operator console is the operator's word.** It trusts whoever is at
  the QNX console as root. A real system uses a physical, hard-wired reset
  and an independent safety circuit.
- **No encryption or authentication on the WebSocket.** Acceptable on
  localhost only; a hospital network needs TLS and authenticated operators.
- **The monitor runs as root** and does not drop privileges yet (QNX
  `procmgr_ability`). It needs only its channel and its timer.
- **One controller is assumed.** The controller is identified by the pid
  that sends moves; resets from that pid are always refused.
- **The Mac simulator** has no operator console, so its dashboard reset is
  allowed. Only the QNX build enforces operator-only reset.
- **Third-party code**: MediaPipe (hand and face models) is loaded from a
  CDN at a pinned version, but without hash checks.
