#pragma once

// Which web pages may talk to the dashboard server.
//
// The server only listens on localhost, but any web page open in the same
// browser can still try to reach it: a WebSocket is not covered by the
// browser's same-origin rule ("cross-site WebSocket hijacking"), and a
// hostile site can point its own domain name at 127.0.0.1 ("DNS
// rebinding"). Two checks stop both:
//
//  1. Host: every HTTP request must be addressed to localhost, 127.0.0.1 or
//     [::1] (with an optional port). A rebinding attack arrives with the
//     attacker's domain name here.
//  2. Origin: a browser always sends the page's origin with a WebSocket
//     handshake. It must be exactly this server (http:// + Host). A missing
//     Origin means a non-browser local client (the MuJoCo bridge, test
//     tools), which is allowed.

#include <cctype>
#include <string>

namespace surgisafe::net {

inline std::string ascii_lower(std::string s) {
    for (char& ch : s) {
        ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    }
    return s;
}

// True if `host` (a Host header value) names this machine.
inline bool host_is_local(const std::string& host_header) {
    const std::string host = ascii_lower(host_header);
    std::string name, port;
    if (!host.empty() && host[0] == '[') {
        const auto close = host.find(']');
        if (close == std::string::npos) return false;
        name = host.substr(0, close + 1);
        const std::string rest = host.substr(close + 1);
        if (!rest.empty()) {
            if (rest[0] != ':') return false;
            port = rest.substr(1);
        }
    } else {
        const auto colon = host.find(':');
        name = host.substr(0, colon);
        if (colon != std::string::npos) port = host.substr(colon + 1);
    }
    if (name != "localhost" && name != "127.0.0.1" && name != "[::1]") {
        return false;
    }
    if (host.find(':') != std::string::npos && name != "[::1]" && port.empty()) {
        return false;
    }
    if (port.size() > 5) return false;
    for (char ch : port) {
        if (!std::isdigit(static_cast<unsigned char>(ch))) return false;
    }
    return true;
}

// True if an HTTP request with these headers may be served.
inline bool request_allowed(const std::string& host_header) {
    return host_is_local(host_header);
}

// True if a WebSocket handshake with these headers may be accepted.
inline bool websocket_allowed(const std::string& host_header,
                              const std::string& origin_header) {
    if (!host_is_local(host_header)) return false;
    if (origin_header.empty()) return true;  // Not a browser.
    return ascii_lower(origin_header) == "http://" + ascii_lower(host_header);
}

} // namespace surgisafe::net
