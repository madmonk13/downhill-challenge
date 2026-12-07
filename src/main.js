import * as THREE from 'three';
import { Terrain, CHUNK_LEN, TRACK_HALF, animatePads } from './terrain.js';
import { buildSkier } from './skier.js';
import { SkierBody } from './physics.js';
import { Input } from './input.js';
import { UI } from './ui.js';
import { loadSave, writeSave, clearSave, defaultSave } from './save.js';
import { Mountains, Clouds, Spray } from './scenery.js';
import { Environment } from './environment.js';
import { HazardFx } from './effects.js';
import { Sfx } from './audio.js';
import { Tricks, TRICK_KEYS, TAP_MS } from './tricks.js';

const STEP = 1 / 120;
const UP = new THREE.Vector3(0, 1, 0);
const START_Z = -4; // the skier waits in the start gate here
const PUSH_OFF = 5; // m/s out of the gate
const COUNT_STEP = 0.6; // seconds per countdown beat
const CRASH_TIME = 2.2; // seconds to watch the wipeout before the results
const SHORT_RUN = 150; // crashing out before this many metres offers the steering setting
const CHASM_POINTS = 50;
const CRASH_TEXT = {
  tree: 'Timber!', igloo: 'Wipeout!', bear: 'Wipeout!', snowman: 'Wipeout!', penguin: 'Sorry!', chasm: 'Into the chasm!',
  trick: 'Bad landing!', snowball: 'Flattened!',
};

// ---------- renderer & scene ----------
const canvas = document.getElementById('game');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(62, 1, 0.1, 2500);

const hemi = new THREE.HemisphereLight(0xe2f2ff, 0xb4c6da, 1.7);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff3dd, 2.0);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
Object.assign(sun.shadow.camera, { left: -35, right: 35, top: 35, bottom: -35, near: 1, far: 220 });
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);
const SUN_DIST = 100; // how far up the light's direction the shadow-casting light sits

const mountains = new Mountains(scene);
const clouds = new Clouds(scene);
const env = new Environment(scene, { hemi, sun, clouds });
const spray = new Spray(scene);
const hazardFx = new HazardFx(scene, () => terrain);
const sfx = new Sfx();

// ---------- banners across the course: the start gate and your best distance ----------
function makeBanner(text, z, { bg = '#f5b81c', fg = '#5a3d00', lift = 6 } = {}) {
  const group = new THREE.Group();
  const hL = terrain.height(TRACK_HALF, z), hR = terrain.height(-TRACK_HALF, z);
  const top = Math.max(hL, hR, terrain.height(0, z)) + lift;
  const poleMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
  for (const [x, h] of [[TRACK_HALF, hL], [-TRACK_HALF, hR]]) {
    const len = top - h + 0.6;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, len, 6), poleMat);
    pole.position.set(x, h + len / 2, z);
    group.add(pole);
  }
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 64;
  const ctx = c.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1024, 64);
  ctx.fillStyle = fg;
  ctx.font = 'bold 44px Fredoka, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 512, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const banner = new THREE.Mesh(
    new THREE.PlaneGeometry(TRACK_HALF * 2, 3.2),
    new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }),
  );
  banner.position.set(0, top, z);
  banner.rotation.y = Math.PI; // readable when approached from behind
  group.add(banner);
  scene.add(group);
  return group;
}

function removeBanner(group) {
  if (!group) return;
  scene.remove(group);
  const seen = new Set();
  group.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry.dispose();
    if (seen.has(o.material)) return;
    seen.add(o.material);
    o.material.map?.dispose();
    o.material.dispose();
  });
}

let banners = [];
function placeBanners() {
  banners.forEach(removeBanner);
  banners = [makeBanner('JUST SKI  ·  START', 1, { bg: '#12304a', fg: '#ffffff', lift: 8 })];
  if (save.bestDistance >= 30) banners.push(makeBanner(`★  BEST ${Math.floor(save.bestDistance)} m  ★`, save.bestDistance));
}

// ---------- game state ----------
let save = loadSave();
let terrain = null;
const body = new SkierBody();
const tricks = new Tricks();
const skier = buildSkier();
skier.setColors(save.colors);
scene.add(skier.group);

