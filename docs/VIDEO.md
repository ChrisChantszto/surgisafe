# Recording the demo video

Everything you need to record the hackathon video, start to finish: the
setup, how to lay out your screen, then each scene with what to click, what
should appear, and what to say. The target length is **2:50** (the limit is
3:00). Record each scene as its own clip and join them in iMovie; then a
mistake costs one scene, not the whole take.

---

## 1. Set up (about 10 minutes, before recording)

1. Quit heavy apps (Docker Desktop's window may stay closed, but Docker
   must run). Turn on **Do Not Disturb**. Plug in the charger.
2. Open **four terminals** in the project folder and run one command in each:

   Terminal A, the QNX virtual machine (leave it running; you don't film it):

   ```bash
   make qnx-boot
   ```

   Terminal B, QNX in charge (wait until terminal A shows the QNX login prompt).
   This is the **QNX terminal** you film. It ends in the operator console:

   ```bash
   make qnx-live
   ```

   Terminal C, the MuJoCo 3D robots:

   ```bash
   make mujoco PORT=8088
   ```

   Terminal D, spare (for the final README scene, nothing to run).

3. Open **Chrome** at http://localhost:8088. Check:
   - the header says *decisions by QNX 8.0 safety monitor*;
   - **Robot arms → Two arms (both hands)** is selected;
   - the **Load at priority 55 (2 s)** button is visible (it only appears on QNX).
4. Make the QNX terminal readable: **Cmd +** three or four times, dark
   theme. Clear it with **Cmd K** before each scene so the new lines stand out.
5. Allow the camera in Chrome once (click **Hand gestures**, accept the
   prompt, then go back to **AI auto-scan**). Sit facing a window or lamp:
   the face and hand trackers need light on your face.
6. Do one practice run of the whole list below without recording.

## 2. Screen layout

```
┌───────────────────────────────────────┬──────────────────────────┐
│                                       │                          │
│   Chrome: dashboard                   │   MuJoCo window          │
│   http://localhost:8088               │   (two arms, patient)    │
│                                       │                          │
│   ~60% of the width, full height      ├──────────────────────────┤
│   zoom 90% (Cmd -) so the canvas and  │   QNX terminal (B)       │
│   the right-hand cards both fit       │   make qnx-live          │
│                                       │   big font, ~12 lines    │
│                                       │                          │
└───────────────────────────────────────┴──────────────────────────┘
```

- Hide the Dock (**Cmd Option D**) and close other windows: nothing else
  should show.
- In Chrome, hide the bookmarks bar (**Cmd Shift B**) and the scenario
  banner (**Hide** link) to leave more room.
- Scene 9 (README) is full-screen Chrome on the GitHub page.

## 3. Recording

- **Cmd Shift 5 → Record Entire Screen → Options → your microphone.** Stop
  with the ■ button in the menu bar.
- Or record the screen silently and the voice afterwards in iMovie
  (**Record voiceover**): easier to get the timing right.
- Between scenes the arms are usually stopped. Restart them off-camera:
  click **Request restart** in Chrome, then type `r` + Enter in the QNX
  terminal, wait for the 3-second countdown.
- If an unexpected stop appears (an emulator hiccup), restart and record
  the scene again. It's normal under QEMU.

---

## 4. Scenes

Each scene says where to start, what to do, what you should see, and the
words to say. The words are about 150 per minute: read slowly.

### Scene 0 · Title card (0:00–0:05)

Made in iMovie, no recording: *"SurgiSafe-RT — a QNX 8.0 safety monitor for
an AI-guided ultrasound robot"*. No voice, or say the title.

### Scene 1 · The problem (0:05–0:20)

- **Start:** two arms, **AI auto-scan** running, both arms moving in MuJoCo.
- **Do:** nothing; let it run. Maybe move the cursor over the MuJoCo arms.
- **Say:**
  > "These two robot arms scan a patient with ultrasound. They're steered
  > by a doctor in another city, or by an AI. Either one can be wrong. So
  > who decides if a move is safe? Here, QNX does."

### Scene 2 · How it works (0:20–0:40)

- **Start:** same as scene 1, still running.
- **Do:** circle the header (*decisions by QNX 8.0 safety monitor*) with the
  cursor, then the QNX terminal, then the **Moves approved** counter going up.
- **Say:**
  > "Every ten milliseconds the controller asks a small QNX 8.0 process,
  > the safety monitor, for permission, using QNX message passing. It checks
  > nine rules: the wound, speed, force, the gap between the arms, and
  > more. It runs at a higher priority than anything else, and no arm moves
  > without its reply."

### Scene 3 · Both hands (0:40–0:55)

- **Start:** two arms, click **Hand gestures (camera AI)**.
- **Do:** raise both hands to the camera, left hand on the left half,
  right hand on the right half; move them slowly. Each arm follows one hand.
  If tracking is shaky, use the mouse instead (Shift + mouse moves the
  right arm).
- **See:** the two arms follow your hands on the dashboard and in MuJoCo.
- **Say:**
  > "A remote sonographer steers both arms with their hands, tracked by the
  > webcam right in the browser. The arms follow, but only within the
  > limits QNX allows."

### Scene 4 · Too much force, then a safe restart (0:55–1:20)

- **Start:** hand gestures or mouse, arms running. Clear the QNX terminal.
- **Do:**
  1. Steer the left arm into the pink scan site and keep pushing; watch the
     force bar fill up.
  2. Above 5 N: the status turns red **SAFE STOP**, both arms stop, the probe
     lifts in MuJoCo. Point at the QNX terminal line
     `CONTACT FORCE … N: SAFE_STOP (left arm)`.
  3. Click **Request restart** in Chrome. The QNX terminal shows the request.
  4. Type `r` + Enter in the QNX terminal. **RESTARTING IN 3 s** counts down
     on the dashboard, in the terminal and on the robots' lamps (amber).
- **Say:**
  > "The probe may touch the skin, but if it presses harder than five
  > newtons, QNX stops both arms, and they stay stopped. The web page can
  > only ask for a restart. The operator confirms it at the QNX console,
  > and a three-second countdown warns everyone before the arms move."

### Scene 5 · An AI with a bug (1:20–1:35)

- **Start:** two arms running. Clear the QNX terminal.
- **Do:** click **AI auto-scan with a bug**. The arms drift towards each
  other. (Cut the waiting in the edit if it takes long.)
- **See:** **SAFE STOP**, the keep-out rings touch, the QNX terminal shows
  `arm collision: SAFE_STOP`.
- **Say:**
  > "Now the AI has a bug: it drives the two arms into each other. QNX
  > refuses the move before they're closer than five centimetres."

### Scene 6 · The controller crashes (1:35–1:50)

- **Start:** restart off-camera, **AI auto-scan** running. Clear the QNX
  terminal.
- **Do:** click **Crash the controller**. Point at the terminal line
  `WATCHDOG TIMEOUT: SAFE_STOP, reacted … ms after the deadline`.
- **Say:**
  > "If the controller crashes, or the network freezes, nothing arrives at
  > all. A QNX timer notices the silence and stops the arms on its own,
  > here, a few milliseconds after the deadline."

### Scene 7 · The operator must be watching (1:50–2:10)

- **Start:** restart off-camera, **AI auto-scan** running. Tick **The arm may
  move only while the operator watches the screen**. Wait for the
  attention state to show you're watching.
- **Do:**
  1. Turn your head away for about 1 s: **HOLD** with a countdown, arms pause.
  2. Look back: arms continue.
  3. Turn away for more than 3 s: **SAFE STOP** `operator inattentive`.
- **Say:**
  > "The operator has to be watching. When I look away, the arms hold. If I
  > don't look back within three seconds, QNX stops them, like driver
  > monitoring in a car. Blinks and eye closure are logged for fatigue
  > research, but never steer the arm."
- **After:** untick the checkbox before the next scene.

### Scene 8 · Why QNX: the priority test (2:10–2:35)

This is the most important scene. Practise it twice.

- **Start:** restart off-camera, **AI auto-scan** running. Scroll the right
  column so the **Real-time proof** card is fully visible. Clear the QNX
  terminal.
- **Do:**
  1. Click **Load at priority 5 (60 s)**. The arms keep moving; the
     timing bar stays short. Wait 3–4 s, click it again to stop the load.
  2. Click **Load at priority 55 (2 s)**. The canvas shows **CONTROLLER
     STARVED**; about 2 s later, **SAFE STOP** `watchdog timeout`.
  3. Point at the big number **QNX reaction after a missed deadline**, and
     at the terminal line `reacted … ms after the deadline`.
- **Say:**
  > "Why QNX? A heavy load at priority five sits below everything: nothing
  > changes. Now the same load at priority fifty-five: above the
  > controller, below the safety monitor. The controller starves
  > completely, but QNX still runs the monitor, and it stops the arms just
  > milliseconds after the deadline. QNX sacrifices the controller, never
  > the safety layer."

### Scene 9 · Proof and close (2:35–2:50)

- **Start:** full-screen Chrome at github.com/ChrisChantszto/surgisafe.
- **Do:** scroll slowly to the **Where QNX is used** table, then the results.
- **Say:**
  > "It's built with the QNX SDP 8.0 toolchain and runs on QNX 8.0 in
  > QEMU. Ninety-one tests and every fault scenario pass on QNX, and its
  > median reaction to a missed deadline is about three milliseconds. Next
  > step: real hardware. AI proposes, QNX decides."
- End card in iMovie: the GitHub link.

---

## 5. Editing and upload checklist

- [ ] Total length under **3:00** (aim for 2:50).
- [ ] Zoom in (iMovie **Crop → Ken Burns**) on the QNX terminal whenever it
      prints a `SAFE_STOP` line: in scenes 4, 5, 6 and 8.
- [ ] No copyrighted music; iMovie's soundtracks or nothing.
- [ ] Upload to YouTube as **Public**, then open the link in a private
      window to check it plays.
- [ ] Put timestamps in the Devpost description, for example:
      *"0:20 QNX message passing · 1:35 watchdog stop · 2:10 priority A/B
      test and reaction time"*.

## 6. If something goes wrong

| Problem | Fix |
|---|---|
| Dashboard says *simulator*, not QNX | You opened port 8080. Use http://localhost:8088 |
| No **Load at priority 55** button | Same: you're not on the QNX gateway |
| Arms don't move after a stop | Request restart, then `r` + Enter in the QNX terminal (not the MuJoCo terminal) |
| MuJoCo window frozen | Ctrl C in terminal C, run `make mujoco PORT=8088` again |
| `make qnx-live` says connection refused | QNX hasn't finished booting; wait for the login prompt in terminal A |
| Stray stop mid-scene | Emulator hiccup under QEMU. Restart and record again |
| Face or hand tracking doesn't react | More light on your face; use the mouse for scene 3 |
| The dashboard reloads by itself | It loaded new code after a restart; just wait |
