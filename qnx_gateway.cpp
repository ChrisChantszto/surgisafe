// QNX network gateway: puts the real QNX safety monitor in charge of the
// live demo (browser dashboard + MuJoCo arm on the Mac).
//
//   on -p 60 ./safety_monitor --profile qemu &
//   on -p 50 ./qnx_gateway --profile qemu --dir dashboard
//
// It serves the dashboard and speaks the same WebSocket/JSON protocol as the
// Mac simulator (net/json_util.hpp), but it does NOT decide anything itself:
//   - every 10 ms it proposes the next step toward the planner's target and
//     sends it to safety_monitor with MsgSend; the monitor approves or stops;
//   - force readings from the MuJoCo arm go to the monitor (ForceReport);
//   - operator reset goes to the monitor (ResetRequest);
//   - the dashboard's eye/face tracking goes to the monitor as
//     AttentionReport messages (rule SR-11);
//   - when it is not sending moves (stopped, frozen, crashed) it asks the
//     monitor for its status each cycle, so the monitor's own watchdog
//     (a QNX timer pulse) is what detects a silent controller.
// "Stress the CPU" starts low-priority busy threads (cpu_stress.hpp); every
// cycle reports how long the monitor took to decide and how late the cycle
// started, so the dashboard can show that the load does not disturb them.
// Telemetry to the Mac reports the monitor's decisions.
//
// The gateway is untrusted from the monitor's point of view, exactly like
// the scenario controller.

#include "cpu_stress.hpp"
#include "live_controller.hpp"
#include "net/json_util.hpp"
#include "net/ws_server.hpp"
#include "protocol.hpp"
#include "safety_core.hpp"

#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <algorithm>
#include <vector>

using namespace surgisafe;
using namespace surgisafe::net;

namespace {

volatile std::sig_atomic_t g_running = 1;
void on_signal(int) { g_running = 0; }

std::uint64_t now_ns() {
    return static_cast<std::uint64_t>(
        std::chrono::duration_cast<std::chrono::nanoseconds>(
            std::chrono::steady_clock::now().time_since_epoch())
            .count());
}

// What the gateway knows about the monitor's state (from its replies).
struct MonitorView {
    bool stopped = false;
    StopReason reason = StopReason::None;
    std::size_t arms = 1;
    int cause_arm = -1;
    Point position[kMaxArms]{};
    Point velocity[kMaxArms]{};
    double force[kMaxArms]{};
    bool attention_enabled = false;
    bool attentive = false;
    double inattentive_ms = 0.0;
    std::uint32_t reset_in_ms = 0;
    bool reset_requested = false;
    int reaction_us = -1;
};

class MonitorLink {
public:
    explicit MonitorLink(int coid) : coid_(coid) {}

    bool move(std::size_t arm, std::uint32_t cycle, Point p, MonitorView& v) {
        const MoveRequest req{kMoveRequest, static_cast<std::uint16_t>(arm),
                              cycle, p.x, p.y};
        MoveReply rep{};
        if (MsgSend(coid_, &req, sizeof req, &rep, sizeof rep) == -1) {
            std::perror("MsgSend(move)");
            return false;
        }
        const Point before = v.position[arm];
        v.position[arm] = Point{rep.x, rep.y};
        v.velocity[arm] = rep.permitted
                              ? Point{rep.x - before.x, rep.y - before.y}
                              : Point{0, 0};
        v.stopped = !rep.permitted;
        v.reason = static_cast<StopReason>(rep.reason);
        return true;
    }

    bool simple(std::uint16_t type, MonitorView& v) {
        const SimpleRequest req{type, 0, 0};
        return reply(&req, sizeof req, v);
    }

    bool attention(bool enabled, bool attentive, MonitorView& v) {
        const AttentionReport req{kAttentionReport, 0,
                                  static_cast<std::uint8_t>(enabled ? 1 : 0),
                                  static_cast<std::uint8_t>(attentive ? 1 : 0),
                                  0};
        return reply(&req, sizeof req, v);
    }

