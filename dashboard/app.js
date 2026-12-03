// SurgiSafe-RT dashboard.
//
// Scenario: a remote, AI-assisted ultrasound robot. The workspace is a top
// view of the patient; the pink scan site is where the probe touches the
// skin (pressure limit), and the red circle is a surgical wound the probe
// must never enter (no-go zone).
//
// This page is the *untrusted planner* side: it picks targets (mouse, hand
// tracking, or an autopilot) and sends them to the simulator / QNX gateway.
// It never decides whether a move is safe; it only displays what the
// safety monitor decided.

const canvas = document.getElementById('workspace');
const ctx = canvas.getContext('2d');
const $ = (id) => document.getElementById(id);

let env = null;          // Envelope from the server.
let state = null;        // Latest telemetry.
let ws = null;
let mode = 'mouse';
let armsMode = 1;           // How many arms the operator drives (1 or 2).
const trails = [[], []];    // One path per arm.
const TRAIL_MAX = 600;
const ARM_LABEL = ['L', 'R'];
const ARM_NAME = ['left', 'right'];
// Bump with any change to the message protocol: a dashboard left open
// from an older version reloads itself instead of driving the arms with
// outdated code.
const PROTOCOL = 5;

// ---------------------------------------------------------------- network

function connect() {
  const url = `ws://${location.host || 'localhost:8080'}/ws`;
  ws = new WebSocket(url);
  ws.onopen = () => setConn(true);
  ws.onclose = () => {
    setConn(false);
    setStatus('off', 'Simulator not connected', 'Start it with make demo; retrying…');
    setTimeout(connect, 1000);
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'envelope') {
      if (msg.protocol !== PROTOCOL) {
        log('fault', 'The server runs a different version: reloading this page');
        setTimeout(() => location.reload(), 500);
        return;
      }
      env = msg;
      $('arms-card').hidden = !(msg.n_arms > 1);
      if (!(msg.n_arms > 1)) setArmsMode(1);
      const el = $('conn');
      el.textContent = msg.source === 'qnx'
        ? 'Connected · decisions by QNX 8.0 safety monitor'
        : 'Connected · Mac simulator';
      $('freeze-btn').textContent = `Network lag: freeze ${freezeMs()} ms`;
      // On QNX only the operator console can clear a stop.
      resetLabel = msg.source === 'qnx' ? 'Request restart' : 'Operator reset';
      // The priority A/B test only means something on QNX.
      $('stress55').hidden = msg.source !== 'qnx';
      // Attention required by the monitor's configuration: the page cannot
      // opt out, so start tracking and lock the switch.
      $('att-toggle').disabled = !!msg.attention_required;
      $('att-required').hidden = !msg.attention_required;
      if (msg.attention_required && !attention.on) startAttention();
    }
    else if (msg.type === 'state') onState(msg);
    else if (msg.type === 'event') log(msg.level, msg.text);
  };
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function sendTarget(arm, p) {
  if (p) send({ cmd: 'target', arm, x: +p.x.toFixed(4), y: +p.y.toFixed(4) });
}

function setConn(on) {
  const el = $('conn');
  el.textContent = on ? 'Connected' : 'Disconnected';
  el.className = 'pill ' + (on ? 'pill-on' : 'pill-off');
}

// --------------------------------------------------------------- telemetry

let resetLabel = 'Operator reset';

function onState(s) {
  const wasStopped = state && state.stopped;
  state = s;
  if (wasStopped && !s.stopped) {
    // Restarted: start fresh paths and restart the autopilot's plan.
    trails[0].length = trails[1].length = 0;
    autoStart = performance.now();
  }
  for (const [i, a] of armsOf(s).entries()) {
    const trail = trails[i];
    if (wasStopped && trail.length) continue;
    const last = trail[trail.length - 1];
    if (!last || Math.hypot(last.x - a.x, last.y - a.y) > 1e-4) {
      trail.push({ x: a.x, y: a.y });
      if (trail.length > TRAIL_MAX) trail.shift();
    }
  }

  const qnx = env && env.source === 'qnx';
  if (s.stopped && s.reset_in_ms > 0) {
    setStatus('hold', `RESTARTING IN ${Math.ceil(s.reset_in_ms / 1000)} s`,
      'The operator confirmed a restart. Stand clear: the arms move again when the countdown ends. Press Cancel restart to keep them stopped.');
  } else if (s.stopped && s.reset_req) {
    setStatus('stop', 'SAFE STOP: restart requested',
      `Reason: ${s.reason}. Waiting for the operator to check the patient and confirm on the QNX console (r + Enter).`);
  } else if (s.stopped) {
    const extra = s.reason === 'watchdog timeout' && s.silence_ms
      ? ` (${s.silence_ms.toFixed(1)} ms of silence)` : '';
    const why = REASON_TEXT[s.reason] ? ` ${REASON_TEXT[s.reason]}.` : '';
    const armTxt = armsMode > 1 && s.cause_arm >= 0 ? ` (${ARM_NAME[s.cause_arm]} arm)` : '';
    const who = qnx
      ? 'until the operator confirms a restart on the QNX console (r + Enter)'
      : 'until operator reset';
    const react = s.reaction_us >= 0 && env
      ? ` ${qnx ? 'QNX' : 'The monitor'} reacted ${fmtMs(s.reaction_us)} after the ${env.timeout_ms.toFixed(0)} ms deadline.` : '';
    setStatus('stop', 'SAFE STOP', `Reason: ${s.reason}${armTxt}${extra}.${why}${react} ${armsMode > 1 ? 'Both probes lifted' : 'Probe lifted'}; motion latched off ${who}.`);
  } else if (s.att_on && !s.att_ok) {
    const limit = (env && env.attention_limit_ms) || 3000;
    setStatus('hold', 'HOLD: operator looking away',
      `The arm holds until the operator looks back. Safe stop in ${Math.max(0, (limit - s.away_ms) / 1000).toFixed(1)} s.`);
  } else if (s.controller === 'frozen' || s.controller === 'killed') {
    setStatus('hold', 'Controller silent', `Controller ${s.controller}; watchdog counting down…`);
  } else if (s.holding) {
    setStatus('hold', 'HOLD', 'No fresh command from the operator or AI. Holding position safely.');
  } else {
    setStatus('ok', 'MOTION OK', 'Following the operator / AI within every limit.');
  }
  // Reset button: request or start a restart; during the countdown, cancel.
  const counting = s.stopped && s.reset_in_ms > 0;
  $('reset').disabled = !s.stopped || (!!s.reset_req && !counting);
  $('reset').textContent = counting ? 'Cancel restart'
    : s.reset_req ? 'Waiting for the operator…' : resetLabel;
  $('reset').classList.toggle('cancel', counting);
  // Faults only make sense while motion is enabled.
  document.querySelectorAll('[data-fault]').forEach((b) => {
    b.disabled = s.stopped || s.controller !== 'running';
  });

  $('s-cycle').textContent = s.cycle;
  $('s-accepted').textContent = s.accepted.toLocaleString();
  const speed = env && !s.stopped ? Math.hypot(s.vx, s.vy) / env.max_step : 0;
  $('s-speed').textContent = `${Math.round(speed * 100)}%`;
  $('s-controller').textContent = s.controller;
  updateForce(s);
  rtOnState(s);
}

