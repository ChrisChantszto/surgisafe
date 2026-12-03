"""MuJoCo scene for SurgiSafe-RT: two ultrasound robot arms over a patient.

The safety core works in a 2D workspace of 8 x 8 "units". Here one unit is
5 cm, so the workspace is a 40 x 40 cm square on the table. The arm moves the
instrument tip in that plane; a vertical slide raises and lowers the
instrument. A soft tissue mound gives the instrument something to press
against, which is what the contact-force rule (SR-10) is about.

Demo scenario (remote ultrasound): the instrument is the ultrasound probe,
the tissue mound is the scan site on the patient's skin, and the red no-go
zone is a fresh surgical wound.

Everything is defined here, in one place, so the bridge and the scene agree.
"""

import math

UNIT = 0.05                      # metres per workspace unit
WS_ORIGIN = (0.15, -0.20)        # world (x, y) of workspace unit (0, 0)
WS_SIZE = 8.0                    # workspace is 8 x 8 units

L1, L2 = 0.32, 0.30              # arm link lengths (m)
SHOULDER_Z = 0.30                # height of the arm links above the table
TOOL_WORK_Z = 0.018              # tip height while working (m above table)
TOOL_RETRACT_Z = 0.09            # tip height when retracted (safe state)
TOOL_RADIUS = 0.006

# Two arms (SR-12): the left arm's base is at the world origin, the right
# arm's base mirrors it on the other side of the workspace. The right arm's
# links run a little higher so the two arms can pass over each other.
ARMS = [
    {"prefix": "l_", "base": (0.0, 0.0), "shoulder_z": 0.30, "elbow": 1.0},
    {"prefix": "r_", "base": (0.70, 0.0), "shoulder_z": 0.36, "elbow": -1.0},
]
ARM_STARTS = [(1.0, 1.0), (7.0, 1.0)]  # units, mirrors the simulator/monitor

NOGO = {"x": 5.0, "y": 5.0, "r": 1.0}          # units, mirrors default_envelope()
TISSUE = {"x": 2.5, "y": 5.5, "r": 0.9, "h": 0.045}  # units (r), metres (h)


def unit_to_world(ux, uy):
    return WS_ORIGIN[0] + ux * UNIT, WS_ORIGIN[1] + uy * UNIT


def scara_ik(x, y, base=(0.0, 0.0), elbow=1.0):
    """Joint angles (q1, q2) that put the tool axis over world (x, y), for an
    arm whose base is at `base`. `elbow` (+1 or -1) picks the elbow side, so
    the two arms bend away from each other."""
    x, y = x - base[0], y - base[1]
    r2 = x * x + y * y
    c2 = (r2 - L1 * L1 - L2 * L2) / (2 * L1 * L2)
    c2 = max(-1.0, min(1.0, c2))
    q2 = elbow * math.acos(c2)
    q1 = math.atan2(y, x) - math.atan2(L2 * math.sin(q2), L1 + L2 * math.cos(q2))
    return q1, q2


# Decorative geoms: no collisions and almost no mass, so the arms' dynamics
# (and the tuned actuators) stay as they were.
DECOR = 'contype="0" conaffinity="0" mass="0.001"'


