// ---------------------------------------------------------------------------
// src/cs3d/main.js
// The map explorer at aim4.io/<map>: stream the pack, light it with the map's
// own sun, and hand the operator a fly camera (default) or a walking body
// (F). Everything heavier than that (demo playback, weapons, bots) is
// CS3D-PLAN territory and lands in engine3d, not here.
// ---------------------------------------------------------------------------

import './cs3d.css';
import * as THREE from 'three/webgpu';
import { cs3dMapForPath, cs3dMap, CS3D_MAPS } from '../../shared/cs3d/maps.js';
import { cameraYawFromSource, sceneToSource, sourceToScene, sourceYawFromCamera } from '../../shared/sim3d/units.js';
import { EYE_STAND } from '../../shared/sim3d/constants.js';
import { MapPack, assetBase } from './mapLoader.js';
import { MapLighting } from './sky.js';
import { installGrade } from './grade.js';
import { createLook, createMapRenderer, loadPostLut, LIGHT_KEYS, LOOK_DEFAULTS, MAP_LOOK, setupBloom } from './look.js';
import { patchWebGPUPartialAttributeUpload, patchNodeMaterialTypeLookup, patchSharedBatchShaders, patchFrameSubmits, patchStaticRefresh, patchGlslDepthLoad, patchShadowPassClear, patchKeepBackgroundNode, patchAsyncPipelines, patchBuildBudget, patchSharedLightsNode, patchNodeTypeMemo, patchFastNodeChildren, patchNodeBuilderLookups } from './threePatches.js';
import { raiseGpuLimits } from './gpuLimits.js';
import { Player } from './player.js';
import { Controls } from './controls.js';
import { Hud } from './hud.js';
import { createPracticeMatch, defaultPistol } from './practiceMatch.js';
import { DuelMode, isDuelId } from './duelMode.js';
import { createMatchHud } from './matchHud.js';
import { practiceRadarFrame } from './practiceRadarFrame.js';
import { FpsView } from './fpsView.js';
import { DemoView } from './demoView.js';
import { DemoNades } from './demoNades.js';
import { sharedPlayerModels, liveBodies } from './playerModels.js';
import { BodyShadows, showBody } from './bodyShadows.js';
import { SunShadowLookup } from './sunShadowLookup.js';
import { LiveBody } from './liveBody.js';
import { createBuyMenu } from './buyMenu.js';
import { createPauseMenu } from './pauseMenu.js';
import { placeThirdPersonCamera } from './thirdPerson.js';
import { deathCamPose } from './deathCam.js';
import { DamageIndicator } from './damageIndicator.js';
import { armorCovers } from './soundEvents.js';
import { eyeHeight } from './duelHitboxes.js';
import { mountCrosshair } from './crosshairOverlay.js';
import {
  ViewModelAssets,
  ViewModel,
  createViewModelPass,
  muzzleToWorldView,
  VIEWMODEL_ENV_INTENSITY,
  VIEWMODEL_SUN,
  VIEWMODEL_MAP_LIGHT
} from './viewModel.js';
import { createViewModelTuner } from './vmTuner.js';
import { SunTracker, loadShadowMask } from './sunlight.js';
import { Projectiles } from './projectiles.js';
import { DroppedWeapons, dropRelease } from './droppedWeapons.js';
import { NadeEffects, HE_RADIUS, HE_DAMAGE } from './nadeEffects.js';
import { ThrowControl } from './throwing.js';
import { perfectJumpThrowState } from '../../shared/sim3d/grenade.js';
import { Interactives } from './interactives.js';
import { Shooting } from './shooting.js';
import { BulletAssets } from './bulletPack.js';
import { Decals } from './decals.js';
import { Tracers } from './tracers.js';
import { MuzzleSprites } from './muzzleSprites.js';
import {
  createRecoilState,
  fireRecoil,
  updateRecoil,
  updateRecoilIndex,
  aimPunch,
  cameraPunch,
  resetRecoil,
  applyHitFlinch
} from '../../shared/sim3d/recoil.js';
import {
  createAccuracyState,
  updateAccuracy,
  addFireInaccuracy,
  getInaccuracy,
  getSpread,
  getSpreadSeed,
  sampleCone,
  bulletDirection,
  resetAccuracy
} from '../../shared/sim3d/inaccuracy.js';
import { sharedSettings, volumeFor, VIEWMODEL_FOV_MIN, VIEWMODEL_FOV_MAX } from '../core/SettingsManager.js';
import { SmokeVolumePass } from './smokeVolumes.js';
import { AmbientOcclusionPass } from './ambientOcclusion.js';
import { DynamicLights, muzzleFlash } from './dynamicLights.js';
import { clearSpot } from './clearSpot.js';
import { practiceBackbuffer } from './practiceDisplay.js';
import { createPerfFlags, displayHzHint } from './perfToggles.js';
import { cycleSpawnIndex, formatSpawnChat } from './practiceSpawn.js';
import { sourceVFovFromHFov } from '../utils/MathUtils.js';
import { loadDemoBytes, loadDemoFile, demoFromLoadedRound } from './demoData.js';
import { PracticeBots } from './practiceBots.js';
import { BloodSpray } from './blood.js';
import { flinchPunch, bloodMagnitude, bleedTraces, ragdollImpulse } from '../../shared/sim3d/flinch.js';
import { bindImportRound, gameLabel } from './practiceImport.js';
import { nextCamMode, cycleLive, spectateTargetId, parseSpectateTarget } from './practiceCam.js';
import { fetchDemos, fetchDemoPackage, fetchDemo, fetchRoundMeta, fetchRoundTicks } from '../replays/api.js';
import { createXrayPass, xrayIconList } from './xray.js';
import { createShaderWarmup } from './shaderWarmup.js';
import { PracticeAudio, occlusionShare } from './practiceAudio.js';
import { accuracyMode, createScope, cycleScope, dropScope, lensBlur, lensUp, scopeAfterShot, scopeLookScale, scopedHFov, scopedSpeed, stepScope } from './practiceScope.js';
import { createRayWorld } from './rayWorld.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { viewModelWeaponName } from '../replays/viewer/equipmentIcons.js';
import { EntitlementManager } from '../lib/entitlements.js';
import { CAP } from '../../shared/entitlements/keys.js';
import { PLAN_NAMES } from '../../shared/entitlements/catalogue.js';

const params = new URLSearchParams(location.search);
const map = cs3dMapForPath(location.pathname) || cs3dMap(params.get('map')) || null;
const canvas = document.getElementById('c3-canvas');
const uiRoot = document.getElementById('c3-ui');

if (!map) {
  uiRoot.innerHTML = `<div class="c3-err" style="pointer-events:auto">Unknown map. Try ${CS3D_MAPS.map((m) => `<a href="/${m.bareRoute === false ? 'de_' : ''}${m.slug}">${m.slug}</a>`).join(', ')}.</div>`;
  throw new Error('cs3d: no map in URL');
}
document.title = `${map.name} - AIM4.io`;

// ---- may this account open a map? ------------------------------------------
// The explorer is its own document (cs3d.html), so the site's route gate cannot
// reach it: /dust2 is a navigation away from the SPA, not a view inside it.
// This is the same question the Map Practice cards ask, asked again at the URL
// the cards point at, because a locked card is not a gate on a link anyone can
// type or bookmark.
//
// It is a PRODUCT gate and not a security boundary, and it is worth being plain
// about that: the map packs are served straight off a public CDN bucket with no
// token on them, so the geometry is fetchable by anyone who knows a pack URL
// whatever this says. What the check buys is that a free account is told what
// unlocks map practice instead of being dropped into a feature it has not paid
// for. If the packs ever have to be private, that has to happen at the bucket.
//
// There is no AuthManager in this document and no way to sign in from it, so
// the manager is built without one: the session token comes from the same
// Supabase client `../replays/api.js` reads, and one answer at boot is the
// whole of what a gate on a page load needs.
const entitlements = new EntitlementManager(null);

/**
 * The locked screen, in place of the explorer.
 *
 * The controls go with it. They are bound to the canvas at module scope, and
 * left alone a click anywhere outside the box would take pointer lock over a
 * black screen and hide the cursor the reader needs to reach the link.
 */
function showMapPracticeLock() {
  controls.setEnabled(false);
  const tier = entitlements.requiredPlan(CAP.AIM_MAP_PRACTICE);
  const label = entitlements.label(CAP.AIM_MAP_PRACTICE);
  const message = tier
    ? `${label} is available on ${PLAN_NAMES[tier] || tier}.`
    : `${label} is not available.`;
  uiRoot.innerHTML = `<div class="c3-err" style="pointer-events:auto">
    <p>${message}</p>
    <p><a href="/account/subscription">Upgrade</a></p>
    <p><a href="/map-practice">Back to Map Practice</a></p>
  </div>`;
}

/**
 * True when the explorer may boot.
 *
 * A missing answer is not a refusal. /api/me returns 200 for a signed-out
 * visitor, so the only way to get nothing back is the backend being down or
 * unreachable, and that is not an entitlement decision (the same reasoning
 * src/lib/meteredFeature.js applies to a failed consume call). Locking a
 * paying customer out of the whole page over a network blip costs more than
 * one unmetered visit to assets that are public anyway.
 */
async function mapPracticeAllowed() {
  const state = await entitlements.refresh();
  return !state || entitlements.can(CAP.AIM_MAP_PRACTICE);
}

const importUis = [];
let camMode = 'T';
let spectateKey = null;
/** Spectate follows the selected player's eyes until you leave spectate. */
let spectateEyes = true;
let skipNadeHurt = false;