// Plain-language meaning of each stop reason in the ultrasound scenario.
const REASON_TEXT = {
  'watchdog timeout': 'The commands went silent (lag, freeze or crash)',
  'contact force': 'The probe pressed on the skin too hard',
  'no-go zone': 'The probe was about to enter the surgical wound',
  'speed limit': 'A command asked the arm to move too fast',
  'acceleration limit': 'A command asked for a sudden, jerky change of motion',
  'out of workspace': 'A command pointed outside the patient area',
  'invalid sequence': 'Commands arrived out of order (replayed or skipped)',
  'operator inattentive': 'The operator looked away from the screen for too long',
  'attention sensor silent': 'The eye-tracking sensor stopped reporting (camera or page frozen)',
  'arm collision': 'The two arms would have come too close to each other',
};

// Freeze long enough to pass the watchdog deadline (15 ms on hardware,
// 50 ms on the QEMU profile).
function freezeMs() {
  return env ? Math.max(20, Math.ceil(env.timeout_ms * 2 / 10) * 10) : 20;
}

let forceSeen = false;
function updateForce(s) {
  if (!env || !env.max_force) return;
  const f = s.force || 0;
  if (f > 0) forceSeen = true;
  const span = env.max_force * 2;  // Bar shows 0 to twice the limit.
  const per = s.n_arms > 1 && armsMode > 1
    ? ` (L ${s.arms[0].force.toFixed(1)} · R ${s.arms[1].force.toFixed(1)})` : '';
  $('force-val').textContent = `${f.toFixed(1)} N${per} / limit ${env.max_force.toFixed(1)} N`;
  $('force-fill').style.width = `${Math.min(100, (f / span) * 100)}%`;
  $('force-fill').style.background = f > env.max_force ? '#e5534b' : f > 0.6 * env.max_force ? '#f0a33a' : '#2fb38a';
  $('force-limit').style.left = '50%';
  if (forceSeen) $('force-note').textContent = 'Measured at the instrument tip by the MuJoCo physics simulation';
}

function setStatus(kind, label, detail) {
  $('status').className = `card status status-${kind}`;
  $('status-label').textContent = label;
  $('status-detail').textContent = detail;
}

function log(level, text) {
  const li = document.createElement('li');
  li.className = level;
  const t = document.createElement('time');
  t.textContent = new Date().toLocaleTimeString();
  li.append(t, text);
  const list = $('log');
  list.prepend(li);
  while (list.children.length > 100) list.lastChild.remove();
}

// ----------------------------------------------------------------- drawing

const PAD = 32;
function toPx(p) {
  const w = canvas.width - 2 * PAD, h = canvas.height - 2 * PAD;
  return {
    x: PAD + (p.x - env.min_x) / (env.max_x - env.min_x) * w,
    y: PAD + (1 - (p.y - env.min_y) / (env.max_y - env.min_y)) * h,
  };
}
function toWorld(px, py) {
  const w = canvas.width - 2 * PAD, h = canvas.height - 2 * PAD;
  return {
    x: env.min_x + (px - PAD) / w * (env.max_x - env.min_x),
    y: env.min_y + (1 - (py - PAD) / h) * (env.max_y - env.min_y),
  };
}
function scale() { return (canvas.width - 2 * PAD) / (env.max_x - env.min_x); }

