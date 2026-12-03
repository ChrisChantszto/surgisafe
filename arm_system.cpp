#include "arm_system.hpp"

#include <algorithm>

namespace surgisafe {

const char* arm_name(std::size_t arm) {
    return arm == 0 ? "left" : arm == 1 ? "right" : "unknown";
}

ArmSystem::ArmSystem(const Envelope& envelope, std::size_t arms,
                     const Point* starts, double min_separation)
    : count_(std::clamp<std::size_t>(arms, 1, kMaxArms)),
      min_separation_(min_separation) {
    for (std::size_t i = 0; i < count_; ++i) {
        cores_[i] = SafetyCore(envelope, starts[i]);
    }
    // Arms that start too close together (or a bad count) can never be
    // made safe: refuse to move at all.
    bool bad = arms < 1 || arms > kMaxArms || !(min_separation_ >= 0.0);
    for (std::size_t i = 0; i < count_ && !bad; ++i) {
        for (std::size_t j = i + 1; j < count_; ++j) {
            if (distance(starts[i], starts[j]) < min_separation_ - kTolerance) {
                bad = true;
            }
        }
    }
    if (bad) on_fault();
    propagate(-1);
}

void ArmSystem::propagate(int cause) {
    for (std::size_t i = 0; i < count_; ++i) {
        if (!cores_[i].stopped()) continue;
        const StopReason reason = cores_[i].stop_reason();
        // Attention and monitor faults concern the whole system, not an arm.
        const bool system_wide = reason == StopReason::OperatorInattentive ||
                                 reason == StopReason::AttentionSensorSilent ||
                                 reason == StopReason::MonitorFault;
        if (cause_arm_ < 0 && !system_wide) {
            cause_arm_ = cause >= 0 ? cause : static_cast<int>(i);
        }
        for (std::size_t j = 0; j < count_; ++j) cores_[j].stop_by(reason);
        return;
    }
}

Decision ArmSystem::on_request(std::size_t arm, std::uint32_t cycle,
                               Point proposed, std::uint64_t now_ns) {
    if (arm >= count_) {
        on_fault();
        return Decision{false, stop_reason(), cores_[0].position()};
    }
    SafetyCore& core = cores_[arm];
    if (!stopped()) {
        // Deadlines first (a late request is refused for being late), then
        // the distance to every other arm, then this arm's own envelope.
        core.on_tick(now_ns);
        if (!core.stopped()) {
            for (std::size_t j = 0; j < count_; ++j) {
                if (j == arm) continue;
                const double d = distance_to_segment(cores_[j].position(),
                                                     core.position(), proposed);
                if (d < min_separation_ - kTolerance) {
                    core.stop_by(StopReason::ArmCollision);
                    break;
                }
            }
        }
        if (core.stopped()) propagate(static_cast<int>(arm));
    }
    const Decision d = core.on_request(cycle, proposed, now_ns);
    if (!d.permitted) propagate(static_cast<int>(arm));
    return d;
}

void ArmSystem::on_tick(std::uint64_t now_ns) {
    for (std::size_t i = 0; i < count_; ++i) {
        cores_[i].on_tick(now_ns);
        if (cores_[i].stopped()) {
            propagate(static_cast<int>(i));
            return;
        }
    }
}

void ArmSystem::on_fault() {
    for (std::size_t i = 0; i < count_; ++i) cores_[i].on_fault();
}

void ArmSystem::on_force(std::size_t arm, double newtons) {
    if (arm >= count_) {
        on_fault();
        return;
    }
    cores_[arm].on_force(newtons);
    propagate(static_cast<int>(arm));
}

void ArmSystem::on_attention(bool enabled, bool attentive,
                             std::uint64_t now_ns) {
    for (std::size_t i = 0; i < count_; ++i) {
        cores_[i].on_attention(enabled, attentive, now_ns);
    }
    propagate(-1);
}

void ArmSystem::reset() {
    for (std::size_t i = 0; i < count_; ++i) {
        cores_[i] = SafetyCore(cores_[i].envelope(), cores_[i].position());
    }
    cause_arm_ = -1;
    // Committed positions always keep their distance; if they somehow do
    // not, the system must not move.
    for (std::size_t i = 0; i < count_; ++i) {
        for (std::size_t j = i + 1; j < count_; ++j) {
            if (distance(cores_[i].position(), cores_[j].position()) <
                min_separation_ - kTolerance) {
                on_fault();
            }
        }
    }
    propagate(-1);
}

std::int64_t ArmSystem::reaction_ns() const {
    if (cause_arm_ >= 0) return cores_[static_cast<std::size_t>(cause_arm_)].reaction_ns();
    for (std::size_t i = 0; i < count_; ++i) {
        if (cores_[i].reaction_ns() >= 0) return cores_[i].reaction_ns();
    }
    return -1;
}

bool ArmSystem::timer_should_run() const {
    for (std::size_t i = 0; i < count_; ++i) {
        if (cores_[i].timer_should_run()) return true;
    }
    return false;
}

std::uint64_t ArmSystem::next_deadline_ns() const {
    std::uint64_t next = UINT64_MAX;
    for (std::size_t i = 0; i < count_; ++i) {
        if (cores_[i].timer_should_run()) {
            next = std::min(next, cores_[i].next_deadline_ns());
        }
    }
    return next;
}

} // namespace surgisafe
