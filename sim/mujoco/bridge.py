#!/usr/bin/env python3
"""MuJoCo bridge: a physical robot arm driven by SurgiSafe-RT's safety monitor.

    make demo          # terminal 1: simulator + dashboard (http://localhost:8080)
    make mujoco        # terminal 2: this bridge, with the 3D viewer

Data flow:
    dashboard (mouse / camera hand tracking / autopilot) -> targets
      -> controller -> safety monitor (approves or stops every 10 ms)
      -> approved tip position --(WebSocket telemetry)--> this bridge
      -> SCARA inverse kinematics -> MuJoCo position actuators -> physics
      <- contact force on the instrument tip --(WebSocket)-- back to the monitor

The bridge only ever moves the arm to positions the monitor approved. On a
safe stop (or if telemetry goes quiet) it retracts the instrument and holds,
which is the physical "safe state". It also measures the contact force
between the instrument tip and the tissue and reports it ~50 times a second,
so the monitor can enforce the contact-force limit (SR-10).

Run with `mjpython` on macOS (required by MuJoCo's viewer); `--headless`
runs without a window and can save a PNG snapshot.
"""

import argparse
import json
import math
import os
import signal
import struct
import sys
import threading
import time
import zlib

import mujoco
import numpy as np
from websockets.sync.client import connect

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene as S  # noqa: E402

STALE_S = 0.5  # telemetry older than this -> retract and hold


class Link:
    """WebSocket link to the simulator (or, later, the QNX gateway)."""

    def __init__(self, url):
        self.url = url
        self.lock = threading.Lock()
        self.ws = None
        self.state = None
        self.state_time = 0.0
        self.envelope = None
        self.events = []
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while True:
            try:
                with connect(self.url, open_timeout=3, max_size=2**20) as ws:
                    with self.lock:
                        self.ws = ws
                    print(f"[bridge] connected to {self.url}", flush=True)
                    for raw in ws:
                        try:
                            msg = json.loads(raw)
                        except ValueError:
                            continue
                        with self.lock:
                            if msg.get("type") == "state":
                                self.state = msg
                                self.state_time = time.monotonic()
                            elif msg.get("type") == "envelope":
                                self.envelope = msg
                            elif msg.get("type") == "event":
                                self.events.append(msg.get("text", ""))
            except Exception as exc:  # connection refused, closed, ...
                with self.lock:
                    self.ws = None
                print(f"[bridge] waiting for simulator at {self.url} ({exc.__class__.__name__})",
                      flush=True)
                time.sleep(1.0)

    def snapshot(self):
        with self.lock:
            fresh = self.state is not None and time.monotonic() - self.state_time < STALE_S
            return (dict(self.state) if self.state else None), fresh, self.events[:]

    def drain_events(self):
        with self.lock:
            ev, self.events = self.events, []
        return ev

    def send_force(self, arm, newtons):
        with self.lock:
            ws = self.ws
        if ws is None:
            return
        try:
            ws.send(json.dumps({"cmd": "force", "arm": arm, "n": round(newtons, 3)}))
        except Exception:
            pass


def write_png(path, rgb):
    """Minimal PNG writer (no Pillow needed)."""
    h, w, _ = rgb.shape
    raw = b"".join(b"\x00" + rgb[y].tobytes() for y in range(h))

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)))
        f.write(chunk(b"IDAT", zlib.compress(raw, 6)))
        f.write(chunk(b"IEND", b""))