def _arm_xml(arm):
    """One robot arm: a pedestal with a status-light ring, a shoulder joint,
    two white links with joint housings, a wrist carriage and an ultrasound
    probe on a vertical slide. Only the probe tip collides (with the skin)."""
    p, (bx, by), sz = arm["prefix"], arm["base"], arm["shoulder_z"]
    slide_range = TOOL_RETRACT_Z - TOOL_WORK_Z + 0.03
    shaft_len = sz - TOOL_RETRACT_Z
    col_h = sz - 0.06  # column up to the shoulder housing
    return f"""
    <body name="{p}base" pos="{bx} {by} 0">
      <geom type="cylinder" pos="0 0 -0.21" size="0.13 0.012" material="metal" {DECOR}/>
      <geom type="cylinder" pos="0 0 {(col_h - 0.2) / 2}" size="0.055 {(col_h + 0.2) / 2}"
            material="shell" {DECOR}/>
      <geom type="cylinder" pos="0 0 {col_h - 0.035}" size="0.058 0.006" material="dark" {DECOR}/>
      <geom name="{p}lamp" type="cylinder" pos="0 0 {col_h - 0.02}" size="0.0585 0.006"
            rgba="0.1 0.8 0.35 1" {DECOR}/>
      <geom type="cylinder" pos="0 0 {sz - 0.02}" size="0.07 0.045" material="shell" {DECOR}/>
      <geom type="cylinder" pos="0 0 {sz + 0.03}" size="0.06 0.006" material="dark" {DECOR}/>
      <body name="{p}link1" pos="0 0 {sz}">
        <joint name="{p}j1" type="hinge" axis="0 0 1" damping="2"/>
        <geom type="capsule" fromto="0.03 0 0 {L1 - 0.03} 0 0" size="0.03" material="shell"
              mass="1.2" contype="0" conaffinity="0"/>
        <geom type="box" pos="{L1 / 2} 0 0.031" size="{L1 / 2 - 0.06} 0.012 0.002"
              material="accent" {DECOR}/>
        <body name="{p}link2" pos="{L1} 0 0">
          <joint name="{p}j2" type="hinge" axis="0 0 1" damping="1.5" range="-2.9 2.9"/>
          <geom type="cylinder" pos="0 0 0" size="0.05 0.042" material="shell" {DECOR}/>
          <geom type="cylinder" pos="0 0 0.044" size="0.04 0.004" material="dark" {DECOR}/>
          <geom type="capsule" fromto="0.03 0 0 {L2 - 0.02} 0 0" size="0.024" material="shell"
                mass="0.8" contype="0" conaffinity="0"/>
          <geom type="box" pos="{L2} 0 0" size="0.035 0.035 0.05" material="shell" {DECOR}/>
          <geom type="box" pos="{L2} 0 -0.05" size="0.03 0.03 0.004" material="dark" {DECOR}/>
          <body name="{p}tool" pos="{L2} 0 0">
            <joint name="{p}slide" type="slide" axis="0 0 -1" range="0 {slide_range}"
                   damping="20"/>
            <geom type="cylinder" fromto="0 0 0.02 0 0 -{shaft_len - 0.07}" size="0.006"
                  material="metal" mass="0.1" contype="0" conaffinity="0"/>
            <geom type="box" pos="0 0 -{shaft_len - 0.045}" size="0.014 0.022 0.03"
                  material="probe" {DECOR}/>
            <geom type="box" pos="0 0 -{shaft_len - 0.045}" size="0.0145 0.0225 0.004"
                  material="accent" {DECOR}/>
            <geom type="ellipsoid" pos="0 0 -{shaft_len - 0.012}" size="0.012 0.02 0.009"
                  material="dark" {DECOR}/>
            <geom name="{p}tip" type="sphere" pos="0 0 -{shaft_len}" size="{TOOL_RADIUS}"
                  rgba="0.12 0.12 0.14 1" mass="0.05"/>
          </body>
        </body>
      </body>
    </body>
    <body name="{p}target" mocap="true" pos="{bx} {by} 0.002">
      <geom type="cylinder" size="0.008 0.001" rgba="0.22 0.55 0.9 0.9" {DECOR}/>
    </body>"""


def _arm_actuators(arm):
    p = arm["prefix"]
    return f"""
    <position name="{p}a1" joint="{p}j1" kp="60" kv="6" forcerange="-40 40"/>
    <position name="{p}a2" joint="{p}j2" kp="45" kv="4" forcerange="-30 30"/>
    <position name="{p}az" joint="{p}slide" kp="2000" kv="80" forcerange="-200 200"/>"""


