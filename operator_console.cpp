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
// Keys (then Enter): r = reset after a safe stop, q = quit.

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

bool query(int coid, std::uint16_t type, MonitorStatus& st) {
    const SimpleRequest req{type, 0, 0};
    return MsgSend(coid, &req, sizeof req, &st, sizeof st) != -1;
}

std::string describe(const MonitorStatus& st) {
    char buf[200];
    if (st.stopped) {
        std::snprintf(buf, sizeof buf,
                      "SAFE STOP (%s). Check the patient, then type r + Enter "
                      "to reset.",
                      to_string(static_cast<StopReason>(st.reason)));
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
    std::printf("Operator console (uid %d). Keys: r + Enter = reset after a "
                "safe stop, q + Enter = quit.\n",
                static_cast<int>(geteuid()));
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
        if (line[0] != 'r') continue;
        if (!st.stopped) {
            std::puts("[console] Nothing to reset: the arm is not stopped.");
        } else if (!query(coid, kResetRequest, st)) {
            std::printf("[console] Reset refused: %s\n", std::strerror(errno));
        } else {
            std::puts("[console] Reset sent by the operator.");
        }
        std::fflush(stdout);
    }
    name_close(coid);
    return 0;
}