function draw() {
  requestAnimationFrame(draw);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!env) return;

  // Grid and bounds.
  ctx.strokeStyle = '#24303a';
  ctx.lineWidth = 1;
  for (let i = Math.ceil(env.min_x); i <= env.max_x; i++) {
    const a = toPx({ x: i, y: env.min_y }), b = toPx({ x: i, y: env.max_y });
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  for (let j = Math.ceil(env.min_y); j <= env.max_y; j++) {
    const a = toPx({ x: env.min_x, y: j }), b = toPx({ x: env.max_x, y: j });
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  const tl = toPx({ x: env.min_x, y: env.max_y });
  ctx.strokeStyle = '#4b5a65';
  ctx.lineWidth = 2;
  ctx.strokeRect(tl.x, tl.y, canvas.width - 2 * PAD, canvas.height - 2 * PAD);

  // Tissue mound in the MuJoCo scene (sim/mujoco/scene.py TISSUE). It is
  // not part of the envelope: touching it is allowed, pushing too hard
  // is not (contact-force limit).
  {
    const c = toPx({ x: 2.5, y: 5.5 });
    ctx.beginPath();
    ctx.arc(c.x, c.y, 0.9 * scale(), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(232, 140, 153, 0.22)';
    ctx.fill();
    ctx.strokeStyle = '#e88c99';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#e88c99';
    ctx.font = '12px -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('scan site', c.x, c.y + 4);
  }

  // No-go zones.
  for (const z of env.zones) {
    const c = toPx(z);
    ctx.beginPath();
    ctx.arc(c.x, c.y, z.r * scale(), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(229, 83, 75, 0.18)';
    ctx.fill();
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = '#e5534b';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#e5534b';
    ctx.font = '12px -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('wound', c.x, c.y - 2);
    ctx.font = '11px -apple-system, sans-serif';
    ctx.fillText('no-scan zone', c.x, c.y + 12);
  }

  if (!state) return;

  const arms = armsOf(state);
  arms.forEach((a, i) => {
    const parked = i >= armsMode;  // Not driven: holds where it is.
    const trail = trails[i];
    // Path.
    if (!parked && trail.length > 1) {
      ctx.beginPath();
      trail.forEach((p, k) => {
        const q = toPx(p);
        k ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y);
      });
      ctx.strokeStyle = 'rgba(47, 179, 138, 0.45)';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    // Target.
    if (!parked && a.has_target) {
      const t = toPx({ x: a.tx, y: a.ty });
      ctx.strokeStyle = '#5aa9e6';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(t.x - 9, t.y); ctx.lineTo(t.x + 9, t.y);
      ctx.moveTo(t.x, t.y - 9); ctx.lineTo(t.x, t.y + 9);
      ctx.stroke();
    }
    const p = toPx(a);
    // Keep-out ring: the other arm may not come closer than this.
    if (arms.length > 1 && env.min_sep) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, env.min_sep * scale(), 0, Math.PI * 2);
      ctx.setLineDash([3, 5]);
      ctx.strokeStyle = 'rgba(139, 154, 165, 0.45)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // Tip.
    const color = parked ? '#6b7680'
      : state.stopped ? '#e5534b' : a.holding ? '#f0a33a' : '#2fb38a';
    if (state.stopped && !parked) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 18, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(229, 83, 75, 0.6)';
      ctx.lineWidth = 3;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    // Velocity indicator.
    const vp = toPx({ x: a.x + a.vx * 8, y: a.y + a.vy * 8 });
    ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(vp.x, vp.y);
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
    // Label.
    if (arms.length > 1) {
      ctx.fillStyle = parked ? '#6b7680' : '#e6edf1';
      ctx.font = '600 12px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(parked ? `${ARM_LABEL[i]} (parked)` : ARM_LABEL[i], p.x, p.y - 14);
    }
  });

  drawAttentionBanner();
  drawRestartCountdown();
  drawStarvedBanner();
}

// A large countdown over the workspace while a confirmed restart runs.
function drawRestartCountdown() {
  if (!state || !state.stopped || !(state.reset_in_ms > 0)) return;
  const n = Math.ceil(state.reset_in_ms / 1000);
  const frac = (state.reset_in_ms % 1000) / 1000;
  ctx.fillStyle = 'rgba(15, 20, 24, 0.72)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const cx = canvas.width / 2, cy = canvas.height / 2;
  ctx.beginPath();
  ctx.arc(cx, cy, 110, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
  ctx.strokeStyle = '#f0a33a';
  ctx.lineWidth = 10;
  ctx.stroke();
  ctx.fillStyle = '#f0a33a';
  ctx.textAlign = 'center';
  ctx.font = '700 120px -apple-system, sans-serif';
  ctx.fillText(String(n), cx, cy + 42);
  ctx.font = '600 22px -apple-system, sans-serif';
  ctx.fillStyle = '#e6edf1';
  ctx.fillText('Restarting: stand clear of the arms', cx, cy + 170);
}

// The arms in a state message (older single-arm servers send no list).
function armsOf(s) {
  if (s.arms && s.arms.length) return s.arms;
  return [{ x: s.x, y: s.y, vx: s.vx, vy: s.vy, tx: s.tx, ty: s.ty,
    has_target: s.has_target, holding: s.holding, force: s.force }];
}

// A banner across the workspace whenever eye tracking holds or stops the
// arms, so it cannot be missed.
function drawAttentionBanner() {
  if (!attention.on) return;
  const s = state || {};
  let text = null, bg = null;
  const limit = (env && env.attention_limit_ms) || 3000;
  if (s.stopped && (s.reason === 'operator inattentive' || s.reason === 'attention sensor silent')) {
    text = s.reason === 'operator inattentive'
      ? 'STOPPED: operator looked away too long' : 'STOPPED: eye tracking went silent';
    bg = 'rgba(229, 83, 75, 0.92)';
  } else if (!attention.ready) {
    text = 'Eye tracking starting: allow the camera. Arms will not move yet.';
    bg = 'rgba(90, 169, 230, 0.92)';
  } else if (!attention.attentive && !s.stopped) {
    const away = s.att_on ? s.away_ms || 0 : 0;
    const left = Math.max(0, (limit - away) / 1000);
    text = `LOOKING AWAY (${attention.why || 'not detected'}): arms holding · stop in ${left.toFixed(1)} s`;
    bg = 'rgba(240, 163, 58, 0.94)';
  }
  if (!text) return;
  const h = 44;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, h);
  ctx.fillStyle = '#10161b';
  ctx.font = '600 15px -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(text, canvas.width / 2, h / 2 + 5);
  if (bg.startsWith('rgba(240')) {
    // Countdown bar under the text.
    const away = s.att_on ? s.away_ms || 0 : 0;
    ctx.fillStyle = '#e5534b';
    ctx.fillRect(0, h - 4, canvas.width * Math.min(1, away / limit), 4);
  }
}

// --------------------------------------------------------- planner: mouse

// The mouse drives the left arm; with two arms, hold Shift to drive the
// right arm instead (the other arm holds still).
const mouseTargets = [null, null];
canvas.addEventListener('mousemove', (e) => {
  if (!env || mode !== 'mouse') return;
  const r = canvas.getBoundingClientRect();
  const px = (e.clientX - r.left) * (canvas.width / r.width);
  const py = (e.clientY - r.top) * (canvas.height / r.height);
  const arm = armsMode > 1 && e.shiftKey ? 1 : 0;
  mouseTargets[arm] = toWorld(px, py);
  mouseTargets[1 - arm] = null;
});
canvas.addEventListener('mouseleave', () => { mouseTargets[0] = mouseTargets[1] = null; });

// ------------------------------------------------------ planner: autopilot

// A simple "AI" planner that orbits a safe region. The "with error" variant
// lets its orbit drift toward the no-go zone, as a planning bug would.
let autoStart = 0;
function autopilotTarget(drift, arm = 0) {
  const t = (performance.now() - autoStart) / 1000;
  const w = (2 * Math.PI) / 8;
  if (armsMode > 1) {
    // Two arms sweep their own side. The buggy version lets the right
    // arm's sweep drift into the left arm's side: an arm collision.
    const k = drift ? Math.min(1, t / 20) : 0;
    const c = arm === 0 ? { x: 2.1, y: 2.6 } : { x: 6.2 - k * 3.4, y: 2.6 };
    const r = 1.2, ph = arm === 0 ? 0 : Math.PI;
    return { x: c.x + r * Math.cos(w * t + ph), y: c.y + r * Math.sin(w * t + ph) };
  }
  let cx = 2.8, cy = 2.8;
  if (drift) {
    const k = Math.min(1, t / 20);  // Drifts over about 20 s.
    cx += k * 2.2; cy += k * 2.2;
  }
  const r = 1.8;
  return { x: cx + r * Math.cos(w * t), y: cy + r * Math.sin(w * t) };
}

// A well-behaved AI keeps its arms apart by itself. The buggy autopilot
// skips this, which is what the QNX separation rule (SR-12) is there to
// catch. Clearance leaves room for both arms to brake (about 0.23 units
// each at full speed) before the monitor's limit, env.min_sep.
const AVOID_CLEARANCE = 1.6;   // units: keep at least this far apart
const AVOID_ESCAPE = 1.2;      // units: already closer than this, back off
const AVOID_LOOKAHEAD = 0.5;   // units of path checked ahead
function politeTarget(arm, target) {
  const arms = state ? armsOf(state) : [];
  if (armsMode < 2 || arms.length < 2 || !target) return target;
  const me = arms[arm], other = arms[1 - arm];
  const ox = me.x - other.x, oy = me.y - other.y;
  const now = Math.hypot(ox, oy);
  if (now < AVOID_ESCAPE && now > 1e-6) {
    // Too close (e.g. right after a reset): move straight away first.
    return { x: me.x + (ox / now) * 0.6, y: me.y + (oy / now) * 0.6 };
  }
  const dx = target.x - me.x, dy = target.y - me.y;
  const d = Math.hypot(dx, dy);
  if (d < 1e-6) return target;
  const k = Math.min(1, AVOID_LOOKAHEAD / d);
  const next = Math.hypot(me.x + dx * k - other.x, me.y + dy * k - other.y);
  // Wait while the next bit of path would bring us closer than allowed.
  return next < AVOID_CLEARANCE && next < now ? { x: me.x, y: me.y } : target;
}

// ------------------------------------- camera: hand tracking + attention

// Google MediaPipe, running locally in the browser. Video frames never leave
// this machine; the model files are fetched once from a CDN.
//  - Hand landmarker: the index fingertip is the planner target (Hand mode).
//  - Face landmarker: eye and head pose for operator attention (SR-11).
// Both share one camera stream and one frame loop.
const MP_VERSION = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

let visionPromise = null;
let handLandmarker = null;
let faceLandmarker = null;
let stream = null;
const handTargets = [null, null];
let lastVideoTime = -1;
let frameLoopRunning = false;

function loadVision() {
  if (!visionPromise) {
    visionPromise = (async () => {
      const vision = await import(`${MP_BASE}/vision_bundle.mjs`);
      const files = await vision.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
      return { vision, files };
    })();
  }
  return visionPromise;
}

function cameraMsg(text) { $('camera-msg').textContent = text; }

async function ensureCamera() {
  $('camera').hidden = false;
  if (!stream) {
    cameraMsg('Allow camera access…');
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
    const video = $('video');
    video.srcObject = stream;
    await video.play();
  }
  if (!frameLoopRunning) {
    frameLoopRunning = true;
    requestAnimationFrame(frameLoop);
  }
}

// Stops the camera once neither hand tracking nor attention needs it.
function releaseCamera() {
  if (mode === 'hand' || attention.on) return;
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  $('camera').hidden = true;
}

async function startHand() {
  try {
    cameraMsg('Loading hand-tracking model…');
    if (!handLandmarker) {
      const { vision, files } = await loadVision();
      handLandmarker = await vision.HandLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: HAND_MODEL, delegate: 'GPU' },
        runningMode: 'VIDEO',
        numHands: 2,
      });
    }
    await ensureCamera();
    cameraMsg('Show one hand; your index fingertip is the target');
  } catch (err) {
    cameraMsg(`Hand tracking unavailable: ${err.message || err}. Try Mouse mode.`);
  }
}