    bool force(std::size_t arm, double newtons, MonitorView& v) {
        const ForceReport req{kForceReport, static_cast<std::uint16_t>(arm), 0,
                              newtons};
        return reply(&req, sizeof req, v);
    }

private:
    bool reply(const void* req, std::size_t len, MonitorView& v) {
        MonitorStatus st{};
        if (MsgSend(coid_, req, len, &st, sizeof st) == -1) {
            if (errno != EPERM) std::perror("MsgSend(status)");
            return false;
        }
        v.stopped = st.stopped != 0;
        v.reason = static_cast<StopReason>(st.reason);
        v.arms = st.arms == 2 ? 2 : 1;
        v.cause_arm = st.cause_arm;
        v.position[0] = Point{st.x, st.y};
        v.position[1] = Point{st.x1, st.y1};
        v.force[0] = st.last_force;
        v.force[1] = st.last_force1;
        v.attention_enabled = (st.attention & kAttentionEnabled) != 0;
        v.attentive = (st.attention & kAttentionAttentive) != 0;
        v.inattentive_ms = st.inattentive_ms;
        v.reset_in_ms = st.reset_in_ms;
        v.reset_requested = (st.flags & kFlagResetRequested) != 0;
        v.reaction_us = st.reaction_us;
        if (v.stopped) v.velocity[0] = v.velocity[1] = Point{0, 0};
        return true;
    }

    int coid_;
};

void usage(const char* argv0) {
    std::fprintf(stderr,
                 "Usage: %s [--profile hardware|qemu] [--port N] [--dir DASHBOARD]\n",
                 argv0);
}

} // namespace