// ---- renderer / scene ------------------------------------------------------
// The account's settings: viewmodel, crosshair, sensitivity, and the 3D
// renderer's own (graphics3d), shared with the trainer and the replay viewer.
const vmSettings = sharedSettings();
// WebGPU, with three's built-in WebGL2 fallback when the browser has no
// adapter (`forceWebGL` also forces it for A/B testing via ?webgl=1). The
// whole island imports from 'three/webgpu'. GLTF addons are pointed at that
// same build in build/build.mjs so loaders and mixers share one Mesh/Vector3.
const forceWebGL = params.get('webgl') === '1';
// No MSAA unless asked for (`?msaa=1`, or `r_msaa 1`, which is remembered in
// settings.graphics3d). It was a fifth of the frame on Dust 2 at 1080p, for
// edges nobody needs smoothed.
const msaaBoot = params.has('msaa') ? params.get('msaa') === '1' : vmSettings.data.graphics3d?.msaa === true;
/** Filled from the adapter before init (gpuLimits.js). */
const requiredLimits = {};
const renderer = new THREE.WebGPURenderer({
  canvas,
  antialias: msaaBoot,
  powerPreference: 'high-performance',
  forceWebGL,
  requiredLimits
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
// Khronos PBR Neutral, not ACES: ACES crushes saturation in the highlights,
// which turned CS2's blue skies and warm stone into pale grey. src/cs3d/grade.js
// then wraps Neutral in the contrast and saturation the game's post-processing
// applies, once the renderer's node library exists (after init()).
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.0;
const shadows = params.get('shadows') !== '0' && vmSettings.data.graphics3d?.shadows !== false;
renderer.shadowMap.enabled = shadows;
// The WebGPU build does not export the WebGL filter constants; its backend
// picks its own soft filtering, so only set this when the constant exists.
if (THREE.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
// Units, not metres: near 4u; far 120k u covers the largest map, its 3D
// skybox drawn ×16, and the sky dome. (near 1 → 4 buys back most of the
// depth precision that far range costs.)
// 90 is CS2 / Source horizontal FOV (4:3). Three.js wants the vertical that
// produces, same as the trainer's hFov slider. Passing 90 through raw made
// the world much wider than the game.
const camera = new THREE.PerspectiveCamera(
  sourceVFovFromHFov(90),
  window.innerWidth / window.innerHeight,
  4,
  120000
);
camera.rotation.order = 'YXZ';
scene.add(camera);

const player = new Player(camera);

// ---- scope and sound -----------------------------------------------------------
// The held weapon's zoom (practiceScope.js): FOV, lens, the bolt rifle dropping
// out for its bolt, and the scoped speed, look speed and accuracy table.
const scope = createScope();
/** The player's own horizontal FOV at the hip, from the trainer's setting. */
let hipHFov = 90;
// The game's own sounds, from the replay viewer's engine (practiceAudio.js),
// at the trainer's game volume. Browsers start audio only from a gesture: the
// click that takes the mouse, or any key.
const sound = new PracticeAudio({ volume: () => volumeFor(vmSettings.data, 'game') });
for (const type of ['pointerdown', 'keydown']) {
  window.addEventListener(type, () => sound.wake(), { capture: true, passive: true });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) sound.pause();
});

// ---- recoil ------------------------------------------------------------------
// The spray pattern, the aim punch and the cone, all out of shared/sim3d — the
// same generator CS2 runs, seeded from the same per-weapon numbers the pack
// carries. Nothing about where a bullet goes is decided in this file; it only
// asks, and hands the answers to the camera and the tracer.
const recoilState = createRecoilState();
const accuracyState = createAccuracyState();
/**
 * The shot counter that seeds the cone.
 *
 * CS2 derives it from the command number so the client and the server draw the
 * same bullet; there is no server here, so it is just a count. Only its low
 * byte is used either way (shared/sim3d/inaccuracy.js).
 */
let shotSeed = 0;
/** Degrees, [pitch, yaw, roll]: what the bullets take, and what the camera takes. */
const _aim = [0, 0, 0];
const _cam = [0, 0, 0];

// What a bullet leaves behind: the game's own impact decals and its tracer
// streak, one pack for both (scripts/cs3d-decals.mjs).
const bulletAssets = new BulletAssets();
bulletAssets.load();
const decals = new Decals({ assets: bulletAssets, getPack: () => pack });
const tracers = new Tracers({ assets: bulletAssets, camera });
// The fire at the barrel: on the world for a gun seen from outside (the duel
// bots, your own in third person), in the viewmodel pass for your own.
const muzzleWorld = new MuzzleSprites({ assets: bulletAssets, space: 'world' });
const _vmMuzzle = new THREE.Vector3();
/** One flash on the world at a SOURCE-frame muzzle. */
function worldMuzzleFlash(at, weapon) {
  if (!at) return;
  const [x, y, z] = sourceToScene(at.x, at.y, at.z);
  muzzleWorld.fire(weapon, new THREE.Vector3(x, y, z));
}

let lighting = null;
let mapRenderer = null;

// ---- shader warm-up --------------------------------------------------------
// The map's shaders are built behind the boot screen, a few batches a frame,
// each frame drawing only the batches being built (shaderWarmup.js, as the
// replay viewer does). Drawn live instead, every load frame drew the whole
// map as well: on Cache 3.8 s of the load, and the screen lifted on a map
// still filling in for ten seconds after.
/** Longest the screen waits on shaders once everything has downloaded. */
const WARM_MAX_MS = 20000;
let warm = null;
let warmDone = false;
let warmSettledAt = 0;
let packLoaded = false;
/** Whether the warm-up has drawn its one whole frame yet (see stepWarm). */
let warmPreviewed = false;

// ---- weapon warm-up ----------------------------------------------------------
// A weapon's materials are built the first time anything draws them: shader
// generation on the main thread, then the GPU's compile, and no frame until
// both are done. Left to play, that was a hitch the first time each grenade
// came out (and the first time each one flew, in its world model). So every
// weapon in hand without a buy is drawn once ahead of time, behind both
// cameras, through the same materials the real ones get (playerModels
// `viewMaterial` for the first-person gun, `dressProp` for a thrown or dropped
// one), in the one whole frame the boot screen hides (stepWarm). The replay
// viewer does the same per round (view3d warmRoundWeapons).
//
// Bought guns are not in it: that would download every weapon model on load.

/** The grenades, the knife, the bomb and both sides' starting pistols. */
const WARM_KIT = ['hegrenade', 'flashbang', 'smokegrenade', 'molotov', 'incgrenade', 'decoy', 'knife', 'c4', 'glock', 'usp_silencer', 'hkp2000'];
/** Weapons already drawn once. */
const warmedWeapons = new Set();
/** Copies waiting for the next frame, `{ world, view }`; renderPasses puts them in and takes them out. */
let pendingDecoys = null;
/** The copies in the frame being drawn, or null. */
let liveDecoys = null;
/** The first-person copies are in their pass this frame: it draws even with the hands hidden. */
let viewDecoys = false;
/** The kit's copies are queued (or could not be): the boot's whole frame may go. */
let weaponWarmQueued = false;

/** warmWeapons calls still loading their models. */
let weaponWarmsLoading = 0;

async function warmWeapons(names) {
  const fresh = [...new Set(names)].filter((n) => n && !warmedWeapons.has(n) && vmAssets.stats?.(n)?.file);
  if (!fresh.length) return;
  for (const n of fresh) warmedWeapons.add(n);
  weaponWarmsLoading++;
  try {
    await vmAssets.preload(fresh);
  } finally {
    weaponWarmsLoading--;
  }
  const world = new THREE.Group();
  const view = new THREE.Group();
  world.name = view.name = 'weapon-warmup';
  for (const name of fresh) {
    const template = vmAssets.models.get(name);
    if (!template) continue;
    const prop = cloneSkinned(template);
    playerModels.dressProp(prop);
    world.add(prop);
    const fp = cloneSkinned(template);
    fp.traverse((o) => {
      if (o.isMesh && o.material && !Array.isArray(o.material)) o.material = playerModels.viewMaterial(o.material) || o.material;
    });
    view.add(fp);
  }
  // Behind both cameras. Nothing in a weapon is frustum culled (the pack
  // turns it off), so every mesh is drawn and no pixel of one lands.
  world.position.set(0, 0, 4096);
  view.position.set(0, 0, 1000);
  // A batch still waiting for its frame takes these in with it.
  if (pendingDecoys) {
    for (const c of [...world.children]) pendingDecoys.world.add(c);
    for (const c of [...view.children]) pendingDecoys.view.add(c);
  } else pendingDecoys = { world, view };
}

function warmPasses() {
  if (mapRenderer) mapRenderer.warm(camera);
  else renderer.render(scene, camera);
}

/** One warm-up frame; lifts the boot screen when the map is built. */
function stepWarm(now) {
  // Lifted some other way (a load error): back to real frames.
  if (hud.booted) {
    warmDone = true;
    return;
  }
  const settled = packLoaded && pack?.materials?.settled !== false;
  if (settled && !warmSettledAt) warmSettledAt = now;
  // The warm-up paces its own frames; the per-frame build cap would leave
  // batches it counts as built unbuilt (threePatches.js patchBuildBudget).
  const budget = renderer._cs3dBuildBudget;
  const cap = budget?.ms;
  if (budget) budget.ms = Infinity;
  let left;
  try {
    left = warm.step({ all: settled });
  } finally {
    if (budget) budget.ms = cap;
  }
  if (!settled) return;
  // One whole frame early, once the gun is in: the passes the warm-up never draws
  // (gun, gloves, body and sun shadows, occlusion, the composite) create
  // their pipelines there, compiled off-thread like the map's while the
  // map's shaders are still being built. Left to the frame that lifts the
  // screen, they compiled in place and froze the first second of play (1.4 s
  // on Cache); in place here, they froze the warm-up instead.
  if (!warmPreviewed && viewModel.ready && viewModel.weaponModel && weaponWarmQueued) {
    warmPreviewed = true;
    const pipes = renderer._cs3dAsyncPipelines;
    if (pipes) pipes.everything = true;
    try {
      lighting?.markShadowDirty();
      renderFrame();
      // The weapon warm-up's copies sit out a frame until the sun's shadow has
      // been drawn once (renderPasses); that was the frame just now, so they
      // go in a second one here and compile off-thread with the rest.
      if (pendingDecoys) renderFrame();
    } finally {
      if (pipes) pipes.everything = false;
    }
  }
  const total = warm.built + left;
  hud.setBootStage(Math.round((100 * warm.built) / Math.max(1, total)), `shaders ${warm.built} / ${total}`);
  // And their pipelines, which compile on the GPU's own threads meanwhile.
  const compiling = renderer._cs3dAsyncPipelines?.pending > 0;
  if ((left === 0 && !compiling) || now - warmSettledAt > WARM_MAX_MS) {
    warmDone = true;
    // The sun's cached shadow map was drawn with only the warm-up's batches.
    lighting?.markShadowDirty();
    // One whole frame still behind the screen: the warm-up drew no gun, no
    // bodies, no bloom or composite, and their first frame would otherwise
    // be the first thing seen.
    renderFrame();
    // The screen lifts once the GPU has drawn that frame, not as it is sent:
    // a pipeline it meets for the first time (a late shadow variant, the gun
    // when it loaded after the early frame) compiles before the frame can
    // show, and seen, that was the first 0.8 s of play hanging (Cache).
    const lift = () => {
      if (!hud.booted) hud.finishBoot();
    };
    const drawn = renderer.backend?.device?.queue?.onSubmittedWorkDone?.();
    if (drawn) Promise.race([drawn, new Promise((r) => setTimeout(r, 3000))]).then(lift, lift);
    else lift();
  }
}
let bloomPass = { render: (d) => d(), resize() {}, enabled: false, setActive() {} };
let pauseMenu = null;
/** One GPU submit per frame (threePatches.js); null on WebGL or before init(). */
let frameSubmits = null;
/** The players' shadows on the map and on each other (bodyShadows.js); null if it could not be built. */
let bodyShadows = null;
/** The map's sun shadow, read by the first-person gun and arms (sunShadowLookup.js); null without a renderer. */
let sunLookup = null;
/** The volumetric smoke pass, for its shadow on the map (smokeVolumes.js `renderShadows`); null until a map is up. */
let smokeVolumes = null;
/** Contact darkening from the frame's depth (ambientOcclusion.js). */
let aoPass = null;
const _shadowCasters = [];
let perf = null;
let xray = null;
let _xraySubjects = [];
/** Arrow Down: no HUD, crosshair, chat, or viewmodel. */
let cleanView = false;
const passStamp = { sky: 0, world: 0, bloom: 0, vm: 0, shadowDirty: 0 };
// ---- UI --------------------------------------------------------------------
const controls = new Controls(canvas, player, {
  onLock: (locked) => {
    if (
      !locked &&
      !buyMenu.open &&
      !matchHud?.chatOpen &&
      !vmTuner?.open &&
      !pauseMenu?.open &&
      // A finished duel match has its own screen to click.
      !duel?.matchOver
    ) {
      pauseMenu?.openMenu();
    }
    hud.setLocked(locked);
    if (locked) {
      pauseMenu?.close();
      matchHud?.closeChat();
    }
    // Losing the mouse mid-hold must not leave a pin pulled: the button-up
    // that would have thrown it never arrives.
    if (!locked) throwControl.cancel();
  },
  onToggleMode: () => {
    player.setMode(player.mode === 'fly' ? 'walk' : 'fly');
    hud.setMode(player.mode, thirdPerson);
  },
  onSpawn: () => spawnAt(null, { cycle: true }),
  // Digits: demo POV when a demo is loaded, otherwise weapon slots 1-4.
  onDigit: (n) => {
    if (camMode === 'spectate' && demoView.active) {
      const slot = (n + 9) % 10;
      if (demoView.liveSlots().includes(slot)) {
        spectateKey = spectateTargetId('demo', slot);
        spectateEyes = true;
        followSpectateTarget();
      }
      return;
    }
    if (n >= 1 && n <= 4) equipSlot(n);
  },
  // Mouse. Holding a gun: fire while held for an automatic weapon, once per
  // click otherwise. Holding a grenade: the buttons mean something else
  // entirely — press pulls the pin, the combination sets the strength, and the
  // throw is on the way UP (src/cs3d/throwing.js).
  onAttack: (button, down) => {
    attackHeld[button] = down;
    if (camMode === 'spectate') {
      if (down && controls.locked) cycleSpectate(button === 'secondary' ? -1 : 1);
      return;
    }
    if (controls.locked && player.mode === 'walk' && !thirdPerson && throwControl.active) {
      throwControl.button(button, down);
      return;
    }
    if (down) tryAttack(button);
  },
  onPlayPause: () => demoView.togglePlay(),
  onStep: (d) => demoView.step(d),
  onRound: (d) => demoView.shiftRound(d),
  onSpeed: () => setCamMode(nextCamMode(camMode)),
  onPlaceBot: () => placePracticeBot(false),
  onBoostBot: () => placePracticeBot(true),
  onDeleteBot: () => deleteAimedBot(),
  onRoundKey: (act) => {
    if (!demoView?.active) return false;
    onPlayback(act);
    return true;
  },
  onSkipNades: () => skipThrownNades(),
  onXray: () => xray?.toggle(),
  // Tap Q: next weapon in the explorer's pocket. Hold Q: full radar overview.
  onWeaponHold: (down) => handleWeaponHold(down),
  // B: the buy menu. It needs the mouse, so opening it gives the pointer back
  // and closing it takes the lock again.
  onBuy: () => buyMenu.toggle(),
  // R: magazine swap. Empty mag also starts this after the last round.
  onReload: () => tryReload(),
  // E: the game's `+use`. Opens and shuts the doors the map actually has.
  // A dropped gun under the look ray is the same key, after a miss on doors.
  onUse: () => {
    camera.getWorldDirection(_useDir);
    const eye = player.mode === 'walk' ? player.eye(_useEye) : _useEye.copy(camera.position);
    const srcEye = { x: eye.x, y: -eye.z, z: eye.y };
    const srcDir = { x: _useDir.x, y: -_useDir.z, z: _useDir.y };
    const used = interactives.use(srcEye, srcDir);
    if (used) {
      hud.setThrow(null);
      return;
    }
    const drop = dropped.tryUse(srcEye, srcDir);
    if (drop) takeDropped(drop, { replace: true });
  },
  onDropWeapon: () => dropHeldWeapon(),
  // it needs the cursor, so it drops the pointer lock while it is up.
  onCancel: () => {
    if (matchHud?.chatOpen) {
      matchHud.closeChat();
      return;
    }
    if (buyMenu.open) {
      buyMenu.close();
      return;
    }
    if (vmTuner.open) {
      vmTuner.close();
      return;
    }
    pauseMenu?.handleEsc();
  },
  onChat: () => {
    buyMenu.close();
    vmTuner.close();
    matchHud?.openChat();
  },
  onToggleHud: () => {
    cleanView = !cleanView;
    uiRoot.classList.toggle('is-clean-view', cleanView);
  }
});
let thirdPerson = false;
const match = createPracticeMatch({ side: 'T' });
// A jump's take-off is a footstep; a landing is as loud as the fall was fast.
player.onJump = () => {
  if (!match.dead) sound.jump(lastSide);
};
player.onLand = (fallSpeed) => {
  if (!match.dead) sound.land(fallSpeed);
};
let _chatRelock = false;
let _respawnAt = 0;
let _deathDropped = false;
const hud = new Hud(uiRoot, {
  map,
  sens: controls.sens,
  onSensitivity: (v) => controls.setSensitivity(v),
  onImportMount: mountImport
});
xray = createXrayPass({ renderer, scene, parent: uiRoot });
const buyMenu = createBuyMenu({
  root: uiRoot,
  getSide: () => lastSide,
  // The header switch is the only way to change sides once you are walking:
  // 1 / 2 are weapon slots then, not spawns. It changes the hands and the agent
  // model with the list, because being a CT is what it means.
  onSide: (s) => {
    setCamMode(s);
    match.givePracticeKit();
    if (match.held) equipWeapon(match.held, { draw: false });
  },
  getHeld: () => player.weapon,
  // Only a loaded pack can say a weapon is missing from it. Before it lands
  // (or without one at all) nothing is marked, because nothing is known.
  has: (name) => !vmAssets.ready || !!vmAssets.stats(name),
  onPick: (name) => {
    const r = match.buy(name);
    if (!r.ok) {
      matchHud.echo((r.reason || 'cannot buy').replace(/_/g, ' '));
      return false;
    }
    equipWeapon(r.name);
    return true;
  },
  onToggle: (open) => {
    if (open) matchHud.closeChat();
    hud.setPanelOpen(open || matchHud.chatOpen || pauseMenu?.open);
    if (open) controls.exitLock();
    else if (!matchHud.chatOpen && !pauseMenu?.open) controls.requestLock();
  }
});
const matchHud = createMatchHud({
  root: uiRoot,
  map,
  match,
  hooks: {
    onChatToggle: (open) => {
      hud.setPanelOpen(open || buyMenu.open || pauseMenu?.open);
      if (open) {
        _chatRelock = controls.locked;
        controls.exitLock();
      } else if (_chatRelock && !pauseMenu?.open) {
        _chatRelock = false;
        controls.requestLock();
      }
    },
    onEquip: (name) => equipWeapon(name),
    onReload: () => playReloadAnim(),
    onSide: (side) => {
      spawnCursor = -1;
      setCamMode(side);
    },
    onCamMode: (mode) => setCamMode(mode),
    onPlayback: (act) => onPlayback(act),
    onNoclip: () => {
      player.setMode(player.mode === 'fly' ? 'walk' : 'fly');
      hud.setMode(player.mode, thirdPerson);
    },
    onWalk: () => {
      player.setMode('walk');
      hud.setMode(player.mode, thirdPerson);
    },
    onSetpos: (x, y, z) => {
      const [sx, sy, sz] = sourceToScene(x, y, z);
      player.teleport(new THREE.Vector3(sx, sy, sz), player.yaw, player.pitch);
    },
    onGetpos: () => {
      const p = player.mode === 'walk' ? player.feet : camera.position;
      const s = sceneToSource(p.x, player.mode === 'walk' ? p.y : p.y - 64, p.z);
      const yaw = sourceYawFromCamera(player.yaw);
      const pitch = -player.pitch * (180 / Math.PI);
      return `setpos ${s[0].toFixed(2)} ${s[1].toFixed(2)} ${s[2].toFixed(2)}; setang ${pitch.toFixed(2)} ${yaw.toFixed(2)} 0`;
    },
    onSetang: (pitch, yaw) => {
      player.yaw = cameraYawFromSource(yaw);
      player.pitch = -pitch * (Math.PI / 180);
      player.syncCamera();
    },
    onRespawn: () => {
      _respawnAt = 0;
      _deathDropped = false;
      match.respawn();
      spawnAt();
    },
    onDied: () => onLocalDeath(),
    onRestart: () => {
      _respawnAt = 0;
      _deathDropped = false;
      lastSide = match.side;
      if (match.held) equipWeapon(match.held, { draw: false });
      spawnAt(match.side);
    },
    onShowPos: (on) => uiRoot.classList.toggle('is-showpos', !!on),
    onDebugSun: () => hud.toggleGrade(),
    onDebugViewmodel: () => vmTuner.toggle(),
    onDebugInspect: () => {
      inspectOn = !inspectOn;
      if (!inspectOn) hud.setInspect(null);
      inspectAt = 0;
    },
    onDebugTooltips: () => hud.toggleHelp(),
    onCommand: (cmd, args) => perf?.command(cmd, args) ?? null
  }
});
hud.setLocked(false);
hud.setMode(player.mode);
hud.setWeapon(player.weapon, player.maxSpeed);

// The flat view. Reads `pack` and `lighting` through getters because both
// are filled in by boot(), long after the key is bound. Esc menu toggles it.
const fpsView = new FpsView({
  scene,
  renderer,
  getPack: () => pack,
  getLighting: () => lighting,
  onChange: (on) => {
    hud.setFpsView(on);
    pauseMenu?.syncTools?.();
    if (!on) applyPerf();
  }
});

// ---- demo playback ---------------------------------------------------------
// Drop an .aim4replay (the compact package the local parser and the library
// both use) onto the page to watch it on this map: the game's agent models
// when the players pack is present (placeholder bodies otherwise), every
// grenade, and 1-0 for any player's POV. Rejected when the package is for a
// different map — the geometry under the ticks would be nonsense.
//
// The players pack (scripts/cs3d-models.mjs) is fetched once the map's own
// manifest is in, so it never competes with the first tiles; a body created
// before it lands is a placeholder until the next frame after it does.
const playerModels = sharedPlayerModels();
const blood = new BloodSpray({ camera });
const practiceBots = new PracticeBots({
  playerModels,
  getRoot: () => pack?.world || null,
  onDied: (bot) => dropBotGear(bot),
  onHit: ({ bot, point, dir, damage, group, armor, helmet, blast }) => {
    // The game's own flinch for where it landed and which side it came from.
    if (!blast && dir) bot?.body?.flinchFrom?.({ hitgroup: group, fromYaw: Math.atan2(-dir.y, -dir.x) * (180 / Math.PI) });
    if (blast && (Number(armor) || 0) > 0) return;
    if (!point) return;
    blood.spawn({
      point,
      dir,
      magnitude: bloodMagnitude({ damage, armor, hitgroup: group, helmet }),
      damage
    });
    if (blast) return;
    bleedOnWorld({ point, dir, damage });
    if (group === 'head' && helmet) blood.helmet({ point, dir });
  }
});

/**
 * What a bullet through a player leaves on the world behind them: the game's
 * TraceBleed. A few rays on along the bullet (shared/sim3d/flinch.js
 * bleedTraces), and one of the game's `Blood` decals where each finds a wall
 * within reach. Source frame.
 */
function bleedOnWorld({ point, dir, damage }) {
  const world = shooting.world;
  if (!world || !point || !dir) return;
  for (const ray of bleedTraces(point, dir, damage)) {
    const hit = world.trace(ray.from, ray.to);
    if (hit) decals.add({ point: hit.point, normal: hit.normal, dir: ray.dir, group: 'Blood' });
  }
}

// ---- viewmodel -------------------------------------------------------------
// The hands and the weapon in them (src/cs3d/viewModel.js), over the pack
// scripts/cs3d-weapons.mjs builds: the agents' own first-person arms on the
// game's viewmodel rig, its draw / idle / shoot / swing clips, and the weapon
// models. Shown in first-person walk mode and in a demo POV; hidden while
// flying or in third person, where there is nothing to hold it.
const vmAssets = new ViewModelAssets();
const viewModel = new ViewModel(vmAssets);
const vmPass = createViewModelPass(renderer);
vmPass.scene.add(viewModel.group);
const muzzleView = new MuzzleSprites({ assets: bulletAssets, space: 'view', overlay: true }).attach(vmPass.scene);
// Whether the player is standing in the sun. Drives the viewmodel's key light
// and how much sky it reflects; see sunlight.js.
const sunTracker = new SunTracker();
const _sunAsk = new THREE.Vector3();
// Hand, FOV and the hand offsets are account settings, shared with the trainer
// and synced to the profile (vmSettings, above).
const applyVmSettings = () => {
  const vm = vmSettings.data.viewmodel || {};
  viewModel.applySettings(vm);
  vmPass.setFov(Math.min(VIEWMODEL_FOV_MAX, Math.max(VIEWMODEL_FOV_MIN, Number(vm.fov) || VIEWMODEL_FOV_MAX)));
};
/**
 * Trainer backbuffer: native window, or the stored size (4:3 / custom)
 * stretched to the viewport the way Engine.applyResolution does.
 */
function applyPracticeDisplay() {
  const s = vmSettings.activeSettings();
  const displayW = window.innerWidth;
  const displayH = window.innerHeight;
  const { width: w, height: h, pixelRatio } = practiceBackbuffer(
    s,
    displayW,
    displayH,
    window.devicePixelRatio || 1
  );
  renderer.setPixelRatio(perf?.flags.dpr ?? pixelRatio);
  renderer.setSize(w, h, false);
  canvas.style.width = `${displayW}px`;
  canvas.style.height = `${displayH}px`;
  camera.aspect = w / Math.max(1, h);
  hipHFov = Number(s.hFov) || 90;
  camera.fov = sourceVFovFromHFov(scopedHFov(hipHFov, scope));
  camera.updateProjectionMatrix();
  mapRenderer?.resize();
  xray?.resize();
  vmPass.resize(w, h);
  lighting?.resize();
}

/**
 * Push the Y-console `r_*` flags into the live renderer.
 *
 * The flat view owns materials, tone mapping and shadows while it is on, so
 * those three stay out of this path until it is toggled off.
 */
function applyPerf() {
  if (!perf) return;
  const f = perf.flags;
  if (!f.profile) hud.setProfile(null);
  // `r_msaa` is remembered as a setting, so the replay viewer and the next
  // visit here pick it up. It takes effect on the next load: a renderer's
  // antialiasing is fixed when it is created.
  if ((vmSettings.data.graphics3d?.msaa === true) !== Boolean(f.msaa)) {
    vmSettings.update((d) => {
      d.graphics3d = { ...(d.graphics3d || {}), msaa: Boolean(f.msaa) };
    });
  }
  applyPracticeDisplay();
  if (fpsView.enabled) return;
  bloomPass.setActive?.(f.bloom);
  if (aoPass) aoPass.on = f.ao !== false;
  lighting?.setShadowUpdates?.(f.shadows);
  if (f.shadows) lighting?.markShadowDirty();
  pack?.setShadowKeep?.(f.shadows);
  pack?.materials?.setSimple(f.simple);
  // Bundles ride on the static path (threePatches.js patchStaticRefresh).
  const statics = renderer._cs3dStaticRefresh;
  if (statics) statics.enabled = f.staticRefresh;
  if (statics && pack?.bundling !== (f.bundles && f.staticRefresh)) pack?.setBundles?.(f.bundles && f.staticRefresh);
}
const bootBuf = practiceBackbuffer(
  vmSettings.activeSettings(),
  window.innerWidth,
  window.innerHeight,
  window.devicePixelRatio || 1
);
perf = createPerfFlags(
  {
    msaa: msaaBoot,
    dpr: bootBuf.pixelRatio,
    bloom: params.get('bloom') !== '0',
    shadows,
    shadowBodies: true,
    ao: params.get('ao') !== '0' && vmSettings.data.graphics3d?.ao !== false,
    simple: false,
    skyPass: true,
    profile: params.get('r_profile') === '1' || params.get('profile') === '1'
  },
  () => applyPerf()
);
applyVmSettings();
applyPracticeDisplay();
vmSettings.onChange(() => {
  applyVmSettings();
  applyPracticeDisplay();
  sound.setVolume();
});
const xhair = mountCrosshair(uiRoot, { settings: vmSettings, scaleToResolution: true });
// U opens the same settings as live sliders (src/cs3d/vmTuner.js).
const vmTuner = createViewModelTuner({ viewModel, vmPass, settings: vmSettings, apply: applyVmSettings });
pauseMenu = createPauseMenu({
  root: uiRoot,
  settings: vmSettings,
  crosshair: xhair.crosshair,
  getFlatView: () => fpsView.enabled,
  getThirdPerson: () => thirdPerson,
  onFlatView: () => fpsView.toggle(),
  onThirdPerson: () => {
    thirdPerson = !thirdPerson;
    hud.setMode(player.mode, thirdPerson);
  },
  onToggle: (open) => {
    if (open) {
      buyMenu.close();
      vmTuner.close();
      matchHud.closeChat();
      controls.exitLock();
    }
    hud.setPanelOpen(open || buyMenu.open || matchHud.chatOpen);
  },
  onResume: () => controls.requestLock(),
  getDuel: () => duel,
  onDuels: (act, size) => {
    if (act === 'start') duel.start(size);
    else if (act === 'next') duel.skip();
    else if (act === 'stop') duel.stop();
    if (act === 'stop') return;
    pauseMenu.close();
    controls.requestLock();
  },
  onImportMount: mountImport,
  // Controls read the same store, so there is nothing to copy across; only
  // the sensitivity box in the corner has to be told.
  onLookSync: () => {
    const input = uiRoot.querySelector('.c3-sens input');
    if (input) input.value = vmSettings.data.sensitivity;
  }
});

/**
 * 1 / 2 / 3, the game's slots, and 4 for utility. The draw animation and its
 * lockout come free.
 *
 * 4 cycles the six grenades rather than opening a sub-slot: the explorer has
 * no inventory to hold one of each, and cycling is the fastest way to get from
 * a smoke lineup to the molotov that follows it.
 */
const attackHeld = { primary: false, secondary: false };
let held = match.held;

// ---- utility ----------------------------------------------------------------
// The throw state machine (pin, charge, release), the projectiles it puts in
// the world, and what they leave behind. See src/cs3d/throwing.js for what the
// mouse buttons mean and why.
const nadeEffects = new NadeEffects({
  getCollider: () => pack?.collider || null,
  getMovers: () => interactives.movers,
  // A CS2 smoke takes the thrower's side: sandy for T, pale blue for CT.
  getSide: () => lastSide,
  // The fire and blast sprites are camera-facing and alpha-blended, so their
  // batches have to know where the camera is to sort back to front; the smoke
  // volume uses it to flip its cull face when someone walks into a cloud.
  camera
});
// Muzzle flashes, fire, blasts: what lights the map and the players for a
// moment (dynamicLights.js).
const dynamicLights = new DynamicLights({
  getCollider: () => pack?.collider || null,
  getMovers: () => interactives.movers
});
dynamicLights.addSource((push, lights) => nadeEffects.pushLights(push, lights));
// The game's own smoke and fire sheets (scripts/cs3d-fx.mjs). Shared by every
// map, so it is fetched once here rather than per pack. Effects thrown before
// it lands still simulate; they start drawing the frame it arrives.
nadeEffects
  .loadFx(`${assetBase()}/fx`)
  .catch((e) => console.warn('cs3d: grenade fx pack unavailable, utility will not draw', e));
// The map's doors, vents and glass (src/cs3d/interactives.js). Optional: a pack
// without interactives.json simply has none.
const interactives = new Interactives({
  getPack: () => pack,
  onWorldChanged: () => lighting?.markShadowDirty()
});
// Bullets: the trace, what it penetrates and what that leaves of it
// (shared/sim3d/penetration.js over the map's own surface table).
let _shotClearAt = 0;
const shooting = new Shooting({
  getWeapon: () => vmAssets.stats?.(held) || null,
  interactives,
  // The wallbang inspector — entry-to-exit lines through the geometry — is a
  // diagnostic, not part of the picture, and it does not belong on screen
  // beside a real tracer. `?traces=1` puts it back.
  traces: params.get('traces') === '1',
  // A practice dummy or a duel bot, whichever the round reaches first.
  hitTargets: (from, to) => nearestTarget(practiceBots.hitTargets(from, to), duel.hitTargets(from, to)),
  // Every surface the round touched, in order, so the wall gets a hole and the
  // streak knows where it ended.
  onImpact: ({ point, normal, surface, dir }) => {
    decals.add({ point, normal, surface, dir });
    // The surface's own impact sound, a little off the wall on the side the
    // bullet came from, so the wall itself is not in the way of hearing it.
    if (point) {
      const n = normal && Number.isFinite(normal.x) ? normal : { x: 0, y: 0, z: 0 };
      sound.impact(surface, sceneAt({ x: point.x + n.x * 4, y: point.y + n.y * 4, z: point.z + n.z * 4 }));
    }
  },
  onShot: (shot) => {
    hud.setShot(shot);
    _shotClearAt = performance.now() + 2500;
    for (const h of shot.hits || []) {
      if (isDuelId(h.id)) {
        duel.takeHit({ id: h.id, damage: h.damage, armor: h.armor || 0, group: h.group, point: h.point, dir: shot.dir });
        continue;
      }
      const dummy = practiceBots.list.find((b) => b.id === h.id);
      const left = practiceBots.takeHit({
        id: h.id,
        damage: h.damage,
        group: h.group,
        point: h.point,
        dir: shot.dir,
        armor: h.armor || 0,
        helmet: !!h.helmet
      });
      // What the shooter hears when a bullet lands: the dink, the thud, the kill.
      if (dummy?.origin) {
        sound.hitGiven(
          { head: h.group === 'head', armor: armorCovers(h.group, { armor: h.armor || 0, helmet: !!h.helmet }), kill: !(left > 0) },
          sceneAt(dummy.origin)
        );
      }
    }
  }
});

const projectiles = new Projectiles({
  assets: vmAssets,
  // A grenade that hits a window, a vent or a pane of glass smashes it and
  // carries on through at a fraction of its speed instead of bouncing off.
  onBounce: ({ type, pos, vel, sim }) => {
    const through = interactives.grenadeHit(pos, vel)?.vel || null;
    // A pane it went through is glass breaking, not a bounce.
    if (!through) sound.bounce(sim, type, sceneAt(pos), Math.hypot(vel.x, vel.y, vel.z), performance.now() / 1000);
    return through;
  },
  onDetonate: ({ type, pos, normal, vel }) => {
    sound.blast(type, sceneAt(pos));
    nadeEffects.spawn({ type, pos, normal, vel, side: lastSide });
    // An HE breaks the vents and glass in its radius and shoves the doors —
    // the same detonation, two behaviours, because a door has no prop_data to
    // damage. A molotov deliberately does neither (shared/sim3d/interactives.js).
    if (type === 'hegrenade' && !skipNadeHurt) {
      const stats = vmAssets.stats?.('hegrenade');
      const radius = stats?.range || HE_RADIUS;
      const maxDmg = stats?.damage || HE_DAMAGE;
      interactives.blast(pos, radius, maxDmg);
      practiceBots.blast(pos, radius, maxDmg);
      const eye = player.mode === 'walk' ? player.eye(_heEye) : _heEye.copy(camera.position);
      const src = sceneToSource(eye.x, eye.y, eye.z);
      const dist = Math.hypot(pos.x - src[0], pos.y - src[1], pos.z - src[2]);
      if (dist < radius && !match.god && !match.dead) {
        const dmg = maxDmg * (1 - dist / radius);
        const punch = flinchPunch({ blast: true, damage: dmg, armor: 0 });
        applyHitFlinch(recoilState, punch, { replacePitch: true });
        liveBody.applyFlinch(punch);
        const dir = { x: src[0] - pos.x, y: src[1] - pos.y, z: src[2] - pos.z };
        blood.spawn({
          point: { x: src[0], y: src[1], z: src[2] },
          dir,
          magnitude: bloodMagnitude({ damage: dmg }),
          damage: dmg
        });
        if (match.hurt(dmg) <= 0) {
          const impulse = ragdollImpulse(dir, dmg);
          const [fx, fy, fz] = sourceToScene(impulse.x, impulse.y, impulse.z);
          const [hx, hy, hz] = sourceToScene(src[0], src[1], src[2]);
          liveBody.startRagdoll({ force: { x: fx, y: fy, z: fz }, hitPos: { x: hx, y: hy, z: hz } });
          _lastHitFrom = null;
          onLocalDeath();
        }
      }
    }
    // A flashbang you can see blinds you. The eye and the look direction are
    // the camera's, so this is honest in third person and in fly mode too.
    if (type === 'flashbang') {
      camera.getWorldDirection(_flashDir);
      nadeEffects.applyFlash(pos, camera.position, _flashDir, performance.now() / 1000);
    }
  }
});
const dropped = new DroppedWeapons({ assets: vmAssets });
// Duels V2 (src/cs3d/duelMode.js): you against 1, 2 or 3 bots, set up from a
// clean duel in a real round. Esc > Duels, or `?duels=1` (2, 3) to start one.
const duel = new DuelMode({
  map,
  player,
  match,
  playerModels,
  getRoot: () => pack?.world || null,
  nadeEffects,
  interactives,
  decals,
  tracers,
  sound,
  blood,
  bleed: (hit) => bleedOnWorld(hit),
  uiRoot,
  muzzleFlash: (at, weapon, eye) => {
    muzzleFlash(dynamicLights, at, weapon, eye);
    worldMuzzleFlash(at, weapon);
  },
  weaponStats: (name) => vmAssets.stats?.(name) || null,
  ready: () => packLoaded && !!pack?.collider && !!vmAssets.ready,
  clearWorld: () => {
    decals.clear();
    tracers.clear();
    muzzleWorld.clear();
    nadeEffects.clear();
    dropped.clear();
  },
  placePlayer: (you) => placeDuelPlayer(you),
  hurtPlayer: (hit) => hurtByDuelBot(hit),
  heldWeapon: () => held,
  scoped: () => scope.level > 0,
  // The match screen needs the mouse; its buttons give it back.
  onMatchOver: () => controls.exitLock(),
  requestLock: () => controls.requestLock(),
  onBotDied: (bot) => dropBotGear(bot),
  onChange: () => pauseMenu?.syncDuels?.(),
  // Your own body for either side, built before the first death needs it.
  prewarm: () => liveBody.prepare(['T', 'CT']),
  // Whole frames are being drawn (the boot screen's shader warm-up is over).
  drawing: () => warmDone,
  /** A weapon warm-up is loading or waiting for its frame (duelMode holds a duel's start for it). */
  warmPending: () => weaponWarmsLoading > 0 || !!pendingDecoys,
  /** Resolves once the GPU has finished everything sent so far, compiles included. */
  gpuIdle: () => renderer.backend?.device?.queue?.onSubmittedWorkDone?.() ?? Promise.resolve(),
  warmWeapons: (names) => {
    // Their shots' sounds too: a sample not decoded when its shot comes is
    // skipped, so a bot's first shots with a gun you had not held were silent.
    sound.preload(names);
    warmWeapons(names).catch((e) => console.warn('cs3d: weapon warm-up failed', e));
  }
});
const _flashDir = new THREE.Vector3();
const _useDir = new THREE.Vector3();
const _useEye = new THREE.Vector3();
const throwControl = new ThrowControl({
  jumpState: () => ({
    secondsSinceJump: player.jumpAge,
    jumpHeldOnGround: player.onGround && player.input.jump
  }),
  onThrow: ({ type, strength, perfectJumpThrow }) => {
    const eye = player.eye(_throwEye);
    const live = { x: player.vel.x, y: -player.vel.z, z: player.vel.y };
    const perfect = !!(perfectJumpThrow && player.jumpAge < Infinity);
    const latch = perfect ? perfectJumpThrowState({ eye: player.jumpEye, vel: player.jumpVel }) : null;
    projectiles.spawn({
      type,
      // Perfect jumpthrow: fly from the jump+throw-together spawn (6 ticks
      // into the jump), not the ground eye and not wherever a late-in-window
      // release has risen to.
      eye: latch ? latch.eye : { x: eye.x, y: -eye.z, z: eye.y },
      yaw: sourceYawFromCamera(player.yaw),
      pitch: -player.pitch * (180 / Math.PI),
      velocity: latch ? latch.velocity : live,
      strength
    });
    sound.thrown(type);
    // It has left the hand. The next one is drawn a moment later.
    viewModel.showWeapon(false);
    match.consumeNade(type);
  },
  onAnim: (action) => {
    if (!viewModel.ready) return;
    if (action === 'draw') {
      if (match.held && match.held !== held) equipWeapon(match.held);
      else {
        viewModel.redraw();
        sound.startDraw(held);
      }
    } else viewModel.playThrow(action);
  }
});
const _throwEye = new THREE.Vector3();
const _heEye = new THREE.Vector3();

const Q_HOLD_MS = 160;
let qHoldTimer = 0;
let qOverview = false;

function qUiBusy() {
  return Boolean(matchHud?.chatOpen || buyMenu?.open || pauseMenu?.open || vmTuner?.open);
}

function clearQHold() {
  if (qHoldTimer) {
    clearTimeout(qHoldTimer);
    qHoldTimer = 0;
  }
}

function setQOverview(on) {
  qOverview = Boolean(on);
  matchHud?.setOverview(qOverview);
}

function handleWeaponHold(down, opts = {}) {
  if (down) {
    if (qUiBusy()) return;
    clearQHold();
    qHoldTimer = window.setTimeout(() => {
      qHoldTimer = 0;
      setQOverview(true);
    }, Q_HOLD_MS);
    return;
  }
  const tapped = Boolean(qHoldTimer);
  clearQHold();
  if (qOverview) {
    setQOverview(false);
    return;
  }
  if (opts.cancel || !tapped) return;
  const next = match.cycleHeld();
  if (next) equipWeapon(next);
}

/**
 * Hands, HUD, and the walking speed cap all follow the same name. Buy, the
 * loadout keys, and picking a gun up off the floor all come through here.
 *
 * The speed cap applies whether or not the weapons pack is in: it is the
 * movement sim's business, not the viewmodel's, and without the pack the
 * explorer is still a place to walk an AWP's 200 u/s around a map.
 */
function equipWeapon(name, { draw = true } = {}) {
  if (!name) return;
  held = name;
  match.hold(name);
  // Deploying a weapon clears the spray and the accuracy penalty, exactly as
  // the game's `Deploy()` does — swapping to a knife and back is a legitimate
  // way to reset a spray, and always has been. The PUNCH is not cleared: it
  // lives on the player, not the weapon, and has to decay on its own.
  recoilState.index = 0;
  recoilState.shotsFired = 0;
  resetAccuracy(accuracyState);
  // A weapon comes out at the hip, whatever the last one was doing.
  dropScope(scope, name);
  if (vmAssets.ready) viewModel.setWeapon(name, { draw });
  sound.preload([name]);
  if (draw) sound.startDraw(name);
  // The body's speed cap follows what it is holding, as it does in the game.
  player.setWeapon(name);
  applyScope();
  // A grenade puts the mouse under the throw state machine instead of the
  // trigger; anything else stands it down (and drops a pulled pin).
  throwControl.setWeapon(name);
  hud.setWeapon(player.weapon, player.maxSpeed);
  buyMenu.refresh();
}

function equipSlot(n) {
  const name = match.slot(n);
  if (name) equipWeapon(name);
}

function practiceCanDrop() {
  return (
    controls.locked &&
    player.mode === 'walk' &&
    !match.dead &&
    camMode !== 'spectate' &&
    demoView.povSlot === null
  );
}

function dropOrigin() {
  const eye = player.eye(_throwEye);
  const src = { x: eye.x, y: -eye.z, z: eye.y };
  const feetZ = player.mode === 'walk' && player.sim ? player.sim.pos.z : src.z - 64;
  const yaw = sourceYawFromCamera(player.yaw);
  const pitch = -player.pitch * (180 / Math.PI);
  const velocity = player.mode === 'walk' ? { x: player.vel.x, y: -player.vel.z, z: player.vel.y } : null;
  const toss = dropRelease({ eye: src, yaw, pitch, velocity });
  toss.pos.z = Math.max(toss.pos.z, feetZ + 12);
  toss.eye = src;
  toss.pitch = pitch;
  toss.velocity = velocity;
  toss.feetZ = feetZ;
  return toss;
}

function dropHeldWeapon() {
  if (!practiceCanDrop()) return;
  const r = match.dropHeld();
  if (!r.ok) return;
  dropped.spawn(r.item, dropOrigin());
  if (r.next) equipWeapon(r.next);
}

function takeDropped(d, { replace }) {
  const r = match.takePickup(d.item.name, d.item.ammo, { replace });
  if (!r.ok) return false;
  dropped.remove(d.id);
  if (r.displaced) {
    dropped.spawn(r.displaced, { pos: { ...d.pos }, vel: { x: 0, y: 0, z: 90 }, yaw: d.yaw });
  }
  if (r.name) equipWeapon(r.name);
  return true;
}

/**
 * You are down: when, where your eyes were and which way they looked, and
 * where the shot came from (scene space). Read by the frame loop, which
 * takes the camera out of your head and puts it behind your body
 * (deathCam.js). Cleared as soon as you are alive again.
 */
let death = null;
let _deadShown = false;
const _deathPose = { focus: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, dist: 0 };
/** Where the last bullet that hit you came from, Source frame. */
let _lastHitFrom = null;
// Where you were shot from, round the middle of the screen.
const damageIndicator = new DamageIndicator(uiRoot);

function onLocalDeath() {
  if (_deathDropped) return;
  _deathDropped = true;
  if (player.mode === 'walk') {
    const eye = player.eye(new THREE.Vector3());
    death = {
      at: performance.now(),
      eye: { x: eye.x, y: eye.y, z: eye.z },
      yaw: player.yaw,
      pitch: player.pitch,
      killer: _lastHitFrom ? sceneAt(_lastHitFrom) : null
    };
  }
  const { items } = match.dropDeath();
  if (items.length) dropped.spawnMany(items, dropOrigin());
  if (match.held) equipWeapon(match.held, { draw: false });
  // A duel moves on to the next one by itself.
  _respawnAt = duel.active ? 0 : performance.now() + 2000;
}

/** The camera for this frame of being dead: behind the body, turning to who did it. */
function placeDeathCamera(now) {
  const pose = deathCamPose((now - death.at) / 1000, death, _deathPose);
  camera.position.set(pose.focus.x, pose.focus.y, pose.focus.z);
  camera.rotation.set(pose.pitch, pose.yaw, 0, 'YXZ');
  placeThirdPersonCamera(camera, player.world, Math.max(1, pose.dist));
}

/** The nearer of two hitTargets answers. */
function nearestTarget(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a.distance <= b.distance ? a : b;
}

/**
 * A duel starts: you where your side's player stood, with their rifle, full
 * armour and the side's pistol, nothing else. Source frame in `you`.
 */
function placeDuelPlayer(you) {
  if (demoView.povSlot !== null) demoView.followSlot(null);
  if (match.dead) match.respawn();
  _respawnAt = 0;
  _deathDropped = false;
  resetRecoil(recoilState);
  resetAccuracy(accuracyState);
  dropScope(scope, held);
  lastSide = you.side;
  if (camMode !== you.side) {
    camMode = you.side;
    matchHud.setCamMode(camMode);
    syncSpectateHud();
  }
  match.setSide(you.side);
  match.setLoadout({ primary: you.weapon, pistol: defaultPistol(you.side), armor: 100, helmet: true });
  buyMenu.refresh();
  equipWeapon(match.held);
  if (player.mode !== 'walk') {
    player.setMode('walk');
    hud.setMode(player.mode, thirdPerson);
  }
  // Where the demo had them is the game's map; this is a port of it, and a
  // spot a few units into a wall here leaves the sim refusing every move.
  const spot = clearSpot(player.world, { x: you.x, y: you.y, z: you.z });
  const [x, y, z] = sourceToScene(spot.x, spot.y, spot.z);
  // `aimAt` (a 1v1): the crosshair starts on that point, from where your
  // eyes end up. Otherwise the view the recorded player had.
  let yaw = you.yaw || 0;
  let pitch = you.pitch || 0;
  if (you.aimAt) {
    const dx = you.aimAt.x - spot.x;
    const dy = you.aimAt.y - spot.y;
    const dz = you.aimAt.z - (spot.z + eyeHeight(spot.duck ? 1 : 0));
    if (Math.hypot(dx, dy) > 1) {
      yaw = Math.atan2(dy, dx) * (180 / Math.PI);
      // Source pitch is positive looking down.
      pitch = -Math.atan2(dz, Math.hypot(dx, dy)) * (180 / Math.PI);
    }
  }
  _lastHitFrom = null;
  damageIndicator.clear();
  player.teleport(new THREE.Vector3(x, y, z), cameraYawFromSource(yaw), -pitch * (Math.PI / 180));
  player.sim.velocityModifier = 1;
  // Only a crouch fits there: start in one (the sim stands up when it can).
  const s = player.sim;
  s.ducked = s.ducking = spot.duck;
  s.duckAmount = spot.duck ? 1 : 0;
  s.inDuckTransition = false;
  // As if the key had been down: the next tick tries to stand, and stays
  // crouched if there is no room (motion.js, as the game does).
  s.duckHeld = spot.duck;
}

/**
 * A duel bot's bullet reached you: the punch, the tag, the blood, the armour,
 * then the health; a ragdoll and the kill feed if it was the last one.
 */
function hurtByDuelBot({ damage = 0, armor = 0, group = 'chest', point = null, dir = null, from = null, by = null }) {
  if (match.god || match.dead) return;
  const st = match.state;
  const hadArmor = st.armor || 0;
  const hadHelmet = !!st.helmet;
  const punch = flinchPunch({ hitgroup: group, damage, armor: hadArmor, helmet: hadHelmet });
  applyHitFlinch(recoilState, punch);
  liveBody.applyFlinch(punch);
  // The side it came from: the red arc on screen, and the body's own flinch
  // (seen in third person and from the death camera).
  if (from) {
    _lastHitFrom = { x: from.x, y: from.y, z: from.z };
    damageIndicator.hit(from);
  }
  if (dir) liveBody.flinchFrom({ hitgroup: group, fromYaw: Math.atan2(-dir.y, -dir.x) * (180 / Math.PI) });
  // What being hit sounds like to the one hit. The last bullet has its own.
  sound.hitTaken({
    head: group === 'head',
    armor: armorCovers(group, { armor: hadArmor, helmet: hadHelmet }),
    kill: Math.round((st.hp ?? 100) - damage) <= 0
  });
  // Tagging: a hit takes half your speed away, and the sim gives it back.
  player.sim.velocityModifier = Math.min(player.sim.velocityModifier ?? 1, 0.5);
  if (point) {
    blood.spawn({ point, dir, magnitude: bloodMagnitude({ damage, armor: hadArmor, hitgroup: group, helmet: !!st.helmet }), damage });
    bleedOnWorld({ point, dir, damage });
    if (group === 'head' && hadHelmet) blood.helmet({ point, dir });
  }
  match.loseArmor(armor);
  if (match.hurt(damage) > 0) return;
  if (dir) {
    const impulse = ragdollImpulse(dir, damage, { headshot: group === 'head' });
    const [fx, fy, fz] = sourceToScene(impulse.x, impulse.y, impulse.z);
    const hit = point ? sceneAt(point) : null;
    liveBody.startRagdoll({ force: { x: fx, y: fy, z: fz }, hitPos: hit });
  }
  match.addKill({ killer: by?.name || 'BOT', victim: st.name, weapon: by?.weapon, killerSide: by?.side, victimSide: match.side });
  onLocalDeath();
}

function dropBotGear(bot) {
  if (!bot?.weapon) return;
  dropped.spawn(
    { name: bot.weapon, slot: 'primary', ammo: null },
    dropRelease({
      eye: { x: bot.origin.x, y: bot.origin.y, z: bot.origin.z + 48 },
      yaw: bot.yaw || 0,
      pitch: 8
    })
  );
}

const _tracerMuzzle = new THREE.Vector3();
/** Your shots' streaks this frame, waiting for the gun to be posed. */
const _ownTracers = [];
function flushOwnTracers() {
  if (!_ownTracers.length) return;
  const from = viewModel.ready && viewModel.visible ? viewMuzzleSource() : null;
  for (const t of _ownTracers) tracers.fire({ from: from || t.fallback, to: t.to, weapon: t.weapon });
  _ownTracers.length = 0;
}
/** Your gun's barrel tip where the world camera shows it on screen, Source frame, or null. */
function viewMuzzleSource() {
  if (!viewModel.muzzleView(_tracerMuzzle)) return null;
  muzzleToWorldView(_tracerMuzzle, vmPass.camera.fov, camera.fov);
  camera.updateMatrixWorld();
  _tracerMuzzle.applyMatrix4(camera.matrixWorld);
  // Scene (x, y, z) is Source (x, -z, y).
  return { x: _tracerMuzzle.x, y: -_tracerMuzzle.z, z: _tracerMuzzle.y };
}

/**
 * Pull the trigger once. The viewmodel owns the timing (deploy lockout, then
 * the weapon's own cycle time out of weapons.vdata), so this only has to ask.
 *
 * Where the bullet goes is three things added together, in this order:
 *
 *   the AIM        the player's own angles, WITHOUT the punch the camera is
 *                  showing. The camera follows 45% of the recoil and the
 *                  bullets follow all of it, so reading the direction off the
 *                  camera would silently throw the other 55% away and hand
 *                  the player a spray that does not need controlling.
 *   the PUNCH      the deterministic pattern, in full (shared/sim3d/recoil.js)
 *   the CONE       the random draw the stance and the last few shots earned
 *                  (shared/sim3d/inaccuracy.js)
 *
 * The kick is applied AFTER the bullet leaves, which is what makes the first
 * round of every spray land exactly on the crosshair.
 */
function tryAttack(button, { held: holding = false } = {}) {
  if (!controls.locked || player.mode !== 'walk' || thirdPerson || match.dead || duel.frozen) return;
  if (button === 'secondary') {
    trySecondary();
    return;
  }
  if (!match.canFire(held)) return;
  const now = performance.now() / 1000;
  // `held` (the trigger stayed down): timed from when the shot was due, so a
  // held rifle fires at its own rate rather than the frame rate's.
  const fired = viewModel.attack('primary', now, { held: holding });
  // The viewmodel owns the timing, so a shot only leaves the barrel when it
  // says one did — a click during the deploy lockout traces nothing.
  if (fired === false) return;
  match.consumeAmmo(held);
  sound.shot(held);
  const weapon = vmAssets.stats?.(held) || null;
  // Zoomed, a shot reads the weapon's other accuracy table (and its movement
  // term the scoped run speed): an AWP is a laser in the scope and not out of it.
  const mode = accuracyMode(scope);
  const eye = player.eye(_shotEye);
  const src = { x: eye.x, y: -eye.z, z: eye.y };

  // Source view angles, plus the whole aim punch.
  aimPunch(recoilState, _aim);
  const pitch = -player.pitch * (180 / Math.PI) + _aim[0];
  const yaw = sourceYawFromCamera(player.yaw) + _aim[1];

  const bullets = Math.max(1, weapon?.bullets || 1);
  const cone = weapon
    ? sampleCone({
        seed: shotSeed++,
        inaccuracy: getInaccuracy(accuracyState, accuracyWeapon(weapon), playerAccuracyState(), mode),
        spread: getSpread(weapon, mode),
        // The shotguns carry a fixed pellet seed; everything else is 0 and the
        // pellets ride the shot's own stream (shared/sim3d/inaccuracy.js).
        spreadSeed: getSpreadSeed(weapon),
        bullets
      })
    : [{ x: 0, y: 0 }];

  // Every duel bot hears a shot, wherever it is, and the match's demo keeps
  // where it went.
  duel.notePlayerShot({ weapon: held, from: src, feetZ: player.sim.pos.z, dir: bulletDirection(pitch, yaw, cone[0].x, cone[0].y) });
  let last = null;
  for (const c of cone) {
    last = shooting.fire(src, bulletDirection(pitch, yaw, c.x, c.y)) || last;
  }

  if (weapon) {
    // The order the game uses: the bullet has already gone, so this shot's
    // penalty and this shot's kick both belong to the NEXT one.
    addFireInaccuracy(accuracyState, weapon, mode);
    fireRecoil(recoilState, weapon, { now });
    // The streak, from about where the muzzle is to wherever the round
    // stopped. Every third bullet on a rifle, every one on a pistol — the
    // weapon's own `m_nTracerFrequency` (src/cs3d/tracers.js).
    const muzzle = muzzleOf(src, pitch, yaw);
    const firstPerson = player.mode === 'walk' && !thirdPerson && viewModel.visible && viewModel.ready;
    // In first person the streak leaves the barrel you see (CS2's
    // FormatViewModelAttachment, as the replay viewer does): from a point
    // fixed ahead of the eye it started behind the gun model and ran along
    // the line of sight, a few pixels long at the crosshair.
    // The gun is posed for this frame only after the shot's clip has started
    // (updateViewModel), and read before that its barrel is at the rest pose,
    // in the middle of the screen: the streak waits for flushOwnTracers.
    if (last?.end) {
      if (firstPerson) _ownTracers.push({ to: { x: last.end.x, y: last.end.y, z: last.end.z }, weapon, fallback: muzzle });
      else tracers.fire({ from: muzzle, to: last.end, weapon });
    }
    muzzleFlash(dynamicLights, muzzle, held, src);
    // Your own gun's fire sits on the viewmodel's barrel, which moves with the
    // shot's own animation; seen from outside it is on the world.
    const tip = firstPerson ? viewModel.muzzleView(_vmMuzzle) : null;
    if (tip) {
      const held0 = tip.clone();
      muzzleView.fire(held, () => viewModel.muzzleView(_vmMuzzle) || held0);
    } else if (!firstPerson) worldMuzzleFlash(muzzle, held);
  }
  // A bolt-action rifle comes off the eye for the bolt and goes back up when
  // the next round is chambered (stepScope brings it back).
  if (scopeAfterShot(scope, weapon, viewModel.nextAttack)) applyScope(weapon);
  if (!match.canFire(held)) tryReload();
}

/**
 * The right button. A knife's heavy stab; a sniper's or a sighted rifle's
 * next zoom level; on every other gun nothing at all (it used to run the
 * fire animation and lock the trigger for a cycle).
 */
function trySecondary() {
  const weapon = vmAssets.stats?.(held) || null;
  if (!weapon || throwControl.active) return;
  const now = performance.now() / 1000;
  if (weapon.melee) {
    viewModel.attack('secondary', now);
    return;
  }
  if (match.reloading) return;
  const change = cycleScope(scope, weapon, now, viewModel.nextAttack);
  if (!change) return;
  applyScope(weapon);
  sound.zoom(held, change.to > 0);
}

/** The pack's row as the accuracy model should see it: zoomed, with the scoped run speed. */
const _scopedRows = new WeakMap();
function accuracyWeapon(weapon) {
  const speed = weapon ? scopedSpeed(scope, weapon.name || held) : null;
  if (speed == null) return weapon;
  let row = _scopedRows.get(weapon);
  if (!row || row.maxSpeed !== speed) {
    row = { ...weapon, maxSpeed: speed };
    _scopedRows.set(weapon, row);
  }
  return row;
}

/**
 * Push the scope into everything it changes: the camera's FOV, the mouse's
 * turn rate, the run speed (and the HUD that shows it), and the lens over the
 * screen with its hairlines blurred by how accurate the next shot would be.
 */
function applyScope(weapon = vmAssets.stats?.(held) || null) {
  const vFov = sourceVFovFromHFov(scopedHFov(hipHFov, scope));
  if (Math.abs(camera.fov - vFov) > 1e-4) {
    camera.fov = vFov;
    camera.updateProjectionMatrix();
  }
  player.lookScale = scopeLookScale(scope, weapon);
  const speed = scopedSpeed(scope, held);
  if (speed !== player.speedOverride) {
    player.speedOverride = speed;
    hud.setWeapon(player.weapon, player.maxSpeed);
  }
  const lens = lensUp(scope, weapon);
  const blur = lens
    ? lensBlur(getInaccuracy(accuracyState, accuracyWeapon(weapon), playerAccuracyState(), 1) + getSpread(weapon, 1))
    : 0;
  xhair.crosshair.setScope(lens ? scope.level : 0, blur);
}

/** A Source point as the scene-space object the sound engine takes. */
function sceneAt(p) {
  const [x, y, z] = sourceToScene(p.x, p.y, p.z);
  return { x, y, z };
}

function playReloadAnim() {
  if (!vmAssets.ready) return;
  viewModel.reload({ empty: match.ammoOf(held).clip === 0 });
}

function tryReload() {
  if (!controls.locked || player.mode !== 'walk' || thirdPerson || match.dead) return;
  if (throwControl.active) return;
  if (!match.beginReload(held)) return;
  // A reload takes the rifle off the eye, and a pending re-zoom with it.
  if (scope.level > 0 || scope.resumeAt > 0) {
    dropScope(scope, held);
    applyScope();
  }
  playReloadAnim();
}
const _shotEye = new THREE.Vector3();

/**
 * Roughly where the barrel is, in the SOURCE frame.
 *
 * The real muzzle is a bone on a model that lives in VIEW space at its own
 * FOV, so its world position is not a thing this scene has. A tracer that
 * starts at the eye reads as coming out of the player's face; this offsets
 * down and to the right by about the distance the gun sits from the eye, which
 * is what sells it — and at 20500 units a second nobody is measuring.
 */
function muzzleOf(eye, pitchDeg, yawDeg) {
  const p = (pitchDeg * Math.PI) / 180;
  const y = (yawDeg * Math.PI) / 180;
  const f = [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)];
  const r = [Math.sin(y), -Math.cos(y), 0];
  const FORWARD = 20;
  const RIGHT = 5;
  const DOWN = 4;
  return {
    x: eye.x + f[0] * FORWARD + r[0] * RIGHT,
    y: eye.y + f[1] * FORWARD + r[1] * RIGHT,
    z: eye.z + f[2] * FORWARD - DOWN
  };
}