function stopHand() {
  handTargets[0] = handTargets[1] = null;
  releaseCamera();
}

function frameLoop() {
  if (!stream) { frameLoopRunning = false; return; }
  const video = $('video');
  const overlay = $('overlay');
  const octx = overlay.getContext('2d');
  if (video.currentTime !== lastVideoTime && video.readyState >= 2) {
    lastVideoTime = video.currentTime;
    const t = performance.now();
    octx.clearRect(0, 0, overlay.width, overlay.height);
    if (mode === 'hand' && handLandmarker) trackHand(video, octx, overlay, t);
    if (attention.on && faceLandmarker) trackFace(video, octx, overlay, t);
  }
  requestAnimationFrame(frameLoop);
}

function trackHand(video, octx, overlay, t) {
  const res = handLandmarker.detectForVideo(video, t);
  const hands = [];
  for (const lm of res.landmarks || []) {
    octx.fillStyle = 'rgba(90, 169, 230, 0.8)';
    for (const p of lm) {
      octx.fillRect(p.x * overlay.width - 2, p.y * overlay.height - 2, 4, 4);
    }
    const tip = lm[8];  // Index fingertip.
    octx.beginPath();
    octx.arc(tip.x * overlay.width, tip.y * overlay.height, 7, 0, Math.PI * 2);
    octx.strokeStyle = '#2fb38a';
    octx.lineWidth = 3;
    octx.stroke();
    // Mirror horizontally, and use the central 80% of the frame so the
    // whole workspace is reachable without leaving the camera's view.
    const u = Math.min(1, Math.max(0, ((1 - tip.x) - 0.1) / 0.8));
    const v = Math.min(1, Math.max(0, ((1 - tip.y) - 0.1) / 0.8));
    hands.push({
      u,
      p: { x: env.min_x + u * (env.max_x - env.min_x), y: env.min_y + v * (env.max_y - env.min_y) },
    });
  }
  // Which hand steers which arm: by where it is on screen, not by
  // MediaPipe's left/right label (that depends on camera mirroring).
  handTargets[0] = handTargets[1] = null;
  hands.sort((a, b) => a.u - b.u);
  if (armsMode > 1 && hands.length >= 2) {
    handTargets[0] = hands[0].p;
    handTargets[1] = hands[hands.length - 1].p;
  } else if (hands.length) {
    const arm = armsMode > 1 && hands[0].u >= 0.5 ? 1 : 0;
    handTargets[arm] = hands[0].p;
  }
  if (!attention.on) {
    const want = armsMode > 1 ? 'Show both hands: left hand = left arm, right hand = right arm'
      : 'Show one hand; your index fingertip is the target';
    cameraMsg(hands.length ? '' : `No hand detected: holding. ${want}`);
  }
}

// ---------------------------------------- operator attention (SR-11)

