// Host simulator for the SurgiSafe-RT dashboard (no QNX needed).
//
//   make demo        then open http://localhost:8080
//
// Runs the real SafetyCore and LiveController in one process with a 10 ms
// control loop, serves the dashboard, and exchanges JSON with it over a
// WebSocket. In the QNX build the same pieces are split across processes:
// the gateway (network + LiveController) talks to safety_monitor
// (SafetyCore) with MsgSend, and the watchdog is a QNX timer pulse. Here the
// watchdog is checked every millisecond of the loop instead.
//
// Timing in this simulator is macOS/Linux best-effort, not real-time.

#include "arm_system.hpp"
#include "cpu_stress.hpp"
#include "live_controller.hpp"
#include "net/json_util.hpp"
#include "net/ws_server.hpp"
#include "safety_core.hpp"

#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>
#include <algorithm>

#ifdef __APPLE__
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <mach/thread_policy.h>
#endif

using namespace surgisafe;
using namespace surgisafe::net;

namespace {

constexpr std::uint64_t kPeriodNs = 10ULL * 1000 * 1000;
volatile std::sig_atomic_t g_running = 1;

// macOS coalesces timers of ordinary processes to save power, which can
// delay a wake-up by several milliseconds and trip the 15 ms watchdog.
// Ask for Mach "time-constraint" (real-time) scheduling for the loop thread,
// as audio software does. No privileges needed. Linux: no-op here.
bool request_realtime_scheduling() {
#ifdef __APPLE__
    mach_timebase_info_data_t tb;
    mach_timebase_info(&tb);
    const auto abs = [&](double ms) {
        return static_cast<std::uint32_t>(ms * 1e6 * tb.denom / tb.numer);
    };
    thread_time_constraint_policy_data_t policy;
    policy.period = abs(1.0);        // The loop runs about every 1 ms...
    policy.computation = abs(0.3);   // ...needing up to 0.3 ms of CPU...
    policy.constraint = abs(1.0);    // ...within each 1 ms window.
    policy.preemptible = 1;
    return thread_policy_set(mach_thread_self(),
                             THREAD_TIME_CONSTRAINT_POLICY,
                             reinterpret_cast<thread_policy_t>(&policy),
                             THREAD_TIME_CONSTRAINT_POLICY_COUNT) ==
           KERN_SUCCESS;
#else
    return false;
#endif
}

void on_signal(int) { g_running = 0; }

std::uint64_t now_ns() {
    return static_cast<std::uint64_t>(
        std::chrono::duration_cast<std::chrono::nanoseconds>(
            std::chrono::steady_clock::now().time_since_epoch())
            .count());
}

struct Sim {
    Envelope env = default_envelope();
    Point start{1.0, 1.0};
    // Two arms (SR-12). The dashboard decides whether it drives one or
    // both; an arm without targets holds still where it is.
    static constexpr std::size_t kArms = 2;
    Point starts[kArms] = {{1.0, 1.0}, {7.0, 1.0}};
    std::unique_ptr<ArmSystem> sys;
    std::vector<LiveController> ctls;
    std::uint64_t last_accept_ns = 0;
    std::uint64_t accepted = 0;
    std::uint64_t stops = 0;
    double last_silence_ms = 0.0;

    Sim() { build(); }

    void build() {
        sys = std::make_unique<ArmSystem>(env, kArms, starts);
        ctls.clear();
        for (std::size_t i = 0; i < kArms; ++i) {
            ctls.emplace_back(env, starts[i], 1 + i);
        }
        last_accept_ns = 0;
    }

    void reset() {
        sys->reset();
        for (std::size_t i = 0; i < kArms; ++i) {
            ctls[i].reset(sys->arm(i).position());
        }
        last_accept_ns = 0;
    }
};

} // namespace