/** The player, as the accuracy model needs to see them. */
function playerAccuracyState() {
  return {
    speed: Math.hypot(player.vel.x, player.vel.z),
    velocityZ: player.vel.y,
    onGround: player.onGround,
    ducking: player.crouched,
    onLadder: !!player.onLadder,
    walking: !!player.input.walk,
    reloading: match.reloading,
    recoilIndex: recoilState.index
  };
}

/**
 * The round's utility, drawn with the practice engine rather than with
 * placeholders. It borrows `nadeEffects` outright — same smoke volume, same
 * flame sheets, same RadiusFlash — and only supplies the clock, which for a
 * demo is the playhead. See src/cs3d/demoNades.js.
 */
const demoNades = new DemoNades({
  effects: nadeEffects,
  // The grenade models the flights fly, from the weapons pack.
  assets: vmAssets,
  // A smoke takes its thrower's side, and a side is per ROUND (teams swap at
  // half), so it is resolved against the round being watched.
  sideOf: (playerId) => {
    const meta = demoView?.meta;
    const p = meta?.players?.find((q) => q.id === playerId);
    if (!p) return '';
    return (p.team === 1 ? meta.team1Side : meta.team2Side) || '';
  }
});

const demoView = new DemoView({
  camera,
  getPack: () => pack,
  // The POV's spray punch is rebuilt from its shots with the weapons pack.
  statsOf: (name) => vmAssets.stats?.(name) || null,
  playerModels,
  nades: demoNades,
  blood,
  onChange: (dv) => {
    hud.setRoster(dv.active ? dv.roster() : null);
    hud.setDemoStatus(dv.status());
    if (!dv.active) hud.setDemoStatus(null);
    // Leaving a POV: hand the fly camera the view so there is no snap.
    if (dv.povSlot === null && player.mode === 'fly') {
      player.yaw = camera.rotation.y;
      player.pitch = camera.rotation.x;
      player.flyVel.set(0, 0, 0);
    }
    syncPlaybackUi();
    if (camMode === 'spectate') syncSpectateHud();
  }
});

