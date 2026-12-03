#include "cpu_stress.hpp"

#include <chrono>
#include <condition_variable>
#include <mutex>
#include <pthread.h>
#include <sched.h>

namespace surgisafe {

namespace {

bool set_own_priority(int priority) {
#ifdef __QNX__
    sched_param sp{};
    sp.sched_priority = priority;
    return pthread_setschedparam(pthread_self(), SCHED_RR, &sp) == 0;
#else
    (void)priority;
    return false;
#endif
}

std::uint64_t mono_ns() {
    return static_cast<std::uint64_t>(
        std::chrono::duration_cast<std::chrono::nanoseconds>(
            std::chrono::steady_clock::now().time_since_epoch())
            .count());
}

void burn(std::shared_ptr<std::atomic<bool>> run,
          std::shared_ptr<std::atomic<std::uint64_t>> work,
          std::uint64_t until_ns) {
    volatile double x = 1.0;
    while (run->load(std::memory_order_relaxed) && mono_ns() < until_ns) {
        for (int i = 0; i < 10000; ++i) x = x * 1.0000001 + 1e-9;
        work->fetch_add(10000, std::memory_order_relaxed);
    }
}

} // namespace

int CpuStress::start(std::uint64_t now_ns, std::uint64_t duration_ns,
                     int priority) {
    if (running()) return threads();
    unsigned n = std::thread::hardware_concurrency();
    if (n == 0) n = 2;
    if (n > 16) n = 16;
    run_ = std::make_shared<std::atomic<bool>>(true);
    work_ = std::make_shared<std::atomic<std::uint64_t>>(0);
    // Each thread first sets its priority, reports whether that worked and
    // waits (blocked, not spinning) for the start signal. Only when every
    // thread is ready does the load start, all at once: a thread above our
    // own priority would otherwise stop us from creating the others.
    struct Gate {
        std::mutex m;
        std::condition_variable cv;
        unsigned ready = 0;
        int ok = 0;
        bool go = false;
    };
    auto gate = std::make_shared<Gate>();
    for (unsigned i = 0; i < n; ++i) {
        threads_.emplace_back([run = run_, work = work_, gate, priority, duration_ns] {
            const bool ok = set_own_priority(priority);
            std::uint64_t until = 0;
            {
                std::unique_lock<std::mutex> lock(gate->m);
                gate->ok += ok ? 1 : 0;
                ++gate->ready;
                gate->cv.notify_all();
                gate->cv.wait(lock, [&] { return gate->go; });
            }
            // Each thread stops by itself at the time limit, measured on
            // the same clock (steady_clock is CLOCK_MONOTONIC on QNX).
            until = mono_ns() + duration_ns;
            burn(run, work, until);
        });
    }
    {
        std::unique_lock<std::mutex> lock(gate->m);
        gate->cv.wait(lock, [&] { return gate->ready == n; });
        priority_applied_ = gate->ok == static_cast<int>(n);
        gate->go = true;
    }
    priority_ = priority;
    gate->cv.notify_all();  // From here on, threads above us may run first.
    until_ns_ = now_ns + duration_ns;
    rate_t_ns_ = now_ns;
    rate_work_ = 0;
    rate_ = 0.0;
    return threads();
}

void CpuStress::stop() {
    if (!running()) return;
    run_->store(false);
    for (auto& t : threads_) t.join();
    threads_.clear();
    rate_ = 0.0;
}

bool CpuStress::expire(std::uint64_t now_ns) {
    if (!running() || now_ns < until_ns_) return false;
    stop();
    return true;
}

double CpuStress::seconds_left(std::uint64_t now_ns) const {
    if (!running() || now_ns >= until_ns_) return 0.0;
    return (until_ns_ - now_ns) / 1e9;
}

double CpuStress::work_rate(std::uint64_t now_ns) {
    if (!running()) return 0.0;
    const std::uint64_t dt = now_ns - rate_t_ns_;
    if (dt >= 500'000'000ULL) {
        const std::uint64_t w = work_->load(std::memory_order_relaxed);
        rate_ = (w - rate_work_) / (dt / 1e9) / 1e6;
        rate_work_ = w;
        rate_t_ns_ = now_ns;
    }
    return rate_;
}

} // namespace surgisafe
