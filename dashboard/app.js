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
const trail = [];
const TRAIL_MAX = 600;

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
      env = msg;
      const el = $('conn');
      el.textContent = msg.source === 'qnx'
        ? 'Connected · decisions by QNX 8.0 safety monitor'
        : 'Connected · Mac simulator';
      $('freeze-btn').textContent = `Network lag: freeze ${freezeMs()} ms`;
      // On QNX only the operator console can clear a stop.
      $('reset').textContent = msg.source === 'qnx'
        ? 'Operator reset (on the QNX console)' : 'Operator reset';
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

function sendTarget(p) {
  if (p) send({ cmd: 'target', x: +p.x.toFixed(4), y: +p.y.toFixed(4) });
}

function setConn(on) {
  const el = $('conn');
  el.textContent = on ? 'Connected' : 'Disconnected';
  el.className = 'pill ' + (on ? 'pill-on' : 'pill-off');
}

// --------------------------------------------------------------- telemetry

function onState(s) {
  const wasStopped = state && state.stopped;
  state = s;
  if (!wasStopped || trail.length === 0) {
    const last = trail[trail.length - 1];
    if (!last || Math.hypot(last.x - s.x, last.y - s.y) > 1e-4) {
      trail.push({ x: s.x, y: s.y });
      if (trail.length > TRAIL_MAX) trail.shift();
    }
  }

  if (s.stopped) {
    const extra = s.reason === 'watchdog timeout' && s.silence_ms
      ? ` (${s.silence_ms.toFixed(1)} ms of silence)` : '';
    const why = REASON_TEXT[s.reason] ? ` ${REASON_TEXT[s.reason]}.` : '';
    const who = env && env.source === 'qnx'
      ? 'until the operator types r + Enter in the QNX operator console'
      : 'until operator reset';
    setStatus('stop', 'SAFE STOP', `Reason: ${s.reason}${extra}.${why} Probe lifted; motion latched off ${who}.`);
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
  $('reset').disabled = !s.stopped;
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
  $('force-val').textContent = `${f.toFixed(1)} N / limit ${env.max_force.toFixed(1)} N`;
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

  // Trail.
  if (trail.length > 1) {
    ctx.beginPath();
    trail.forEach((p, i) => {
      const q = toPx(p);
      i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y);
    });
    ctx.strokeStyle = 'rgba(47, 179, 138, 0.45)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // Target.
  if (state.has_target) {
    const t = toPx({ x: state.tx, y: state.ty });
    ctx.strokeStyle = '#5aa9e6';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(t.x - 9, t.y); ctx.lineTo(t.x + 9, t.y);
    ctx.moveTo(t.x, t.y - 9); ctx.lineTo(t.x, t.y + 9);
    ctx.stroke();
  }

  // Tip.
  const p = toPx(state);
  const color = state.stopped ? '#e5534b' : state.holding ? '#f0a33a' : '#2fb38a';
  if (state.stopped) {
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
  const v = { x: state.x + state.vx * 8, y: state.y + state.vy * 8 };
  const vp = toPx(v);
  ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(vp.x, vp.y);
  ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.stroke();
}

// --------------------------------------------------------- planner: mouse

let mouseTarget = null;
canvas.addEventListener('mousemove', (e) => {
  if (!env || mode !== 'mouse') return;
  const r = canvas.getBoundingClientRect();
  const px = (e.clientX - r.left) * (canvas.width / r.width);
  const py = (e.clientY - r.top) * (canvas.height / r.height);
  mouseTarget = toWorld(px, py);
});
canvas.addEventListener('mouseleave', () => { mouseTarget = null; });

// ------------------------------------------------------ planner: autopilot

// A simple "AI" planner that orbits a safe region. The "with error" variant
// lets its orbit drift toward the no-go zone, as a planning bug would.
let autoStart = 0;
function autopilotTarget(drift) {
  const t = (performance.now() - autoStart) / 1000;
  let cx = 2.8, cy = 2.8;
  if (drift) {
    const k = Math.min(1, t / 20);  // Drifts over about 20 s.
    cx += k * 2.2; cy += k * 2.2;
  }
  const r = 1.8, w = (2 * Math.PI) / 8;
  return { x: cx + r * Math.cos(w * t), y: cy + r * Math.sin(w * t) };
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
let handTarget = null;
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
        numHands: 1,
      });
    }
    await ensureCamera();
    cameraMsg('Show one hand; your index fingertip is the target');
  } catch (err) {
    cameraMsg(`Hand tracking unavailable: ${err.message || err}. Try Mouse mode.`);
  }
}

function stopHand() {
  handTarget = null;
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
  if (res.landmarks && res.landmarks.length) {
    const lm = res.landmarks[0];
    for (const p of lm) {
      octx.fillStyle = 'rgba(90, 169, 230, 0.8)';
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
    handTarget = {
      x: env.min_x + u * (env.max_x - env.min_x),
      y: env.min_y + v * (env.max_y - env.min_y),
    };
    if (!attention.on) cameraMsg('');
  } else {
    handTarget = null;  // No hand: stop sending, controller will hold.
    if (!attention.on) cameraMsg('No hand detected: holding');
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
  if (mode === 'mouse') sendTarget(mouseTarget);
  else if (mode === 'hand') sendTarget(handTarget);
  else if (mode === 'auto') sendTarget(autopilotTarget(false));
  else if (mode === 'drift') sendTarget(autopilotTarget(true));
}, 33);

// ----------------------------------------------------------------- controls

const hints = {
  mouse: 'Move the mouse over the patient. The probe follows, within the limits.',
  hand: 'Your index fingertip steers the probe, as a remote sonographer would. Hide your hand and the arm holds still.',
  auto: 'An AI auto-scan sweeps the probe in circles over a safe area on its own.',
  drift: 'The AI has a planning bug: its sweep slowly drifts toward the surgical wound.',
};

document.querySelectorAll('.segmented button').forEach((b) => {
  b.addEventListener('click', () => {
    mode = b.dataset.mode;
    document.querySelectorAll('.segmented button').forEach((o) => {
      o.classList.toggle('active', o === b);
      o.setAttribute('aria-checked', o === b ? 'true' : 'false');
    });
    $('mode-hint').textContent = hints[mode];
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

$('att-toggle').addEventListener('change', (e) => {
  if (env && env.attention_required) { e.target.checked = true; return; }
  if (e.target.checked) startAttention(); else stopAttention();
});
$('att-download').addEventListener('click', downloadAttentionLog);

$('reset').addEventListener('click', () => {
  send({ cmd: 'reset' });
  trail.length = 0;
  autoStart = performance.now();  // Restart the autopilot's plan.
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

function rtOnState(s) {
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
  btn.textContent = s.stress
    ? `Stop the stress (${Math.ceil(s.stress_left)} s left)`
    : 'Stress the CPU (60 s)';
  $('rt-load').textContent = s.stress
    ? `${s.stress_threads} threads${s.stress_low_prio ? ' · prio 5' : ''}` : 'off';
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

$('story-close').addEventListener('click', () => { $('story').hidden = true; });

connect();
draw();