function acceptDemo(demo) {
  if (demo.mapCode !== map.code) {
    const wanted = CS3D_MAPS.find((m) => m.code === demo.mapCode);
    hud.showError(
      `${demo.name} is a ${wanted ? wanted.name : demo.mapCode} demo` +
        (wanted ? ` — open /${wanted.slug} and drop it there.` : ', which has no 3D map yet.')
    );
    setTimeout(() => hud.hideError(), 6000);
    return;
  }
  demoView.setDemo(demo);
  console.log(`cs3d: demo loaded — ${demo.name}, ${demo.rounds.length} rounds`);
}

window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  try {
    acceptDemo(await loadDemoFile(file));
  } catch (err) {
    console.error(err);
    hud.showError(`Could not read ${file.name}: ${err.message}`);
    setTimeout(() => hud.hideError(), 6000);
  }
});

// ?demo=<id|url> opens a demo without a drop.
//
// A bare id is a library demo, fetched as a package from the replays API —
// that is the link the 2D viewer's "watch in 3D" button hands over. Anything
// containing a slash is treated as a URL, which is what lets a local path
// point at a demo file on disk.
if (params.get('demo')) {
  const ref = params.get('demo');
  const isId = /^[A-Za-z0-9_-]+$/.test(ref);
  // Absolute: the API is a different host in production, and a bare path here
  // resolved against the site, where the SPA catch-all rewrite answers 200
  // with train.html — so the 2D viewer's "watch in 3D" link handed the demo
  // loader a page of HTML instead of a package on aim4.io.
  const src = isId ? null : ref;
  const load = isId
    ? fetchDemoPackage(ref).then((buf) => acceptDemo(loadDemoBytes(buf, ref)))
    : fetch(src).then(async (res) => {
        if (!res.ok) {
          const detail = await res.json().catch(() => null);
          throw new Error(detail?.error || `HTTP ${res.status}`);
        }
        acceptDemo(loadDemoBytes(await res.arrayBuffer(), ref.split('/').pop()));
      });
  load.catch((err) => {
    console.error('cs3d: ?demo= failed', err);
    hud.showError(`Could not open that demo: ${err.message}`);
  });
}