int main(int argc, char** argv) {
    int port = 8080;
    std::string static_dir = "dashboard";
    bool require_attention = false;
    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = std::atoi(argv[++i]);
        } else if (std::strcmp(argv[i], "--dir") == 0 && i + 1 < argc) {
            static_dir = argv[++i];
        } else if (std::strcmp(argv[i], "--require-attention") == 0) {
            require_attention = true;
        } else {
            std::fprintf(stderr,
                         "Usage: %s [--port N] [--dir DASHBOARD_DIR] "
                         "[--require-attention]\n",
                         argv[0]);
            return 2;
        }
    }
    if (port <= 0 || port > 65535) return 2;

    std::signal(SIGPIPE, SIG_IGN);
    std::signal(SIGINT, on_signal);
    std::signal(SIGTERM, on_signal);

    net::WsServer server;
    // Loopback only: the simulator is not meant to be reachable from the
    // network.
    if (!server.listen("127.0.0.1", static_cast<std::uint16_t>(port),
                       static_dir)) {
        return 1;
    }
    const bool rt = request_realtime_scheduling();
    std::printf("SurgiSafe-RT simulator: open http://localhost:%d%s\n", port,
                rt ? " (real-time thread scheduling on)" : "");
    std::fflush(stdout);

    Sim sim;
    if (require_attention) {
        sim.env.attention_required = true;
        sim.build();
    }
    ArmSystem& sys = *sim.sys;
    auto arm_of = [](const std::string& msg) -> std::size_t {
        double a = 0;
        return json_number(msg, "arm", a) && a == 1.0 ? 1 : 0;
    };
    std::uint32_t last_cycle = 0;  // Last cycle sent; used in stop reports.
    CpuStress stress;
    constexpr std::uint64_t kStressDurationNs = 60'000'000'000ULL;
    std::uint64_t reset_at = 0;  // End of a restart countdown, 0 = none.
    std::uint64_t prev_accept_ns[Sim::kArms] = {0, 0};  // For heartbeat gaps.
    constexpr std::uint64_t kResetCountdownNs = 3'000'000'000ULL;
    auto notify = [&](const char* level, const std::string& text) {
        std::printf("[%s] %s\n", level, text.c_str());
        std::fflush(stdout);
        server.send_text(event_json(level, text));
    };
    auto report_stop = [&](std::uint64_t at_ns, std::uint32_t cycle) {
        ++sim.stops;
        const int c = sys.cause_arm();
        char which[24] = "";
        if (c >= 0) {
            std::snprintf(which, sizeof which, " on the %s arm",
                          arm_name(static_cast<std::size_t>(c)));
        }
        char text[200];
        if (sys.stop_reason() == StopReason::WatchdogTimeout &&
            sim.last_accept_ns) {
            sim.last_silence_ms = (at_ns - sim.last_accept_ns) / 1e6;
            std::snprintf(text, sizeof text,
                          "SAFE_STOP: watchdog timeout%s, %.2f ms after the "
                          "last heartbeat; reacted %.2f ms after the deadline",
                          which, sim.last_silence_ms,
                          sys.reaction_ns() / 1e6);
        } else if (sys.stop_reason() == StopReason::ArmCollision) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP: the %s arm would come closer than %.1f "
                          "to the other arm",
                          arm_name(static_cast<std::size_t>(c >= 0 ? c : 0)),
                          sys.min_separation());
        } else if (sys.stop_reason() ==
                   StopReason::OperatorInattentive) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP: operator looked away for more than "
                          "%.1f s",
                          sim.env.attention_limit_ns / 1e9);
        } else if (sys.stop_reason() ==
                   StopReason::AttentionSensorSilent) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP: attention sensor silent for more than "
                          "%.0f ms",
                          sim.env.attention_report_timeout_ns / 1e6);
        } else if (sys.stop_reason() == StopReason::ContactForce) {
            std::snprintf(text, sizeof text,
                          "SAFE_STOP: contact force %.2f N%s (limit %.1f N)",
                          sys.arm(c >= 0 ? static_cast<std::size_t>(c) : 0)
                              .last_force(),
                          which, sim.env.max_contact_force_n);
        } else {
            std::snprintf(text, sizeof text, "SAFE_STOP: %s%s (cycle %u)",
                          to_string(sys.stop_reason()), which, cycle);
        }
        notify("stop", text);
    };

    server.on_open = [&] {
        server.send_text(envelope_json(sim.env, kPeriodNs, "mac-sim",
                                       Sim::kArms, sim.starts,
                                       sys.min_separation()));
        notify("info", "Client connected to simulator");
    };
    server.on_message = [&](const std::string& msg) {
        std::string cmd;
        if (!json_string(msg, "cmd", cmd)) return;
        const std::uint64_t now = now_ns();
        if (cmd == "target") {
            double x = 0, y = 0;
            if (json_number(msg, "x", x) && json_number(msg, "y", y)) {
                sim.ctls[arm_of(msg)].set_target(Point{x, y}, now);
            }
        } else if (cmd == "reset") {
            // A restart countdown, so people near the robot can stand
            // clear (the QNX build also needs the operator console).
            if (sys.stopped() && !reset_at) {
                reset_at = now + kResetCountdownNs;
                notify("info", "Restart confirmed: the arms move again in 3 s");
            }
        } else if (cmd == "reset_cancel") {
            if (reset_at) {
                reset_at = 0;
                notify("info", "Restart cancelled: the arms stay stopped");
            }
        } else if (cmd == "freeze") {
            double ms = 20;
            json_number(msg, "ms", ms);
            if (ms > 0 && ms <= 1000) {
                for (auto& ctl : sim.ctls) {
                    ctl.freeze_for(static_cast<std::uint64_t>(ms * 1e6), now);
                }
                notify("fault", "Injected controller freeze: " +
                                    std::to_string(static_cast<int>(ms)) +
                                    " ms");
            }
        } else if (cmd == "kill") {
            for (auto& ctl : sim.ctls) ctl.kill();
            notify("fault", "Injected controller crash");
        } else if (cmd == "force") {
            // Contact-force sensor reading from the physics simulation
            // (MuJoCo bridge). On a real system the sensor would be wired to
            // the monitor directly, not through the planner's channel.
            double n = 0;
            if (json_number(msg, "n", n)) {
                const bool was_stopped = sys.stopped();
                sys.on_force(arm_of(msg), n);
                if (!was_stopped && sys.stopped()) {
                    report_stop(now, last_cycle);
                }
            }
        } else if (cmd == "attention") {
            // Eye/face tracking from the dashboard (rule SR-11).
            bool enabled = false, attentive = false;
            if (json_bool(msg, "enabled", enabled) &&
                json_bool(msg, "attentive", attentive)) {
                const bool was_stopped = sys.stopped();
                const bool was_on = sys.attention_enabled();
                sys.on_attention(enabled, attentive, now);
                if (was_on != sys.attention_enabled() && !sys.stopped()) {
                    notify("info", sys.attention_enabled()
                                       ? "Operator attention monitoring ON"
                                       : "Operator attention monitoring OFF");
                }
                if (!was_stopped && sys.stopped()) {
                    report_stop(now, last_cycle);
                }
            }
        } else if (cmd == "rogue") {
            bool on = true;
            json_bool(msg, "on", on);
            for (auto& ctl : sim.ctls) ctl.set_rogue(on);
            notify("fault", on ? "Controller compromised: rogue commands"
                               : "Rogue commands off");
        } else if (cmd == "stress") {
            bool on = true;
            json_bool(msg, "on", on);
            if (on && !stress.running()) {
                const int n = stress.start(now_ns(), kStressDurationNs);
                notify("info", "CPU stress ON: " + std::to_string(n) +
                                   " busy threads for 60 s (macOS: normal "
                                   "priority; the control loop is real-time)");
            } else if (!on && stress.running()) {
                stress.stop();
                notify("info", "CPU stress OFF");
            }
        }
    };

    std::uint64_t next_release = now_ns() + kPeriodNs;
    while (g_running) {
        std::uint64_t now = now_ns();
        const int wait_ms = next_release > now ? 1 : 0;
        server.poll(wait_ms);
        now = now_ns();

        // Watchdog: in the QNX monitor this is a timer pulse at the
        // deadline; here we check every loop iteration (about 1 ms).
        if (!sys.stopped()) {
            sys.on_tick(now);
            if (sys.stopped()) report_stop(now, last_cycle);
        }
        if (reset_at && now >= reset_at) {
            reset_at = 0;
            if (sys.stopped()) {
                sim.reset();
                notify("info", "Operator reset: motion re-enabled");
            }
        }

        if (now < next_release) continue;
        const double late_us = (now - next_release) / 1e3;
        next_release += kPeriodNs;
        if (next_release + 100 * kPeriodNs < now) {
            next_release = now + kPeriodNs;  // Resync after a long pause.
        }

        if (stress.expire(now)) notify("info", "CPU load off (time limit reached)");
        double decide_us = 0.0;
        double gap_ms = 0.0;
        // One proposal per arm. A stopped monitor gets no more requests:
        // the controller in the QNX build exits on SAFE_STOP; here it
        // simply waits for a reset.
        for (std::size_t i = 0; i < Sim::kArms && !sys.stopped(); ++i) {
            std::uint32_t cycle = 0;
            Point proposal{};
            if (!sim.ctls[i].make_request(now, cycle, proposal)) continue;
            if (i == 0) last_cycle = cycle;
            const std::uint64_t t0 = now_ns();
            const Decision d = sys.on_request(i, cycle, proposal, now);
            decide_us += (now_ns() - t0) / 1e3;
            if (d.permitted) {
                ++sim.accepted;
                sim.last_accept_ns = now;
                if (prev_accept_ns[i]) {
                    gap_ms = std::max(gap_ms, (now - prev_accept_ns[i]) / 1e6);
                }
                prev_accept_ns[i] = now;
            } else {
                report_stop(now, cycle);
            }
        }

        Telemetry t;
        t.cycle = last_cycle;
        t.n_arms = Sim::kArms;
        t.cause_arm = sys.cause_arm();
        bool all_holding = true;
        for (std::size_t i = 0; i < Sim::kArms; ++i) {
            Telemetry::Arm& a = t.arm[i];
            a.position = sys.arm(i).position();
            a.velocity = sys.stopped() ? Point{0, 0} : sys.arm(i).velocity();
            a.target = sim.ctls[i].target();
            a.has_target = sim.ctls[i].has_target();
            a.holding = sim.ctls[i].holding();
            a.force = sys.arm(i).last_force();
            all_holding = all_holding && a.holding;
        }
        t.position = t.arm[0].position;
        t.velocity = t.arm[0].velocity;
        t.target = t.arm[0].target;
        t.has_target = t.arm[0].has_target;
        t.stopped = sys.stopped();
        t.holding = all_holding;
        t.reason = sys.stop_reason();
        t.controller = sim.ctls[0].mode();
        t.accepted = sim.accepted;
        t.stops = sim.stops;
        t.silence_ms = sim.last_silence_ms;
        t.force = std::max(t.arm[0].force, t.arm[1].force);
        t.decide_us = decide_us;
        t.late_us = late_us;
        t.stress = stress.running();
        t.stress_threads = stress.threads();
        t.stress_low_prio = stress.low_priority();
        t.stress_mops = stress.work_rate(now);
        t.stress_left_s = stress.seconds_left(now);
        t.attention_enabled = sys.attention_enabled();
        t.attentive = sys.operator_attentive();
        t.inattentive_ms = sys.inattentive_ns(now) / 1e6;
        if (sys.stopped()) prev_accept_ns[0] = prev_accept_ns[1] = 0;
        t.reaction_us = sys.reaction_ns() < 0
                            ? -1
                            : static_cast<int>(sys.reaction_ns() / 1000);
        t.gap_ms = gap_ms;
        t.stress_priority = stress.priority();
        t.reset_in_ms = reset_at > now
                            ? static_cast<std::uint32_t>((reset_at - now) / 1000000ULL) + 1
                            : 0;
        server.send_text(state_json(t));
    }
    std::printf("Simulator stopped\n");
    return 0;
}
