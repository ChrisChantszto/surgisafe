#include "safety_core.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace surgisafe {

namespace {

constexpr std::uint64_t kMs = 1000ULL * 1000;

const TimingProfile kProfiles[] = {
    {"hardware",
     "Design target: real hardware or the host simulator",
     10 * kMs, 15 * kMs, 3 * kMs, 2 * kMs},
    // QNX under QEMU software emulation (TCG) on a desktop host: wake-ups
    // measured 1.5-2.5 ms late on average with spikes of 7-15 ms, so the
    // deadline and test margins are widened. Not a real-time platform.
    {"qemu",
     "QNX under QEMU software emulation (not real-time)",
     10 * kMs, 50 * kMs, 20 * kMs, 15 * kMs},
    {nullptr, nullptr, 0, 0, 0, 0},
};

} // namespace

const TimingProfile& hardware_profile() { return kProfiles[0]; }

const TimingProfile* timing_profiles() { return kProfiles; }

const TimingProfile* find_timing_profile(const char* name) {
    for (const TimingProfile* p = kProfiles; p->name; ++p) {
        if (std::strcmp(p->name, name) == 0) return p;
    }
    return nullptr;
}

Envelope default_envelope(const TimingProfile& profile) {
    Envelope env;
    env.watchdog_timeout_ns = profile.deadline_ns;
    env.zones[0] = NoGoZone{{5.0, 5.0}, 1.0};
    env.zone_count = 1;
    return env;
}

const char* to_string(StopReason reason) {
    switch (reason) {
    case StopReason::None: return "accepted";
    case StopReason::WatchdogTimeout: return "watchdog timeout";
    case StopReason::OutOfWorkspace: return "out of workspace";
    case StopReason::InvalidSequence: return "invalid sequence";
    case StopReason::MonitorFault: return "monitor fault";
    case StopReason::SpeedLimit: return "speed limit";
    case StopReason::AccelLimit: return "acceleration limit";
    case StopReason::NoGoZone: return "no-go zone";
    case StopReason::ContactForce: return "contact force";
    case StopReason::OperatorInattentive: return "operator inattentive";
    case StopReason::AttentionSensorSilent: return "attention sensor silent";
    case StopReason::ArmCollision: return "arm collision";
    }
    return "unknown";
}

double distance(Point a, Point b) {
    return std::hypot(b.x - a.x, b.y - a.y);
}

double distance_to_segment(Point c, Point a, Point b) {
    const double dx = b.x - a.x;
    const double dy = b.y - a.y;
    const double len2 = dx * dx + dy * dy;
    if (len2 == 0.0) return distance(c, a);
    const double t = std::clamp(((c.x - a.x) * dx + (c.y - a.y) * dy) / len2,
                                0.0, 1.0);
    return distance(c, Point{a.x + t * dx, a.y + t * dy});
}

bool inside_bounds(const Envelope& env, Point p) {
    return std::isfinite(p.x) && std::isfinite(p.y) &&
           p.x >= env.min_x && p.x <= env.max_x &&
           p.y >= env.min_y && p.y <= env.max_y;
}

bool segment_hits_zone(const Envelope& env, Point a, Point b) {
    for (std::size_t i = 0; i < env.zone_count; ++i) {
        const NoGoZone& z = env.zones[i];
        // Touching the boundary is allowed; entering is not.
        if (distance_to_segment(z.center, a, b) < z.radius - kTolerance) {
            return true;
        }
    }
    return false;
}

SafetyCore::SafetyCore(const Envelope& envelope, Point start)
    : env_(envelope), position_(start) {
    // A start position outside the envelope is a configuration error:
    // refuse to ever move.
    if (!inside_bounds(env_, start) || segment_hits_zone(env_, start, start)) {
        reason_ = StopReason::MonitorFault;
    }
}

void SafetyCore::latch(StopReason reason) {
    if (!stopped()) {
        reason_ = reason;
    }
}

bool SafetyCore::deadline_missed(std::uint64_t now_ns) const {
    return armed_ && now_ns > deadline_ns_;
}