// ---- pack ------------------------------------------------------------------
let pack = null;
let lastSide = 'T';
let spawnCursor = -1;

function combinedMovers() {
  return {
    emit: (minX, minY, minZ, maxX, maxY, maxZ, visit) => {
      interactives.movers.emit(minX, minY, minZ, maxX, maxY, maxZ, visit);
      practiceBots.emitWalk(minX, minY, minZ, maxX, maxY, maxZ, visit);
      duel.emitWalk(minX, minY, minZ, maxX, maxY, maxZ, visit);
    },
    rayHit: (from, to) => interactives.movers.rayHit(from, to)
  };
}

function aimSegment() {
  const eye = player.mode === 'walk' ? player.eye(_useEye) : _useEye.copy(camera.position);
  camera.getWorldDirection(_useDir);
  const from = { x: eye.x, y: -eye.z, z: eye.y };
  const dir = { x: _useDir.x, y: -_useDir.z, z: _useDir.y };
  const to = { x: from.x + dir.x * 8192, y: from.y + dir.y * 8192, z: from.z + dir.z * 8192 };
  return { from, to };
}

function placePracticeBot(boost) {
  const placed = practiceBots.place(player, lastSide, { boost });
  if (boost && placed.feet) {
    if (player.mode !== 'walk') {
      player.setMode('walk');
      hud.setMode(player.mode, thirdPerson);
    }
    player.teleport(placed.feet, placed.yaw, placed.pitch);
  }
}

function deleteAimedBot() {
  const { from, to } = aimSegment();
  practiceBots.deleteAimed(from, to);
}

function skipThrownNades() {
  skipNadeHurt = true;
  projectiles.fastForward();
  skipNadeHurt = false;
  projectiles.clear();
  nadeEffects.clear();
  throwControl.cancel();
}

function spectateIds() {
  const ids = demoView.liveSlots().map((s) => spectateTargetId('demo', s));
  for (const b of practiceBots.alive()) ids.push(spectateTargetId('bot', b.id));
  return ids;
}

function cycleSpectate(dir) {
  spectateEyes = true;
  spectateKey = cycleLive(spectateIds(), spectateKey, dir);
  followSpectateTarget();
  syncSpectateHud();
}

function spectateOverlay() {
  const t = parseSpectateTarget(spectateKey);
  if (!t) return null;
  if (t.kind === 'demo') return demoView.hudOverlay(t.id);
  return practiceBots.overlay(t.id);
}

function followSpectateTarget() {
  if (camMode !== 'spectate' || !spectateEyes) {
    demoView.followSlot(null);
    return;
  }
  const t = parseSpectateTarget(spectateKey);
  if (t?.kind === 'demo') demoView.followSlot(t.id);
  else demoView.followSlot(null);
}

function applySpectateEyes() {
  const t = camMode === 'spectate' && spectateEyes ? parseSpectateTarget(spectateKey) : null;
  for (const b of practiceBots.list) {
    // Through a bot's eyes its body is not drawn, but its shadow is.
    if (b.body?.group) showBody(b.body.group, !b.alive ? 'hidden' : t?.kind === 'bot' && t.id === b.id ? 'shadow' : 'shown');
  }
  if (t?.kind !== 'bot') return;
  const b = practiceBots.list.find((x) => x.id === t.id);
  if (!b) return;
  const [x, y, z] = sourceToScene(b.origin.x, b.origin.y, b.origin.z + EYE_STAND);
  camera.position.set(x, y, z);
  camera.rotation.set(-b.pitch * (Math.PI / 180), cameraYawFromSource(b.yaw), 0, 'YXZ');
}

function syncSpectateHud() {
  const ids = spectateIds();
  if (camMode === 'spectate' && ids.length && !ids.includes(spectateKey)) {
    spectateKey = ids[0];
    followSpectateTarget();
  }
  const over = camMode === 'spectate' ? spectateOverlay() : null;
  matchHud.setCamMode(camMode);
  matchHud.setSpectateName(over?.name || (camMode === 'spectate' ? 'Bot' : ''));
}

function setCamMode(mode) {
  if (mode !== 'T' && mode !== 'CT' && mode !== 'spectate') return;
  const prev = camMode;
  camMode = mode;
  if (mode === 'spectate') {
    player.setMode('fly');
    hud.setMode('fly', thirdPerson);
    const ids = spectateIds();
    if (!ids.includes(spectateKey)) spectateKey = ids[0] || null;
    spectateEyes = true;
    followSpectateTarget();
  } else if (prev === 'spectate' || lastSide !== mode) {
    demoView.followSlot(null);
    spawnCursor = -1;
    spawnAt(mode);
  } else {
    lastSide = mode;
    match.setSide(mode);
  }
  matchHud.setCamMode(mode);
  syncSpectateHud();
}

function syncPlaybackUi() {
  const on = demoView.active;
  const playing = !!demoView.playing;
  matchHud.setPlayback(on, playing);
  for (const ui of importUis) ui.setPlayback(on, playing);
}

function onPlayback(act) {
  if (act === 'pause') demoView.togglePlay();
  else if (act === 'restart') demoView.restart();
  else if (act === 'exit') {
    demoView.clear();
    if (camMode === 'spectate') setCamMode(lastSide);
  }
  syncPlaybackUi();
}

async function loadLibraryDemo(id) {
  return loadDemoBytes(await fetchDemoPackage(id), id);
}

async function loadPracticeRound(record, roundIndex) {
  let rec = record;
  let row = rec?.rounds?.[roundIndex];
  if (!row?.file && rec?.id) {
    rec = await fetchDemo(rec.id);
    row = rec?.rounds?.[roundIndex];
  }
  if (!row?.file) throw new Error('This game has no 3D replay data.');
  let meta;
  let ticks;
  try {
    [meta, ticks] = await Promise.all([
      fetchRoundMeta(row.file),
      fetchRoundTicks(row.file, 1)
    ]);
  } catch (err) {
    throw new Error(err?.message || 'This game has no 3D replay data.');
  }
  if (!meta || !ticks) throw new Error('This game has no 3D replay data.');
  try {
    return demoFromLoadedRound({
      name: gameLabel(rec),
      manifest: rec,
      mapCode: String(meta.map || rec.map || '').toUpperCase(),
      stem: row.file,
      meta,
      ticks
    });
  } catch {
    throw new Error('This game has no 3D replay data.');
  }
}

function importRound(demo) {
  acceptDemo(demo);
  setCamMode('spectate');
  pauseMenu?.close();
  controls.requestLock();
  syncPlaybackUi();
}

function mountImport(el) {
  if (!el) return;
  const ui = bindImportRound(el, {
    mapCode: map.code,
    fetchDemos,
    loadRound: loadPracticeRound,
    onImport: importRound
  });
  ui.onAction(onPlayback);
  importUis.push(ui);
}

function switchTeam() {
  spawnCursor = -1;
  spawnAt(lastSide === 'CT' ? 'T' : 'CT');
}

function spawnAt(side, { cycle = false } = {}) {
  if (!pack?.manifest) return;
  if (match.dead) match.respawn();
  _respawnAt = 0;
  _deathDropped = false;
  // A fresh body: no punch left over from the last one, and no holes in the
  // walls from the last practice run.
  resetRecoil(recoilState);
  resetAccuracy(accuracyState);
  decals.clear();
  tracers.clear();
  if (side) {
    lastSide = side;
    match.setSide(side);
  }
  match.givePracticeKit();
  buyMenu.refresh();
  if (match.held) equipWeapon(match.held, { draw: false });
  const list = pack.spawns(lastSide);
  if (!list.length) return;
  spawnCursor = cycle
    ? cycleSpawnIndex(spawnCursor, list.length)
    : Math.floor(Math.random() * list.length);
  const s = list[spawnCursor];
  const feet = new THREE.Vector3(s.pos[0], s.pos[1] + 0.5, s.pos[2]);
  const yaw = cameraYawFromSource(s.yaw || 0);
  if (player.mode !== 'walk') {
    player.setMode('walk');
    hud.setMode(player.mode, thirdPerson);
  }
  player.teleport(feet, yaw, 0);
  if (cycle) matchHud.echo(formatSpawnChat(lastSide, spawnCursor, list.length));
}

