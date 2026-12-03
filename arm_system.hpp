#pragma once

// One or two instrument arms working in the same patient area, as one
// safety system (rule SR-12).
//
// Each arm has its own SafetyCore: its own position, envelope checks,
// sequence numbers and heartbeat deadline. On top of that:
//
//  - Separation: a step of one arm is refused if its path would come closer
//    than `min_separation` to where any other arm is. Arms move one checked
//    step at a time, so committed positions always keep that distance.
//  - One stop for all: when any arm stops, for any reason, every arm stops
//    with the same reason, and `cause_arm()` says which arm caused it. Two
//    arms on one patient are never left half-running.
//  - Operator attention (SR-11) and reset apply to the whole system.
//
// Portable (no QNX), no heap after construction. With one arm it behaves
// exactly like a single SafetyCore.

#include "safety_core.hpp"

#include <array>
#include <cstddef>
#include <cstdint>

namespace surgisafe {

constexpr std::size_t kMaxArms = 2;

// Default spacing between two arms' tips: 1 unit (5 cm in the MuJoCo arm).
constexpr double kDefaultArmSeparation = 1.0;

const char* arm_name(std::size_t arm);  // "left", "right"

class ArmSystem {
public:
    // `starts` holds `arms` start positions. Starting closer than
    // `min_separation` is a configuration error (MonitorFault).
    ArmSystem(const Envelope& envelope, std::size_t arms, const Point* starts,
              double min_separation = kDefaultArmSeparation);

    std::size_t arms() const { return count_; }
    double min_separation() const { return min_separation_; }
    const SafetyCore& arm(std::size_t i) const { return cores_[i]; }
    const Envelope& envelope() const { return cores_[0].envelope(); }

    // A proposed step for one arm. An unknown arm index is refused and
    // latches MonitorFault (a broken or hostile controller).
    Decision on_request(std::size_t arm, std::uint32_t cycle, Point proposed,
                        std::uint64_t now_ns);
    void on_tick(std::uint64_t now_ns);
    void on_fault();
    void on_force(std::size_t arm, double newtons);
    void on_attention(bool enabled, bool attentive, std::uint64_t now_ns);

    // Operator reset: fresh cores where the arms are now.
    void reset();

    bool stopped() const { return cores_[0].stopped(); }
    StopReason stop_reason() const { return cores_[0].stop_reason(); }
    // Which arm caused the stop (-1 if not stopped or not arm-specific).
    int cause_arm() const { return cause_arm_; }
    // How long after a missed deadline the stop was latched (ns), or -1 if
    // the stop was not a deadline miss. See SafetyCore::reaction_ns().
    std::int64_t reaction_ns() const;

    bool timer_should_run() const;
    std::uint64_t next_deadline_ns() const;

    bool attention_enabled() const { return cores_[0].attention_enabled(); }
    bool operator_attentive() const { return cores_[0].operator_attentive(); }
    std::uint64_t inattentive_ns(std::uint64_t now_ns) const {
        return cores_[0].inattentive_ns(now_ns);
    }

private:
    // If any arm has stopped, stops the others with the same reason.
    void propagate(int cause);

    std::array<SafetyCore, kMaxArms> cores_;
    std::size_t count_;
    double min_separation_;
    int cause_arm_ = -1;
};

} // namespace surgisafe