// The browser measures attention; the safety monitor enforces it. While the
// operator looks away the planner stops sending targets, so the arm holds;
// if they do not look back within the monitor's limit (3 s), or this page
// stops reporting (500 ms), the monitor latches a safe stop.
//
// "Attentive" = a face is in view, eyes open, head turned less than
// ATT_MAX_YAW / ATT_MAX_PITCH degrees, and eyes not turned far away.
// Short blinks are ignored (ATT_DEBOUNCE_MS). Fatigue measures (blink rate,
// PERCLOS) are only displayed and logged; they never control the arm.
const ATT_MAX_YAW = 25;          // degrees
const ATT_MAX_PITCH = 20;        // degrees
const ATT_EYES_CLOSED = 0.5;     // blendshape score
const ATT_GAZE_AWAY = 0.7;       // blendshape score
const ATT_DEBOUNCE_MS = 350;     // look-away shorter than this is ignored
const ATT_STALE_MS = 300;        // no face result for this long = not attentive
const ATT_REPORT_MS = 100;       // report to the monitor 10 times a second
const FATIGUE_WINDOW_MS = 60000; // blink rate and PERCLOS over the last 60 s
const LOG_MAX_ROWS = 36000;      // one hour at 10 Hz

const attention = {
  on: false,            // Monitoring requested by the operator.
  ready: false,         // Face model loaded and frames arriving.
  attentive: false,     // Debounced decision sent to the monitor.
  raw: false,           // This frame's decision.
  why: 'starting',      // Why not attentive.
  lastResultAt: 0,      // performance.now() of the last face result.
  lastRawTrueAt: 0,
  yaw: 0, pitch: 0, blink: 0, gaze: 0, face: false,
  eyesClosed: false,
  closedSince: 0,
  samples: [],          // { t, closed } for PERCLOS.
  blinks: [],           // timestamps of completed blinks.
  awayEvents: 0,
  log: [],
};

async function startAttention() {
  attention.on = true;
  attention.ready = false;
  $('att-toggle').checked = true;
  renderAttention();
  try {
    cameraMsg('Loading face-tracking model…');
    if (!faceLandmarker) {
      const { vision, files } = await loadVision();
      faceLandmarker = await vision.FaceLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: FACE_MODEL, delegate: 'GPU' },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      });
    }
    await ensureCamera();
    if (!attention.on) return;  // Switched off while loading.
    attention.ready = true;
    attention.lastResultAt = performance.now();
    cameraMsg('');
    log('info', 'Attention tracking started: look at the screen to move the arm');
  } catch (err) {
    attention.on = false;
    $('att-toggle').checked = false;
    cameraMsg(`Face tracking unavailable: ${err.message || err}`);
    send({ cmd: 'attention', enabled: false, attentive: false });
    renderAttention();
  }
}

function stopAttention() {
  if (env && env.attention_required) return;  // Not the page's choice.
  attention.on = false;
  attention.ready = false;
  attention.attentive = false;
  $('att-toggle').checked = false;
  send({ cmd: 'attention', enabled: false, attentive: false });
  releaseCamera();
  renderAttention();
}

function score(shapes, name) {
  const c = shapes.find((s) => s.categoryName === name);
  return c ? c.score : 0;
}

function trackFace(video, octx, overlay, t) {
  const res = faceLandmarker.detectForVideo(video, t);
  attention.lastResultAt = t;
  const face = !!(res.faceLandmarks && res.faceLandmarks.length);
  attention.face = face;
  if (!face) {
    attention.raw = false;
    attention.why = 'no face in view';
    noteEyes(t, false);
    return;
  }
  const lm = res.faceLandmarks[0];
  // Irises (landmarks 468-477) and the eye outline, for feedback.
  octx.fillStyle = 'rgba(240, 163, 58, 0.9)';
  for (let i = 468; i < Math.min(478, lm.length); i++) {
    octx.fillRect(lm[i].x * overlay.width - 1.5, lm[i].y * overlay.height - 1.5, 3, 3);
  }

  const shapes = (res.faceBlendshapes && res.faceBlendshapes[0])
    ? res.faceBlendshapes[0].categories : [];
  const blink = (score(shapes, 'eyeBlinkLeft') + score(shapes, 'eyeBlinkRight')) / 2;
  const gaze = Math.max(
    score(shapes, 'eyeLookOutLeft'), score(shapes, 'eyeLookInLeft'),
    score(shapes, 'eyeLookOutRight'), score(shapes, 'eyeLookInRight'),
    score(shapes, 'eyeLookUpLeft'), score(shapes, 'eyeLookUpRight'));

  // Head pose from the 4x4 facial transformation matrix (column-major).
  let yaw = 0, pitch = 0;
  const m = res.facialTransformationMatrixes && res.facialTransformationMatrixes[0];
  if (m && m.data) {
    const d = m.data;
    yaw = Math.asin(Math.max(-1, Math.min(1, -d[2]))) * 180 / Math.PI;
    pitch = Math.atan2(d[6], d[10]) * 180 / Math.PI;
  }
  attention.yaw = yaw;
  attention.pitch = pitch;
  attention.blink = blink;
  attention.gaze = gaze;

  const closed = blink > ATT_EYES_CLOSED;
  noteEyes(t, closed);
  if (closed) attention.why = 'eyes closed';
  else if (Math.abs(yaw) > ATT_MAX_YAW) attention.why = 'head turned away';
  else if (Math.abs(pitch) > ATT_MAX_PITCH) attention.why = 'head tilted away';
  else if (gaze > ATT_GAZE_AWAY) attention.why = 'eyes looking away';
  else attention.why = '';
  attention.raw = attention.why === '';
}

// Blink and PERCLOS bookkeeping (fatigue trace only).
function noteEyes(t, closed) {
  if (closed && !attention.eyesClosed) attention.closedSince = t;
  if (!closed && attention.eyesClosed && t - attention.closedSince < 400) {
    attention.blinks.push(t);  // A short closure is a blink.
  }
  attention.eyesClosed = closed;
  attention.samples.push({ t, closed });
  const from = t - FATIGUE_WINDOW_MS;
  while (attention.samples.length && attention.samples[0].t < from) attention.samples.shift();
  while (attention.blinks.length && attention.blinks[0] < from) attention.blinks.shift();
}

function updateAttentive(now) {
  if (attention.raw && now - attention.lastResultAt < ATT_STALE_MS) {
    attention.lastRawTrueAt = now;
  }
  const was = attention.attentive;
  attention.attentive = attention.ready &&
    now - attention.lastResultAt < ATT_STALE_MS &&
    now - attention.lastRawTrueAt < ATT_DEBOUNCE_MS;
  if (attention.ready && now - attention.lastResultAt >= ATT_STALE_MS) {
    attention.why = 'camera frames stopped';
  }
  if (was && !attention.attentive) {
    attention.awayEvents++;
    log('fault', `Operator looked away (${attention.why}): arm holding`);
  } else if (!was && attention.attentive && attention.awayEvents) {
    log('info', 'Operator watching again');
  }
}