async function boot() {
  pack = new MapPack({
    slug: map.slug,
    scene,
    renderer,
    // `?texscale=0.5`: texture quality as the replay viewer's setting sets it.
    textureScale: Number(params.get('texscale')) || 1,
    onProgress: (p) => hud.setProgress(p),
    onPhys: (collider) => {
      // The doors first: binding them masks their static leaf hulls out of the
      // BVH, and every tracer built after this has to see that already done.
      interactives.setCollider(collider);
      player.setCollider(collider, combinedMovers());
      // Not the same collision set: a grenade passes through `playerclip` and
      // is stopped by `grenadeclip`, so it gets its own tracer over the same
      // BVH (src/cs3d/hullWorld.js).
      projectiles.setCollider(collider, interactives.movers);
      dropped.setCollider(collider, interactives.movers);
      // ...and a bullet a third set again: through the clips, stopped by the
      // drawn world, free through `passbullets` brushes (src/cs3d/rayWorld.js).
      shooting.setCollider(collider, interactives.movers);
      // The duel bots walk, see and shoot through the same three sets.
      duel.setCollider(collider, interactives.movers);
      // ...and sound a fourth: walls muffle what is behind them, by the light
      // band a flashbang's line of sight uses (as in the replay viewer).
      sound.setOcclusionTest(occlusionShare(createRayWorld(collider, interactives.movers, { flash: true, Ray: THREE.Ray })));
      sound.surfaces(collider.surfaces || null);
    },
    onWorldChanged: () => {
      lighting?.markShadowDirty();
      // Tiles arrived: the floor under the player may be new geometry, and
      // anything the sun tracker cached about it is stale.
      sunTracker.setWorld(pack?.world || null);
      projectiles.attach(pack?.world || null);
      dropped.attach(pack?.world || null);
      nadeEffects.attach(pack?.world || null);
      demoNades.attach(pack?.world || null);
      interactives.attach(pack?.world || null);
      shooting.attach(pack?.world || null);
      decals.attach(pack?.world || null);
      tracers.attach(pack?.world || null);
      muzzleWorld.attach(pack?.world || null);
      blood.attach(pack?.world || null);
    }
  });
  try {
    // WebGPU needs its device before anything touches the renderer.
    if (!forceWebGL) await raiseGpuLimits(requiredLimits);
    await renderer.init();
    // r169 cannot upload part of an attribute on WebGPU, which is exactly what
    // streaming tiles into a BatchedMesh does. See threePatches.js.
    patchWebGPUPartialAttributeUpload(renderer);
    // ...and three's node-material lookup, which is keyed by constructor name
    // and queried by `material.type`. Those agree in dev and cannot agree in a
    // minified build, so on the deployed site every plain material fell back to
    // an empty NodeMaterial and drew as an untextured box. See threePatches.js.
    const repaired = patchNodeMaterialTypeLookup(renderer, THREE);
    if (repaired) console.log(`cs3d: node material lookup repaired for ${repaired} material types (minified build)`);
    // ...and one shader build per material shape rather than one per batch,
    // which was most of the time it took to open a map. See threePatches.js.
    if (!patchSharedBatchShaders(renderer, THREE)) console.warn('cs3d: shared batch shaders unavailable, every batch compiles on its own');
    // ...and one queue submit per frame rather than one per pass, which is
    // what bounded the frame rate with the GPU nearly idle. See threePatches.js.
    frameSubmits = patchFrameSubmits(renderer);
    // ...and the map's batches skip the per-draw uniform refresh while nothing
    // they read has changed: the other half of the frame (threePatches.js).
    if (!patchStaticRefresh(renderer)) console.warn('cs3d: static refresh unavailable, every batch refreshes every draw');
    // Depth reads on the WebGL2 fallback (the smoke and the occlusion pass).
    patchGlslDepthLoad(renderer);
    // The sun's shadow map is cleared before it is drawn. It was not, and was
    // empty: nothing took the map's shadow (threePatches.js).
    if (!patchShadowPassClear(THREE)) console.warn('cs3d: shadow pass clear unavailable, the sun map may stay empty');
    // The sky's node survives the passes that draw without it, instead of
    // being rebuilt (and its pipeline recreated) every frame (threePatches.js).
    if (!patchKeepBackgroundNode(renderer)) console.warn('cs3d: background node keep unavailable, the sky rebuilds every frame');
    // Map shaders compile off the browser's GPU thread, in parallel; a tile is
    // drawn once its pipeline lands, and the sun's cached shadow map is redrawn
    // then so it does not keep the hole (threePatches.js).
    patchAsyncPipelines(renderer)?.onReady(() => lighting?.markShadowDirty());
    // A frame that brings many unbuilt map materials into view builds some and
    // leaves the rest to the next frames, instead of freezing until all are
    // built (threePatches.js).
    if (!patchBuildBudget(renderer)) console.warn('cs3d: shader build budget unavailable, new materials build in one frame');
    // A new camera (the water probe's cube faces, a capture) reuses the map's
    // shader builds instead of rebuilding every material (threePatches.js).
    if (!patchSharedLightsNode(renderer)) console.warn('cs3d: shared lights node unavailable, every new camera rebuilds the map shaders');
    // Shader builds stop re-deriving node types over and over (threePatches.js).
    if (!patchNodeTypeMemo(THREE)) console.warn('cs3d: node type memo unavailable, shader builds run slower');
    // ...and list a node's children without going through its TSL proxy.
    if (!patchFastNodeChildren(THREE)) console.warn('cs3d: fast node children unavailable, shader builds run slower');
    if (!patchNodeBuilderLookups(THREE)) console.warn('cs3d: node builder lookups unpatched, shader builds run slower');
    try {
      bodyShadows = new BodyShadows(renderer);
    } catch (e) {
      bodyShadows = null;
      console.warn('cs3d: body shadows unavailable', e);
    }
    sunLookup = new SunShadowLookup(renderer);
    hud.setBackend(renderer.backend?.isWebGPUBackend ? 'webgpu' : 'webgl');
    // Manifest first: the sun, exposure and spawns come from it, and the
    // lighting has to exist before the first tile arrives.
    const manifest = await pack.fetchManifest();
    // The map's colour grade, before any material compiles. The LUT is part of
    // the tone mapping function every material calls, so it cannot arrive
    // later: a material built without it would keep the ungraded curve.
    const post = await loadPostLut(pack, manifest);
    const knobs = installGrade(renderer, params, post);
    look.setKnobs(knobs);
    if (knobs) setupGradePanel(knobs, manifest.map?.slug);
    // After the grade: the composite bakes that curve in, then takes tone
    // mapping off the scene render.
    const bloom = setupBloom(renderer, manifest, params);
    bloomPass = bloom;
    // Volumetric smoke between the world and the gun (smokeVolumes.js); cards
    // when the scene target has no readable depth (r_msaa 1).
    const smokePass = new SmokeVolumePass(renderer, { params });
    smokePass.attach(bloomPass);
    nadeEffects.setVolumePass(smokePass);
    smokeVolumes = smokePass.enabled ? smokePass : null;
    try {
      aoPass = new AmbientOcclusionPass(renderer);
      aoPass.attach(bloomPass);
      aoPass.on = perf.flags.ao !== false;
    } catch (e) {
      aoPass = null;
      console.warn('cs3d: ambient occlusion unavailable', e);
    }
    if (bloomPass.enabled) console.log('cs3d: bloom from the map post-processing volume');
    bloomPass.setActive?.(perf.flags.bloom);
    mapRenderer = createMapRenderer({
      renderer,
      scene,
      getPack: () => pack,
      getLighting: () => lighting,
      bloom: () => bloomPass,
      smoke: smokePass.enabled ? smokePass : null,
      ao: () => aoPass,
      overlayAfter: params.get('vm') === 'after',
      getTwoPass: () => perf.flags.skyPass,
      stamp: passStamp,
      // Silhouettes first, then the gun, both inside the scene pass.
      overlay: () => {
        let drew = false;
        if (!cleanView && xray?.enabled) {
          xray.render(camera, _xraySubjects);
          drew = true;
        }
        const vmShown = viewModel.visible && viewModel.ready;
        // Also when the weapon warm-up's copies are in the pass, with the real
        // hands hidden for it if they are not meant to be on screen.
        if (vmShown || viewDecoys) {
          const handsWere = viewModel.group.visible;
          viewModel.group.visible = vmShown;
          // The sun's map was redrawn inside the world's render just now.
          sunLookup?.update(lighting?.sun);
          vmPass.render();
          viewModel.group.visible = handsWere;
          drew = true;
        }
        return drew;
      }
    });
    warm = createShaderWarmup({
      batches: () => pack?.batches?.values() ?? [],
      // Wearing the material it will keep, not the stand-in shown while its
      // textures download.
      ready: (b) => {
        const m = pack?.materials;
        const id = b.userData?.matId;
        const mat = m?.get(id);
        return !!mat && b.material === mat && m.interim?.get(id) !== mat;
      },
      render: () => (frameSubmits && perf?.flags.oneSubmit !== false ? frameSubmits.run(warmPasses) : warmPasses())
    });
    hud.holdBoot = true;
    lighting = new MapLighting(scene, camera, manifest, { shadows: perf.flags.shadows, renderer });
    // The gun reflects the same sky the map stands under. Without it every
    // metallic surface in the viewmodel pass is black (see setEnvironment).
    vmPass.setEnvironment(scene.environment);
    // ...and stands in the same sun. The tracker reads the map's own baked
    // answer for the floor underfoot, so it needs the mask and the drawn world.
    sunTracker.setWorld(pack.world);
    // Grenades and what they leave behind ride on the world root, so the two
    // pass render and the flat view treat them exactly like map geometry.
    projectiles.attach(pack.world);
    dropped.attach(pack.world);
    nadeEffects.attach(pack.world);
    demoNades.attach(pack.world);
    interactives.attach(pack.world);
    shooting.attach(pack.world);
    // Bullet holes ride on the world root like everything else, so the two
    // pass render and the flat view treat them as map geometry.
    decals.attach(pack.world);
    tracers.attach(pack.world);
    muzzleWorld.attach(pack.world);
    blood.attach(pack.world);
    // The map's doors and breakables, alongside the tiles. Optional: a pack
    // without interactives.json simply has none, and nothing waits on it.
    interactives
      .load(pack.base, pack.v)
      .then((ok) => ok && console.log(`cs3d: ${interactives.count} interactives`))
      .catch((e) => console.warn('cs3d: interactives failed', e));
    loadShadowMask(pack.base, manifest.shadowMask, pack.v)
      .then((mask) => sunTracker.setMask(mask))
      .catch((e) => console.warn('cs3d: shadow mask unavailable, viewmodel keeps full sun', e));
    pack.lightmapIntensity = lighting.lightmapIntensity;
    // The world's sun. Lightmapped geometry adds it itself, masked by the
    // baked shadow atlas, because CS2 leaves the sun out of the irradiance
    // bake; null on a pack that predates the mask.
    pack.sun = lighting.worldSun();
    if (bodyShadows) {
      bodyShadows.setSun(pack.sun?.toSun || lighting.toSun);
      // Compiled into the world's materials, so it has to be in before load().
      pack.sunShade = bodyShadows.node();
    }
    // ...and the smokes' shadow, the same way: a cloud between the sun and
    // the ground darkens the ground under it (smokeVolumes.js renderShadows).
    if (smokeVolumes) {
      smokeVolumes.setLight({ toSun: pack.sun?.toSun || lighting.toSun });
      pack.sunShade = pack.sunShade ? pack.sunShade.mul(smokeVolumes.shadowNode()) : smokeVolumes.shadowNode();
    }
    // The occlusion pass's switch, compiled in the same way.
    pack.aoShare = aoPass?.available ? aoPass.share : null;
    pack.dynamicLights = dynamicLights;
    // Smoke is half diffuse-lit (CS2's `m_flDiffuseAmount` 0.5), so the cards
    // shade against the map's own sun rather than a made-up one.
    nadeEffects.setLight(pack.sun ? { ...pack.sun, ambient: lighting.skyAmbient } : null);
    // ...and each puff reads the ambient cube where it stands, the same grid
    // the player models and the viewmodel are lit from.
    nadeEffects.setProbeGrid(() => pack?.probeGrid || null);
    nadeEffects.setSunShade((x, y, z) => sunTracker.floorSun(_sunAsk.set(x, y, z)));
    nadeEffects.setSunLight(() => lighting?.sun || null);
    // The 3D skybox's own ambient (see MapLighting.skyAmbient). Pushed again
    // once loadSkybox has measured the real sky, since it refines the hue.
    pack.skyAmbient = lighting.skyAmbient;
    // The map's own skybox, if it was exported (scripts/cs3d-sky.mjs). It
    // replaces the procedural dome and becomes the ambient probe; the
    // procedural one stays as the fallback for a pack without it.
    if (manifest.sky?.equirect) {
      lighting
        .loadSkybox(pack.base, manifest.sky, pack.v)
        .then(() => {
          pack.materials?.setSkyAmbient(lighting.skyAmbient);
          // loadSkybox re-derives environmentIntensity from the real sky; the
          // look's sky knob is the value that stands (same in the 3D viewer).
          look.apply('sky');
          // The real sky replaces the procedural probe, so the gun takes the
          // new one too — at the viewmodel's own strength, not the world's.
          vmPass.setEnvironment(scene.environment);
        })
        .catch(() => {});
    }
    // Camera at a T spawn for the load view. Walk + kit land after phys is in.
    const s = (manifest.spawns?.T?.[0] || manifest.spawns?.CT?.[0]) || null;
    if (s) {
      player.yaw = cameraYawFromSource(s.yaw || 0);
      camera.position.set(s.pos[0], s.pos[1] + 64.5, s.pos[2]);
      player.syncCamera();
    }
    // Player models alongside the tiles: their 9 MB would otherwise sit in
    // front of the first geometry request.
    // Bodies stand in the map's own baked light (mapLoader.js ProbeGrid), not
    // in a global sky probe — the same rule the map's props follow.
    playerModels.getProbeGrid = () => pack?.probeGrid || null;
    // ...and in each other's shadow and their own. Compiled into the bodies'
    // materials, so it is in before any is built.
    playerModels.sunShade = bodyShadows ? bodyShadows.bodyNode() : null;
    if (smokeVolumes) playerModels.sunShade = playerModels.sunShade ? playerModels.sunShade.mul(smokeVolumes.shadowNode()) : smokeVolumes.shadowNode();
    // The gun and arms: the map's own sun shadow and the smokes', read at
    // their place in the map (playerModels.viewMaterial passes it).
    playerModels.viewShade = (at) => {
      const sun = sunLookup ? sunLookup.node(at) : null;
      const smoke = smokeVolumes ? smokeVolumes.shadowNode(at) : null;
      return sun && smoke ? sun.mul(smoke) : sun || smoke;
    };
    playerModels.aoShare = aoPass?.available ? aoPass.share : null;
    playerModels.dynamicLights = dynamicLights;
    playerModels.weapons = vmAssets;
    // Loose weapons and grenades stand in the same light as the bodies.
    projectiles.props = dropped.props = demoNades.props = playerModels;
    // ...and so do the player's own hands and gun.
    viewModel.materialFor = (src) => playerModels.viewMaterial(src);
    const modelsIn = playerModels.load();
    modelsIn.then((ok) => ok && console.log('cs3d: player models ready'));
    // The hands, alongside the tiles. Once they land the body is armed with
    // whatever slot is selected, so the first frame after the pack arrives has
    // a weapon in it rather than waiting for a keypress.
    const handsIn = vmAssets.load().then((ok) => {
      if (ok === false) return false;
      viewModel.setSide(lastSide);
      equipWeapon(held);
      console.log('cs3d: viewmodel ready');
      return true;
    });
    // Everything in hand without a buy, drawn once behind the boot screen.
    Promise.all([handsIn, modelsIn])
      .then(([hands, models]) => (hands && models ? warmWeapons(WARM_KIT) : null))
      .catch((e) => console.warn('cs3d: weapon warm-up failed', e))
      .finally(() => {
        weaponWarmQueued = true;
      });
    await pack.load(manifest);
    packLoaded = true;
    spawnAt('T');
    // The material library exists now; any lighting knob set before this had
    // nothing to write to. Same call, same order as the timeline's 3D view.
    look.applyAll();
    applyPerf();
    // The volumetric smoke pass (smokeVolumes.js) is not warmed here: it has no
    // warm-up of its own, so the first smoke to go off builds its pipelines.
    // The grenades themselves, in the hand and in flight, are (warmWeapons).
  } catch (e) {
    console.error(e);
    hud.showError(e.message || String(e));
  }
}

// ---- inspector -------------------------------------------------------------
// What the crosshair is on: the vmat behind it, the material actually built
// from it and the tile's own tint. `I` toggles it. The raycast walks every
// instance of every BatchedMesh, so it runs a few times a second rather than
// per frame, and only while the panel is up.
//
// Off on load: it is a debugging tool, it covers a third of the screen, and its
// raycast is the most expensive thing on the frame when it is up.
let inspectOn = false;
let inspectAt = 0;
const _ray = new THREE.Raycaster();
_ray.far = 8192;
const _fwd = new THREE.Vector3();

const f3 = (v, n = 3) => (Array.isArray(v) ? v.map((x) => (+x).toFixed(n)).join(', ') : null);
const hex = (rgb) =>
  Array.isArray(rgb) ? `#${rgb.map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, '0')).join('')}` : null;
/** Linear → sRGB, because every colour in the pack is linear and eyes are not. */
const toSrgb = (rgb) =>
  Array.isArray(rgb) ? rgb.map((c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055)) : null;
const texRow = (t) => (t ? `#${t.index} ${t.w}x${t.h} ${t.kind} ${(t.bytes / 1024).toFixed(0)}kB` : null);
const onOff = (v) => (v ? 'yes' : 'no');

