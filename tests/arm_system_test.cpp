// Tests for two arms working as one safety system (SR-12).

#include "arm_system.hpp"
#include "motion_shaper.hpp"
#include "test_framework.hpp"

#include <cmath>
#include <random>

using namespace surgisafe;
using testing::FakeClock;

namespace {

constexpr Point kStarts[2] = {{1.0, 1.0}, {7.0, 1.0}};

ArmSystem two_arms() { return ArmSystem(default_envelope(), 2, kStarts); }

// A well-behaved arm controller: the real motion shaper plus a cycle count.
struct Mover {
    MotionShaper shaper;
    std::uint32_t cycle = 0;
    explicit Mover(Point start) : shaper(default_envelope(), start) {}
    Point next(Point to) { return shaper.step_toward(to); }
};

TEST(sr12_single_arm_behaves_like_one_core) {
    const Point start{1.0, 1.0};
    ArmSystem sys(default_envelope(), 1, &start);
    FakeClock clock;
    CHECK(sys.arms() == 1);
    CHECK(sys.on_request(0, 0, {1.01, 1.0}, clock.advance_ms(10)).permitted);
    const Decision d = sys.on_request(0, 1, {9.0, 1.0}, clock.advance_ms(10));
    CHECK(!d.permitted);
    CHECK(sys.stop_reason() == StopReason::OutOfWorkspace);
    CHECK(sys.cause_arm() == 0);
}

TEST(sr12_arms_move_independently) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    Mover l(kStarts[0]), r(kStarts[1]);
    for (int i = 0; i < 200; ++i) {
        clock.advance_ms(5);
        CHECK(sys.on_request(0, l.cycle++, l.next({2.5, 3.0}), clock.now).permitted);
        clock.advance_ms(5);
        CHECK(sys.on_request(1, r.cycle++, r.next({6.0, 3.0}), clock.now).permitted);
    }
    CHECK(!sys.stopped());
    CHECK(std::fabs(sys.arm(0).position().x - 2.5) < 1e-6);
    CHECK(std::fabs(sys.arm(1).position().x - 6.0) < 1e-6);
}

TEST(sr12_too_close_is_refused_and_stops_both) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    Mover r(kStarts[1]);
    sys.on_request(0, 0, kStarts[0], clock.advance_ms(5));  // Left holds.
    Decision d{true, StopReason::None, {0, 0}};
    std::uint32_t lc = 1;
    for (int i = 0; i < 400 && d.permitted; ++i) {
        d = sys.on_request(1, r.cycle++, r.next({1.5, 1.0}), clock.advance_ms(5));
        if (d.permitted) sys.on_request(0, lc++, kStarts[0], clock.advance_ms(5));
    }
    CHECK(!d.permitted);
    CHECK(d.reason == StopReason::ArmCollision);
    CHECK(sys.arm(0).stop_reason() == StopReason::ArmCollision);
    CHECK(sys.cause_arm() == 1);
    // The right arm stopped before getting closer than the limit.
    CHECK(distance(sys.arm(0).position(), sys.arm(1).position()) >=
          sys.min_separation() - 1e-9);
}

TEST(sr12_path_that_sweeps_past_the_other_arm_is_refused) {
    // Both endpoints far from the left arm, but the step passes over it.
    const Point starts[2] = {{4.0, 4.0}, {4.0, 2.95}};
    Envelope env = default_envelope();
    env.zone_count = 0;
    env.max_step = 5.0;
    env.max_step_change = 5.0;
    ArmSystem sys(env, 2, starts, 0.5);
    FakeClock clock;
    const Decision d = sys.on_request(1, 0, {4.0, 5.05}, clock.advance_ms(10));
    CHECK(!d.permitted);
    CHECK(d.reason == StopReason::ArmCollision);
}

TEST(sr12_any_stop_stops_both_arms) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    sys.on_request(0, 0, kStarts[0], clock.advance_ms(5));
    sys.on_request(1, 0, kStarts[1], clock.advance_ms(5));
    sys.on_force(1, 6.0);  // Right arm presses too hard.
    CHECK(sys.stopped());
    CHECK(sys.arm(0).stop_reason() == StopReason::ContactForce);
    CHECK(sys.arm(1).stop_reason() == StopReason::ContactForce);
    CHECK(sys.cause_arm() == 1);
    CHECK(!sys.on_request(0, 1, {1.01, 1.0}, clock.advance_ms(5)).permitted);
}

