#include "arm_system.hpp"
#include "protocol.hpp"
#include "safety_core.hpp"

#include <sys/dispatch.h>
#include <sys/iomsg.h>
#include <sys/neutrino.h>
#include <sys/siginfo.h>
#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>

using namespace surgisafe;

namespace {

// Pulse code our watchdog timer delivers to the monitor's own channel.
constexpr int kWatchdogPulseCode = _PULSE_CODE_MINAVAIL;

// Buffer accommodates both a QNX pulse and our application request. Every
// QNX message (including _IO_CONNECT) starts with a 16-bit type field.
union ReceiveBuffer {
    std::uint16_t type;
    struct _pulse pulse;
    MoveRequest request;
    ForceReport force;
    SimpleRequest simple;
    AttentionReport attention;
};

// A reset the operator has confirmed, waiting for its countdown to end.
struct PendingReset {
    std::uint64_t at_ns = 0;   // 0 = none.
    bool requested = false;    // The dashboard asked; the operator hasn't confirmed.
};

MonitorStatus status_of(const ArmSystem& sys, const PendingReset& reset,
                        std::uint64_t now_ns) {
    const SafetyCore& left = sys.arm(0);
    const SafetyCore& right = sys.arm(sys.arms() > 1 ? 1 : 0);
    const std::uint32_t attention =
        (sys.attention_enabled() ? kAttentionEnabled : 0u) |
        (sys.operator_attentive() ? kAttentionAttentive : 0u);
    MonitorStatus st{};
    st.stopped = sys.stopped() ? 1 : 0;
    st.reason = static_cast<std::int32_t>(sys.stop_reason());
    st.x = left.position().x;
    st.y = left.position().y;
    st.last_force = left.last_force();
    st.expected_cycle = left.expected_cycle();
    st.armed = left.armed() ? 1u : 0u;
    st.attention = attention;
    st.inattentive_ms =
        static_cast<std::uint32_t>(sys.inattentive_ns(now_ns) / 1000000ULL);
    st.arms = static_cast<std::int32_t>(sys.arms());
    st.cause_arm = sys.cause_arm();
    st.x1 = right.position().x;
    st.y1 = right.position().y;
    st.last_force1 = right.last_force();
    st.reset_in_ms = reset.at_ns > now_ns
                         ? static_cast<std::uint32_t>((reset.at_ns - now_ns) / 1000000ULL) + 1
                         : 0;
    st.flags = reset.requested ? kFlagResetRequested : 0u;
    const std::int64_t r = sys.reaction_ns();
    st.reaction_us = r < 0 ? -1 : static_cast<std::int32_t>(std::min<std::int64_t>(r / 1000, INT32_MAX));
    return st;
}

// Who sent a message: pid and effective uid, from the QNX kernel (the
// client cannot fake these).
struct Sender {
    pid_t pid = -1;
    uid_t euid = static_cast<uid_t>(-1);
};

Sender sender_of(const struct _msg_info& info) {
    Sender s;
    s.pid = info.pid;
    struct _client_info ci{};
    if (ConnectClientInfo(info.scoid, &ci, 0) != -1) s.euid = ci.cred.euid;
    return s;
}

std::uint64_t monotonic_now_ns() {
    timespec ts{};
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<std::uint64_t>(ts.tv_sec) * 1000000000ULL +
           static_cast<std::uint64_t>(ts.tv_nsec);
}

timespec to_timespec(std::uint64_t ns) {
    timespec ts{};
    ts.tv_sec = static_cast<time_t>(ns / 1000000000ULL);
    ts.tv_nsec = static_cast<long>(ns % 1000000000ULL);
    return ts;
}

// Watchdog built from a QNX timer that delivers a pulse to our own channel.
// It is armed with an absolute CLOCK_MONOTONIC deadline, so unrelated
// messages or pulses cannot extend the window.
class WatchdogTimer {
public:
    bool create(int chid) {
        // A side-channel connection so the kernel can deliver the pulse to
        // the channel name_attach() created.
        coid_ = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
        if (coid_ == -1) {
            std::perror("ConnectAttach");
            return false;
        }
        struct sigevent event{};
        SIGEV_PULSE_INIT(&event, coid_, SIGEV_PULSE_PRIO_INHERIT,
                         kWatchdogPulseCode, 0);
        if (timer_create(CLOCK_MONOTONIC, &event, &timer_) == -1) {
            std::perror("timer_create");
            return false;
        }
        return true;
    }