function updateInspector(now) {
  if (!inspectOn || now - inspectAt < 120) return;
  inspectAt = now;
  camera.getWorldDirection(_fwd);
  _ray.set(camera.position, _fwd);
  let p = null;
  try {
    p = pack.pick(_ray);
  } catch (e) {
    hud.setInspect([['', 'inspect failed'], ['error', e.message]]);
    return;
  }
  if (!p) {
    hud.setInspect([['', 'nothing under the crosshair']]);
    return;
  }
  const m = p.manifest || {};
  const live = p.live;
  const t = p.textures || {};
  const rows = [
    ['', 'what'],
    ['source', p.kind.source + (p.kind.propsTwin ? ' (props twin)' : '')],
    ['name', String(m.name || '(unknown)').split('/').pop()],
    ['path', m.name || null],
    ['shader', m.shader || null],
    ['material id', `m${p.id}${p.kind.interim ? ' (interim, still streaming)' : ''}`],
    ['batch / tile', p.hit.batchId !== null ? `tile ${p.hit.batchId} of ${m.tiles ?? '?'}` : null],
    ['distance', `${p.hit.distance.toFixed(0)} u`],
    ['uv', p.hit.uv ? f3(p.hit.uv) : null],

    ['', 'flags'],
    ['lightmapped', onOff(m.lightmapped)],
    ['alpha mode', m.alphaMode || null],
    ['alpha cutoff', m.alphaCutoff ?? null],
    ['double sided', onOff(m.doubleSided)],
    ['decal', onOff(m.decal)],
    ['unlit', onOff(m.unlit)],
    ['water', onOff(m.water)],
    ['glass', onOff(m.glass)],
    ['blend layers', m.blend ? `yes (softness ${m.blend.softness}, scale2 ${f3(m.blend.scale2, 2)})` : 'no'],
    ['tint mask', m.tintMask !== undefined ? `yes (tex #${m.tintMask})` : 'no'],
    ['emissive', m.emissive ? `${f3(m.emissive, 2)} x${m.emissiveIntensity ?? '?'}` : 'no'],

    ['', 'colour'],
    ['material colour', m.color ? `${hex(toSrgb(m.color))}  linear ${f3(m.color)}` : null],
    ['tile tint', p.tile.tint ? `${hex(toSrgb(p.tile.tint))}  linear ${f3(p.tile.tint)}` : 'none (untinted)'],
    ['tint source', p.tile.tintFrom || null],
    ['blend paint', p.tile.blendPaint !== null && p.tile.blendPaint !== undefined ? p.tile.blendPaint.toFixed(3) : null],
    ['albedo average', m.avg ? `${hex(m.avg.map((c) => c / 255))}  ${m.avg.join(', ')}` : null],

    ['', 'surface'],
    ['roughness', live ? `${live.roughness?.toFixed?.(3) ?? live.roughness}${live.maps?.roughnessMap ? ' x map(G)' : ''}` : m.roughness],
    ['metalness', live ? `${live.metalness?.toFixed?.(3) ?? live.metalness}${live.maps?.metalnessMap ? ' x map(B)' : ''}` : m.metalness],
    ['opacity', live ? `${live.opacity}${live.transparent ? ' (transparent)' : ''}` : m.opacity],
    ['ao map', live ? onOff(live.maps?.aoMap) : null],
    ['alpha test', live?.alphaTest ? live.alphaTest : null],
    ['side / depth', live ? `${live.side}, depthWrite ${onOff(live.depthWrite)}` : null],
    ['three material', live?.type || null],
    ['custom nodes', live ? Object.entries(live.nodes).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none' : null],

    ['', 'textures'],
    ['base', texRow(t.base)],
    ['normal', texRow(t.normal)],
    ['orm (AO/rough/metal)', texRow(t.orm)],
    ['tint mask', texRow(t.tintMask)],
    ['emissive mask', texRow(t.emissiveMask)],
    ['blend layer 2', texRow(t.blendBase)],
    ['blend normal 2', texRow(t.blendNormal)],
    ['blend modulation', texRow(t.blendMod)],
    ['blend heights', texRow(t.blendHeights)],

    ['', 'geometry'],
    ['triangles', m.tris ?? null],
    ['vertices', m.verts ?? null]
  ];
  hud.setInspect(rows);
}

// ---- grade panel -----------------------------------------------------------
/**
 * The tone-mapping knobs, live. `G` shows them.
 *
 * Every one is a uniform inside the grade function, so dragging a slider is a
 * uniform write and nothing recompiles — the whole point of this over editing
 * constants and re-packing to see a change.
 *
 * Values persist in localStorage and are echoed as a query string, so a look
 * that works can come back as `?contrast=…&saturation=…` or be read off and
 * made the default.
 */
const GRADE_STORE = 'cs3d_grade';

/**
 * The knobs themselves live in look.js (`createLook`), shared with the
 * timeline's 3D view so a demo renders exactly as this page does: sun and sky
 * are absolute values written over what the map worked out, bake is a
 * multiplier over the pack's lightmap intensity, the rest are the grade
 * uniforms. `sun` moves the world and the props together on purpose: the
 * world's sun is an analytic term inside the lightmapped materials and the
 * props' is a real directional light, and moving one without the other would
 * light a crate differently from the floor it stands on.
 */
const look = createLook({ scene, getPack: () => pack, getLighting: () => lighting, slug: map.slug });

/**
 * Slider defaults a single map overrides, keyed by slug.
 *
 * Anubis takes twice the bounce: it is 89% lightmapped, far more than any
 * other map, so the baked indirect is doing nearly all of its shading and the
 * one number tuned on Nuke leaves it flat. Everything not listed here uses the
 * `def` on the slider itself.
 */
const MAP_GRADE = MAP_LOOK;

function setupGradePanel(knobs, slug) {
  const perMap = MAP_GRADE[slug] || {};
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(GRADE_STORE) || '{}');
  } catch {
    /* first run */
  }
  // `def` is where each slider loads and where reset returns it, the values
  // dialled in against the game on Nuke. What a knob does is look.js's
  // business (`createLook`); this panel only moves them.
  const defs = [
    { key: 'sun', label: 'sun ×', min: 0, max: 5, step: 0.05, def: LOOK_DEFAULTS.sun },
    { key: 'spec', label: 'sun highlight ×', min: 0, max: 3, step: 0.05, def: LOOK_DEFAULTS.spec },
    { key: 'bake', label: 'bounce ×', min: 0, max: 3, step: 0.05, def: LOOK_DEFAULTS.bake },
    { key: 'sky', label: 'sky probe ×', min: 0, max: 3, step: 0.05, def: LOOK_DEFAULTS.sky },
    { key: 'brightness', label: 'brightness', min: 0.2, max: 3, step: 0.01, def: LOOK_DEFAULTS.brightness },
    { key: 'contrast', label: 'contrast', min: 0.5, max: 2.5, step: 0.01, def: LOOK_DEFAULTS.contrast },
    { key: 'saturation', label: 'saturation', min: 0, max: 2.5, step: 0.01, def: LOOK_DEFAULTS.saturation },
    { key: 'vibrance', label: 'vibrance', min: 0, max: 2, step: 0.01, def: LOOK_DEFAULTS.vibrance },
    { key: 'lift', label: 'black lift', min: 0, max: 0.08, step: 0.001, def: LOOK_DEFAULTS.lift }
  ].map((d) => {
    // A per-map override is the map's default, so reset returns there too.
    const reset = perMap[d.key] ?? d.def;
    // The map's defaults WIN over anything saved. A stored value from another
    // map is nearly always wrong for this one — the numbers are per-map now
    // (Anubis' bounce is 2, everything else 0.9) — and a stale store silently
    // pinning a slider is impossible to tell apart from a broken default.
    // Tweaks still persist while you stay on the map; loading one resets them.
    const value = reset;
    saved[d.key] = value;
    look.set(d.key, value);
    return { ...d, value, reset };
  });
  try {
    localStorage.setItem(GRADE_STORE, JSON.stringify(saved));
  } catch {
    /* private mode */
  }
  hud.buildGrade(defs, (key, value) => {
    if (!LIGHT_KEYS.has(key) && !knobs[key]) return;
    look.set(key, value);
    saved[key] = value;
    try {
      localStorage.setItem(GRADE_STORE, JSON.stringify(saved));
    } catch {
      /* private mode */
    }
  });
}

/**
 * The viewmodel, every frame.
 *
 * It is shown when there is a body to hold it: walking in first person, or
 * inside a demo POV, where it takes that player's weapon and their speed. The
 * flat view (V) still holds the gun. In fly mode or third person there is
 * nothing to hold it and it is hidden — which also skips its pass entirely.
 */
function updateViewModel(dt, inThird) {
  if (!viewModel.ready) return;
  const pov = demoView.active && demoView.povSlot !== null ? demoView.povState() : null;
  const show = !cleanView && (pov ? true : player.mode === 'walk' && !inThird);
  // A sniper's lens replaces the gun on screen; the gun still animates under
  // it, so the bolt is where it should be when the scope comes down.
  const lens = !pov && lensUp(scope, vmAssets.stats?.(held) || null);
  viewModel.visible = show && !lens;
  if (!show) return;
  if (pov) {
    // A recorded POV: the weapon, the speed and the view are the demo's, and
    // the gun kicks on the ticks the demo says that player pulled the trigger.
    if (pov.side) viewModel.setSide(pov.side);
    if (pov.weapon) {
      // Dictionary names are demoparser display strings; "HE Grenade" is
      // `hegrenade` to the pack, and an unresolvable name silently kept the
      // PREVIOUS weapon in hand.
      const held = viewModelWeaponName(pov.weapon);
      viewModel.setWeapon(vmAssets.stats?.(held) ? held : 'knife', { draw: false });
    }
    // A real clock, not 0: `attack` is a rate gate that stores `now + cycle`,
    // so a literal 0 makes the first shot set nextAttack to the cycle time and
    // every later one fail `0 < cycle`. The gun then kicks once per weapon and
    // never again for the rest of the demo. The demo already says which ticks
    // that player fired on, so the gate is not wanted here at all — hand it a
    // time it cannot refuse.
    for (let i = 0; i < pov.shots; i++) viewModel.attack('primary', performance.now() / 1000 + i * 1e-4);
    viewModel.update(dt, {
      speed: pov.speed,
      onGround: !pov.airborne,
      viewYaw: pov.yaw,
      viewPitch: pov.pitch,
      punch: pov.punch || [0, 0, 0],
      viewPunch: pov.viewPunch || [0, 0]
    });
  } else {
    viewModel.setSide(lastSide);
    // The punch goes to the gun as well as to the camera, and the two take
    // different fractions of it — that difference is the gun climbing out of
    // frame during a spray (src/cs3d/viewModel.js VIEWMODEL_RECOIL).
    aimPunch(recoilState, _aim);
    viewModel.update(dt, {
      speed: Math.hypot(player.vel.x, player.vel.z),
      onGround: player.onGround,
      viewYaw: sourceYawFromCamera(player.yaw),
      viewPitch: -player.pitch * (180 / Math.PI),
      punch: _aim,
      viewPunch: recoilState.viewPunch,
      now: performance.now() / 1000
    });
  }
  // The gun stands in the map's own light, like every other moving thing.
  const eye = pov ? pov.eye : camera.position;
  const grid = pack?.probeGrid;
  // With the bodies' materials on it (viewModel.materialFor) the gun reads the
  // ambient cube itself, per pixel, and the pass's flat fill goes dark.
  const mapLit = !!viewModel.materialFor;
  if (mapLit) {
    playerModels.setViewLight(grid ? grid.sample(eye.x, eye.y, eye.z, _vmCube) : null, camera.matrixWorld);
    vmPass.setAmbient(null, 0);
  } else if (grid) {
    const cube = grid.sample(eye.x, eye.y, eye.z, _vmCube);
    // The ambient cube's upward and lateral terms, as one fill colour.
    _vmColor.setRGB(
      (cube[6] + cube[0] + cube[3]) / 3,
      (cube[7] + cube[1] + cube[4]) / 3,
      (cube[8] + cube[2] + cube[5]) / 3
    );
    vmPass.setAmbient(_vmColor, 1.6);
  }
  // ...and in its sun. The pass's scene is view space, so the world direction
  // has to be rotated into it — that is the whole point: turn on the spot and
  // the highlight travels down the barrel instead of riding along with you.
  // Indoors the sun is not cut, only turned down (sunlight.js INDOOR).
  if (lighting?.sun) {
    // Feet, not eyes: the question is which patch of floor the player is
    // standing on, and in the air it is the floor below them.
    // With the sun's map bound the gun reads it per pixel (sunShadowLookup.js)
    // and this is only the fallback: one number for the whole gun.
    const shade = sunLookup?.active ? 1 : sunTracker.update(dt, pov ? pov.eye : player.feet);
    _toSunView.copy(lighting.toSun).applyQuaternion(_invView.copy(camera.quaternion).invert());
    // The map's sun is the light itself: the look panel's `sun` is an absolute
    // level written to it, and `lighting.sunIntensity` is only what it started at.
    vmPass.setSun(_toSunView, lighting.sunColor, (mapLit ? lighting.sun.intensity * VIEWMODEL_MAP_LIGHT : VIEWMODEL_SUN) * shade);
    // The sky it reflects turns with the view for the same reason, and dims
    // with the same factor: a gun in a doorway should not mirror open sky.
    vmPass.setViewRotation(camera.quaternion);
    vmPass.setEnvironment(vmPass.scene.environment, mapLit ? scene.environmentIntensity : VIEWMODEL_ENV_INTENSITY * shade);
  }
}

function renderFrame() {
  if (frameSubmits && perf?.flags.oneSubmit !== false) frameSubmits.run(renderPasses);
  else renderPasses();
}

/**
 * Whether the map's sun has drawn its shadow at least once. three makes the
 * shadow map's depth texture without a size and sizes it on the first shadow
 * render; a material that receives the shadow and is bound before then fails
 * to create it on the GPU.
 */
function sunShadowDrawn() {
  const sun = lighting?.sun;
  if (!sun?.castShadow) return true;
  return sun.shadow?.map?.depthTexture?.image?.width > 0;
}

/**
 * Every pass of a frame, with the weapon warm-up's copies in it for the one
 * frame they are queued for.
 *
 * The world copies hang off the camera, so the sky pass draws them too, and
 * that pass holds the sun's shadow update back (look.js drawSkyWorld). They
 * receive the shadow, so they wait for a frame after the shadow's first draw.
 */
function renderPasses() {
  const decoys = pendingDecoys && sunShadowDrawn() ? pendingDecoys : null;
  if (decoys) {
    pendingDecoys = null;
    camera.add(decoys.world);
    vmPass.camera.add(decoys.view);
    liveDecoys = decoys;
    viewDecoys = true;
  }
  try {
    drawPasses();
  } finally {
    if (decoys) {
      decoys.world.removeFromParent();
      decoys.view.removeFromParent();
      liveDecoys = null;
      viewDecoys = false;
    }
  }
}

function drawPasses() {
  passStamp.sky = 0;
  passStamp.world = 0;
  passStamp.bloom = 0;
  passStamp.vm = 0;
  if (fpsView.enabled) {
    const t = performance.now();
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
    passStamp.world = performance.now() - t;
    if ((viewModel.visible && viewModel.ready) || viewDecoys) {
      const t2 = performance.now();
      // The sun's map was redrawn inside the world's render just now.
      sunLookup?.update(lighting?.sun);
      vmPass.render();
      passStamp.vm = performance.now() - t2;
    }
    return;
  }
  // The smokes' and the players' shadows first: the world's sun term reads them.
  if (smokeVolumes) {
    const t = performance.now();
    smokeVolumes.renderShadows(camera);
    passStamp.smokeShadow = performance.now() - t;
  }
  if (bodyShadows) {
    const t = performance.now();
    _shadowCasters.length = 0;
    if (perf?.flags.shadowBodies !== false) {
      for (const b of liveBodies) if (b.group.visible && b.group.parent) _shadowCasters.push(b.group);
      // A gun on the ground with no shadow under it floats.
      for (const d of dropped.live) if (!d.proxy) _shadowCasters.push(d.group);
    }
    // The warm-up's copies cast too, so the gun's shadow variant is built with it.
    if (liveDecoys) _shadowCasters.push(liveDecoys.world);
    bodyShadows.update(scene, camera, _shadowCasters);
    passStamp.bodies = performance.now() - t;
  }
  // The viewmodel rides along inside this call (createMapRenderer's `overlay`),
  // last and with its own depth, so the gun is never clipped by a wall the
  // player is standing against — and never drawn after the bloom composite.
  if (mapRenderer) mapRenderer.render(camera);
  else {
    const t = performance.now();
    renderer.render(scene, camera);
    passStamp.world = performance.now() - t;
    if (viewModel.visible && viewModel.ready) {
      const t2 = performance.now();
      // The sun's map was redrawn inside the world's render just now.
      sunLookup?.update(lighting?.sun);
      vmPass.render();
      passStamp.vm = performance.now() - t2;
    }
  }
}

// ---- live body / third person ----------------------------------------------
// The explorer's walking body wears the same agent model the demo bodies do,
// driven from the movement sim (src/cs3d/liveBody.js). T puts the camera
// behind it — the way to watch the locomotion blend run on live input, and
// the path a bot's body will take.
const liveBody = new LiveBody(playerModels, () => pack?.world || null);

function collectPracticeXraySubjects() {
  const out = [];
  if (demoView.active) out.push(...demoView.xraySubjects());
  for (const b of practiceBots.list) {
    const obj = b.body?.group;
    if (!obj || !obj.visible || obj.userData.cs3dShadowOnly) continue;
    const snap = practiceBots.overlay(b.id);
    out.push({
      id: `bot-${b.id}`,
      object: obj,
      name: snap?.name || 'Bot',
      hp: snap?.hp ?? b.hp,
      side: snap?.side || b.side,
      duck: 0,
      items: xrayIconList({
        util: snap?.nades || [],
        primary: snap?.primary || b.weapon,
        items: [snap?.primary, snap?.pistol, snap?.held, b.weapon].filter(Boolean),
        active: snap?.held || b.weapon
      })
    });
  }
  const live = liveBody.body?.group;
  if (live?.visible && !liveBody.shadowOnly) {
    const snap = match.snapshot();
    out.push({
      id: 'you',
      object: live,
      name: snap.name || 'You',
      hp: snap.dead ? 0 : snap.hp,
      side: liveBody.side || lastSide,
      duck: liveBody.body.duck || 0,
      items: xrayIconList({
        util: snap.nades || [],
        primary: snap.primary,
        items: [snap.primary, snap.pistol, snap.held].filter(Boolean),
        active: snap.held
      })
    });
  }
  return out;
}