const input = new Input(canvas);
input.setSensitivity(save.touchSensitivity);
let mode = 'menu'; // menu | ready | run | crash | results
let run = null;
let accumulator = 0;
let steerSmooth = 0;
let fovKick = 0; // brief FOV punch when a booster pad fires
let shake = 0; // camera shake from hits, decays to 0
let time = 0;
let countdown = 0; // seconds into the start countdown
let crashTimer = 0;

const ui = new UI({
  play: () => startCourse(),
  endRun: () => (mode === 'run' || mode === 'crash') && endRun(),
  pause: (on) => setPaused(on),
  colors: (colors) => {
    skier.setColors(colors);
    writeSave(save);
  },
  sensitivity: (k) => {
    input.setSensitivity(k);
    writeSave(save);
  },
  reset: () => {
    const { colors, touchSensitivity } = save; // resetting scores keeps the penguin's look and your controls
    clearSave();
    save = defaultSave();
    save.colors = colors;
    save.touchSensitivity = touchSensitivity;
    writeSave(save);
    newCourse();
    ui.showMenu(save);
  },
});

function newCourse() {
  if (terrain) terrain.dispose();
  terrain = new Terrain(scene, (Math.random() * 4294967296) >>> 0);
  terrain.update(0);
  body.reset();
  body.pos.set(0, terrain.height(0, START_Z), START_Z);
  skier.reset();
  spray.clear();
  placeBanners();
  updateSkierVisual(0, true);
  updateCamera(0, true);
}

function startCourse() {
  newCourse();
  run = { air: 0, tricks: 0, chasms: 0, maxZ: 0, still: 0, stagnant: 0, time: 0, score: 0 };
  tricks.reset();
  accumulator = 0;
  steerSmooth = 0;
  countdown = 0;
  mode = 'ready';
  ui.resetHud();
  ui.setMode('ready');
  ui.updateHud(run, body, save.best);
}

function go() {
  mode = 'run';
  body.vel.set(0, 0, PUSH_OFF);
  ui.setMode('run');
  sfx.count(true);
  ui.toast('Go!');
}

function score(r) {
  return Math.floor(Math.max(0, r.maxZ)) + r.air + r.tricks + r.chasms * CHASM_POINTS;
}

function endRun() {
  mode = 'results';
  const distance = Math.max(0, Math.floor(run.maxZ));
  const total = score(run);
  const newBest = total > save.best;
  save.runs += 1;
  if (newBest) save.best = total;
  save.bestDistance = Math.max(save.bestDistance, distance);
  writeSave(save);
  sfx.runEnd(newBest);
  ui.showResults({
    distance, air: run.air, tricks: run.tricks,
    chasms: run.chasms, chasmPoints: run.chasms * CHASM_POINTS, total, newBest,
    crash: body.crashed?.kind ?? null,
  }, save);
  if (body.crashed && distance < SHORT_RUN) ui.offerSettings(save); // not when the player ended it themselves
}

// ---------- pause ----------
let paused = false;
function setPaused(on) {
  if (on && (paused || mode !== 'run')) return;
  if (!on && !paused) return;
  paused = on;
  ui.showPause(on);
  if (!on) ui.setMode(mode); // bring back the in-run buttons
}
// leaving the app (switching tabs, locking the phone) pauses a run
document.addEventListener('visibilitychange', () => {
  if (document.hidden) setPaused(true);
});

// ---------- sound controls ----------
const muteBtn = document.getElementById('btn-mute');
const SPEAKER = '<path d="M3 9h4l5-4v14l-5-4H3z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>';
const SPEAKER_ON = `<svg viewBox="0 0 24 24" aria-hidden="true">${SPEAKER}<path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9.2 9.2 0 0 1 0 13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`;
const SPEAKER_OFF = `<svg viewBox="0 0 24 24" aria-hidden="true">${SPEAKER}<path d="M16 9l6 6M22 9l-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`;
function showMute() {
  muteBtn.innerHTML = sfx.muted ? SPEAKER_OFF : SPEAKER_ON;
  muteBtn.setAttribute('aria-label', sfx.muted ? 'Unmute sound' : 'Mute sound');
}
function toggleMute() {
  sfx.toggleMute();
  showMute();
}
muteBtn.onclick = toggleMute;
showMute();
// soft tick on menu buttons
document.addEventListener('click', (e) => {
  if (e.target.closest('button') && e.target.closest('.overlay')) sfx.click();
});