// Reports to the safety monitor and appends to the trace log.
setInterval(() => {
  if (!attention.on || !attention.ready) return;
  const now = performance.now();
  updateAttentive(now);
  send({ cmd: 'attention', enabled: true, attentive: attention.attentive });
  appendLog(now);
  renderAttention();
}, ATT_REPORT_MS);

function fatigue() {
  const n = attention.samples.length;
  const closed = attention.samples.filter((s) => s.closed).length;
  const span = n ? Math.max(1, attention.samples[n - 1].t - attention.samples[0].t) : 1;
  return {
    perclos: n ? (100 * closed) / n : 0,
    blinksPerMin: (attention.blinks.length * 60000) / Math.max(span, 10000),
  };
}

function appendLog(now) {
  const f = fatigue();
  attention.log.push([
    new Date().toISOString(), Math.round(now),
    attention.face ? 1 : 0, attention.raw ? 1 : 0, attention.attentive ? 1 : 0,
    attention.why || 'ok',
    attention.yaw.toFixed(1), attention.pitch.toFixed(1),
    attention.blink.toFixed(2), attention.gaze.toFixed(2),
    f.blinksPerMin.toFixed(1), f.perclos.toFixed(1),
    state && state.att_ok ? 1 : 0, state ? Math.round(state.away_ms || 0) : '',
    state && state.stopped ? 1 : 0, state ? state.reason : '',
  ]);
  if (attention.log.length > LOG_MAX_ROWS) attention.log.shift();
}