def build_xml():
    wx0, wy0 = WS_ORIGIN
    side = WS_SIZE * UNIT
    cx, cy = wx0 + side / 2, wy0 + side / 2
    zx, zy = unit_to_world(NOGO["x"], NOGO["y"])
    tx, ty = unit_to_world(TISSUE["x"], TISSUE["y"])
    zr = NOGO["r"] * UNIT
    border = "\n".join(
        f'<geom type="box" pos="{px} {py} 0.0006" size="{sx} {sy} 0.0006" '
        f'rgba="0.3 0.45 0.55 0.8" {DECOR}/>'
        for px, py, sx, sy in [
            (cx, wy0, side / 2, 0.0015), (cx, wy0 + side, side / 2, 0.0015),
            (wx0, cy, 0.0015, side / 2), (wx0 + side, cy, 0.0015, side / 2)])
    return f"""
<mujoco model="surgisafe">
  <compiler angle="radian"/>
  <option timestep="0.002" gravity="0 0 -9.81"/>
  <visual>
    <headlight ambient="0.28 0.28 0.3" diffuse="0.35 0.35 0.35" specular="0.05 0.05 0.05"/>
    <quality shadowsize="4096"/>
    <global offwidth="1280" offheight="960"/>
  </visual>
  <asset>
    <texture name="sky" type="skybox" builtin="gradient" rgb1="0.32 0.4 0.5"
             rgb2="0.08 0.1 0.13" width="512" height="512"/>
    <texture name="floor" type="2d" builtin="checker" rgb1="0.2 0.33 0.45"
             rgb2="0.15 0.25 0.35" width="512" height="512"/>
    <material name="floor" texture="floor" texrepeat="8 8" reflectance="0.15"/>
    <material name="shell" rgba="0.93 0.94 0.95 1" specular="0.6" shininess="0.6"/>
    <material name="dark" rgba="0.16 0.17 0.19 1" specular="0.4" shininess="0.5"/>
    <material name="metal" rgba="0.55 0.58 0.62 1" specular="0.8" shininess="0.8"
              reflectance="0.2"/>
    <material name="accent" rgba="0.1 0.6 0.55 1" specular="0.3"/>
    <material name="probe" rgba="0.82 0.84 0.86 1" specular="0.5" shininess="0.6"/>
    <material name="led" emission="1" specular="0"/>
    <material name="skin" rgba="0.78 0.58 0.48 1" specular="0.05" shininess="0.1"/>
    <material name="drape" rgba="0.18 0.48 0.55 1" specular="0.05"/>
    <material name="pad" rgba="0.2 0.22 0.25 1" specular="0.2"/>
    <material name="screen" rgba="0.05 0.08 0.12 1" emission="0.15" specular="0.8"/>
  </asset>
  <worldbody>
    <light pos="0.35 -0.6 1.8" dir="0 0.3 -1" diffuse="0.6 0.6 0.6" castshadow="true"/>
    <light pos="-0.8 0.8 1.4" dir="0.5 -0.5 -0.8" diffuse="0.3 0.3 0.32" castshadow="false"/>
    <geom name="floor" type="plane" pos="0 0 -0.75" size="3 3 0.1" material="floor"/>

    <!-- Operating table and patient. The workspace lies on the patient's
         abdomen (top of the torso at z = 0). -->
    <geom type="box" pos="{cx} {cy + 0.1} -0.4" size="0.07 0.07 0.35" material="metal" {DECOR}/>
    <geom type="box" pos="{cx} {cy + 0.1} -0.735" size="0.3 0.22 0.015" material="metal" {DECOR}/>
    <geom type="box" pos="{cx} {cy + 0.1} -0.07" size="0.3 0.95 0.03" material="pad" {DECOR}/>
    <geom type="box" pos="{cx} {cy} -0.035" size="0.22 0.36 0.035" material="skin" {DECOR}/>
    <geom type="capsule" fromto="{cx - 0.22} {cy - 0.36} -0.035 {cx - 0.22} {cy + 0.36} -0.035"
          size="0.035" material="skin" {DECOR}/>
    <geom type="capsule" fromto="{cx + 0.22} {cy - 0.36} -0.035 {cx + 0.22} {cy + 0.36} -0.035"
          size="0.035" material="skin" {DECOR}/>
    <geom type="box" pos="{cx} {cy - 0.6} -0.02" size="0.29 0.26 0.03" material="drape" {DECOR}/>
    <geom type="box" pos="{cx} {cy + 0.47} -0.015" size="0.29 0.1 0.03" material="drape" {DECOR}/>
    <geom type="ellipsoid" pos="{cx} {cy + 0.72} 0.02" size="0.09 0.11 0.08" material="skin" {DECOR}/>
    <geom type="box" pos="{cx} {cy + 0.74} -0.03" size="0.16 0.13 0.02" material="shell" {DECOR}/>
    {border}

    <!-- The surgical wound (no-scan zone): incision, and the keep-out volume. -->
    <geom type="cylinder" pos="{zx} {zy} 0.0008" size="{zr * 0.55} 0.0006"
          rgba="0.55 0.12 0.12 0.9" {DECOR}/>
    <geom type="box" pos="{zx} {zy} 0.0016" size="0.002 {zr * 0.7} 0.0006"
          rgba="0.35 0.05 0.05 1" {DECOR}/>
    <geom name="nogo" type="cylinder" pos="{zx} {zy} 0.03" size="{zr} 0.03"
          rgba="0.9 0.2 0.2 0.16" {DECOR}/>

    <!-- The scan site: soft skin the probe may press on (contact force). -->
    <geom name="tissue" type="ellipsoid" pos="{tx} {ty} 0"
          size="{TISSUE['r'] * UNIT} {TISSUE['r'] * UNIT} {TISSUE['h']}"
          rgba="0.9 0.62 0.6 1" solref="0.03 1" solimp="0.85 0.95 0.004"/>

    <!-- Ultrasound cart with its screen, beside the table. -->
    <geom type="box" pos="{cx + 0.75} {cy + 0.45} -0.35" size="0.14 0.12 0.4" material="shell" {DECOR}/>
    <geom type="box" pos="{cx + 0.75} {cy + 0.45} 0.17" size="0.02 0.17 0.12"
          material="dark" euler="0 0 0" {DECOR}/>
    <geom type="box" pos="{cx + 0.73} {cy + 0.45} 0.17" size="0.002 0.155 0.105"
          material="screen" {DECOR}/>
    {"".join(_arm_xml(a) for a in ARMS)}
  </worldbody>
  <actuator>{"".join(_arm_actuators(a) for a in ARMS)}
  </actuator>
</mujoco>
"""


def slide_for_tip_height(z):
    """Slide joint position that puts the tool tip at height z above the table."""
    return TOOL_RETRACT_Z - z