TEST(sr12_each_arm_has_its_own_watchdog) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    sys.on_request(0, 0, kStarts[0], clock.advance_ms(5));
    sys.on_request(1, 0, kStarts[1], clock.advance_ms(5));
    // Only the left arm keeps sending: the right arm's deadline passes.
    for (std::uint32_t c = 1; c < 10; ++c) {
        sys.on_request(0, c, kStarts[0], clock.advance_ms(10));
        sys.on_tick(clock.now);
    }
    CHECK(sys.stop_reason() == StopReason::WatchdogTimeout);
    CHECK(sys.cause_arm() == 1);
}

TEST(sr12_reaction_time_comes_from_the_late_arm) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    sys.on_request(0, 0, kStarts[0], clock.advance_ms(5));
    sys.on_request(1, 0, kStarts[1], clock.advance_ms(5));
    CHECK(sys.reaction_ns() == -1);
    const std::uint64_t left = sys.arm(0).deadline_ns();
    sys.on_tick(left + 400'000);
    CHECK(sys.cause_arm() == 0);
    CHECK(sys.reaction_ns() == 400'000);
}

TEST(sr12_next_deadline_is_earliest_arm) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    sys.on_request(0, 0, kStarts[0], clock.advance_ms(5));
    const std::uint64_t left = sys.arm(0).deadline_ns();
    sys.on_request(1, 0, kStarts[1], clock.advance_ms(5));
    CHECK(sys.timer_should_run());
    CHECK(sys.next_deadline_ns() == left);
}

TEST(sr12_unknown_arm_or_close_start_is_a_fault) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    CHECK(!sys.on_request(2, 0, {1.0, 1.0}, clock.advance_ms(5)).permitted);
    CHECK(sys.stop_reason() == StopReason::MonitorFault);
    sys.on_force(7, 0.0);
    CHECK(sys.stop_reason() == StopReason::MonitorFault);

    const Point close[2] = {{1.0, 1.0}, {1.5, 1.0}};
    ArmSystem bad(default_envelope(), 2, close);
    CHECK(bad.stop_reason() == StopReason::MonitorFault);
    CHECK(bad.cause_arm() == -1);
}

TEST(sr12_attention_and_reset_apply_to_both) {
    ArmSystem sys = two_arms();
    FakeClock clock;
    sys.on_attention(true, false, clock.now);
    for (int i = 0; i < 31 && !sys.stopped(); ++i) {
        sys.on_attention(true, false, clock.advance_ms(100));
    }
    CHECK(sys.arm(1).stop_reason() == StopReason::OperatorInattentive);
    CHECK(sys.cause_arm() == -1);  // Not an arm's fault.
    sys.reset();
    CHECK(!sys.stopped());
    CHECK(sys.cause_arm() == -1);
    CHECK(sys.on_request(1, 0, {7.01, 1.0}, clock.advance_ms(5)).permitted);
}

TEST(sr12_property_hostile_moves_never_break_separation) {
    std::mt19937_64 rng(1234);
    std::uniform_real_distribution<double> unit(0.0, 1.0);
    for (int trial = 0; trial < 300; ++trial) {
        ArmSystem sys = two_arms();
        FakeClock clock;
        std::uint32_t cycle[2] = {0, 0};
        Point aim[2] = {{unit(rng) * 8, unit(rng) * 8}, {unit(rng) * 8, unit(rng) * 8}};
        Mover m[2] = {Mover(kStarts[0]), Mover(kStarts[1])};
        for (int step = 0; step < 600 && !sys.stopped(); ++step) {
            const std::size_t a = step % 2;
            if (unit(rng) < 0.02) aim[a] = {unit(rng) * 8, unit(rng) * 8};
            Point p = m[a].next(aim[a]);
            if (unit(rng) < 0.01) {  // Occasionally hostile.
                p = {unit(rng) * 10 - 1, unit(rng) * 10 - 1};
            }
            const Decision d = sys.on_request(a, cycle[a]++, p, clock.advance_ms(5));
            if (!d.permitted) break;
            const Point l = sys.arm(0).position(), r = sys.arm(1).position();
            CHECK(distance(l, r) >= sys.min_separation() - 1e-9);
            CHECK(inside_bounds(sys.envelope(), l) && inside_bounds(sys.envelope(), r));
        }
        // Once stopped, both arms report the same reason.
        CHECK(sys.arm(0).stop_reason() == sys.arm(1).stop_reason());
    }
}

} // namespace