StopReason SafetyCore::check(std::uint32_t cycle, Point p,
                             std::uint64_t now_ns) const {
    if (deadline_missed(now_ns)) {
        // Arrived late: the timer may not have been serviced yet, but the
        // heartbeat was still missed.
        return StopReason::WatchdogTimeout;
    }
    const StopReason attention = attention_check(now_ns);
    if (attention != StopReason::None) return attention;
    if (env_.attention_required && !attention_enabled_ &&
        distance(position_, p) > kTolerance) {
        // Attention is mandatory but the sensor has never reported.
        return StopReason::AttentionSensorSilent;
    }
    if (!inside_bounds(env_, p)) return StopReason::OutOfWorkspace;
    if (segment_hits_zone(env_, position_, p)) return StopReason::NoGoZone;

    const Point step{p.x - position_.x, p.y - position_.y};
    if (std::hypot(step.x, step.y) > env_.max_step + kTolerance) {
        return StopReason::SpeedLimit;
    }
    if (std::hypot(step.x - velocity_.x, step.y - velocity_.y) >
        env_.max_step_change + kTolerance) {
        return StopReason::AccelLimit;
    }
    if (cycle != expected_cycle_) return StopReason::InvalidSequence;
    return StopReason::None;
}

void SafetyCore::latch_late(StopReason reason, std::uint64_t now_ns) {
    if (stopped()) return;
    std::uint64_t deadline = 0;
    switch (reason) {
    case StopReason::WatchdogTimeout: deadline = deadline_ns_; break;
    case StopReason::AttentionSensorSilent:
        deadline = attention_report_ns_ + env_.attention_report_timeout_ns;
        break;
    case StopReason::OperatorInattentive:
        deadline = attentive_since_ns_ + env_.attention_limit_ns;
        break;
    default: latch(reason); return;
    }
    latch(reason);
    reaction_ns_ = now_ns >= deadline
                       ? static_cast<std::int64_t>(now_ns - deadline)
                       : 0;
}

Decision SafetyCore::on_request(std::uint32_t cycle, Point proposed,
                                std::uint64_t now_ns) {
    if (!stopped()) {
        latch_late(check(cycle, proposed, now_ns), now_ns);
    }
    armed_ = true;

    if (stopped()) {
        return Decision{false, reason_, position_};
    }

    // Only the monitor commits the virtual movement.
    velocity_ = Point{proposed.x - position_.x, proposed.y - position_.y};
    position_ = proposed;
    ++expected_cycle_;
    deadline_ns_ = now_ns + env_.watchdog_timeout_ns;
    return Decision{true, StopReason::None, position_};
}

void SafetyCore::on_tick(std::uint64_t now_ns) {
    if (deadline_missed(now_ns)) {
        latch_late(StopReason::WatchdogTimeout, now_ns);
    }
    const StopReason attention = attention_check(now_ns);
    if (attention != StopReason::None) latch_late(attention, now_ns);
}

StopReason SafetyCore::attention_check(std::uint64_t now_ns) const {
    if (!attention_enabled_) return StopReason::None;
    if (now_ns > attention_report_ns_ + env_.attention_report_timeout_ns) {
        return StopReason::AttentionSensorSilent;
    }
    if (now_ns > attentive_since_ns_ + env_.attention_limit_ns) {
        return StopReason::OperatorInattentive;
    }
    return StopReason::None;
}

void SafetyCore::on_attention(bool enabled, bool attentive,
                              std::uint64_t now_ns) {
    if (stopped()) return;
    if (!enabled) {
        if (env_.attention_required) return;  // Not the planner's choice.
        attention_enabled_ = false;
        attentive_ = false;
        return;
    }
    if (!attention_enabled_) {
        // Monitoring starts now; the operator gets a full window.
        attention_enabled_ = true;
        attention_report_ns_ = now_ns;
        attentive_since_ns_ = now_ns;
    } else {
        // A late report does not excuse the silence before it.
        const StopReason before = attention_check(now_ns);
        if (before != StopReason::None) {
            latch_late(before, now_ns);
            return;
        }
    }
    attention_report_ns_ = now_ns;
    attentive_ = attentive;
    if (attentive) attentive_since_ns_ = now_ns;
}

std::uint64_t SafetyCore::inattentive_ns(std::uint64_t now_ns) const {
    if (!attention_enabled_ || attentive_ || now_ns < attentive_since_ns_) {
        return 0;
    }
    return now_ns - attentive_since_ns_;
}

std::uint64_t SafetyCore::next_deadline_ns() const {
    std::uint64_t next = UINT64_MAX;
    if (armed_) next = deadline_ns_;
    if (attention_enabled_) {
        next = std::min(next, attention_report_ns_ +
                                  env_.attention_report_timeout_ns);
        next = std::min(next, attentive_since_ns_ + env_.attention_limit_ns);
    }
    return next;
}

void SafetyCore::on_fault() {
    latch(StopReason::MonitorFault);
}

void SafetyCore::on_force(double newtons) {
    last_force_ = newtons;
    if (!std::isfinite(newtons) || newtons < 0.0 ||
        newtons > env_.max_contact_force_n) {
        latch(StopReason::ContactForce);
    }
}

} // namespace surgisafe