// Tricks are edge-triggered (a fresh press or swipe while airborne), so a key already held at
// take-off, like the tuck, never starts one by accident.
function requestTrick(dir) {
  if (mode === 'run' && body.airborne && !body.crashed) tricks.request(dir);
}
input.onSwipe = requestTrick;

// The arrow keys double as steering (←/→) and tuck (↓), so a trick is a quick tap, pressed while in
// the air and released within TAP_MS; holding the key just steers or tucks instead.
const trickPressedInAir = new Set();
input.onKeyUp = (code, heldMs) => {
  if (trickPressedInAir.delete(code) && heldMs <= TAP_MS) requestTrick(TRICK_KEYS[code]);
};

input.onKeyDown = (code) => {
  if (code === 'KeyM') return toggleMute();
  if (code === 'KeyP' || code === 'Escape') return setPaused(!paused);
  if (paused) return;
  if (TRICK_KEYS[code]) {
    if (mode === 'run' && body.airborne && !body.crashed) trickPressedInAir.add(code);
    return;
  }
  if ((mode === 'menu' || mode === 'results') && !ui.prefsOpen && !ui.helpOpen && (code === 'Enter' || code === 'Space')) startCourse();
};

// ---------- per-mode updates ----------

// 3, 2, 1, Go! The skier waits in the gate meanwhile.
function updateReady(dt) {
  const beat = Math.floor(countdown / COUNT_STEP);
  countdown += dt;
  const next = Math.floor(countdown / COUNT_STEP);
  if (next !== beat || countdown === dt) {
    if (next >= 3) return go();
    sfx.count(false);
    ui.toast(String(3 - next));
  }
}

function updateRun(dt) {
  const target = mode === 'run' ? input.steer() : 0;
  steerSmooth += (target - steerSmooth) * Math.min(1, dt * 10);
  const ctl = { steer: steerSmooth, tuck: mode === 'run' && input.tuck() };
  input.armSwipes(mode === 'run' && body.airborne && !body.crashed);
  accumulator += dt;
  while (accumulator >= STEP) {
    body.step(STEP, ctl, terrain);
    accumulator -= STEP;
    if (mode === 'run' && !body.crashed) updateTricks();
    if (body.landing && !body.crashed) onLanding(body.landing);
  }
  if (body.padHits) {
    body.padHits = 0;
    fovKick = 10;
    ui.toast('Boost!');
    sfx.pad();
  }
  for (const hit of body.snowmanHits) {
    hazardFx.smash(hit);
    sfx.smash(hit.speed);
    shake = Math.max(shake, 0.5);
  }
  body.snowmanHits.length = 0;
  for (const hit of body.obstacleHits) {
    hazardFx.obstacle(hit);
    sfx.thud(hit.obstacle.type === 'tree' ? 'tree' : 'snow', 1);
    if (hit.obstacle.type === 'bear') sfx.growl(1);
    shake = Math.max(shake, 0.55);
  }
  body.obstacleHits.length = 0;
  for (const hit of body.snowballHits) {
    hazardFx.snowball(hit);
    sfx.thud('snow', 1);
    sfx.smash(hit.vel.length());
    shake = Math.max(shake, 0.7);
  }
  body.snowballHits.length = 0;
  for (const hit of body.penguinHits) {
    sfx.squawk(true);
    hazardFx.knock(hit);
    shake = Math.max(shake, 0.4);
  }
  body.penguinHits.length = 0;
  for (const hit of body.birdHits) {
    hazardFx.birdHit(hit);
    sfx.birdHit(true);
    shake = Math.max(shake, 0.2);
    ui.toast('Bonk!');
  }
  body.birdHits.length = 0;

  if (mode === 'run') {
    if (body.crashed) return startCrash();
    checkChasms();
    run.time += dt;
    if (body.pos.z > run.maxZ + 0.25) {
      run.maxZ = body.pos.z;
      run.stagnant = 0;
    } else {
      run.stagnant += dt;
    }
    run.still = body.speed < 0.6 && !body.airborne ? run.still + dt : 0;
    run.score = score(run);
    ui.updateHud(run, body, save.best);
    // stuck: stopped dead, or shuffling about without getting anywhere
    if (run.time > 2 && (run.still > 2 || run.stagnant > 6)) endRun();
  } else {
    crashTimer += dt;
    if (crashTimer > CRASH_TIME) endRun();
  }
  terrain.update(body.pos.z);
  if (!body.crashed) spray.emit(body, dt);
}