    bool arm_at(std::uint64_t deadline_ns) {
        itimerspec spec{};
        spec.it_value = to_timespec(deadline_ns);  // One-shot, no interval.
        if (timer_settime(timer_, TIMER_ABSTIME, &spec, nullptr) == -1) {
            std::perror("timer_settime");
            return false;
        }
        return true;
    }

    void disarm() {
        const itimerspec spec{};  // Zero it_value disarms the timer.
        timer_settime(timer_, 0, &spec, nullptr);
    }

private:
    int coid_ = -1;
    timer_t timer_{};
};

} // namespace

int main(int argc, char** argv) {
    // The timing profile sets the heartbeat deadline; the controller must
    // be started with the same profile.
    //   --require-attention  operator attention (SR-11) is mandatory and
    //                        cannot be switched off by any message
    //   --operator-uid N     only processes running as this user may reset
    //                        a safe stop (default 0, root)
    //   --arms 1|2           one arm (default; starts at 0,0) or two arms
    //                        (left starts at 1,1, right at 7,1; SR-12)
    const TimingProfile* profile = &hardware_profile();
    bool require_attention = false;
    uid_t operator_uid = 0;
    std::size_t arms = 1;
    for (int i = 1; i < argc; ++i) {
        bool ok = true;
        if (std::strcmp(argv[i], "--profile") == 0 && i + 1 < argc) {
            profile = find_timing_profile(argv[++i]);
            ok = profile != nullptr;
        } else if (std::strcmp(argv[i], "--arms") == 0 && i + 1 < argc) {
            const char* v = argv[++i];
            ok = (std::strcmp(v, "1") == 0 || std::strcmp(v, "2") == 0);
            arms = v[0] == '2' ? 2 : 1;
        } else if (std::strcmp(argv[i], "--require-attention") == 0) {
            require_attention = true;
        } else if (std::strcmp(argv[i], "--operator-uid") == 0 && i + 1 < argc) {
            char* end = nullptr;
            const long v = std::strtol(argv[++i], &end, 10);
            ok = end && *end == '\0' && v >= 0;
            operator_uid = static_cast<uid_t>(v);
        } else {
            ok = false;
        }
        if (!ok) {
            std::fprintf(stderr,
                         "Usage: %s [--profile hardware|qemu] "
                         "[--require-attention] [--operator-uid N] "
                         "[--arms 1|2]\n",
                         argv[0]);
            return 2;
        }
    }

    name_attach_t* service = name_attach(nullptr, kServiceName, 0);
    if (!service) {
        std::perror("name_attach");
        return 1;
    }

    // Refuse to run at all if the watchdog cannot be created.
    WatchdogTimer watchdog;
    if (!watchdog.create(service->chid)) {
        name_detach(service, 0);
        return 1;
    }

    Envelope envelope = default_envelope(*profile);
    envelope.attention_required = require_attention;
    const Point one_arm[1] = {{0.0, 0.0}};
    const Point two_arms[2] = {{1.0, 1.0}, {7.0, 1.0}};
    ArmSystem core(envelope, arms, arms == 2 ? two_arms : one_arm);
    std::printf("Safety monitor ready (profile %s, deadline %.0f ms, %zu "
                "arm%s%s); reset only from uid %d and never from the "
                "controller; awaiting controller\n",
                profile->name, profile->deadline_ns / 1e6, arms,
                arms == 2 ? "s, min separation 1.0" : "",
                require_attention ? ", operator attention REQUIRED" : "",
                static_cast<int>(operator_uid));
    // The process that sends moves (the untrusted controller/gateway).
    Sender controller;
    std::fflush(stdout);

    // Keeps the timer aimed at the earliest active deadline (heartbeat or
    // operator attention). Called after every event that can move one.
    PendingReset reset;
    // Keeps the timer aimed at the earliest of: the arms' heartbeat and
    // attention deadlines, and the end of a restart countdown.
    auto rearm = [&] {
        std::uint64_t next = UINT64_MAX;
        if (core.timer_should_run()) next = core.next_deadline_ns();
        if (reset.at_ns) next = std::min(next, reset.at_ns);
        if (next == UINT64_MAX) {
            watchdog.disarm();
        } else if (!watchdog.arm_at(next)) {
            core.on_fault();
            reset.at_ns = 0;
            watchdog.disarm();
        }
    };
    // Ends a restart countdown that has run out.
    auto finish_reset = [&](std::uint64_t now_ns) {
        if (!reset.at_ns || now_ns < reset.at_ns) return;
        reset = PendingReset{};
        if (core.stopped()) {
            core.reset();
            std::puts("OPERATOR RESET: motion re-enabled");
            std::fflush(stdout);
        }
    };
    auto report_new_stop = [&](bool was_stopped) {
        if (was_stopped || !core.stopped()) return;
        char which[24] = "";
        if (core.arms() > 1 && core.cause_arm() >= 0) {
            std::snprintf(which, sizeof which, " (%s arm)",
                          arm_name(static_cast<std::size_t>(core.cause_arm())));
        }
        // The number that matters for a real-time safety layer: how long
        // after the deadline it reacted.
        char reacted[64] = "";
        if (core.reaction_ns() >= 0) {
            std::snprintf(reacted, sizeof reacted,
                          ", reacted %.3f ms after the deadline",
                          core.reaction_ns() / 1e6);
        }
        if (core.stop_reason() == StopReason::WatchdogTimeout) {
            std::printf("WATCHDOG TIMEOUT: SAFE_STOP%s%s\n", which, reacted);
        } else {
            std::printf("%s: SAFE_STOP%s%s\n", to_string(core.stop_reason()),
                        which, reacted);
        }
    };

    while (true) {
        ReceiveBuffer message{};
        struct _msg_info info{};

        const int rcvid = MsgReceive(service->chid, &message,
                                     sizeof(message), &info);
        const std::uint64_t now = monotonic_now_ns();
        if (rcvid == -1) {
            if (errno == EINTR) continue;
            std::perror("MsgReceive");
            break;
        }

        finish_reset(now);
        if (rcvid == 0) {
            if (message.pulse.code == kWatchdogPulseCode) {
                // The core re-checks the deadline itself, so a stale pulse
                // (timer re-armed after it was queued) or a pulse forged by
                // another process cannot stop a healthy controller.
                const bool was_stopped = core.stopped();
                core.on_tick(now);
                report_new_stop(was_stopped);
                std::fflush(stdout);
                rearm();
            } else if (message.pulse.code == _PULSE_CODE_DISCONNECT) {
                ConnectDetach(message.pulse.scoid);
            }
            continue;
        }

        // name_open() sends an _IO_CONNECT message first; it must get EOK
        // or the client's name_open() fails.
        if (message.type == _IO_CONNECT) {
            MsgReply(rcvid, EOK, nullptr, 0);
            continue;
        }
        // Gateway messages: force sensor, status, operator reset,
        // operator attention.
        if (message.type == kForceReport || message.type == kStatusQuery ||
            message.type == kResetRequest || message.type == kResetCancel ||
            message.type == kAttentionReport) {
            const auto want = static_cast<decltype(info.srcmsglen)>(
                message.type == kForceReport       ? sizeof(ForceReport)
                : message.type == kAttentionReport ? sizeof(AttentionReport)
                                                   : sizeof(SimpleRequest));
            if (info.srcmsglen != want) {
                MsgError(rcvid, EBADMSG);
                continue;
            }
            const bool was_stopped = core.stopped();
            if (message.type == kForceReport) {
                core.on_force(message.force.arm, message.force.newtons);
                if (!was_stopped && core.stopped()) {
                    std::printf("CONTACT FORCE %.2f N: SAFE_STOP%s\n",
                                message.force.newtons,
                                core.arms() > 1
                                    ? (message.force.arm == 0
                                           ? " (left arm)"
                                           : " (right arm)")
                                    : "");
                }
            } else if (message.type == kResetRequest) {
                // Only the operator may clear a safe stop: a process
                // running as the operator's user that is not the
                // controller. A compromised controller or gateway can
                // stop the arm, but never restart it.
                const Sender from = sender_of(info);
                if (from.euid != operator_uid || from.pid == controller.pid) {
                    // Not trusted to restart the arms, but the request is
                    // passed on: the operator console shows it.
                    if (was_stopped && !reset.requested && !reset.at_ns) {
                        reset.requested = true;
                        std::printf("RESET REQUESTED by pid %d (uid %d): "
                                    "waiting for the operator to confirm on "
                                    "the console\n",
                                    static_cast<int>(from.pid),
                                    static_cast<int>(from.euid));
                    }
                    std::fflush(stdout);
                    MsgError(rcvid, EPERM);
                    continue;
                }
                if (was_stopped && !reset.at_ns) {
                    // Operator reset: after the countdown, fresh cores where
                    // the arms are; the watchdog re-arms with the next
                    // accepted move.
                    const std::uint32_t ms =
                        std::min(message.simple.arg, kMaxResetCountdownMs);
                    reset.requested = false;
                    if (ms == 0) {
                        core.reset();
                        std::puts("OPERATOR RESET: motion re-enabled");
                    } else {
                        reset.at_ns = now + ms * 1000000ULL;
                        std::printf("OPERATOR RESET confirmed: arms restart in "
                                    "%.1f s\n", ms / 1e3);
                    }
                }
            } else if (message.type == kResetCancel) {
                // Cancelling keeps the arms stopped, so anyone may do it.
                if (reset.at_ns || reset.requested) {
                    reset = PendingReset{};
                    std::puts("RESTART CANCELLED: arms stay stopped");
                }
            } else {
                // Status query or attention report: also re-check every
                // deadline, so a missed one is caught here too.
                core.on_tick(now);
                if (message.type == kAttentionReport) {
                    const AttentionReport& a = message.attention;
                    const bool was_attentive = core.operator_attentive();
                    core.on_attention(a.enabled != 0, a.attentive != 0, now);
                    if (core.attention_enabled() && !core.stopped() &&
                        was_attentive != core.operator_attentive()) {
                        std::puts(core.operator_attentive()
                                      ? "OPERATOR ATTENTIVE"
                                      : "OPERATOR LOOKED AWAY: holding");
                    }
                }
                report_new_stop(was_stopped);
            }
            rearm();
            const MonitorStatus st = status_of(core, reset, now);
            MsgReply(rcvid, EOK, &st, sizeof(st));
            std::fflush(stdout);
            continue;
        }
        if (message.type != kMoveRequest) {
            MsgError(rcvid, ENOSYS);
            continue;
        }
        // Reject truncated or oversized requests rather than reading a
        // partially zero-filled struct.
        if (info.srcmsglen != sizeof(MoveRequest)) {
            MsgError(rcvid, EBADMSG);
            continue;
        }

        if (controller.pid != info.pid) {
            controller = sender_of(info);
            std::printf("Controller is pid %d (uid %d)%s\n",
                        static_cast<int>(controller.pid),
                        static_cast<int>(controller.euid),
                        controller.euid == operator_uid
                            ? ": WARNING, it runs as the operator's user, "
                              "so run the gateway as another user"
                            : "");
        }
        const bool was_stopped = core.stopped();
        const MoveRequest& req = message.request;
        const Decision decision =
            core.on_request(req.arm, req.cycle, Point{req.x, req.y}, now);

        // Re-arm before replying, so the controller's next cycle is always
        // covered by the new deadline.
        rearm();
        report_new_stop(was_stopped);

        // If arming failed just now, the move above was already committed
        // to the virtual position but the controller is told to stop.
        const bool permitted = decision.permitted && !core.stopped();
        const MoveReply reply{permitted ? 1 : 0,
                              static_cast<std::int32_t>(core.stop_reason()),
                              decision.actual.x, decision.actual.y};
        if (MsgReply(rcvid, EOK, &reply, sizeof(reply)) == -1) {
            std::perror("MsgReply");
        }
        std::fflush(stdout);
    }

    name_detach(service, 0);
    return 1;
}