function downloadAttentionLog() {
  const header = 'time_utc,t_ms,face,attentive_frame,attentive,why,head_yaw_deg,' +
    'head_pitch_deg,eye_closure,gaze_away,blinks_per_min,perclos_pct,' +
    'monitor_attentive,monitor_away_ms,stopped,stop_reason';
  const rows = attention.log.map((r) => r.map((v) =>
    (typeof v === 'string' && /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(','));
  const blob = new Blob([[header, ...rows].join('\n') + '\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `surgisafe-attention-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function renderAttention() {
  const st = $('att-state');
  const fill = $('att-fill');
  const limit = (env && env.attention_limit_ms) || 3000;
  const s = state || {};
  if (!attention.on) {
    st.textContent = 'Off';
    st.className = 'att-state';
    fill.style.width = '0%';
  } else if (!attention.ready) {
    st.textContent = 'Starting camera and face model…';
    st.className = 'att-state';
  } else if (attention.attentive) {
    st.textContent = 'Watching the screen';
    st.className = 'att-state ok';
    fill.style.width = '0%';
  } else {
    const away = s.att_on ? s.away_ms || 0 : 0;
    st.textContent = `Looking away: ${attention.why || 'not detected'}` +
      (s.att_on && !s.stopped ? ` · stop in ${Math.max(0, (limit - away) / 1000).toFixed(1)} s` : '');
    st.className = 'att-state away';
    fill.style.width = `${Math.min(100, (100 * away) / limit)}%`;
  }
  const f = fatigue();
  $('att-yaw').textContent = attention.ready ? `${attention.yaw.toFixed(0)}° / ${attention.pitch.toFixed(0)}°` : '–';
  $('att-blinks').textContent = attention.ready ? f.blinksPerMin.toFixed(0) : '–';
  $('att-perclos').textContent = attention.ready ? `${f.perclos.toFixed(0)}%` : '–';
  $('att-away').textContent = attention.awayEvents;
  $('att-download').disabled = attention.log.length === 0;
}

// --------------------------------------------------- planner send loop

// Targets are sent at about 30 Hz. If the planner has nothing to say (mouse
// outside the canvas, no hand in view) it sends nothing, and the controller
// brakes and holds after 250 ms.
// With attention monitoring on, nothing is sent while the operator looks
// away, so the arm holds (the monitor stops it if they do not look back).
setInterval(() => {
  if (!env) return;
  if (attention.on && !attention.attentive) return;
  for (let arm = 0; arm < armsMode; arm++) {
    if (mode === 'mouse') sendTarget(arm, mouseTargets[arm]);
    else if (mode === 'hand') sendTarget(arm, handTargets[arm]);
    else if (mode === 'auto') sendTarget(arm, politeTarget(arm, autopilotTarget(false, arm)));
    else if (mode === 'drift') sendTarget(arm, autopilotTarget(true, arm));
  }
}, 33);

// ----------------------------------------------------------------- controls

const hints2 = {
  mouse: 'Move the mouse to steer the left arm; hold Shift to steer the right arm.',
  hand: 'Show both hands: your left hand steers the left arm, your right hand the right arm.',
  auto: 'The AI scans with both arms, each on its own side.',
  drift: 'The AI has a bug: the right arm drifts toward the left arm. QNX stops both before they collide.',
};

const hints = {
  mouse: 'Move the mouse over the patient. The probe follows, within the limits.',
  hand: 'Your index fingertip steers the probe, as a remote sonographer would. Hide your hand and the arm holds still.',
  auto: 'An AI auto-scan sweeps the probe in circles over a safe area on its own.',
  drift: 'The AI has a planning bug: its sweep slowly drifts toward the surgical wound.',
};

document.querySelectorAll('#mode-select button').forEach((b) => {
  b.addEventListener('click', () => {
    mode = b.dataset.mode;
    document.querySelectorAll('#mode-select button').forEach((o) => {
      o.classList.toggle('active', o === b);
      o.setAttribute('aria-checked', o === b ? 'true' : 'false');
    });
    $('mode-hint').textContent = (armsMode > 1 ? hints2 : hints)[mode];
    autoStart = performance.now();
    if (mode === 'hand') startHand(); else stopHand();
  });
});

document.querySelectorAll('[data-fault]').forEach((b) => {
  b.addEventListener('click', () => {
    const f = b.dataset.fault;
    if (f === 'freeze') send({ cmd: 'freeze', ms: freezeMs() });
    if (f === 'kill') send({ cmd: 'kill' });
    if (f === 'rogue') send({ cmd: 'rogue', on: true });
  });
});

function setArmsMode(n) {
  armsMode = n;
  document.querySelectorAll('#arms-select button').forEach((b) => {
    const on = +b.dataset.arms === n;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  $('mode-hint').textContent = (armsMode > 1 ? hints2 : hints)[mode];
  mouseTargets[1] = handTargets[1] = null;
  trails[1].length = 0;
  autoStart = performance.now();
}
document.querySelectorAll('#arms-select button').forEach((b) => {
  b.addEventListener('click', () => setArmsMode(+b.dataset.arms));
});

$('att-toggle').addEventListener('change', (e) => {
  if (env && env.attention_required) { e.target.checked = true; return; }
  if (e.target.checked) startAttention(); else stopAttention();
});
$('att-download').addEventListener('click', downloadAttentionLog);

$('reset').addEventListener('click', () => {
  if (state && state.stopped && state.reset_in_ms > 0) {
    send({ cmd: 'reset_cancel' });
    return;
  }
  send({ cmd: 'reset' });
});

// ------------------------------------------------------ real-time proof

// Per-cycle timing from the server, reduced to the worst value per 100 ms
// bucket for the chart, plus worst-ever values without and with CPU stress.
const RT_WINDOW_S = 20;
const RT_BUCKET_MS = 100;
const rtBuckets = [];  // { t, decide, late, stress } — values in µs.
const rtCmp = {
  off: { decide: 0, late: 0, n: 0 },
  on: { decide: 0, late: 0, n: 0 },
};
let rtStress = false;

function fmtUs(us) {
  if (!(us >= 0)) return '–';
  return us >= 1000 ? `${(us / 1000).toFixed(2)} ms` : `${Math.round(us)} µs`;
}

// --- Reaction time and heartbeat budget ---------------------------------
let lastReactionUs = null, worstReactionUs = null, reactionCounted = false;
let worstGapMs = 0, recentGaps = [];
let lastStateAt = 0, burstAt = 0;

function fmtMs(us) {
  return us < 1000 ? `${(us / 1000).toFixed(2)} ms` : `${(us / 1000).toFixed(1)} ms`;
}

function timingOnState(s) {
  lastStateAt = performance.now();
  // Reaction time: once per stop caused by a missed deadline.
  if (s.stopped && s.reaction_us >= 0 && !reactionCounted) {
    reactionCounted = true;
    lastReactionUs = s.reaction_us;
    worstReactionUs = worstReactionUs === null ? s.reaction_us : Math.max(worstReactionUs, s.reaction_us);
    log('info', `QNX reacted ${fmtMs(s.reaction_us)} after the ${env ? env.timeout_ms.toFixed(0) : '?'} ms deadline`);
  }
  if (!s.stopped) reactionCounted = false;
  $('rt-reaction').textContent = lastReactionUs === null ? '–' : fmtMs(lastReactionUs);
  $('rt-reaction-worst').textContent = worstReactionUs === null ? '–' : fmtMs(worstReactionUs);

  // Heartbeat budget: longest gap between approved moves vs the deadline.
  const now = performance.now();
  if (s.gap_ms > 0 && !s.stopped && s.controller === 'running') {
    recentGaps.push({ t: now, g: s.gap_ms });
    worstGapMs = Math.max(worstGapMs, s.gap_ms);
  }
  while (recentGaps.length && recentGaps[0].t < now - 5000) recentGaps.shift();
  if (env && env.timeout_ms) {
    const deadline = env.timeout_ms;
    const recent = recentGaps.reduce((m, x) => Math.max(m, x.g), 0);
    const used = Math.min(100, (100 * worstGapMs) / deadline);
    $('budget-text').textContent = worstGapMs
      ? `worst ${worstGapMs.toFixed(1)} ms of ${deadline.toFixed(0)} ms (${used.toFixed(0)}% used)` : '–';
    $('budget-fill').style.width = `${used}%`;
    $('budget-fill').style.background = used > 80 ? '#e5534b' : used > 50 ? '#f0a33a' : '#2fb38a';
    $('budget-period').style.left = `${Math.min(100, (100 * (env.period_ms || 10)) / deadline)}%`;
    $('budget-note').textContent = `Longest gap between approved moves (last 5 s: ${recent ? recent.toFixed(1) + ' ms' : '–'}). Line = 10 ms period. A gap past ${deadline.toFixed(0)} ms is a watchdog stop.`;
  }
}

// While the priority-55 load runs, QNX gives the CPU to nothing below 55:
// this page gets no data. Say so, instead of looking frozen.
function drawStarvedBanner() {
  if (!lastStateAt || performance.now() - lastStateAt < 400) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const ab = performance.now() - burstAt < 6000;
  ctx.fillStyle = 'rgba(15, 20, 24, 0.82)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#e5534b';
  ctx.font = '700 26px -apple-system, sans-serif';
  ctx.fillText(ab ? 'CONTROLLER STARVED' : 'NO DATA FROM THE SERVER', canvas.width / 2, canvas.height / 2 - 40);
  ctx.fillStyle = '#e6edf1';
  ctx.font = '16px -apple-system, sans-serif';
  const lines = ab
    ? ['Load at priority 55 owns the CPU: the gateway (50),', 'the network and this page get nothing.',
       'The safety monitor (60) still runs: it will stop the arms', 'when the controller misses its deadline.']
    : [`Nothing for ${((performance.now() - lastStateAt) / 1000).toFixed(1)} s.`];
  lines.forEach((l, i) => ctx.fillText(l, canvas.width / 2, canvas.height / 2 + i * 24));
}

function rtOnState(s) {
  timingOnState(s);
  if (s.decide_us === undefined) return;
  const now = performance.now();
  const key = Math.floor(now / RT_BUCKET_MS) * RT_BUCKET_MS;
  let b = rtBuckets[rtBuckets.length - 1];
  if (!b || b.t !== key) {
    b = { t: key, decide: 0, late: 0, stress: false };
    rtBuckets.push(b);
    while (rtBuckets.length && rtBuckets[0].t < now - RT_WINDOW_S * 1000) rtBuckets.shift();
  }
  b.decide = Math.max(b.decide, s.decide_us);
  b.late = Math.max(b.late, s.late_us);
  b.stress = b.stress || s.stress;

  const c = s.stress ? rtCmp.on : rtCmp.off;
  c.decide = Math.max(c.decide, s.decide_us);
  c.late = Math.max(c.late, s.late_us);
  c.n++;

  rtStress = s.stress;
  const btn = $('stress');
  btn.classList.toggle('on', s.stress);
  btn.textContent = s.stress && s.stress_prio !== 55
    ? `Stop the load (${Math.ceil(s.stress_left)} s left)`
    : 'Load at priority 5 (60 s)';
  $('stress55').disabled = s.stress || s.stopped;
  $('rt-load').textContent = s.stress
    ? `${s.stress_threads} threads${s.stress_low_prio ? ` · prio ${s.stress_prio}` : ''}` : 'off';
  $('rt-load').title = s.stress
    ? `${s.stress_mops.toFixed(0)} million loop iterations per second` : '';
}

// Updated a few times per second, not per message.
setInterval(() => {
  const recent = rtBuckets.filter((b) => b.t >= performance.now() - 1000);
  const worst = (k) => recent.reduce((m, b) => Math.max(m, b[k]), 0);
  if (recent.length) {
    $('rt-decide').textContent = fmtUs(worst('decide'));
    $('rt-late').textContent = fmtUs(worst('late'));
  }
  for (const k of ['off', 'on']) {
    const c = rtCmp[k];
    $(`cmp-decide-${k}`).textContent = c.n ? fmtUs(c.decide) : '–';
    $(`cmp-late-${k}`).textContent = c.n ? fmtUs(c.late) : '–';
    $(`cmp-n-${k}`).textContent = c.n.toLocaleString();
  }
  drawRt();
}, 200);

const rtCanvas = $('rt-canvas');
const rctx = rtCanvas.getContext('2d');
let rtHoverX = null;

function niceCeil(v) {
  const steps = [0.5, 1, 2, 5, 10, 20, 50, 100, 200];
  return steps.find((s) => s >= v) || Math.ceil(v / 100) * 100;
}

function drawRt() {
  const W = rtCanvas.width, H = rtCanvas.height;
  const L = 84, R = 24, T = 12, B = 30;
  const pw = W - L - R, ph = H - T - B;
  const now = performance.now();
  const t0 = now - RT_WINDOW_S * 1000;
  const css = getComputedStyle(rtCanvas.closest('.rt'));
  const cDecide = css.getPropertyValue('--decide').trim();
  const cLate = css.getPropertyValue('--late').trim();
  rctx.clearRect(0, 0, W, H);

  // Y axis in ms, shared by both series (same unit).
  const maxMs = rtBuckets.reduce((m, b) => Math.max(m, b.decide, b.late), 0) / 1000;
  const top = niceCeil(Math.max(1, maxMs * 1.1));
  const x = (t) => L + ((t - t0) / (RT_WINDOW_S * 1000)) * pw;
  const y = (us) => T + ph - Math.min(1, us / 1000 / top) * ph;

  // Stress bands.
  rctx.fillStyle = 'rgba(139, 154, 165, 0.16)';
  for (const b of rtBuckets) {
    if (b.stress) rctx.fillRect(x(b.t), T, Math.max(1, x(b.t + RT_BUCKET_MS) - x(b.t)), ph);
  }

  // Grid + labels (recessive).
  rctx.font = '20px -apple-system, sans-serif';
  rctx.fillStyle = '#8b9aa5';
  rctx.strokeStyle = '#24303a';
  rctx.lineWidth = 1;
  rctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const v = (top * i) / 4;
    const yy = T + ph - (ph * i) / 4;
    rctx.beginPath(); rctx.moveTo(L, yy); rctx.lineTo(W - R, yy); rctx.stroke();
    rctx.fillText(`${+v.toFixed(2)} ms`, L - 6, yy + 6);
  }
  rctx.textAlign = 'center';
  for (let sAgo = RT_WINDOW_S; sAgo >= 0; sAgo -= 5) {
    rctx.textAlign = sAgo === 0 ? 'right' : 'center';
    rctx.fillText(sAgo ? `−${sAgo} s` : 'now', sAgo === 0 ? W - R : x(now - sAgo * 1000), H - 6);
  }

  // Series: 2px lines.
  for (const [key, color] of [['late', cLate], ['decide', cDecide]]) {
    rctx.beginPath();
    rtBuckets.forEach((b, i) => {
      const px = x(b.t + RT_BUCKET_MS / 2), py = y(b[key]);
      i ? rctx.lineTo(px, py) : rctx.moveTo(px, py);
    });
    rctx.strokeStyle = color;
    rctx.lineWidth = 2.5;
    rctx.lineJoin = 'round';
    rctx.stroke();
  }

  // Hover crosshair + tooltip.
  const tip = $('rt-tip');
  if (rtHoverX === null || !rtBuckets.length) { tip.hidden = true; return; }
  const th = t0 + ((rtHoverX - L) / pw) * RT_WINDOW_S * 1000;
  let best = null;
  for (const b of rtBuckets) {
    if (!best || Math.abs(b.t - th) < Math.abs(best.t - th)) best = b;
  }
  if (!best) { tip.hidden = true; return; }
  const hx = x(best.t + RT_BUCKET_MS / 2);
  rctx.strokeStyle = '#8b9aa5';
  rctx.lineWidth = 1;
  rctx.beginPath(); rctx.moveTo(hx, T); rctx.lineTo(hx, T + ph); rctx.stroke();
  for (const [key, color] of [['late', cLate], ['decide', cDecide]]) {
    rctx.beginPath();
    rctx.arc(hx, y(best[key]), 5, 0, Math.PI * 2);
    rctx.fillStyle = color; rctx.fill();
    rctx.strokeStyle = '#171e24'; rctx.lineWidth = 2; rctx.stroke();
  }
  const ago = ((now - best.t) / 1000).toFixed(1);
  tip.textContent = `${ago} s ago${best.stress ? ' · stress on' : ''} — decision ${fmtUs(best.decide)}, start delay ${fmtUs(best.late)}`;
  tip.hidden = false;
  const scale = rtCanvas.getBoundingClientRect().width / W;
  const left = hx * scale;
  tip.style.left = `${Math.max(0, Math.min(left - tip.offsetWidth / 2, rtCanvas.getBoundingClientRect().width - tip.offsetWidth))}px`;
}

rtCanvas.addEventListener('mousemove', (e) => {
  const r = rtCanvas.getBoundingClientRect();
  rtHoverX = (e.clientX - r.left) * (rtCanvas.width / r.width);
  drawRt();
});
rtCanvas.addEventListener('mouseleave', () => { rtHoverX = null; drawRt(); });

$('stress').addEventListener('click', () => send({ cmd: 'stress', on: !rtStress }));
$('stress55').addEventListener('click', () => {
  burstAt = performance.now();
  send({ cmd: 'stress', on: true, prio: 55 });
});

$('story-close').addEventListener('click', () => { $('story').hidden = true; });

connect();
draw();