function onTrick({ name, points, count }) {
  run.tricks += points;
  sfx.chime();
  ui.toast(count > 1 ? `${name} ×${count}! +${points}` : `${name}! +${points}`);
}

// Advance the trick in progress; touching down before it's done is a crash.
function updateTricks() {
  const done = tricks.update(STEP);
  if (done) onTrick(done);
  if (!body.touchdown) return;
  const landed = tricks.land();
  if (landed.finished) onTrick(landed.finished);
  if (landed.crashed) {
    body.crash('trick');
    shake = Math.max(shake, 0.6);
  }
}

function startCrash() {
  mode = 'crash';
  crashTimer = 0;
  tricks.cancel();
  crashCam.copy(camPos);
  const kind = body.crashed.kind;
  if (kind === 'chasm') sfx.fall();
  else sfx.crash();
  ui.toast(CRASH_TEXT[kind] || 'Wipeout!');
  ui.setMode('crash');
}

// A chasm counts as cleared once you're back on the snow beyond it, still on your skis.
function checkChasms() {
  if (!body.contact) return;
  const ci = Math.floor(body.pos.z / CHUNK_LEN);
  for (const c of [terrain.chasmFor(ci), terrain.chasmFor(ci - 1)]) {
    if (!c || c.cleared || body.pos.z < c.z1) continue;
    c.cleared = true;
    run.chasms++;
    sfx.chime();
    ui.toast(`Cleared! +${CHASM_POINTS}`);
  }
}

function onLanding({ impact, airTime }) {
  sfx.landing(impact);
  if (airTime > 1.2) {
    const bonus = Math.floor((airTime - 0.8) * 10);
    run.air += bonus;
    sfx.chime();
    ui.toast(impact > 12 ? `Hangtime! +${bonus}` : `Airtime +${bonus}`);
  } else if (impact > 12) {
    ui.toast('Oof!');
  } else if (airTime > 0.8) {
    ui.toast('Nice Landing!');
  }
}

// ---------- visuals ----------
const qTarget = new THREE.Quaternion();
const basis = new THREE.Matrix4();
const F = new THREE.Vector3(), U = new THREE.Vector3(), X = new THREE.Vector3(), Y = new THREE.Vector3();

function updateSkierVisual(dt, snap = false) {
  const p = body.pos;
  const g = terrain.standHeight(p.x, p.z);
  skier.group.position.set(p.x, Math.max(p.y, g), p.z);
  F.set(Math.sin(body.facing), 0, Math.cos(body.facing));
  if (body.airborne) {
    const vh = Math.hypot(body.vel.x, body.vel.z) || 1;
    const along = body.vel.x * F.x + body.vel.z * F.z >= 0 ? 1 : -1;
    F.y = THREE.MathUtils.clamp((body.vel.y / vh) * along, -0.7, 0.5) * 0.6; // skis stay flatter than the flight path
    F.normalize();
    X.crossVectors(UP, F).normalize();
    Y.crossVectors(F, X);
    basis.makeBasis(X, Y, F);
  } else {
    terrain.normal(p.x, p.z, U);
    X.crossVectors(U, F).normalize();
    F.crossVectors(X, U);
    basis.makeBasis(X, U, F);
  }
  qTarget.setFromRotationMatrix(basis);
  if (snap) skier.group.quaternion.copy(qTarget);
  else skier.group.quaternion.slerp(qTarget, 1 - Math.exp(-dt * 12));

  const active = mode === 'run' || mode === 'crash';
  skier.animate(dt, {
    steer: mode === 'run' ? steerSmooth : 0,
    airborne: active && body.airborne,
    tucked: mode === 'run' && body.tucked,
    crashed: !!body.crashed,
    speed: body.speed,
    trick: mode === 'run' && tricks.active
      ? { axis: tricks.current.axis, sign: tricks.current.sign, progress: tricks.progress }
      : null,
  });
}