class Arm:
    """One SCARA arm of the scene (see scene.ARMS)."""

    def __init__(self, m, d, spec, start):
        self.m, self.d, self.spec = m, d, spec
        p = spec["prefix"]
        gid = lambda n: mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_GEOM, n)
        aid = lambda n: mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_ACTUATOR, n)
        jid = lambda n: mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_JOINT, n)
        self.tip = gid(p + "tip")
        self.tissue = gid("tissue")
        self.lamp = gid(p + "lamp")
        self.act = [aid(p + "a1"), aid(p + "a2"), aid(p + "az")]
        self.qadr = [m.jnt_qposadr[jid(p + n)] for n in ("j1", "j2", "slide")]
        self.target_mocap = m.body_mocapid[
            mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_BODY, p + "target")]
        self.retracted = False
        self.hold_at = None  # Physical tip position frozen at a safe stop.
        self._f6 = np.zeros(6)
        # Start over the arm's start position, settled.
        self.command(*start, retract=False)
        for a, q in zip(self.act, self.qadr):
            d.qpos[q] = d.ctrl[a]

    def command(self, ux, uy, retract):
        x, y = S.unit_to_world(ux, uy)
        q1, q2 = S.scara_ik(x, y, self.spec["base"], self.spec["elbow"])
        z = S.TOOL_RETRACT_Z if retract else S.TOOL_WORK_Z
        for a, v in zip(self.act, (q1, q2, S.slide_for_tip_height(z))):
            self.d.ctrl[a] = v

    def over_tissue(self, ux, uy):
        margin = S.TOOL_RADIUS / S.UNIT + 0.15
        return math.hypot(ux - S.TISSUE["x"], uy - S.TISSUE["y"]) < S.TISSUE["r"] + margin

    def contact_force(self):
        total = 0.0
        for i in range(self.d.ncon):
            c = self.d.contact[i]
            if {c.geom1, c.geom2} == {self.tip, self.tissue}:
                mujoco.mj_contactForce(self.m, self.d, i, self._f6)
                total += abs(self._f6[0])  # normal component
        return total

    def tip_units(self):
        p = self.d.geom_xpos[self.tip]
        return ((p[0] - S.WS_ORIGIN[0]) / S.UNIT, (p[1] - S.WS_ORIGIN[1]) / S.UNIT, p[2])

    def set_lamp(self, rgba):
        self.m.geom_rgba[self.lamp] = rgba

    def set_target(self, ux, uy):
        x, y = S.unit_to_world(ux, uy)
        self.d.mocap_pos[self.target_mocap] = [x, y, 0.002]


class Robot:
    """The scene: every arm in scene.ARMS, in one MuJoCo model."""

    def __init__(self):
        self.m = mujoco.MjModel.from_xml_string(S.build_xml())
        self.d = mujoco.MjData(self.m)
        self.arms = [Arm(self.m, self.d, spec, start)
                     for spec, start in zip(S.ARMS, S.ARM_STARTS)]
        mujoco.mj_forward(self.m, self.d)


GREEN = (0.1, 0.75, 0.3, 1)
AMBER = (0.95, 0.65, 0.1, 1)
RED = (0.9, 0.15, 0.15, 1)
GRAY = (0.5, 0.5, 0.5, 1)


def arm_states(st):
    """Per-arm telemetry; older single-arm servers send only top-level fields."""
    if st.get("arms"):
        return st["arms"]
    return [{k: st.get(k) for k in ("x", "y", "tx", "ty", "has_target", "holding", "force")}]