int main(int argc, char** argv) {
    const TimingProfile* profile = &hardware_profile();
    int port = 8080;
    std::string dir = "dashboard";
    for (int i = 1; i < argc; ++i) {
        const std::string a = argv[i];
        if (a == "--profile" && i + 1 < argc) {
            profile = find_timing_profile(argv[++i]);
            if (!profile) {
                usage(argv[0]);
                return 2;
            }
        } else if (a == "--port" && i + 1 < argc) {
            port = std::atoi(argv[++i]);
        } else if (a == "--dir" && i + 1 < argc) {
            dir = argv[++i];
        } else {
            usage(argv[0]);
            return 2;
        }
    }
    if (port <= 0 || port > 65535) return 2;
    std::signal(SIGPIPE, SIG_IGN);
    std::signal(SIGINT, on_signal);
    std::signal(SIGTERM, on_signal);

    // Connect to the monitor (it may still be starting).
    int coid = -1;
    for (int tries = 0; tries < 50 && coid == -1; ++tries) {
        coid = name_open(kServiceName, 0);
        if (coid == -1) std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
    if (coid == -1) {
        std::perror("name_open (start safety_monitor first)");
        return 1;
    }
    MonitorLink monitor(coid);
    MonitorView view;
    if (!monitor.simple(kStatusQuery, view)) return 1;

    const Envelope env = default_envelope(*profile);
    const std::uint64_t period = profile->period_ns;
    // One controller per arm the monitor runs (safety_monitor --arms).
    const std::size_t arms = view.arms;
    std::vector<LiveController> ctls;
    for (std::size_t i = 0; i < arms; ++i) {
        ctls.emplace_back(env, view.position[i], 1 + i);
    }
    const Point starts[kMaxArms] = {view.position[0], view.position[1]};
    // Parses an "arm" field; anything but 1 means the left arm.
    auto arm_of = [&](const std::string& msg) -> std::size_t {
        double a = 0;
        return json_number(msg, "arm", a) && a == 1.0 && arms > 1 ? 1 : 0;
    };

    WsServer server;
    // All interfaces: the Mac reaches it through QEMU's port forward.
    if (!server.listen("0.0.0.0", static_cast<std::uint16_t>(port), dir)) {
        return 1;
    }
    std::printf("SurgiSafe-RT QNX gateway on port %d (profile %s, deadline %.0f ms, "
                "%zu arm%s); decisions by safety_monitor\n",
                port, profile->name, profile->deadline_ns / 1e6, arms,
                arms > 1 ? "s" : "");
    std::fflush(stdout);

    std::uint64_t accepted = 0, stops = 0, last_accept_ns = 0;
    // Per arm: when its last move was approved, for the heartbeat gap.
    std::uint64_t prev_accept_ns[kMaxArms] = {0, 0};
    double last_silence_ms = 0.0;
    std::uint32_t last_cycle = 0;
    CpuStress stress;
    constexpr std::uint64_t kStressDurationNs = 60'000'000'000ULL;

    auto notify = [&](const char* level, const std::string& text) {
        std::printf("[%s] %s\n", level, text.c_str());
        std::fflush(stdout);
        server.send_text(event_json(level, text));
    };
    // Called whenever a reply shows a newly latched stop.
    auto check_stop = [&](bool was_stopped, std::uint64_t at) {
        if (was_stopped || !view.stopped) return;
        ++stops;
        // The move reply has no details: fetch which arm and what force.
        monitor.simple(kStatusQuery, view);
        char which[24] = "";
        const int c = view.cause_arm;
        if (arms > 1 && c >= 0) {
            std::snprintf(which, sizeof which, " on the %s arm",
                          arm_name(static_cast<std::size_t>(c)));
        }
        char text[200];
        char reacted[64] = "";
        if (view.reaction_us >= 0) {
            std::snprintf(reacted, sizeof reacted,
                          "; QNX reacted %.2f ms after the deadline",
                          view.reaction_us / 1e3);
        }
        if (view.reason == StopReason::WatchdogTimeout && last_accept_ns) {
            last_silence_ms = (at - last_accept_ns) / 1e6;
            std::snprintf(text, sizeof text,
                          "SAFE_STOP by QNX safety_monitor: watchdog timeout%s "
                          "(seen %.1f ms after the last approved move%s)",
                          which, last_silence_ms, reacted);
        } else if (view.reason == StopReason::OperatorInattentive) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP by QNX safety_monitor: operator looked "
                          "away for more than %.1f s%s",
                          env.attention_limit_ns / 1e9, reacted);
        } else if (view.reason == StopReason::AttentionSensorSilent) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP by QNX safety_monitor: attention sensor "
                          "silent for more than %.0f ms%s",
                          env.attention_report_timeout_ns / 1e6, reacted);
        } else if (view.reason == StopReason::ContactForce) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP by QNX safety_monitor: contact force "
                          "%.2f N%s (limit %.1f N)",
                          view.force[c >= 0 ? c : 0], which,
                          env.max_contact_force_n);
        } else if (view.reason == StopReason::ArmCollision) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP by QNX safety_monitor: the %s arm would "
                          "come closer than %.1f to the other arm",
                          arm_name(static_cast<std::size_t>(c >= 0 ? c : 0)),
                          kDefaultArmSeparation);
        } else {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP by QNX safety_monitor: %s%s (cycle %u)",
                          to_string(view.reason), which, last_cycle);
        }
        notify("stop", text);
    };
    // Called whenever any reply shows the monitor has come back from a stop
    // (including force/attention/reset messages handled during server.poll()).
    // Without this, a force or attention reply arriving right as the countdown
    // ends flips view.stopped to false before the main loop sees it, leaving
    // ctls[i] with a stale cycle counter and causing an immediate invalid
    // sequence SAFE_STOP on the next move.
    auto check_reset = [&](bool was_stopped) {
        if (!was_stopped || view.stopped) return;
        for (std::size_t i = 0; i < arms; ++i) {
            ctls[i].reset(view.position[i]);
        }
        last_accept_ns = 0;
        prev_accept_ns[0] = prev_accept_ns[1] = 0;
        notify("info", "Operator reset on the QNX console: motion "
                       "re-enabled");
    };

    server.on_open = [&] {
        server.send_text(envelope_json(env, period, "qnx", arms, starts));
        notify("info", "Client connected to the QNX gateway");
    };
    server.on_message = [&](const std::string& msg) {
        std::string cmd;
        if (!json_string(msg, "cmd", cmd)) return;
        const std::uint64_t now = now_ns();
        if (cmd == "target") {
            double x = 0, y = 0;
            if (json_number(msg, "x", x) && json_number(msg, "y", y)) {
                ctls[arm_of(msg)].set_target(Point{x, y}, now);
            }
        } else if (cmd == "force") {
            double n = 0;
            if (json_number(msg, "n", n)) {
                const bool was = view.stopped;
                monitor.force(arm_of(msg), n, view);
                check_reset(was);
                check_stop(was, now);
            }
        } else if (cmd == "attention") {
            bool enabled = false, attentive = false;
            if (json_bool(msg, "enabled", enabled) &&
                json_bool(msg, "attentive", attentive)) {
                const bool was = view.stopped;
                const bool was_on = view.attention_enabled;
                monitor.attention(enabled, attentive, view);
                check_reset(was);
                if (was_on != view.attention_enabled && !view.stopped) {
                    notify("info", view.attention_enabled
                                       ? "Operator attention monitoring ON "
                                         "(QNX safety_monitor)"
                                       : "Operator attention monitoring OFF");
                }
                check_stop(was, now);
            }
        } else if (cmd == "reset") {
            // The monitor refuses resets from the gateway (it is the
            // controller, and runs as an unprivileged user): only the
            // operator console on QNX can restart the arm.
            if (view.stopped && !view.reset_requested && !view.reset_in_ms) {
                const bool was = view.stopped;
                if (monitor.simple(kResetRequest, view)) {
                    check_reset(was);
                    notify("info", "Reset accepted by QNX safety_monitor");
                } else if (errno == EPERM) {
                    notify("info",
                           "Restart requested. The dashboard can't restart "
                           "the arms itself: the operator confirms on the "
                           "QNX console (r + Enter), then a 3 s countdown "
                           "runs.");
                }
            }
        } else if (cmd == "reset_cancel") {
            // Cancelling keeps the arms stopped, so the dashboard may.
            if (view.reset_in_ms || view.reset_requested) {
                const bool was = view.stopped;
                monitor.simple(kResetCancel, view);
                check_reset(was);
                notify("info", "Restart cancelled: the arms stay stopped");
            }
        } else if (cmd == "freeze") {
            double ms = 20;
            json_number(msg, "ms", ms);
            if (ms > 0 && ms <= 1000) {
                for (auto& ctl : ctls) {
                    ctl.freeze_for(static_cast<std::uint64_t>(ms * 1e6), now);
                }
                notify("fault", "Injected gateway freeze: " +
                                    std::to_string(static_cast<int>(ms)) + " ms");
            }
        } else if (cmd == "kill") {
            for (auto& ctl : ctls) ctl.kill();
            notify("fault", "Injected gateway crash (stops sending to QNX)");
        } else if (cmd == "rogue") {
            bool on = true;
            json_bool(msg, "on", on);
            for (auto& ctl : ctls) ctl.set_rogue(on);
            notify("fault", on ? "Gateway compromised: rogue commands to QNX"
                               : "Rogue commands off");
        } else if (cmd == "stress") {
            bool on = true;
            json_bool(msg, "on", on);
            double prio = CpuStress::kLowPriority;
            json_number(msg, "prio", prio);
            const bool above = prio == CpuStress::kAboveControllerPriority;
            if (on && !stress.running() && above) {
                // The A/B demo: load ABOVE this gateway (50) and below the
                // safety monitor (60), for 2 s. Everything below priority
                // 55 starves, this gateway and the network included, so it
                // is announced first and ends by itself.
                notify("fault",
                       "CPU load at priority 55 for 2 s: above the controller "
                       "(50), below the safety monitor (60). The controller "
                       "will starve; QNX must still stop the arms on time.");
                server.poll(0);  // Flush the message before starving.
                std::this_thread::sleep_for(std::chrono::milliseconds(50));
                server.poll(0);
                stress.start(now_ns(), 2'000'000'000ULL, 55);
            } else if (on && !stress.running()) {
                const int n = stress.start(now_ns(), kStressDurationNs);
                notify("info", "CPU stress ON: " + std::to_string(n) +
                                   " busy threads at priority " +
                                   std::to_string(CpuStress::kLowPriority) +
                                   (stress.low_priority()
                                        ? " (safety monitor: 60, gateway: 50)"
                                        : " (could not lower their priority)") +
                                   ", for 60 s");
            } else if (!on && stress.running()) {
                stress.stop();
                notify("info", "CPU stress OFF");
            }
        }
    };

    std::uint64_t next_release = now_ns() + period;
    while (g_running) {
        server.poll(1);
        const std::uint64_t now = now_ns();
        if (now < next_release) continue;
        const double late_us = (now - next_release) / 1e3;
        next_release += period;
        if (next_release + 100 * period < now) next_release = now + period;

        const bool was = view.stopped;
        if (stress.expire(now)) notify("info", "CPU load off (time limit reached)");
        const std::uint64_t t0 = now_ns();
        // One proposal per arm, each checked by the monitor.
        bool sent = false, link_ok = true;
        double gap_ms = 0.0;
        for (std::size_t i = 0; i < arms && !view.stopped; ++i) {
            std::uint32_t cycle = 0;
            Point proposal{};
            if (!ctls[i].make_request(now, cycle, proposal)) continue;
            sent = true;
            if (i == 0) last_cycle = cycle;
            if (!monitor.move(i, cycle, proposal, view)) {
                link_ok = false;
                break;
            }
            if (!view.stopped) {
                ++accepted;
                last_accept_ns = now;
                if (prev_accept_ns[i]) {
                    gap_ms = std::max(gap_ms, (now - prev_accept_ns[i]) / 1e6);
                }
                prev_accept_ns[i] = now;
            }
        }
        if (view.stopped) prev_accept_ns[0] = prev_accept_ns[1] = 0;
        if (!link_ok) break;
        if (!sent && !monitor.simple(kStatusQuery, view)) break;
        const double decide_us = (now_ns() - t0) / 1e3;
        check_stop(was, now);
        check_reset(was);

        Telemetry t;
        t.cycle = last_cycle;
        t.n_arms = arms;
        t.cause_arm = view.cause_arm;
        bool all_holding = true;
        for (std::size_t i = 0; i < arms; ++i) {
            Telemetry::Arm& a = t.arm[i];
            a.position = view.position[i];
            a.velocity = view.velocity[i];
            a.target = ctls[i].target();
            a.has_target = ctls[i].has_target();
            a.holding = ctls[i].holding();
            a.force = view.force[i];
            all_holding = all_holding && a.holding;
        }
        t.position = t.arm[0].position;
        t.velocity = t.arm[0].velocity;
        t.target = t.arm[0].target;
        t.has_target = t.arm[0].has_target;
        t.stopped = view.stopped;
        t.holding = all_holding;
        t.reason = view.reason;
        t.controller = ctls[0].mode();
        t.accepted = accepted;
        t.stops = stops;
        t.silence_ms = last_silence_ms;
        t.force = std::max(view.force[0], arms > 1 ? view.force[1] : 0.0);
        t.decide_us = decide_us;
        t.late_us = late_us;
        t.stress = stress.running();
        t.stress_threads = stress.threads();
        t.stress_low_prio = stress.low_priority();
        t.stress_mops = stress.work_rate(now);
        t.stress_left_s = stress.seconds_left(now);
        t.attention_enabled = view.attention_enabled;
        t.attentive = view.attentive;
        t.inattentive_ms = view.inattentive_ms;
        t.reset_in_ms = view.reset_in_ms;
        t.reset_requested = view.reset_requested;
        t.reaction_us = view.reaction_us;
        t.gap_ms = gap_ms;
        t.stress_priority = stress.priority();
        server.send_text(state_json(t));
    }
    name_close(coid);
    std::printf("Gateway stopped\n");
    return 0;
}