const camPos = new THREE.Vector3();
const camLook = new THREE.Vector3();
const camTarget = new THREE.Vector3();
const lookTarget = new THREE.Vector3();
const crashCam = new THREE.Vector3();

let prefsShift = 0; // 0..1: how far the picture is nudged aside to clear the preferences panel

function updateCamera(dt, snap = false) {
  const p = body.pos;
  const fx = Math.sin(body.facing), fz = Math.cos(body.facing);
  if (mode === 'menu' && ui.prefsOpen) {
    // close-up, circling the penguin so every colour can be seen
    const a = time * 0.6;
    camTarget.set(p.x + Math.sin(a) * 4, p.y + 1.4, p.z + Math.cos(a) * 4);
    const gh = terrain.height(camTarget.x, camTarget.z) + 1;
    if (camTarget.y < gh) camTarget.y = gh;
    lookTarget.set(p.x, p.y + 0.8, p.z);
  } else if (mode === 'crash') {
    // stop where we were and watch the wipeout
    camTarget.copy(crashCam);
    lookTarget.set(p.x, p.y + 0.6, p.z);
  } else {
    let back, up, ahead, lookDrop;
    let yaw = 0;
    if (mode === 'run') {
      const sp = body.speed;
      back = 6.5 + Math.min(4, sp * 0.06);
      up = 2.6 + Math.min(2, sp * 0.03);
      ahead = 8;
      lookDrop = 0.5;
    } else if (mode === 'ready') {
      back = 6;
      up = 2.6;
      ahead = 16;
      lookDrop = -1;
    } else {
      back = 7.5;
      up = 3.2;
      ahead = 12;
      lookDrop = 0;
      yaw = Math.sin(time * 0.25) * 0.5;
    }
    // on the run the camera follows the direction of travel, not the skis, so carving doesn't swing it about
    const heading = mode === 'run' && Math.hypot(body.vel.x, body.vel.z) > 3 ? Math.atan2(body.vel.x, body.vel.z) : body.facing;
    const ox = Math.sin(heading + yaw), oz = Math.cos(heading + yaw);
    camTarget.set(p.x - ox * back, p.y + up, p.z - oz * back);
    const gh = terrain.height(camTarget.x, camTarget.z) + 1.5;
    if (camTarget.y < gh) camTarget.y = gh;
    lookTarget.set(p.x + ox * ahead, p.y + lookDrop, p.z + oz * ahead);
    if (mode !== 'run') lookTarget.set(p.x + fx * ahead, p.y + lookDrop, p.z + fz * ahead);
  }

  if (snap) {
    camPos.copy(camTarget);
    camLook.copy(lookTarget);
  } else {
    camPos.lerp(camTarget, 1 - Math.exp(-dt * 6));
    camLook.lerp(lookTarget, 1 - Math.exp(-dt * 8));
  }
  camera.position.copy(camPos);
  camera.lookAt(camLook);
  if (shake > 0) {
    shake = Math.max(0, shake - dt * 1.2);
    const a = shake * shake;
    camera.position.x += (Math.random() - 0.5) * a;
    camera.position.y += (Math.random() - 0.5) * a;
    camera.rotation.z += (Math.random() - 0.5) * a * 0.15;
  }

  fovKick = Math.max(0, fovKick - dt * 8);
  const fov = mode === 'run' ? 62 + Math.min(18, body.speed * 0.3) + fovKick : 62;
  if (Math.abs(camera.fov - fov) > 0.05) {
    camera.fov += (fov - camera.fov) * Math.min(1, dt * (fovKick > 0 ? 9 : 3));
    camera.updateProjectionMatrix();
  }

  // slide the picture clear of the preferences panel (right of it in landscape, below it in portrait)
  const want = mode === 'menu' && ui.prefsOpen ? 1 : 0;
  const shift = snap ? want : prefsShift + (want - prefsShift) * Math.min(1, dt * 6);
  if (Math.abs(shift - prefsShift) > 1e-3 || (snap && shift !== prefsShift)) {
    prefsShift = shift;
    const w = window.innerWidth, h = window.innerHeight;
    if (prefsShift < 1e-3) camera.clearViewOffset();
    else if (w >= h) camera.setViewOffset(w, h, -prefsShift * w * 0.2, 0, w, h);
    else camera.setViewOffset(w, h, 0, -prefsShift * h * 0.25, w, h);
  }

  sun.position.copy(p).addScaledVector(env.lightDir, SUN_DIST);
  sun.target.position.copy(p);
  mountains.follow(camera);
  clouds.update(dt, camera);
  env.update(dt, camera, renderer);
}