def control_step(robot, link):
    """Apply the latest approved positions; return a one-line status."""
    st, fresh, _ = link.snapshot()
    if st is None:
        for arm in robot.arms:
            arm.set_lamp(GRAY)
            arm.command(*arm.tip_units()[:2], retract=True)
        return "no telemetry"
    stopped = bool(st.get("stopped"))
    states = arm_states(st)
    for i, arm in enumerate(robot.arms):
        if i >= len(states):
            # The server runs fewer arms: park this one, retracted.
            arm.set_lamp(GRAY)
            arm.command(*S.ARM_STARTS[i], retract=True)
            continue
        a = states[i]
        ux, uy = a["x"], a["y"]
        if a.get("has_target"):
            arm.set_target(a["tx"], a["ty"])
        # On a stop, freeze where the tip physically is (it may lag the last
        # approved position, e.g. when blocked by tissue), not where it was
        # heading. Released on reset.
        if stopped or not fresh:
            if arm.hold_at is None:
                arm.hold_at = arm.tip_units()[:2]
            ux, uy = arm.hold_at
        else:
            arm.hold_at = None
        # Safe state: retract on a stop or when telemetry goes stale. After a
        # reset, stay retracted until the tip is clear of the tissue.
        retract = stopped or not fresh or (arm.retracted and arm.over_tissue(ux, uy))
        arm.retracted = retract
        arm.command(ux, uy, retract)
        if stopped and st.get("reset_in_ms", 0) > 0:
            # Restart countdown: flash amber so people near the robot
            # know it is about to move again.
            arm.set_lamp(AMBER if int(time.monotonic() * 4) % 2 else RED)
        elif stopped or not fresh:
            arm.set_lamp(RED)
        elif a.get("holding"):
            arm.set_lamp(AMBER)
        else:
            arm.set_lamp(GREEN)
    if stopped and st.get("reset_in_ms", 0) > 0:
        return f"RESTARTING IN {(st['reset_in_ms'] + 999) // 1000} s"
    if stopped:
        who = st.get("cause_arm", -1)
        tag = f" ({'left' if who == 0 else 'right'} arm)" if len(states) > 1 and who in (0, 1) else ""
        return "STOPPED: " + st.get("reason", "?") + tag
    return "stale" if not fresh else "running"


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--url", default="ws://127.0.0.1:8080/ws")
    ap.add_argument("--headless", action="store_true", help="no viewer window")
    ap.add_argument("--seconds", type=float, default=0, help="stop after N seconds (0 = run forever)")
    ap.add_argument("--snapshot", help="save a PNG of the final frame (headless)")
    ap.add_argument("--force-hz", type=float, default=100.0)
    args = ap.parse_args()

    robot = Robot()
    link = Link(args.url)
    renderer = None
    viewer = None
    if args.headless:
        if args.snapshot:
            renderer = mujoco.Renderer(robot.m, 480, 640)
    else:
        from mujoco import viewer as mj_viewer
        viewer = mj_viewer.launch_passive(robot.m, robot.d, show_left_ui=False,
                                              show_right_ui=False)
        cx, cy = S.unit_to_world(4, 4)
        viewer.cam.lookat[:] = [cx, cy, 0.05]
        viewer.cam.distance = 1.55
        viewer.cam.azimuth = 62
        viewer.cam.elevation = -32

    # Ctrl-C or kill: leave the loop cleanly so the snapshot/viewer close run.
    def _stop(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, _stop)

    start = time.monotonic()
    next_force = start
    next_print = start
    # Peak per arm since the last report, so no spike is missed.
    peak_force = [0.0] * len(robot.arms)
    last_state = ""
    try:
        while True:
            now = time.monotonic()
            if args.seconds and now - start > args.seconds:
                break
            if viewer is not None and not viewer.is_running():
                break
            state = control_step(robot, link)
            # Keep simulated time in step with wall-clock time.
            target_t = now - start
            while robot.d.time < target_t:
                mujoco.mj_step(robot.m, robot.d)
                for i, arm in enumerate(robot.arms):
                    peak_force[i] = max(peak_force[i], arm.contact_force())
            st, _, _ = link.snapshot()
            n_arms = len(arm_states(st)) if st else 1
            if now >= next_force:
                for i in range(min(n_arms, len(robot.arms))):
                    link.send_force(i, peak_force[i])
                peak_force = [0.0] * len(robot.arms)
                next_force = now + 1.0 / args.force_hz
            for ev in link.drain_events():
                print(f"[monitor] {ev}", flush=True)
            if state != last_state or now >= next_print:
                tips = "  ".join(
                    f"{'LR'[i]}=({a.tip_units()[0]:5.2f},{a.tip_units()[1]:5.2f}) "
                    f"z={a.tip_units()[2] * 100:4.1f}cm F={a.contact_force():4.1f}N"
                    for i, a in enumerate(robot.arms[:n_arms]))
                print(f"[bridge] t={target_t:6.1f}s  {state:<38} {tips}", flush=True)
                last_state = state
                next_print = now + 2.0
            if viewer is not None:
                viewer.sync()
            time.sleep(0.004)
    except KeyboardInterrupt:
        print("[bridge] stopping", flush=True)
    finally:
        if renderer is not None:
            cam = mujoco.MjvCamera()
            cx, cy = S.unit_to_world(4, 4)
            cam.lookat[:] = [cx, cy, 0.05]
            cam.distance, cam.azimuth, cam.elevation = 1.55, 62, -30
            renderer.update_scene(robot.d, camera=cam)
            write_png(args.snapshot, renderer.render())
            print(f"[bridge] snapshot saved to {args.snapshot}", flush=True)
        if viewer is not None:
            viewer.close()


if __name__ == "__main__":
    main()
