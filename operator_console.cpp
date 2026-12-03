// Operator console for the QNX safety monitor: the "reset button".
//
//   ./operator_console          (run as the operator's user, e.g. root)
//
// Shows the monitor's state and is the only way to clear a latched safe
// stop: the monitor accepts a reset only from a process running as the
// operator's user that is not the controller (see safety_monitor.cpp). The
// gateway runs as an unprivileged user, so neither the network, the
// browser nor a compromised gateway can restart the arm after a stop.
//
// Keys (then Enter): r = restart after a safe stop (after a 3 s countdown,
// so people near the robot can stand clear), c = cancel the countdown,
// q = quit. A reset requested from the dashboard shows up here and still
// needs r to confirm.

#include "protocol.hpp"
#include "safety_core.hpp"

#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/select.h>
#include <unistd.h>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <string>

using namespace surgisafe;

namespace {

constexpr std::uint32_t kCountdownMs = 3000;

bool query(int coid, std::uint16_t type, MonitorStatus& st,
           std::uint32_t arg = 0) {
    const SimpleRequest req{type, 0, arg};
    return MsgSend(coid, &req, sizeof req, &st, sizeof st) != -1;
}

std::string describe(const MonitorStatus& st) {
    char buf[200];
    const char* which = st.arms > 1 && st.cause_arm == 0   ? ", left arm"
                        : st.arms > 1 && st.cause_arm == 1 ? ", right arm"
                                                           : "";
    if (st.stopped && st.reset_in_ms > 0) {
        std::snprintf(buf, sizeof buf,
                      ">>> RESTARTING IN %u s: stand clear of the arms "
                      "(c + Enter to cancel)",
                      (st.reset_in_ms + 999) / 1000);
    } else if (st.stopped && (st.flags & kFlagResetRequested)) {
        std::snprintf(buf, sizeof buf,
                      "SAFE STOP (%s%s). The dashboard asks for a restart: "
                      "check the patient, then type r + Enter to confirm.",
                      to_string(static_cast<StopReason>(st.reason)), which);
    } else if (st.stopped) {
        std::snprintf(buf, sizeof buf,
                      "SAFE STOP (%s%s). Check the patient, then type r + "
                      "Enter to restart.",
                      to_string(static_cast<StopReason>(st.reason)), which);
    } else {
        const bool att = st.attention & kAttentionEnabled;
        const bool ok = st.attention & kAttentionAttentive;
        std::snprintf(buf, sizeof buf, "Running%s",
                      !att  ? ""
                      : ok ? ", operator watching"
                           : ", operator looking away: arm holding");
    }
    return buf;
}

} // namespace

int main() {
    int coid = -1;
    for (int tries = 0; tries < 50 && coid == -1; ++tries) {
        coid = name_open(kServiceName, 0);
        if (coid == -1) usleep(100 * 1000);
    }
    if (coid == -1) {
        std::perror("name_open (start safety_monitor first)");
        return 1;
    }
    std::printf("Operator console (uid %d). Keys: r + Enter = restart after "
                "a safe stop (%u s countdown), c + Enter = cancel, q + Enter "
                "= quit.\n",
                static_cast<int>(geteuid()), kCountdownMs / 1000);
    std::fflush(stdout);

    std::string last;
    while (true) {
        MonitorStatus st{};
        if (!query(coid, kStatusQuery, st)) {
            std::perror("MsgSend(status): monitor gone");
            return 1;
        }
        const std::string now = describe(st);
        if (now != last) {
            std::printf("[console] %s\n", now.c_str());
            std::fflush(stdout);
            last = now;
        }

        fd_set fds;
        FD_ZERO(&fds);
        FD_SET(STDIN_FILENO, &fds);
        timeval tv{0, 250 * 1000};
        if (select(STDIN_FILENO + 1, &fds, nullptr, nullptr, &tv) <= 0) {
            continue;
        }
        char line[64];
        if (!std::fgets(line, sizeof line, stdin)) break;  // stdin closed.
        if (line[0] == 'q') break;
        if (line[0] == 'c') {
            query(coid, kResetCancel, st);
            std::puts("[console] Restart cancelled: the arms stay stopped.");
        } else if (line[0] != 'r') {
            continue;
        } else if (!st.stopped) {
            std::puts("[console] Nothing to restart: the arms are not stopped.");
        } else if (st.reset_in_ms > 0) {
            std::puts("[console] A restart countdown is already running.");
        } else if (!query(coid, kResetRequest, st, kCountdownMs)) {
            std::printf("[console] Reset refused: %s\n", std::strerror(errno));
        } else {
            std::puts("[console] Restart confirmed by the operator.");
        }
        std::fflush(stdout);
    }
    name_close(coid);
    return 0;
}