// ---- loop ------------------------------------------------------------------
let last = performance.now();
let lastPresent = 0;
let presentMs = 16.67;

function shouldPresent(now) {
  const cap = perf?.flags.fpsMax ?? 0;
  if (cap && now - lastPresent < 1000 / cap - 0.25) return false;
  presentMs = lastPresent > 0 ? now - lastPresent : 16.67;
  lastPresent = now;
  return true;
}
const _src = [0, 0, 0];
const _vmCube = new Float32Array(18);
const _vmColor = new THREE.Color();
const _toSunView = new THREE.Vector3();
const _invView = new THREE.Quaternion();
/** Milliseconds between shadow-map redraws while a body is on screen. */
const DYNAMIC_SHADOW_MS = 33;
let _bodyShadowAt = 0;
/**
 * The flashbang whiteout. A DOM layer rather than a post pass: it is a flat
 * white fill over everything including the HUD, which is what the game's is,
 * and it costs nothing on the frames where it is off.
 */
const flashOverlay = document.createElement('div');
flashOverlay.className = 'c3-flash';
uiRoot.appendChild(flashOverlay);
let _flashShown = 0;
const FRAME_RING = 200;
const frameMs = new Float64Array(FRAME_RING);
let frameI = 0;
let frameN = 0;
let profileAt = 0;

function updateProfile(now, dtMs) {
  frameMs[frameI] = dtMs;
  frameI = (frameI + 1) % FRAME_RING;
  if (frameN < FRAME_RING) frameN++;
  if (now - profileAt < 250) return;
  profileAt = now;
  const n = frameN;
  const copy = Array.from(frameMs.subarray(0, n)).sort((a, b) => a - b);
  const at = (p) => copy[Math.min(n - 1, Math.floor(p * (n - 1)))];
  const avg = copy.reduce((s, x) => s + x, 0) / n;
  const p10 = at(0.9);
  const p99 = at(0.99);
  const fps = (ms) => (ms > 0.05 ? Math.round(1000 / ms) : 0);
  const f = perf.flags;
  const info = renderer.info?.render;
  const draws = info?.calls != null ? `  draw ${info.calls}` : '';
  const med = copy[Math.floor((n - 1) / 2)];
  const lock = displayHzHint(med);
  hud.setProfile(
    `${fps(avg)} fps  avg ${avg.toFixed(1)}ms${lock ? `  ${lock}` : ''}\n` +
      `1% ${fps(p99)} (${p99.toFixed(1)}ms)  10% ${fps(p10)} (${p10.toFixed(1)}ms)\n` +
      `sky ${passStamp.sky.toFixed(1)}  world ${passStamp.world.toFixed(1)}  bloom ${passStamp.bloom.toFixed(1)}  vm ${passStamp.vm.toFixed(1)}\n` +
      `shadow ${passStamp.shadowDirty ? 'dirty' : 'cached'}${draws}\n` +
      `msaa ${f.msaa ? 1 : 0}  dpr ${f.dpr}  bloom ${f.bloom ? 1 : 0}  shadows ${f.shadows ? 1 : 0}\n` +
      `bodies ${f.shadowBodies ? 1 : 0}  simple ${f.simple ? 1 : 0}  skypass ${f.skyPass ? 1 : 0}\n` +
      `onesubmit ${f.oneSubmit ? 1 : 0}  static ${f.staticRefresh ? 1 : 0}  bundles ${f.bundles ? 1 : 0}\n` +
      `fps_max ${f.fpsMax}`
  );
}

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const lockEyes = camMode === 'spectate' && spectateEyes && spectateKey;
  // Down: the camera leaves your head and looks at your body from behind
  // (deathCam.js) until you are alive again, with no gun, no crosshair and no
  // walking about as a ghost.
  if (death && !match.dead) {
    death = null;
    _lastHitFrom = null;
  }
  const deadView = !!death && player.mode === 'walk' && camMode !== 'spectate' && demoView.povSlot === null;
  if (deadView !== _deadShown) {
    _deadShown = deadView;
    uiRoot.classList.toggle('is-dead', deadView);
  }
  if (!lockEyes) {
    // A duel's opening moment: look around, nobody moves. Nor does a body.
    const keys = duel.frozen || deadView ? { ...player.input } : null;
    if (keys) {
      player.input.fwd = 0;
      player.input.side = 0;
      player.input.up = 0;
      player.input.jump = false;
    }
    player.update(dt);
    if (keys) Object.assign(player.input, keys);
  } else player.flyVel.set(0, 0, 0);
  // Footfalls on the game's own step timer (footsteps.js): every 300 ms at a
  // run, 400 ms under 220 u/s, none walking or under 135. Jumps and landings
  // come from the sim itself.
  sound.steps({
    speed: Math.hypot(player.vel.x, player.vel.y, player.vel.z),
    dt,
    onGround: !!player.onGround,
    ducking: !!player.crouched,
    walking: !!player.input.walk,
    off: lockEyes || player.mode !== 'walk' || match.dead || !!player.onLadder,
    side: lastSide
  });
  // Recoil, after the body and before anything reads the camera.
  //
  // The punch is NOT fed back into the player's own yaw and pitch: it is a
  // layer over them, so it decays away on its own and the aim underneath is
  // exactly where the mouse left it. That is the game's model and it is the
  // reason a spray recovers to the same spot rather than drifting.
  {
    const weapon = vmAssets.stats?.(held) || null;
    const cycle = weapon ? (Array.isArray(weapon.cycleTime) ? weapon.cycleTime[0] : weapon.cycleTime) || 0.1 : 0.1;
    // The scope: down whenever there is no first-person player to look
    // through it, back up when a bolt is home, eased toward its level.
    if (
      (scope.level > 0 || scope.resumeAt > 0) &&
      (player.mode !== 'walk' || thirdPerson || match.dead || camMode === 'spectate' || demoView.povSlot !== null)
    ) {
      dropScope(scope, held);
    }
    stepScope(scope, weapon, dt, now / 1000);
    applyScope(weapon);
    updateRecoil(recoilState, dt);
    updateRecoilIndex(recoilState, dt, cycle, now / 1000);
    if (weapon) updateAccuracy(accuracyState, accuracyWeapon(weapon), playerAccuracyState(), dt, accuracyMode(scope));
    // Holding an automatic weapon's trigger keeps firing at its cycle time, and
    // it has to happen HERE — before the camera and the viewmodel read the
    // punch, and after the decay. A shot moves the view punch instantly (it is
    // a position kick, not a velocity), so a shot fired between the camera's
    // read and the viewmodel's leaves the gun counter-rotating by a degree
    // against a camera that has not moved, once per shot, at ten a second.
    if (
      viewModel.ready &&
      attackHeld.primary &&
      viewModel.isAuto &&
      !(demoView.active && demoView.povSlot !== null)
    ) {
      tryAttack('primary', { held: true });
    }
    // The camera takes its share of the punch. `povSlot`, not `active`: a demo
    // is `active` from the moment it is dropped, but it only OWNS the camera
    // while a POV is selected — and with one loaded and no POV chosen the
    // player is still walking around shooting, and would otherwise be doing it
    // with a frozen crosshair.
    if (player.mode === 'walk' && !thirdPerson && !deadView && demoView.povSlot === null) {
      cameraPunch(recoilState, _cam);
      // Source QAngle into three's camera: pitch is positive DOWN there and up
      // here, and yaw is positive LEFT in both. Roll is Source z.
      camera.rotation.set(
        player.pitch - _cam[0] * (Math.PI / 180),
        player.yaw + _cam[1] * (Math.PI / 180),
        (_cam[2] || 0) * (Math.PI / 180),
        'YXZ'
      );
    }
  }
  // The walking body's own agent model, posed from the sim every frame; shown
  // in third person, kept in step in first, where only its shadow is drawn.
  const inThird = (thirdPerson || deadView) && player.mode === 'walk';
  liveBody.setSide(lastSide);
  liveBody.update(player, dt, {
    visible: inThird && camMode !== 'spectate',
    alive: !match.dead,
    shadow: player.mode === 'walk' && camMode !== 'spectate',
    // Behind the boot screen nothing of the scene is drawn yet.
    drawing: warmDone
  });
  practiceBots.update(dt);
  // The duel holds still while you are out of the game (menu up, mouse free).
  duel.update(controls.locked && !pauseMenu?.open ? dt : 0);
  if (deadView) placeDeathCamera(now);
  else if (inThird) placeThirdPersonCamera(camera, player.world);
  if (player.mode === 'walk' && player.sim) damageIndicator.update(dt, player.sim.pos, sourceYawFromCamera(player.yaw));
  updateViewModel(dt, inThird);
  flushOwnTracers();
  // The pull-out's own sounds, as its clip passes them.
  sound.drawFrame(viewModel, dt);
  // Utility. The throw state machine first (it is what spawns projectiles),
  // then the projectiles themselves at a fixed 64 Hz, then whatever they left
  // behind. All three are no-ops when nothing has been thrown.
  throwControl.update(dt);
  projectiles.update(dt);
  dropped.update(
    dt,
    player.mode === 'walk' && !match.dead && camMode !== 'spectate'
      ? { x: player.sim.pos.x, y: player.sim.pos.y, z: player.sim.pos.z }
      : null,
    (d) => takeDropped(d, { replace: false })
  );
  nadeEffects.update(dt, now / 1000);
  dynamicLights.update(dt, camera);
  blood.update(dt, camera);
  // The doors swing here, which moves both what is drawn and what the tracer
  // sees — they are the same box (src/cs3d/interactives.js).
  interactives.update(dt);
  shooting.update(dt);
  // The holes and the streaks. Both are no-ops until the bullet pack lands and
  // until something has actually been shot.
  decals.update(dt);
  tracers.update(dt);
  muzzleWorld.update(dt, camera);
  muzzleView.update(dt, vmPass.camera);
  if (throwControl.active) hud.setThrow(throwControl.status());
  if (_shotClearAt && now > _shotClearAt) {
    _shotClearAt = 0;
    hud.setShot(null);
  }
  // After the player: in POV the demo owns the camera, and writing second wins.
  demoView.update(now);
  applySpectateEyes();
  // The overlay is the worse of the two blinds: one you walked into yourself,
  // and one the player whose eyes you are borrowing walked into. Read AFTER
  // demoView.update, which is what recomputes the demo's.
  const flashNow = Math.max(nadeEffects.flash, demoNades.flash);
  if (flashNow !== _flashShown) {
    _flashShown = flashNow;
    flashOverlay.style.opacity = _flashShown > 0.002 ? String(_flashShown) : '0';
  }
  if (demoView.active) hud.setDemoStatus(demoView.status());
  // A body on screen is a shadow caster that walks and animates, so the sun's
  // cached shadow map (sky.js: static map, static sun, redraw only when the
  // volume moves) has to be redrawn while one is visible. Only while one is —
  // an empty map keeps the cheap path — and at 30 Hz, not per frame: the pass
  // draws the whole map, which measured about a third again on top of a frame,
  // and a walking player's shadow being one 30th of a second stale is not
  // something anyone can see.
  //
  // Only without the bodies' own shadow pass (bodyShadows.js), which draws
  // nothing but the bodies, every frame, and leaves this map to the world.
  if (
    !bodyShadows &&
    perf?.flags.shadowBodies &&
    lighting?.sun?.castShadow &&
    now - _bodyShadowAt >= DYNAMIC_SHADOW_MS
  ) {
    for (const b of liveBodies) {
      if (!b.group.visible || !b.group.parent) continue;
      _bodyShadowAt = now;
      lighting.markShadowDirty();
      break;
    }
  }
  lighting?.update();
  passStamp.shadowDirty = lighting?.sun?.shadow?.needsUpdate ? 1 : 0;
  pack?.materials?.setTime(now / 1000);
  _xraySubjects = !cleanView && xray?.enabled ? collectPracticeXraySubjects() : [];
  xray?.updateLabels(camera, _xraySubjects);
  let presented = false;
  if (warm && !warmDone && renderer.backend) stepWarm(now);
  else {
    presented = !renderer.backend || shouldPresent(now);
    if (renderer.backend && presented) renderFrame();
  }
  updateInspector(now);
  // The ears go where the camera just drew from.
  sound.listener(camera);
  if (perf?.flags.profile && presented) updateProfile(now, presentMs);
  // HUD read-outs are cheap; positions shown in Source coordinates.
  // The walking body reports its feet (the camera may be behind it in third
  // person); the fly camera reports the ground under its eyes.
  const p = player.mode === 'walk' ? player.feet : camera.position;
  const s = sceneToSource(p.x, player.mode === 'walk' ? p.y : p.y - 64, p.z);
  _src[0] = s[0];
  _src[1] = s[1];
  _src[2] = s[2];
  const speed = player.mode === 'walk' ? Math.hypot(player.vel.x, player.vel.z) : player.flyVel.length();
  hud.setStatus(_src, speed);
  if (presented) hud.tickFps();
  if (_respawnAt && now >= _respawnAt && camMode !== 'spectate') {
    _respawnAt = 0;
    match.respawn();
    spawnAt();
  }
  match.tick(dt);
  const demo = demoView.active ? demoView.status() : null;
  const marks = demoView.active ? demoView.marks.slice() : [];
  const overlay = camMode === 'spectate' ? spectateOverlay() : null;
  if (camMode !== 'spectate' && (!demoView.active || demoView.povSlot === null)) {
    marks.push({ x: _src[0], y: _src[1], z: _src[2], yaw: sourceYawFromCamera(player.yaw), self: true, side: lastSide });
  }
  for (const b of practiceBots.alive()) {
    marks.push({ x: b.origin.x, y: b.origin.y, z: b.origin.z, yaw: b.yaw, side: b.side });
  }
  for (const m of duel.marks()) marks.push(m);
  let ctAlive;
  let tAlive;
  if (demoView.active) {
    ctAlive = demoView.marks.filter((p) => p.side === 'CT').length;
    tAlive = demoView.marks.filter((p) => p.side === 'T').length;
  }
  const hudSrc = overlay && Number.isFinite(overlay.x) ? [overlay.x, overlay.y, overlay.z] : _src;
  const hudYaw = overlay && overlay.yaw != null ? overlay.yaw : sourceYawFromCamera(player.yaw);
  if (camMode === 'spectate') syncSpectateHud();
  const radarFrame = demoView.active
    ? demoView.radarFrame()
    : practiceRadarFrame({
        match,
        player,
        src: hudSrc,
        yaw: hudYaw,
        pitch: overlay?.pitch ?? -player.pitch * (180 / Math.PI),
        bots: practiceBots,
        projectiles,
        nadeEffects,
        overlay
      });
  matchHud.update({
    src: hudSrc,
    yaw: hudYaw,
    marks,
    clock: demo ? demo.clock : undefined,
    ctAlive,
    tAlive,
    overlay: overlay || undefined,
    radarFrame
  });
}

window.addEventListener('resize', () => applyPracticeDisplay());

// Nothing streams and nothing renders until the entitlement answer is in: the
// map pack is tens of megabytes and there is no reason to spend them on an
// account that is about to be shown a lock instead of a map.
void mapPracticeAllowed().then((allowed) => {
  if (!allowed) {
    showMapPracticeLock();
    return;
  }
  boot();
  requestAnimationFrame(frame);
  const duelSize = Number(params.get('duels'));
  if (duelSize === 1 || duelSize === 2 || duelSize === 3) duel.start(duelSize);
});

if (import.meta.env.DEV || params.get('bench') === '1') {
  // `frame` too: a hidden tab gets no rAF, so driving it by hand is the only
  // way to render (and screenshot) the real path from a headless session.
  // `?bench=1` hands the same handle to scripts/cs3d-bench.mjs on a real build.
  window.__cs3d = { THREE, scene, camera, hud, player, nadeEffects, demoNades, projectiles, dropped, throwControl, get pack() { return pack; }, renderer, lighting: () => lighting, fpsView, demoView, playerModels, practiceBots, duel, viewModel, vmPass, vmTuner, buyMenu, pauseMenu, match, matchHud, frame, renderFrame, sunTracker, get mapRenderer() { return mapRenderer; }, get aoPass() { return aoPass; }, dynamicLights, get bodyShadows() { return bodyShadows; }, get sunLookup() { return sunLookup; }, get smokeVolumes() { return smokeVolumes; }, get perf() { return perf; },
    tracers, muzzleWorld, muzzleView, sound, decals, blood, shooting, controls,
    /** One primary shot without pointer lock, which a headless page never gets. */
    fire(held = false) {
      const was = controls.locked;
      controls.locked = true;
      try {
        tryAttack('primary', { held });
      } finally {
        controls.locked = was;
      }
    } };
}