// ---------- loop ----------
// Resolution: at most 1.5 canvas pixels per CSS pixel. That's plenty for flat-shaded low-poly art
// and far fewer pixels than a phone's native 3x. If a run keeps dropping frames, watchFrameRate()
// trims it further (down to 75%, but never below one pixel per CSS pixel) for the rest of the visit.
const MAX_PIXEL_RATIO = 1.5;
const MIN_RES_SCALE = 0.75;
const SLOW_FRAME_MS = 20; // a typical frame slower than this (under 50 fps) over two 3 s stretches in a row trims the resolution
let resScale = 1;
const frameWatch = { times: [], total: 0, slow: 0 };
function pixelRatio() {
  const dpr = window.devicePixelRatio || 1;
  return Math.max(Math.min(1, dpr), Math.min(MAX_PIXEL_RATIO, dpr) * resScale);
}
// ms: time since the last frame. Uses the median of each stretch, so one-off stalls (building the
// next stretch of course, compiling a shader) don't count as slowness.
function watchFrameRate(ms) {
  if (ms > 250 || resScale <= MIN_RES_SCALE || run.time < 2) return;
  frameWatch.times.push(ms);
  frameWatch.total += ms;
  if (frameWatch.total < 3000) return;
  const typical = frameWatch.times.sort((a, b) => a - b)[frameWatch.times.length >> 1];
  frameWatch.times.length = 0;
  frameWatch.total = 0;
  frameWatch.slow = typical > SLOW_FRAME_MS ? frameWatch.slow + 1 : 0;
  if (frameWatch.slow < 2) return;
  frameWatch.slow = 0;
  resScale = Math.max(MIN_RES_SCALE, resScale - 0.125);
  resize();
}

let redrawPaused = true; // while paused the picture doesn't change, so it's drawn once, and again after a resize
function resize() {
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  redrawPaused = true;
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

let loader = document.getElementById('loader');
let last = performance.now();
const IDLE_FRAME_MS = 30; // the menu and results only need ~30fps behind the overlay
function frame(now) {
  requestAnimationFrame(frame);
  if ((paused || (mode === 'menu' || mode === 'results')) && now - last < IDLE_FRAME_MS) return;
  if (mode === 'run' && !paused && !document.hidden) watchFrameRate(now - last);
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (paused) {
    sfx.update({ running: false, speed: 0, contact: false, onIce: false, airborne: false, boosting: false });
    if (redrawPaused) renderer.render(scene, camera);
    redrawPaused = false;
    return;
  }
  time += dt;

  if (mode === 'ready') updateReady(dt);
  if (mode === 'run' || mode === 'crash') updateRun(dt);

  spray.update(dt);
  sfx.update({
    running: mode === 'run' && !body.crashed, speed: body.speed, contact: body.contact,
    onIce: body.onIce, airborne: body.airborne, boosting: false,
  });
  animatePads(dt);
  terrain.animate(dt);
  hazardFx.update(dt);
  updateSkierVisual(dt);
  updateCamera(dt);
  renderer.render(scene, camera);
  if (loader) {
    loader.classList.add('done'); // the first frame is up: fade the load screen out
    loader = null;
  }
}

newCourse();
ui.showMenu(save);
requestAnimationFrame(frame);

// handy for debugging from the console
window.__downhill = { renderer, get resScale() { return resScale; }, input, body, get mode() { return mode; }, get terrain() { return terrain; }, get save() { return save; }, get run() { return run; }, sfx, env };
