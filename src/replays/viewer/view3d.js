// ---------------------------------------------------------------------------
// src/replays/viewer/view3d.js
// The 3D map inside the timeline viewer, in place of the radar canvas.
//
// The timeline still owns the clock: it samples a tick, hands over the same
// `states` array the radar draws from, and this positions bodies against it.
// Utility, dropped weapons, viewmodels and shooting are not reimplemented
// here — they are the map-practice systems (DemoNades, NadeEffects, ViewModel,
// DroppedWeapons, Shooting / Tracers / Decals), driven by that same playhead.
//
// It stays mounted once created. Switching back to 2D hides the canvas and
// stops the render loop; switching in again is a class toggle, not a reload,
// because streaming Nuke's pack costs seconds and the whole point of the
// button is flicking between the two views of one moment.
//
// Camera modes (F toggles the follow pair, G the free pair, wheel cycles all):
//   walk    Map Practice walking body.
//   fly     Map Practice noclip.
//   pov     recorded first person (player watch). Click a roster number to jump.
//   third   behind that same player.
// Zoom is no longer on the wheel in 3D; the wheel steps this list.
// ---------------------------------------------------------------------------

import * as THREE from 'three/webgpu';
import '../../cs3d/cs3d.css';
import { MapPack, assetBase } from '../../cs3d/mapLoader.js';
import { MapLighting } from '../../cs3d/sky.js';
import { FpsView } from '../../cs3d/fpsView.js';
import { CS2_LOOK } from '../../cs3d/grade.js';
import { createViewerKeys, ROAM_KEYS } from './viewerKeys.js';
import { patchWebGPUPartialAttributeUpload, patchNodeMaterialTypeLookup, patchSharedBatchShaders, patchFrameSubmits, patchStaticRefresh, trackRenderObjects, patchGlslDepthLoad, patchShadowPassClear, patchKeepBackgroundNode, patchAsyncPipelines, patchSharedLightsNode, patchNodeTypeMemo, patchFastNodeChildren, patchNodeBuilderLookups } from '../../cs3d/threePatches.js';
import { raiseGpuLimits } from '../../cs3d/gpuLimits.js';
import { createLook, createMapRenderer, loadPostLut, installMapGrade, setupBloom } from '../../cs3d/look.js';
import { createBootScreen, packProgress } from '../../cs3d/bootScreen.js';
import { STALL_MS, buildFailureReport, copyText, createBootTrace } from './view3dErrors.js';
import { capOf, createFrameCap } from './frameCap.js';
import { sharedPlayerModels } from '../../cs3d/playerModels.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import {
  ViewModelAssets,
  ViewModel,
  createViewModelPass,
  muzzleToWorldView,
  VIEWMODEL_ENV_INTENSITY,
  VIEWMODEL_SUN,
  VIEWMODEL_MAP_LIGHT
} from '../../cs3d/viewModel.js';
import { DemoNades } from '../../cs3d/demoNades.js';
import { NadeEffects, HE_RADIUS, HE_DAMAGE } from '../../cs3d/nadeEffects.js';
import { DroppedWeapons } from '../../cs3d/droppedWeapons.js';
import { Interactives } from '../../cs3d/interactives.js';
import { Shooting } from '../../cs3d/shooting.js';
import { BulletAssets } from '../../cs3d/bulletPack.js';
import { Decals } from '../../cs3d/decals.js';
import { Tracers } from '../../cs3d/tracers.js';
import { SunTracker, loadShadowMask } from '../../cs3d/sunlight.js';
import { BodyShadows, showBody } from '../../cs3d/bodyShadows.js';
import { createShaderWarmup } from '../../cs3d/shaderWarmup.js';
import { sharedSettings, volumeFor, getResolutionSpec, VIEWMODEL_FOV_MIN, VIEWMODEL_FOV_MAX } from '../../core/SettingsManager.js';
import { bulletDirection } from '../../../shared/sim3d/inaccuracy.js';
import { cs3dMap } from '../../../shared/cs3d/maps.js';
import { cameraYawFromSource, sourceYawFromCamera } from '../../../shared/sim3d/units.js';
import { sourceVFovFromHFov } from '../../utils/MathUtils.js';
import {
  HULL_STAND,
  HULL_DUCK,
  EYE_STAND,
  EYE_DUCK,
  HULL_HALF_WIDE
} from '../../../shared/sim3d/constants.js';
import { FLAG_DUCKING, FLAG_AIRBORNE, FLAG_HAS_HELMET, FLAG_SCOPED, PLAYER_SLOTS } from '../shared/tickFormat.js';
import { LENS_AT, scopeBlur, scopeSpec, scopedHFov, stepScope } from './scopeView.js';
import { DemoAudio } from '../../cs3d/demoAudio.js';
import { StepClock, seedOf, JUMP_RISE, JUMP_TICKS, PLAYER_GRAVITY, landVolume } from '../../cs3d/footsteps.js';
import { bouncesOf } from '../../cs3d/grenadeBounces.js';
import { SmokeVolumePass } from '../../cs3d/smokeVolumes.js';
import { SunShadowLookup } from '../../cs3d/sunShadowLookup.js';
import { AmbientOcclusionPass } from '../../cs3d/ambientOcclusion.js';
import { DynamicLights, muzzleFlash } from '../../cs3d/dynamicLights.js';
import { createRayWorld } from '../../cs3d/rayWorld.js';
import { Player } from '../../cs3d/player.js';
import { Controls } from '../../cs3d/controls.js';
import { placeThirdPersonCamera, THIRD_PERSON_BACK } from '../../cs3d/thirdPerson.js';
import { mountCrosshair } from '../../cs3d/crosshairOverlay.js';
import { rayAabb, botBox, hitgroupFromHeight } from '../../cs3d/practiceBots.js';
import { isGun, isGrenade, bareWeapon, hudLoadout, inventoryAt, viewModelWeaponName } from './equipmentIcons.js';
import { createXrayPass, markXrayObject, xrayIconList } from '../../cs3d/xray.js';
import { createMatchHud } from '../../cs3d/matchHud.js';
import { BloodSpray } from '../../cs3d/blood.js';
import {
  consumeForward,
  resolveDemoHit,
  applyTraceHit,
  killedOnTick,
  createPovFlinch,
  addPovFlinch,
  decayPovFlinch,
  resetPovFlinch,
  scaledAimPunch,
  scaledCameraPunch
} from '../../cs3d/demoHits.js';
import { demoShotPunch, demoSprayPunch, shotsByPlayer } from '../../cs3d/demoRecoil.js';
import { canSpectateSlot, DEATH_FOLLOW_SECONDS, deathFollowShouldSnap, nextCamMode, nextFollowSlot } from './view3dFollow.js';
import { keysAt } from './keypresses.js';
import { createDemoAimAnalytics, smokesAt, throughSmoke } from './demoAimAnalytics.js';
import { createAimOverlay } from './aimOverlay.js';

const DEG = Math.PI / 180;
/**
 * Longest the boot screen waits on shaders once everything has downloaded.
 * The warm-up normally finishes well inside this; it is the rail for a GPU
 * that compiles far slower than measured, not a target.
 */
const WARM_MAX_MS = 20000;
/** Longest the boot screen waits on the agent and viewmodel packs. A slow pack still gets the map. */
const PEOPLE_MAX_MS = 8000;

/** Yield to the event loop without the 4 ms clamp (or a hidden tab's 1 s one). */
function yieldNow() {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => resolve();
    ch.port2.postMessage(0);
  });
}
/** `?c3debug=1` exposes the scene as `window.__c3` (see bootScene). */
const DEBUG_3D = typeof location !== 'undefined' && new URLSearchParams(location.search).get('c3debug') === '1';
/** Per-pass milliseconds of the last frame, filled only under `?c3debug=1`. */
const frameStamp = { sky: 0, world: 0, bloom: 0, vm: 0, bodies: 0, total: 0 };
const RAD = 180 / Math.PI;

const TEAM_COLOR = { T: 0xd9a24a, CT: 0x5b87e0 };
/** Stands in for a missing event list, so "the same list as last frame" stays true. */
const NO_EVENTS = Object.freeze([]);

/**
 * Ticks either side of the moment a body's speed is measured over.
 *
 * Positions are stored to a quarter unit, so one tick of movement at a run
 * (about 4 units) reads as 240 one tick and 256 the next. Taken frame to frame
 * that flicker went straight into the gun's bob as a jitter on top of its
 * cycle, and into the legs. Over 8 ticks the rounding is under 3 u/s. Centred,
 * because the whole round is loaded: no lag, unlike a trailing average.
 */
const SPEED_HALF_TICKS = 4;
/** Faster than this between two samples is a respawn or a teleport, not running. */
const SPEED_MAX = 1000;
/** Scratch for the footstep clock's output. */
const _falls = [];
/** Scratch samples for soundAir. */
const _airA = {};
const _airB = {};
const _velA = {};
const _velB = {};
const _vel = { speed: 0, yaw: 0 };

/** Scratch for the viewmodel's ambient sample; see updateViewModel. */
const _vmCube = new Float32Array(18);
const _vmColor = new THREE.Color();
const _toSunView = new THREE.Vector3();
const _invView = new THREE.Quaternion();
const _sample = {};
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _fwd = new THREE.Vector3();
const _povFeet = new THREE.Vector3();
const _camPunch = [0, 0, 0];
const _aimPunch = [0, 0, 0];
/** The POV's spray punch this frame (src/cs3d/demoRecoil.js); zero outside POV. */
const _spray = { aim: [0, 0, 0], camera: [0, 0, 0], viewPunch: [0, 0], state: null };

// CS2 / Source horizontal FOV (4:3). Three.js cameras take the matching
// vertical; passing 90 through raw was much wider than the game.
const FOV_DEFAULT = 90;
const FOV_MIN = 25;
const FOV_MAX = 90;
/** How far scroll magnifies a POV: the view's middle eighth across. */
const POV_ZOOM_MAX = 8;
const ORBIT_MIN = 40;
const ORBIT_MAX = 500;

/**
 * @param {object} opts
 * @param {number} [opts.pixelRatio]  canvas pixels per CSS pixel; the screen's (up to 2) by default.
 *   An offscreen GIF render fixes it so the picture is the same size on any screen.
 * @param {(reason: string) => void} [opts.onFailed]  the scene died after start() returned to its
 *   caller's control, e.g. the GPU device was lost. The host drops the view and can build another.
 */
export function createView3d({ slug, onModeChange, onFailed = null, onSettingsChange = null, onFrame = null, sampleSlot, tickRange, pixelRatio = null, xray: xrayDefault = true }) {
  const canvas = document.createElement('canvas');
  canvas.className = 'rv-3d-canvas';

  let disposed = false;
  let renderer = null;
  /** One GPU submit per frame (threePatches.js); null on WebGL. */
  let frameSubmits = null;
  /** What lets the renderer be collected once it is disposed (threePatches.js). */
  let renderObjects = null;
  let scene = null;
  let camera = null;
  let pack = null;
  let lighting = null;
  let mapRenderer = null;
  /**
   * The map as flat greys by surface area (src/cs3d/fpsView.js, the explorer's
   * flat view), when graphics3d.flat asks for it. Players, guns and effects
   * keep their textures; only the map's own materials go grey.
   */
  let flatView = null;
  /** Up once the map and its sky are both in: the greys are fitted to the whole map's areas. */
  let flatGate = false;
  /** The bloom pass, and whether it was on before the flat view turned it off. */
  let bloomRef = null;
  let flatBloomWas = null;
  /**
   * The picture settings the scene was built with (graphics3d.msaa and
   * .textures): both are fixed at build, so the host builds the view again
   * when either changes (needsRebuild). Null until bootScene has run.
   */
  let builtMsaa = null;
  let builtTextureScale = null;
  /** The grade's uniforms and their values as the map set them, for the brightness setting. */
  let gradeKnobs = null;
  let gradeBase = null;
  let boot = null;
  let raf = 0;
  let ready = false;
  let failed = null;
  /** What failed and how, for the host's report (failureReport). */
  let failureCause = null;
  /** The boot's step-by-step record (view3dErrors.js), kept after a failure for the report. */
  let trace = null;
  let stallTimer = 0;
  let stuckEl = null;
  let visible = false;
  let player = null;
  let controls = null;
  let crosshair = null;
  /**
   * The Crosshair instance behind that canvas.
   *
   * It owns `canvas.style.display` — an INLINE style, which beats the UA's
   * `[hidden] { display: none }`. Toggling the `hidden` attribute alone
   * therefore did nothing, and the 3D crosshair stayed painted over the 2D
   * radar after switching back. Visibility goes through the object that owns
   * the property.
   */
  let crosshairXh = null;

  /**
   * Show or hide the crosshair overlay.
   *
   * Both mechanisms, deliberately: `setVisible` for the inline `display` the
   * Crosshair class owns (and to stop it redrawing while off screen), and the
   * `hidden` attribute so the element is out of the accessibility tree too.
   * Setting only one of them is what left it painted over the 2D radar.
   */
  function setCrosshairVisible(on) {
    if (!crosshair) return;
    crosshairXh?.setVisible(Boolean(on));
    crosshair.hidden = !on;
  }
  let lastNow = 0;
  /** graphics3d.fpsCap: which of the display's frames are drawn. */
  const frameCap = createFrameCap();
  /** A GIF is being captured: the live loop is stopped and frames are drawn on the capture's clock. */
  let capturing = false;
  /** Seconds on the clip's clock, starting from wall time so a trigger timed before the capture still lines up. */
  let captureVmNow = 0;
  /** The capture is of this one player: the camera stays with them through their death, on no one else. */
  let capturePinned = false;
  /** The box the canvas was last fitted to; see resize(). */
  let sizedW = 0;
  let sizedH = 0;
  /** ...and the resolution it was fitted at: 'native' or WxH. */
  let sizedRes = '';
  const faultsSeen = new Set();

  /**
   * A fault in the scene costs that frame and nothing else. The timeline's clock
   * calls in here, and the radar and the transport have to outlive whatever goes
   * wrong on this side. Each distinct fault logs once, not 60 times a second.
   */
  function reportFault(where, err) {
    const key = `${where}: ${err?.message || err}`;
    if (faultsSeen.has(key)) return;
    faultsSeen.add(key);
    console.error(`view3d: ${key}`, err);
  }

  /** The scene cannot go on. What happens next is the host's call. */
  function fail(reason, error = null, title = '3D stopped') {
    if (failed || disposed) return;
    failed = String(reason);
    failureCause = { title, error: error || failed };
    stopStallWatch();
    ready = false;
    syncLoop();
    console.error(`view3d: ${failed}`);
    onFailed?.(failed);
  }

  /**
   * A boot that stops moving says so on its screen: the step it is stuck on,
   * a copy of the details, and the way back to 2D. It keeps trying meanwhile,
   * and the notice goes again if it starts moving.
   */
  function startStallWatch() {
    clearInterval(stallTimer);
    stallTimer = setInterval(() => {
      if (disposed || ready || failed || !trace) {
        stopStallWatch();
        return;
      }
      const idle = trace.idleMs;
      if (idle < STALL_MS) {
        stuckEl?.remove();
        stuckEl = null;
        return;
      }
      if (!boot?.el) return;
      const stuckFor = () => `No progress for ${Math.round(trace.idleMs / 1000)} s`;
      if (!stuckEl) {
        stuckEl = document.createElement('div');
        stuckEl.className = 'c3-boot-stuck';
        stuckEl.innerHTML =
          '<span class="c3-boot-stuck-text"></span>' +
          '<span class="c3-boot-stuck-actions">' +
          '<button type="button" class="c3-boot-stuck-btn" data-stuck-copy>Copy details</button>' +
          '<button type="button" class="c3-boot-stuck-btn" data-stuck-leave>Back to 2D</button>' +
          '</span>';
        stuckEl.addEventListener('click', (e) => {
          if (e.target.closest('[data-stuck-copy]')) {
            const report = buildFailureReport({ title: '3D is stuck', error: stuckFor(), trace, renderer });
            void copyText(report.text).then((ok) => {
              const b = stuckEl?.querySelector('[data-stuck-copy]');
              if (b) b.textContent = ok ? 'Copied' : 'Copy failed';
            });
          } else if (e.target.closest('[data-stuck-leave]')) {
            fail(stuckFor(), null, '3D got stuck');
          }
        });
        boot.el.appendChild(stuckEl);
      }
      stuckEl.querySelector('.c3-boot-stuck-text').textContent = `${stuckFor()}: ${trace.current}`;
    }, 1000);
  }

  function stopStallWatch() {
    clearInterval(stallTimer);
    stallTimer = 0;
    stuckEl?.remove();
    stuckEl = null;
  }

  let altHeld = false;
  let corpseRound = '';

  // Camera state. 'pov' | 'third' | 'fly' | 'walk'
  let mode = 'pov';
  let povSlot = -1; // index into the last frame's live slots
  let fov = FOV_DEFAULT;
  /**
   * Scroll zoom over a POV: the part of the player's view that is on screen,
   * as a window into it. `z` 1 is the whole view at the player's own FOV;
   * `u`/`v` are the window's top left corner, as fractions of the whole.
   */
  const povZoom = { z: 1, u: 0, v: 0 };
  /** The right button is held over free roam: the mouse is looking, not pointing. */
  let lookHeld = false;
  let eyeSmooth = EYE_STAND;
  const orbit = {
    dist: THIRD_PERSON_BACK,
    seeded: false,
    target: new THREE.Vector3()
  };

  // Last frame handed in by the viewer, and the tick before it (the animation
  // clock is demo time: the mixers advance by the tick delta between frames,
  // never by wall time, so scrubbing and speed changes stay tick-exact).
  let frame = null;
  let lastTick = null;
  /** Demo seconds to feed the viewmodel this rAF. Zero while the playhead is held. */
  let demoAnimDt = 0;
  /** Demo tick at which a death-hold switches to the killer; null when idle. */
  let deathFollowUntilTick = null;

  // The agents: CS2's own models, animated from the tick record
  // (src/cs3d/playerModels.js). Shared with the explorer; one download per
  // page. Until it lands — or without the pack — the placeholder cylinders draw.
  const models = sharedPlayerModels();
  const probeGridOf = () => pack?.probeGrid || null;
  /** Whose light the shared models stood in before this view: an offscreen GIF must hand them back. */
  let probeGridBefore = null;

  // The hands and the gun in them (src/cs3d/viewModel.js), over the pack
  // scripts/cs3d-weapons.mjs builds. POV only: in third person, fly or walk
  // there is nobody whose hands these are.
  //
  // Everything it needs comes from the tick the viewer is showing — the held
  // weapon, the eye angles, the speed, whether the feet are on the ground — so
  // the gun sways and bobs on the demo's own motion rather than on wall time,
  // and it kicks on the ticks that player actually pulled the trigger.
  const vmAssets = new ViewModelAssets();
  const viewModel = new ViewModel(vmAssets);
  // The page's one settings store: viewmodel, crosshair, volume, 3D renderer.
  const vmSettings = sharedSettings();
  const bulletAssets = new BulletAssets();
  const sunTracker = new SunTracker();
  const _sunAsk = new THREE.Vector3();
  let vmPass = null;
  /** The players' own shadow on the map (src/cs3d/bodyShadows.js). */
  let bodyShadows = null;
  /** The sun's shadow map, read where the gun is (src/cs3d/sunShadowLookup.js). */
  let sunLookup = null;
  /** The smoke pass when it draws volumes, for the clouds' own shadow; null with cards. */
  let smokeVolumes = null;
  /** Body groups handed to it each frame; filled once the actors exist. */
  const casters = [];
  let xray = null;
  /** On from the start in the viewer (X turns it off); an off-screen GIF view asks for it off. */
  let xrayWanted = xrayDefault !== false;
  let _xraySubjects = [];
  let matchHud = null;
  let hudOn = false;
  /** The POV player's state for the viewmodel, rebuilt by applyFrame(). */
  let povState = null;
  /** The watched player's scope: 0 at the hip, 1 fully zoomed, eased per frame. */
  let scopeAmount = 0;
  /** How the scoped weapon zooms (scopeView.js). Kept while it zooms back out. */
  let scopeNow = null;
  /**
   * Shots, grenades and footsteps (src/cs3d/demoAudio.js). Created on the first
   * click or key press in the page, because a browser will not start audio
   * before one.
   */
  let demoAudio = null;
  /** Sound on (audio.replaySound) and how loud (master x replays), from settings. */
  const soundOnNow = () => vmSettings.data.audio?.replaySound !== false;
  const replayVolume = () => volumeFor(vmSettings.data, 'replays');
  // The host's sound and aim buttons follow a change made by a key, the
  // settings screen or another tab.
  vmSettings.onChange(() => {
    if (disposed) return;
    // A new resolution refits the canvas; anything else leaves it be.
    if (renderer) resize();
    applyFlat();
    applyBrightness();
    onSettingsChange?.();
  });
  /** Tick the grenade and bomb scan last ran to, so each one sounds once. */
  let lastBlastTick = null;
  let lastBlastRound = '';
  /** The volumetric smoke pass (src/cs3d/smokeVolumes.js). */
  let smokePass = null;
  /** Contact darkening from the frame's depth (src/cs3d/ambientOcclusion.js). */
  let aoPass = null;
  /**
   * The map as a sound sees it, for muffling through walls: the light band
   * (solid world and entities, not the invisible clips), the same set a
   * flashbang's line of sight uses. Built when the map's collision arrives.
   */
  let soundRays = null;
  /** The weapon dictionary whose samples were last asked for. */
  let soundWeapons = null;
  /** Demo seconds the frame being drawn moved by; positive only while playing forward. */
  let demoAnimDtForSound = 0;
  /**
   * The last step forward in time, for placing sounds inside it: the demo
   * seconds it covered and the wall seconds it took. An event that fell part
   * way through it plays that far into the next frame instead of on the frame
   * clock, so sounds keep their own spacing (see soundDelay).
   */
  let soundDemoDt = 0;
  let soundFrameReal = 0;
  let lastAdvanceMs = 0;
  /** True while the timeline is being dragged: sounds drop to 10% (demoAudio.js SCRUB_LEVEL). */
  let scrubbing = false;
  /** The weapon the viewmodel was last given, and whose: a change of weapon for the same player plays the draw. */
  let vmHeld = '';
  let vmHeldSlot = -1;
  /** The pull-out being played: which weapon, and how many of its sound cues have gone. */
  let drawCue = null;
  /** Whether the watched player was scoped on the last frame, for the zoom sound. */
  let wasScoped = false;
  /** Tick the shot scan last ran to, so each shot kicks the gun exactly once. */
  let lastShotTick = null;
  /** The round's shots, one tick-ordered list per player, for the spray punch. */
  let sprayShots = null;
  let sprayShotsOf = null;
  let lastShotRound = '';
  let lastHurtTick = null;
  let lastHurtRound = '';
  const povFlinch = createPovFlinch();
  let blood = null;
  /** One line the first time the gun actually draws, so "no hands" is answerable. */
  let vmDrew = false;

  // Map-practice systems. Built in bootScene once the camera exists; until
  // then every call site that uses them is a no-op.
  let nadeEffects = null;
  /** Muzzle flashes, fire, blasts: what lights the map and the players for a moment (dynamicLights.js). */
  let dynamicLights = null;
  let demoNades = null;
  let interactives = null;
  let dropped = null;
  let shooting = null;
  let worldShots = null;
  let decals = null;
  let tracers = null;
  let flashOverlay = null;
  let _flashShown = 0;
  let demoFireWeapon = '';
  let shotShooterSlot = -1;
  /**
   * Tracers of the watched player's own shots, waiting for the frame's camera
   * and gun to be posed: they start at the muzzle on screen (flushOwnTracers).
   */
  const ownTracers = [];
  /** Seconds from now the impacts of the shot being traced fall at (soundDelay). */
  let impactDelay = 0;

  // ---- keypress overlay -----------------------------------------------------
  //
  // DOM over the canvas, like the flash overlay: it is text and key caps, and
  // per-frame class toggles are cheaper and crisper than drawing them into
  // the scene. Follows whoever the camera follows; free roam is nobody's
  // hands, so it hides there.
  let keysOn = false;
  let keysEl = null;
  /** key name -> element, filled when the overlay is built. */
  let keyEls = null;
  /** key name -> last demo tick it was genuinely down, for de-flicker. */
  let keyLit = {};
  let keysTick = null;
  let keysSlot = -1;
  let keysRound = '';
  const KEYS_SCRATCH = {};
  const KEY_NAMES = ['w', 'a', 's', 'd', 'ctrl', 'shift', 'space', 'm1', 'm2'];
  /** A key that drops out for under this long stays lit (seconds). */
  const KEY_STICKY = 0.09;

  // ---- aim analysis -----------------------------------------------------------
  //
  // The aim trainer's replay analysis over the player being watched in POV:
  // flicks called accurate, over or under, clicks early or late, the line to
  // the nearest enemy in sight. Built per round and player on first use, and
  // advanced a few milliseconds a frame (demoAimAnalytics.js).
  let aimOverlay = null;
  let aimAnalysis = null;
  let aimKey = '';
  const aimPrefs = () => vmSettings.data.replayAim3d || {};
  /** Analyses built so far, oldest first: switching back to a player costs nothing. */
  const aimBuilt = new Map();
  const AIM_KEEP = 12;

  /**
   * Whether an eye sees a point at a demo tick: no smoke column between them
   * and nothing solid, by the light band of the map's collision (what blocks
   * a flash blocks sight). Scene points in, the ray world's demo frame inside.
   */
  function aimSightFor(grenades, rate) {
    const smokes = (grenades || []).filter((g) => g?.type === 'smokegrenade');
    return (from, to, demoTick) => {
      const ax = from[0];
      const ay = -from[2];
      const bx = to[0];
      const by = -to[2];
      if (smokes.length) {
        const up = smokesAt(smokes, demoTick, rate);
        if (up.length && throughSmoke(ax, ay, bx, by, up)) return false;
      }
      if (!soundRays) return true;
      const a = { x: ax, y: ay, z: from[1] };
      const b = { x: bx, y: by, z: to[1] };
      const far = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
      const hit = soundRays.trace(a, b);
      return !(hit && hit.distance < far - 2);
    };
  }

  function updateAim(nowMs) {
    if (!aimOverlay) return;
    // Third person keeps the numbers; the lines need the player's own eye.
    const show = aimPrefs().on === true && visible && (mode === 'pov' || mode === 'third') && povSlot >= 0 && !!frame && !!sampleSlot;
    if (!show) {
      aimOverlay.hide();
      return;
    }
    const range = tickRange?.() || null;
    // The map's collision arriving changes what was in sight: start again with it.
    const key = `${frame.roundKey || ''}|${povSlot}|${range?.first}|${range?.last}|${soundRays ? 1 : 0}`;
    if (key !== aimKey) {
      aimKey = key;
      aimOverlay.reset();
      aimAnalysis = aimBuilt.get(key) || null;
      aimBuilt.delete(key);
      if (!aimAnalysis && range) {
        aimAnalysis = createDemoAimAnalytics({
          frame,
          slot: povSlot,
          sample: sampleSlot,
          range,
          canSee: aimSightFor(frame.events?.grenades, frame.tickRate || 64)
        });
      }
      if (aimAnalysis) aimBuilt.set(key, aimAnalysis);
      while (aimBuilt.size > AIM_KEEP) aimBuilt.delete(aimBuilt.keys().next().value);
    }
    if (!aimAnalysis) {
      aimOverlay.hide();
      return;
    }
    let sample = null;
    try {
      sample = aimAnalysis.sampleAtDemoTick(frame.tick);
      // Where the optimal path ends: the head, or the edge of what is in sight.
      if (sample && mode === 'pov' && aimPrefs().optimalPath) sample.aim = aimAnalysis.aimPointAt(frame.tick);
    } catch (err) {
      reportFault('aim analysis', err);
      aimBuilt.delete(aimKey);
      aimAnalysis = null;
      aimOverlay.hide();
      return;
    }
    aimOverlay.render(sample, camera, aimPrefs(), nowMs, mode === 'pov');
  }

  function buildKeysOverlay(container) {
    keysEl = document.createElement('div');
    keysEl.className = 'c3-keys';
    keysEl.hidden = true;
    keysEl.innerHTML = `
      <div class="c3-keys-mods">
        <span class="c3-key c3-key-wide" data-key="shift">SHIFT</span>
        <span class="c3-key c3-key-wide" data-key="ctrl">CTRL</span>
      </div>
      <div class="c3-keys-move">
        <span class="c3-key" data-key="w">W</span>
        <div class="c3-keys-row">
          <span class="c3-key" data-key="a">A</span>
          <span class="c3-key" data-key="s">S</span>
          <span class="c3-key" data-key="d">D</span>
        </div>
        <span class="c3-key c3-key-space" data-key="space" aria-label="Space"></span>
      </div>
      <svg class="c3-keys-mouse" viewBox="0 0 44 64" aria-hidden="true">
        <path data-key="m1" d="M20.5 4.5 V26 H4.5 V19 A16 15 0 0 1 20.5 4.5 Z" />
        <path data-key="m2" d="M23.5 4.5 V26 H39.5 V19 A16 15 0 0 0 23.5 4.5 Z" />
        <rect class="c3-mouse-body" x="4.5" y="4.5" width="35" height="55" rx="15" />
        <line class="c3-mouse-line" x1="22" y1="4.5" x2="22" y2="26" />
        <line class="c3-mouse-line" x1="4.5" y1="26" x2="39.5" y2="26" />
      </svg>`;
    container.appendChild(keysEl);
    keyEls = {};
    for (const name of KEY_NAMES) keyEls[name] = keysEl.querySelector(`[data-key="${name}"]`);
  }

  function updateKeypresses() {
    if (!keysEl) return;
    const follow = mode === 'pov' || mode === 'third';
    const show = keysOn && visible && follow && povSlot >= 0 && !!frame;
    keysEl.hidden = !show;
    if (!show) return;

    const tick = frame.tick;
    const rate = frame.tickRate || 64;
    // A seek, a rewind, another player or another round: the sticky memory
    // describes a moment that no longer precedes this one.
    if (
      keysSlot !== povSlot ||
      keysRound !== (frame.roundKey || '') ||
      keysTick === null ||
      tick < keysTick
    ) {
      keyLit = {};
    }
    keysSlot = povSlot;
    keysRound = frame.roundKey || '';
    keysTick = tick;

    const range = tickRange?.() || null;
    const state = frame.states?.[povSlot];
    const who = (frame.players || []).find((x) => x.slot === povSlot);
    const held = bareWeapon(frame.weapons?.[state?.weapon] || '');
    const k = keysAt({
      at: tick,
      rate,
      stride: range?.stride || 1,
      firstTick: range?.first || 0,
      lastTick: range?.last ?? Infinity,
      sample: (t, out) => (sampleSlot ? sampleSlot(povSlot, t, out) : null),
      shots: frame.events?.shots || null,
      playerId: who?.id,
      weaponName: held,
      out: KEYS_SCRATCH
    });

    for (const name of KEY_NAMES) {
      let down = !!k[name];
      if (down) keyLit[name] = tick;
      // Sector-edge flicker on the inferred keys would strobe at 64 Hz;
      // a sub-tenth-of-a-second gap keeps the cap lit instead.
      else if (keyLit[name] != null && tick - keyLit[name] < KEY_STICKY * rate) down = true;
      keyEls[name].classList.toggle('is-down', down);
    }
  }
  let nadeRound = null;
  /** The grenade list applyNades last handed over; see the note there. */
  let nadeList = null;
  let dropSig = '';
  const dropPosCache = new Map();
  /** frame.events.items in tick order, kept as long as that array lives: desiredDrops runs every frame. */
  let dropItemsOf = null;
  let dropItems = [];
  let doorOpenAt = new Map();
  let doorScanKey = '';
  let ixTick = null;
  let ixRound = null;

  const bodies = [];
  let geo = null;
  let mats = null;

  function buildActors() {
    geo = {
      body: new THREE.CylinderGeometry(HULL_HALF_WIDE, HULL_HALF_WIDE, 1, 12),
      nose: new THREE.BoxGeometry(18, 9, 9)
    };
    geo.body.translate(0, 0.5, 0); // origin at the feet; scale.y is the hull
    mats = {
      T: new THREE.MeshBasicMaterial({ color: TEAM_COLOR.T }),
      CT: new THREE.MeshBasicMaterial({ color: TEAM_COLOR.CT }),
      unknown: new THREE.MeshBasicMaterial({ color: 0x9a9a9a }),
      nose: new THREE.MeshBasicMaterial({ color: 0x18181c })
    };
    for (let i = 0; i < 10; i++) {
      const group = new THREE.Group();
      const body = new THREE.Mesh(geo.body, mats.unknown);
      body.scale.y = HULL_STAND;
      const nose = new THREE.Mesh(geo.nose, mats.nose);
      nose.position.set(HULL_HALF_WIDE + 6, EYE_STAND - 4, 0);
      group.add(body, nose);
      markXrayObject(group);
      group.visible = false;
      // `model` is the animated agent once the pack is in; `prev` the last
      // sample this slot was drawn at, for the velocity the blend runs on.
      bodies.push({ group, body, nose, model: null, prev: null, lastLive: null });
    }
  }

  async function bootScene(container) {
    // No MSAA unless the explorer's `r_msaa 1` turned it on: it was a fifth of
    // the frame for edges nobody needs smoothed.
    let msaa = false;
    try {
      msaa = vmSettings.data.graphics3d?.msaa === true;
    } catch {
      /* private mode */
    }
    builtMsaa = msaa;
    // Filled from the adapter before init (gpuLimits.js).
    const requiredLimits = {};
    renderer = new THREE.WebGPURenderer({ canvas, antialias: msaa, powerPreference: 'high-performance', requiredLimits });
    renderer.setPixelRatio(pixelRatio || Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    if (THREE.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(sourceVFovFromHFov(FOV_DEFAULT), 16 / 9, 4, 120000);
    camera.rotation.order = 'YXZ';
    camera.fov = sourceVFovFromHFov(fov);
    scene.add(camera);
    player = new Player(camera);
    controls = new Controls(canvas, player, {
      pageKeys: false,
      // Free roam's movement keys as the gear's Keys page has them.
      moveKeys: roamMoveKeys,
      lockOnClick: false,
      onLock: (locked) => {
        // Free roam looks only while the right button is down. A lock that
        // lands after it was already let go (a quick click) is handed back.
        if (locked && !lookHeld) controls?.exitLock();
        if (!locked) lookHeld = false;
        syncPointerCursor();
      }
    });
    controls.setEnabled(false);
    const _look = player.look.bind(player);
    player.look = (dx, dy, rpc) => {
      _look(dx, dy, rpc);
      if (mode === 'third') applyThirdOrbit();
    };

    nadeEffects = new NadeEffects({
      getCollider: () => pack?.collider || null,
      getMovers: () => interactives?.movers || null,
      getSide: () => 'T',
      camera
    });
    nadeEffects
      .loadFx(`${assetBase()}/fx`)
      .catch((e) => console.warn('cs3d: grenade fx pack unavailable, utility will not draw', e));
    dynamicLights = new DynamicLights({
      getCollider: () => pack?.collider || null,
      getMovers: () => interactives?.movers || null
    });
    dynamicLights.addSource((push, lights) => nadeEffects?.pushLights(push, lights));
    interactives = new Interactives({
      getPack: () => pack,
      onWorldChanged: () => lighting?.markShadowDirty()
    });
    demoNades = new DemoNades({
      effects: nadeEffects,
      assets: vmAssets,
      sideOf: (playerId) => {
        const p = (frame?.players || []).find((q) => q.id === playerId);
        if (!p) return '';
        const sides = frame?.teamSides || {};
        return (p.team === 1 ? sides[1] : sides[2]) || '';
      }
    });
    dropped = new DroppedWeapons({ assets: vmAssets });
    shooting = new Shooting({
      getWeapon: () => vmAssets.stats?.(demoFireWeapon) || null,
      interactives: null,
      traces: false,
      hitTargets: (from, to) => hitTargets(from, to),
      onImpact: ({ point, normal, surface, dir }) => {
        decals?.add({ point, normal, surface, dir });
        soundImpact(point, normal, surface);
      }
    });
    worldShots = new Shooting({
      getWeapon: () => vmAssets.stats?.(demoFireWeapon) || null,
      interactives,
      traces: false
    });
    decals = new Decals({ assets: bulletAssets, getPack: () => pack });
    tracers = new Tracers({ assets: bulletAssets, camera });
    blood = new BloodSpray({ camera });
    bulletAssets.load();

    trace?.step('Starting the GPU');
    await raiseGpuLimits(requiredLimits);
    if (disposed) return;
    await renderer.init();
    if (disposed) return;
    // A driver reset, a sleep and wake, a GPU out of memory. three r169 does not
    // watch for this, and from then on every frame draws nothing without a word:
    // a frozen picture over a clock that keeps running. Our own dispose() destroys
    // the device on purpose, which is the one loss that is not news.
    renderer.backend?.device?.lost?.then((info) => {
      if (!disposed) fail(`GPU device lost${info?.reason ? ` (${info.reason})` : ''}: ${info?.message || 'no message'}`);
    });
    renderObjects = trackRenderObjects(renderer);
    patchWebGPUPartialAttributeUpload(renderer);
    const repaired = patchNodeMaterialTypeLookup(renderer, THREE);
    if (repaired) {
      console.log(`cs3d: node material lookup repaired for ${repaired} material types (minified build)`);
    }
    // One shader build per material SHAPE instead of one per batch: most of
    // what opening the map used to cost (see threePatches.js).
    if (!patchSharedBatchShaders(renderer, THREE)) console.warn('cs3d: shared batch shaders unavailable, every batch compiles on its own');
    // One queue submit per frame instead of one per pass (see threePatches.js).
    frameSubmits = patchFrameSubmits(renderer);
    // ...and the map's batches skip the per-draw uniform refresh while nothing
    // they read has changed (threePatches.js).
    if (!patchStaticRefresh(renderer)) console.warn('cs3d: static refresh unavailable, every batch refreshes every draw');
    // Depth reads on the WebGL2 fallback (the smoke and the occlusion pass).
    patchGlslDepthLoad(renderer);
    // The sun's shadow map is cleared before it is drawn. It was not, and was
    // empty: nothing took the map's shadow (threePatches.js).
    if (!patchShadowPassClear(THREE)) console.warn('cs3d: shadow pass clear unavailable, the sun map may stay empty');
    if (!patchKeepBackgroundNode(renderer)) console.warn('cs3d: background node keep unavailable, the sky rebuilds every frame');
    // Map shaders compile off the browser's GPU thread, in parallel; a tile is
    // drawn once its pipeline lands, and the sun's cached shadow map is redrawn
    // then so it does not keep the hole (threePatches.js).
    patchAsyncPipelines(renderer)?.onReady(() => lighting?.markShadowDirty());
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

    const mapName = cs3dMap(slug)?.name || slug;
    // Held past the download: the shaders are built behind it (see below).
    boot = createBootScreen(container, mapName, slug, { hold: true });
    // The viewer may already be back on the radar; hide() could not reach this.
    boot.el.hidden = !visible;

    builtTextureScale = wantedTextureScale();
    pack = new MapPack({
      slug,
      scene,
      renderer,
      textureScale: builtTextureScale,
      onProgress: (p) => {
        if (DEBUG_3D) {
          const log = (window.__c3prog = window.__c3prog || []);
          log.push([Math.round(performance.now()), p.phase, p.groupsLoaded, p.texLoaded]);
        }
        boot.setProgress(p);
        const pp = packProgress(p);
        trace?.step('Downloading the map');
        trace?.detail(`${pp.pct}%, ${pp.label}`);
      },
      onPhys: (collider) => {
        soundRays = collider ? createRayWorld(collider, interactives?.movers, { flash: true, Ray: THREE.Ray }) : null;
        demoAudio?.setOcclusionTest(soundRays ? occludedShare : null);
        demoAudio?.preloadSurfaces(collider?.surfaces || null);
        interactives?.setCollider(collider);
        player.setCollider(collider, interactives?.movers);
        dropped?.setCollider(collider, interactives?.movers);
        shooting?.setCollider(collider, interactives?.movers);
        worldShots?.setCollider(collider, interactives?.movers);
      },
      onWorldChanged: () => {
        lighting?.markShadowDirty();
        sunTracker.setWorld(pack?.world || null);
        attachWorld();
      }
    });
    // From here on this is src/cs3d/main.js boot(), step for step: the same
    // look controller with the same knobs applied at the same points, so the
    // picture is the explorer's — same sun, same probe, same grade.
    trace?.step('Reading the map list');
    const manifest = await pack.fetchManifest();
    if (disposed) return;
    trace?.step('Loading the map look');
    const post = await loadPostLut(pack, manifest);
    if (disposed) return;
    const knobs = installMapGrade(renderer, new URLSearchParams(), post);
    const look = createLook({ scene, getPack: () => pack, getLighting: () => lighting, slug, knobs });
    look.applyAll(); // the explorer's panel sets its defaults here, before the lighting exists
    gradeKnobs = knobs;
    gradeBase = { gamma: knobs?.gamma?.value, brightness: knobs?.brightness?.value };
    applyBrightness();
    const bloomPass = setupBloom(renderer, manifest, new URLSearchParams());
    bloomRef = bloomPass;
    // Volumetric smoke, drawn into the scene target between the world and the
    // gun; disabled (cards instead) when that target has no readable depth.
    smokePass = new SmokeVolumePass(renderer);
    smokePass.attach(bloomPass);
    nadeEffects?.setVolumePass(smokePass);
    smokeVolumes = smokePass.enabled ? smokePass : null;
    try {
      aoPass = new AmbientOcclusionPass(renderer);
      aoPass.attach(bloomPass);
      aoPass.on = vmSettings.data.graphics3d?.ao !== false;
    } catch (e) {
      aoPass = null;
      console.warn('cs3d: ambient occlusion unavailable', e);
    }
    vmPass = createViewModelPass(renderer);
    vmPass.scene.add(viewModel.group);
    applyVmSettings();
    vmSettings.onChange(applyVmSettings);
    vmSettings.onChange(applySoundSettings);
    xray = createXrayPass({ renderer, scene, parent: canvas.parentElement || container });
    xray.enabled = xrayWanted;
    mapRenderer = createMapRenderer({
      renderer,
      scene,
      getPack: () => pack,
      getLighting: () => lighting,
      bloom: bloomPass,
      smoke: smokePass?.enabled ? smokePass : null,
      ao: aoPass,
      stamp: DEBUG_3D ? frameStamp : undefined,
      overlayAfter: new URLSearchParams(location.search).get('vm') === 'after',
      // Inside the scene pass, never after it — see createMapRenderer.
      overlay: () => {
        let drew = false;
        if (xray?.enabled) {
          xray.render(camera, _xraySubjects);
          drew = true;
        }
        // updateViewModel has already decided: a player who is dead has no gun
        // to draw, even while the camera holds on where they stood.
        const vmShown = mode === 'pov' && viewModel.ready && viewModel.visible;
        // Also when the first-person warm-up copies are in the pass, with the
        // real hands hidden for it if they are not meant to be on screen.
        if (vmShown || viewDecoys) {
          const handsWere = viewModel.group.visible;
          viewModel.group.visible = vmShown;
          // The sun's map was redrawn inside the world's render just now.
          sunLookup?.update(lighting?.sun);
          vmPass.render();
          if (!vmShown) viewModel.group.visible = handsWere;
          drew = true;
        }
        return drew;
      }
    });
    lighting = new MapLighting(scene, camera, manifest, { shadows: true, renderer });
    vmPass.setEnvironment(scene.environment);
    flatView = new FpsView({
      scene,
      renderer,
      getPack: () => pack,
      getLighting: () => lighting,
      onChange: (on) => {
        // Simpler all the way: no glow and no contact darkening over the greys.
        // The composite stays (the smokes read its depth), as a straight copy.
        if (on) {
          flatBloomWas = bloomRef?.active ?? null;
          bloomRef?.setActive?.(false);
          if (aoPass) aoPass.on = false;
        } else {
          if (flatBloomWas !== null) bloomRef?.setActive?.(flatBloomWas);
          flatBloomWas = null;
          if (aoPass) aoPass.on = vmSettings.data.graphics3d?.ao !== false;
        }
      }
    });
    sunTracker.setWorld(pack.world);
    nadeEffects.setProbeGrid(() => pack?.probeGrid || null);
    nadeEffects.setSunShade((x, y, z) => sunTracker.floorSun(_sunAsk.set(x, y, z)));
    nadeEffects.setSunLight(() => lighting?.sun || null);
    pack.lightmapIntensity = lighting.lightmapIntensity;
    pack.sun = lighting.worldSun();
    if (bodyShadows) {
      bodyShadows.setSun(pack.sun?.toSun);
      // Compiled into the world's materials, so it has to be in before load().
      pack.sunShade = bodyShadows.node();
    }
    // ...and the smokes' shadow, the same way (smokeVolumes.js renderShadows).
    if (smokeVolumes) {
      smokeVolumes.setLight({ toSun: pack.sun?.toSun || lighting.toSun });
      pack.sunShade = pack.sunShade ? pack.sunShade.mul(smokeVolumes.shadowNode()) : smokeVolumes.shadowNode();
    }
    // The occlusion pass's switch, compiled in the same way.
    pack.aoShare = aoPass?.available ? aoPass.share : null;
    pack.dynamicLights = dynamicLights;
    pack.skyAmbient = lighting.skyAmbient;
    nadeEffects.setLight(pack.sun ? { ...pack.sun, ambient: lighting.skyAmbient } : null);
    blood?.setLight({ ...(pack.sun || {}), ambient: lighting.skyAmbient });
    // The flat view waits for this: it swaps the sky out, and a sky landing after it would come back.
    let skyIn = Promise.resolve();
    if (manifest.sky?.equirect) {
      skyIn = lighting
        .loadSkybox(pack.base, manifest.sky, pack.v)
        .then(() => {
          pack.materials?.setSkyAmbient(lighting.skyAmbient);
          look.apply('sky');
          vmPass.setEnvironment(scene.environment);
          nadeEffects.setLight(pack.sun ? { ...pack.sun, ambient: lighting.skyAmbient } : null);
          blood?.setLight({ ...(pack.sun || {}), ambient: lighting.skyAmbient });
        })
        .catch(() => {});
    }
    interactives
      .load(pack.base, pack.v)
      .then((ok) => {
        if (!ok) return;
        console.log(`cs3d: ${interactives.count} interactives`);
        doorScanKey = '';
        ixTick = null;
        applyFrame();
      })
      .catch((e) => console.warn('cs3d: interactives failed', e));
    loadShadowMask(pack.base, manifest.shadowMask, pack.v)
      .then((mask) => sunTracker.setMask(mask))
      .catch((e) => console.warn('cs3d: shadow mask unavailable, viewmodel keeps full sun', e));

    buildActors();
    for (const b of bodies) (pack.world || scene).add(b.group);
    // The agents stream alongside the tiles, not ahead of them, and stand in
    // the map's own baked light (mapLoader.js ProbeGrid) like its props do.
    probeGridBefore = models.getProbeGrid;
    models.getProbeGrid = probeGridOf;
    // Compiled into the bodies' materials, so it is in before any is built.
    models.sunShade = bodyShadows ? bodyShadows.bodyNode() : null;
    if (smokeVolumes) models.sunShade = models.sunShade ? models.sunShade.mul(smokeVolumes.shadowNode()) : smokeVolumes.shadowNode();
    // The gun and arms: the map's sun shadow and the smokes', read where they
    // are in the map (playerModels.viewMaterial).
    models.viewShade = (at) => {
      const sun = sunLookup ? sunLookup.node(at) : null;
      const smoke = smokeVolumes ? smokeVolumes.shadowNode(at) : null;
      return sun && smoke ? sun.mul(smoke) : sun || smoke;
    };
    models.aoShare = aoPass?.available ? aoPass.share : null;
    models.dynamicLights = dynamicLights;
    models.weapons = vmAssets;
    // Loose weapons and grenades stand in the same light as the bodies.
    if (demoNades) demoNades.props = models;
    if (dropped) dropped.props = models;
    // ...and so do the hands and gun of whoever is being watched.
    viewModel.materialFor = (src) => models.viewMaterial(src);
    models.load();
    // `ViewModel.ready` is "has a pair of hands", and the hands are only built
    // by setSide — so without this call the viewmodel would never become ready
    // and updateViewModel would never reach the setSide that would have made it.
    const handsIn = vmAssets.load().then((ok) => {
      if (ok === false || disposed) return;
      viewModel.setSide('T');
      viewModel.setWeapon('knife', { draw: false });
      console.log(`cs3d: viewmodel ready (${Object.keys(vmAssets.manifest?.weapons || {}).length} weapons)`);
      applyFrame();
    });

    // The pack streams in the background while this draws warm-up frames
    // behind the boot screen (src/cs3d/shaderWarmup.js): every material's
    // shader is built as soon as its batch and its textures exist, a few per
    // frame, instead of all of them on the first frame after the last byte.
    // The screen lifts on a textured, compiled map rather than on flat
    // stand-in colours followed by seconds of stutter.
    resize(true);
    const warm = createShaderWarmup({
      batches: () => pack.batches.values(),
      // Flat, the grey is the material to build; otherwise the textured one.
      ready: (b) => {
        const m = pack.materials;
        const id = b.userData?.matId;
        return m?.flat ? m.flat.get(id) === b.material : m?.final?.get(id) === b.material;
      },
      render: () => mapRenderer.warm(camera)
    });
    let geometryIn = false;
    let loadError = null;
    trace?.step('Downloading the map');
    const loading = pack.load(manifest).then(
      () => {
        geometryIn = true;
        look.applyAll();
        attachWorld();
      },
      (e) => {
        loadError = e;
      }
    );
    // Straight into greys when that is the setting: once the geometry is all
    // in (the ramp is fitted to the whole map's areas) and the sky has landed.
    Promise.all([loading, skyIn]).then(() => {
      if (disposed) return;
      flatGate = true;
      applyFlat();
    });
    let settledAt = 0;
    for (;;) {
      if (disposed || !renderer || pack.aborted) return;
      if (loadError) throw loadError;
      // Flat, there is no texture to wait for.
      const settled = geometryIn && (flatView?.enabled || pack.materials?.settled !== false);
      if (settled && !settledAt) settledAt = performance.now();
      const left = warm.step({ all: settled });
      if (settled) {
        const total = warm.built + left;
        boot.setStage(Math.round((100 * warm.built) / Math.max(1, total)), `Shaders ${warm.built} / ${total}`);
        trace?.step('Building shaders');
        trace?.detail(`${warm.built} / ${total}`);
        if (left === 0 || performance.now() - settledAt > WARM_MAX_MS) break;
      }
      // Straight on after a frame that built something; a short sleep when
      // nothing was ready, rather than spinning the loop while the textures
      // and tiles it is waiting for need the main thread to arrive.
      if (left > 0 && warm.drew) await yieldNow();
      else await new Promise((r) => setTimeout(r, settled ? 4 : 12));
    }
    await loading;
    if (disposed) return;
    trace?.step('Loading players and guns');
    // The people as well. Nothing has drawn the agents or the gun yet, and they
    // were the freeze: with the screen lifted, the first frame with them in it
    // sent the GPU off to compile their pipelines and upload their textures, and
    // no animation frame fires until that is done. The main thread sat idle for
    // ~1.7 s of playback standing still (no shader cache) right after the switch.
    await Promise.race([Promise.all([models.load(), handsIn]), new Promise((r) => setTimeout(r, PEOPLE_MAX_MS))]);
    if (disposed) return;
    // And every gun the round's players hold, not only the ones in hand on
    // this tick: drawn once off screen in the frame below (warmRoundWeapons).
    await Promise.race([warmRoundWeapons(), new Promise((r) => setTimeout(r, PEOPLE_MAX_MS))]);
    if (disposed) return;
    ready = true;
    applyFrame();
    try {
      updateViewModel(0);
    } catch (err) {
      reportFault('viewmodel warm-up', err);
    }
    // One whole frame behind the screen: the warm-up skipped the composite,
    // the bloom chain and the overlay, and their pipelines (and any tile
    // uploads still pending) belong here rather than in the first frame seen.
    if (frameSubmits) frameSubmits.run(drawPasses);
    else drawPasses();
    // The CPU side is done; the GPU may not be. On the first open after an
    // update (the browser's shader cache is cold) it is still compiling and
    // uploading what the warm-up handed it for a second or so, and lifting
    // the screen now would show that as a stall. Capped: a slow GPU still
    // gets the map.
    const device = renderer.backend?.device;
    if (device?.queue?.onSubmittedWorkDone) {
      await Promise.race([device.queue.onSubmittedWorkDone(), new Promise((r) => setTimeout(r, 4000))]);
      if (disposed) return;
    }
    if (DEBUG_3D) {
      // `?c3debug=1`: the scene for the console, and a frame timer that does
      // not depend on rAF (which a hidden tab throttles to nothing).
      window.__c3 = {
        scene,
        camera,
        renderer,
        pack,
        bodyShadows,
        smokePass,
        aoPass,
        dynamicLights,
        nadeEffects,
        blood,
        /** The crosshair overlay (scope, zoom window) and the grade uniforms (brightness). */
        get crosshair() {
          return crosshairXh;
        },
        get grade() {
          return gradeKnobs;
        },
        /** What the scene was built with (graphics3d.msaa, .textures). */
        get built() {
          return { msaa: builtMsaa, textureScale: builtTextureScale, samples: renderer?.samples };
        },
        /** The aim analysis for the player in POV, once it has been turned on. */
        get aim() {
          return aimAnalysis;
        },
        get demoNades() {
          return demoNades;
        },
        get dropped() {
          return dropped;
        },
        /** Bullet streaks in flight. */
        get tracers() {
          return tracers;
        },
        stamp: frameStamp,
        bodies,
        viewModel,
        /** The sound object, once a click has started it. */
        get audio() {
          return demoAudio;
        },
        /** What the viewmodel is fed this frame (speed, weapon, ...). */
        get pov() {
          return povState;
        },
        /** Draw `n` frames back to back; returns ms per frame. */
        time(n = 10) {
          const t = performance.now();
          for (let i = 0; i < n; i++) drawFrame(performance.now());
          return (performance.now() - t) / n;
        }
      };
    }
    if (pack.sun) nadeEffects.setLight({ ...pack.sun, ambient: lighting.skyAmbient });
    boot.finish();
    resize(true);
  }

  /**
   * Fit the canvas to its box.
   *
   * Nothing to do when the box is the same, and that is the usual case: every
   * switch into 3D comes through here, and reallocating the swap chain and the
   * whole bloom chain to arrive at the size they already are was a hitch on the
   * one action that is meant to be instant. `force` is for boot, when passes that
   * did not exist at the last call need telling.
   */
  function resize(force = false) {
    if (!renderer || !canvas.parentElement) return;
    const r = canvas.parentElement.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    // The trainer's resolution, the way practice maps take it: a set
    // backbuffer stretched over the box, so 4:3 looks the way stretched 4:3
    // does in the game. Native is the box at the screen's pixel ratio. A view
    // given its own pixel ratio (a GIF's offscreen box) keeps to its box.
    const res = pixelRatio ? null : getResolutionSpec(vmSettings.data);
    const resKey = res?.size ? res.size.join('x') : 'native';
    if (!force && w === sizedW && h === sizedH && resKey === sizedRes) return;
    sizedW = w;
    sizedH = h;
    sizedRes = resKey;
    const bw = res?.size ? res.size[0] : w;
    const bh = res?.size ? res.size[1] : h;
    renderer.setPixelRatio(res?.size ? 1 : pixelRatio || Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(bw, bh, false);
    camera.aspect = bw / bh;
    camera.updateProjectionMatrix();
    mapRenderer?.resize();
    xray?.resize();
    vmPass?.resize(bw, bh);
    lighting?.resize?.();
    applyPovZoom();
  }

  /**
   * The POV zoom on the camera, through three's view offset: the window is a
   * piece of the player's own frustum, so the aim lines, the X-ray tags and
   * everything else that projects through the camera land in the right place.
   * Anything but POV, or zoomed all the way out, is the whole view.
   */
  function applyPovZoom() {
    if (!camera) return;
    if (mode !== 'pov' || povZoom.z <= 1.0001) {
      povZoom.z = 1;
      povZoom.u = 0;
      povZoom.v = 0;
      if (camera.view?.enabled) camera.clearViewOffset();
      crosshairXh?.setView(null);
      return;
    }
    // setViewOffset takes the aspect from its full size, so the full size is
    // the aspect by one.
    const a = camera.aspect;
    const s = 1 / povZoom.z;
    camera.setViewOffset(a, 1, povZoom.u * a, povZoom.v, s * a, s);
    // The crosshair is where the player aims, the middle of the whole view,
    // and that is off the middle of the screen once the window is. A scope's
    // lens is drawn through the same window, magnified with the world.
    crosshairXh?.setView(povZoom);
  }

  /** Middle-drag over a zoomed POV: the window moves with the hand, inside the player's view. */
  function panPov(dx, dy) {
    if (!camera || mode !== 'pov' || povZoom.z <= 1.0001) return false;
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const span = 1 / povZoom.z;
    povZoom.u = Math.min(1 - span, Math.max(0, povZoom.u - (dx / r.width) * span));
    povZoom.v = Math.min(1 - span, Math.max(0, povZoom.v - (dy / r.height) * span));
    applyPovZoom();
    return true;
  }

  // ---- ink anchored to the world ---------------------------------------------
  //
  // The pencil over the 3D view marks a place, not a spot on the glass: each
  // point is where the ray under the pointer meets the map (or, past the map,
  // a point far down the ray), and every frame projects it through the camera
  // as it was drawn, so zooming, panning and the camera moving all carry the
  // line with the world, as on the radar.

  /** How far down the ray a point that hits nothing (the sky) is put. */
  const INK_FAR = 16384;
  const _inkO = new THREE.Vector3();
  const _inkD = new THREE.Vector3();
  const _inkM = new THREE.Matrix4();
  const _inkV = new THREE.Vector4();

  /** The world point under a pointer on the 3D view, in scene units, or null before there is a camera. */
  function inkPoint(clientX, clientY) {
    if (!camera || !ready) return null;
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const nx = ((clientX - r.left) / r.width) * 2 - 1;
    const ny = 1 - ((clientY - r.top) / r.height) * 2;
    _inkO.setFromMatrixPosition(camera.matrixWorld);
    // unproject goes through the projection as drawn, the zoom window included.
    _inkD.set(nx, ny, 0.5).unproject(camera).sub(_inkO);
    if (_inkD.lengthSq() < 1e-12) return null;
    _inkD.normalize();
    if (soundRays) {
      const from = { x: _inkO.x, y: -_inkO.z, z: _inkO.y };
      const to = { x: from.x + _inkD.x * INK_FAR, y: from.y - _inkD.z * INK_FAR, z: from.z + _inkD.y * INK_FAR };
      const hit = soundRays.trace(from, to);
      if (hit?.point) return { x: hit.point.x, y: hit.point.z, z: -hit.point.y };
    }
    return { x: _inkO.x + _inkD.x * INK_FAR, y: _inkO.y + _inkD.y * INK_FAR, z: _inkO.z + _inkD.z * INK_FAR };
  }

  /**
   * A projector for the camera as last drawn: world point -> client pixels,
   * or null for a point behind the eye. Null before there is a camera.
   */
  function inkProjector() {
    if (!camera || !ready) return null;
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    _inkM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const near = camera.near;
    return (w, out) => {
      _inkV.set(w.x, w.y, w.z, 1).applyMatrix4(_inkM);
      if (!(_inkV.w > near)) return null;
      out.x = r.left + ((_inkV.x / _inkV.w + 1) / 2) * r.width;
      out.y = r.top + ((1 - _inkV.y / _inkV.w) / 2) * r.height;
      return out;
    };
  }

  /** Changes whenever the drawn view does: the camera, its zoom, the canvas size. */
  function inkKey() {
    if (!camera) return '';
    const a = camera.matrixWorldInverse.elements;
    const b = camera.projectionMatrix.elements;
    let k = `${canvas.clientWidth}x${canvas.clientHeight}`;
    for (let i = 0; i < 16; i++) k += `|${a[i].toFixed(4)}|${b[i].toFixed(5)}`;
    return k;
  }

  /** Scroll over a POV: towards the point under the cursor, and out as far as the player's own view. */
  function zoomPovAt(clientX, clientY, factor) {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const px = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    const py = Math.min(1, Math.max(0, (clientY - r.top) / r.height));
    const z0 = povZoom.z;
    const z1 = Math.min(POV_ZOOM_MAX, Math.max(1, z0 * factor));
    // The point under the cursor stays under it, unless that would show
    // something outside the player's view.
    const fx = povZoom.u + px / z0;
    const fy = povZoom.v + py / z0;
    const span = 1 / z1;
    povZoom.z = z1;
    povZoom.u = Math.min(1 - span, Math.max(0, fx - px * span));
    povZoom.v = Math.min(1 - span, Math.max(0, fy - py * span));
    applyPovZoom();
  }

  /** The right button let go anywhere: free roam's look ends with it. */
  function onLookUp(e) {
    if (e.button !== 2 || !lookHeld) return;
    lookHeld = false;
    controls?.exitLock();
  }

  // ---- actors ---------------------------------------------------------------

  /** Slots that are alive in the current frame, in slot order. */
  function liveSlots() {
    if (!frame) return [];
    const out = [];
    for (let i = 0; i < frame.states.length; i++) {
      const s = frame.states[i];
      if (s && s.alive) out.push(i);
    }
    return out;
  }

  function sideOf(slot) {
    const p = (frame.players || []).find((x) => x.slot === slot);
    if (!p) return frame.states[slot]?.side || '';
    const sides = frame.teamSides || {};
    return (p.team === 1 ? sides[1] : sides[2]) || frame.states[slot]?.side || '';
  }

  /**
   * The POV player's spray punch at `tick`: their current spray replayed from
   * its first shot through CS2's recoil model, so a scrub or a rewind shows
   * the same kick as playing through.
   */
  function povSprayPunch(tick, rate) {
    const lists = shotLists();
    const id = (frame?.players || []).find((p) => p.slot === povSlot)?.id;
    return demoSprayPunch(id != null ? lists.get(id) : null, tick, rate, statsOfShot, _spray);
  }

  /**
   * How many shots this slot fired in the ticks the clock just crossed.
   *
   * Playing forward that is normally 0 or 1; at 4× or after a step it can be
   * several, and each one kicks the viewmodel. A scrub backwards, a seek, or a
   * pause returns 0 — a rewind must not fire the gun, and a held frame must not
   * fire it again.
   */
  function consumeShots(tick, rate) {
    const shots = frame?.events?.shots;
    const from = lastShotTick;
    lastShotTick = tick;
    const roundKey = frame?.roundKey || '';
    if (roundKey !== lastShotRound) {
      lastShotRound = roundKey;
      return [];
    }
    if (!shots?.length || from === null || !(tick > from) || tick - from > rate) return [];
    const out = [];
    for (const sh of shots) {
      if (sh.tick > from && sh.tick <= tick) out.push(sh);
    }
    return out;
  }

  function consumeHurts(tick, rate) {
    const from = lastHurtTick;
    lastHurtTick = tick;
    const roundKey = frame?.roundKey || '';
    if (roundKey !== lastHurtRound) {
      lastHurtRound = roundKey;
      resetPovFlinch(povFlinch);
      return [];
    }
    return consumeForward(frame?.events?.damage, from, tick, rate);
  }

  function shotsForSlot(crossed, slot) {
    const who = (frame.players || []).find((x) => x.slot === slot)?.id;
    let n = 0;
    for (const sh of crossed) {
      if (sh.slot === slot || (who !== undefined && sh.player === who)) n++;
    }
    return n;
  }

  function applyVmSettings() {
    if (!vmPass) return;
    const vm = vmSettings.data.viewmodel || {};
    viewModel.applySettings(vm);
    vmPass.setFov(Math.min(VIEWMODEL_FOV_MAX, Math.max(VIEWMODEL_FOV_MIN, Number(vm.fov) || VIEWMODEL_FOV_MAX)));
  }

  function attachWorld() {
    const world = pack?.world || null;
    if (!world) return;
    dropped?.attach(world);
    nadeEffects?.attach(world);
    demoNades?.attach(world);
    interactives?.attach(world);
    shooting?.attach(world);
    worldShots?.attach(world);
    decals?.attach(world);
    tracers?.attach(world);
    blood?.attach(world);
  }

  /**
   * Where a shot leaves a player's gun as the world sees it, SOURCE frame.
   *
   * `at` is the weapon's own `m_vecMuzzlePos0` (weapons.vdata, the weapons
   * pack's `muzzle`): forward, left, up from the eye in the view's frame. An
   * AK's is 37 forward, 5 right, 3.4 down; a Glock's 22, 3, 2. A rifle's
   * stands in when the pack has none.
   */
  const MUZZLE_FALLBACK = [37, -5, -3.4];
  function muzzleOf(eye, pitchDeg, yawDeg, at = null) {
    const p = (pitchDeg * Math.PI) / 180;
    const y = (yawDeg * Math.PI) / 180;
    const sp = Math.sin(p);
    const cp = Math.cos(p);
    const sy = Math.sin(y);
    const cy = Math.cos(y);
    // Source's AngleVectors with roll 0: forward, right, up.
    const f = [cp * cy, cp * sy, -sp];
    const r = [sy, -cy, 0];
    const u = [sp * cy, sp * sy, cp];
    const m = Array.isArray(at) && at.length >= 3 && at.every(Number.isFinite) ? at : MUZZLE_FALLBACK;
    const [fwd, left, up] = m;
    return {
      x: eye.x + f[0] * fwd - r[0] * left + u[0] * up,
      y: eye.y + f[1] * fwd - r[1] * left + u[1] * up,
      z: eye.z + f[2] * fwd - r[2] * left + u[2] * up
    };
  }

  /** Every player's shots in tick order, kept in step with the round's list. */
  function shotLists() {
    const shots = frame?.events?.shots || null;
    if (shots !== sprayShotsOf || !sprayShots) {
      sprayShotsOf = shots;
      sprayShots = shotsByPlayer(shots);
    }
    return sprayShots;
  }

  const statsOfShot = (w) => vmAssets.stats?.(bareWeapon(w) || String(w || '').replace(/^weapon_/, '')) || null;
  const _shotPunch = { aim: [0, 0, 0], camera: [0, 0, 0], viewPunch: [0, 0] };

  /**
   * The angles a shot's bullet left along, Source degrees: the eye angles the
   * demo stores plus the shooter's aim punch at that moment (their spray so
   * far through CS2's recoil model, weapon_recoil_scale included; see
   * demoShotPunch). Without the punch every bullet of a spray went to the
   * crosshair, and its tracer and hole with it, where CS2's climb with the
   * pattern. Spread is not added: its random seed is not in a demo.
   */
  function shotAngles(sh) {
    // A recorded Map Practice shot is already where the bullet went (punch
    // and spread in): adding the spray pattern again would bend it twice.
    if (sh.final) return { pitch: sh.pitch || 0, yaw: sh.yaw || 0 };
    const list = shotLists()?.get(sh.player);
    const i = list ? list.indexOf(sh) : -1;
    if (i >= 0) demoShotPunch(list, i, frame.tickRate || 64, statsOfShot, _shotPunch);
    else _shotPunch.aim.fill(0);
    return { pitch: (sh.pitch || 0) + _shotPunch.aim[0], yaw: (sh.yaw || 0) + _shotPunch.aim[1] };
  }

  function samplePovAt(tick) {
    if (povSlot < 0) return null;
    let s = null;
    if (sampleSlot) s = sampleSlot(povSlot, tick, _sample);
    if (!s?.alive) {
      s = frame?.states?.[povSlot];
      if (!s?.alive) return null;
    }
    const duck = s.duckAmount > 0 ? s.duckAmount : (s.flags & FLAG_DUCKING) !== 0 ? 1 : 0;
    const eyeH = EYE_STAND + (EYE_DUCK - EYE_STAND) * duck;
    _euler.set(-(s.pitch || 0) * DEG, cameraYawFromSource(s.yaw || 0), 0, 'YXZ');
    _quat.setFromEuler(_euler);
    _fwd.set(0, 0, -1).applyQuaternion(_quat);
    return {
      eye: { x: s.x, y: s.z + eyeH, z: -s.y },
      forward: { x: _fwd.x, y: _fwd.y, z: _fwd.z }
    };
  }

  function hitTargets(from, to) {
    if (!frame) return null;
    let best = null;
    for (let i = 0; i < frame.states.length; i++) {
      if (i === shotShooterSlot) continue;
      const s = frame.states[i];
      if (!s?.alive) continue;
      const box = botBox({ x: s.x, y: s.y, z: s.z });
      const hit = rayAabb(from, to, box.min, box.max);
      if (hit && (!best || hit.distance < best.distance)) {
        best = {
          ...hit,
          id: i,
          group: hitgroupFromHeight(hit.point.z - s.z),
          armor: s.armor || 0,
          helmet: !!(s.flags & FLAG_HAS_HELMET)
        };
      }
    }
    return best;
  }

  function fireDemoShot(sh) {
    if (!shooting) return;
    const weaponName = bareWeapon(sh.weapon) || String(sh.weapon || '').replace(/^weapon_/, '');
    const stats = vmAssets.stats?.(weaponName);
    if (!stats || stats.grenade || stats.melee) return;
    const who = (frame.players || []).find((p) => p.id === sh.player);
    shotShooterSlot = who?.slot ?? sh.slot ?? -1;
    demoFireWeapon = weaponName;
    let duck = 0;
    if (who != null) {
      const s = sampleSlot ? sampleSlot(who.slot, sh.tick, _sample) : frame.states?.[who.slot];
      if (s) duck = s.duckAmount > 0 ? s.duckAmount : (s.flags & FLAG_DUCKING) !== 0 ? 1 : 0;
    }
    const eyeH = EYE_STAND + (EYE_DUCK - EYE_STAND) * duck;
    const eye = { x: sh.x, y: sh.y, z: (sh.z || 0) + eyeH };
    const { pitch, yaw } = shotAngles(sh);
    // Demo seconds since the shot: the frame learns of it late, and the tracer
    // and the impact sounds are placed at its own moment within the frame.
    const back = Number.isFinite(sh.tick) ? Math.max(0, (frame.tick - sh.tick) / (frame.tickRate || 64)) : 0;
    impactDelay = soundDelay(back);
    const result = shooting.fire(eye, bulletDirection(pitch, yaw));
    impactDelay = 0;
    const muzzle = muzzleOf(eye, pitch, yaw, stats.muzzle);
    if (result?.end && tracers) {
      // How far into its flight the streak is when the next frame draws it:
      // that frame's update adds every step taken since the last draw
      // (demoAnimDt), so the part of it before this shot is taken off here.
      const age = back - demoAnimDt;
      const own = mode === 'pov' && shotShooterSlot >= 0 && shotShooterSlot === povSlot;
      // The watched player's own streak leaves the gun on screen, which is
      // only posed later in the frame (flushOwnTracers).
      if (own) ownTracers.push({ to: result.end, weapon: stats, age, fallback: muzzle });
      else tracers.fire({ from: muzzle, to: result.end, weapon: stats, age });
    }
    muzzleFlash(dynamicLights, muzzle, weaponName, eye);
    shotShooterSlot = -1;
    demoFireWeapon = '';
    return result;
  }

  const _vmMuzzle = new THREE.Vector3();
  /**
   * Send the watched player's own tracers, from the muzzle of the gun on
   * screen: CS2 starts a first-person tracer at the viewmodel's `muzzle`
   * attachment, carried from the viewmodel's field of view into the world's
   * (FormatViewModelAttachment), so it leaves the barrel you see. Called once
   * the camera and the gun are posed for the frame. With the gun hidden
   * (a scope's lens, a zoom) the world muzzle stands in.
   */
  function flushOwnTracers() {
    if (!ownTracers.length) return;
    const list = ownTracers.splice(0);
    if (!tracers) return;
    let from = null;
    if (mode === 'pov' && vmPass && viewModel.ready && viewModel.visible && viewModel.muzzleView(_vmMuzzle)) {
      muzzleToWorldView(_vmMuzzle, vmPass.camera.fov, camera.fov);
      camera.updateMatrixWorld();
      _vmMuzzle.applyMatrix4(camera.matrixWorld);
      // Scene (x, y, z) is Source (x, -z, y).
      from = { x: _vmMuzzle.x, y: -_vmMuzzle.z, z: _vmMuzzle.y };
    }
    for (const t of list) tracers.fire({ from: from || t.fallback, to: t.to, weapon: t.weapon, age: t.age });
  }

  // ---- sound ----------------------------------------------------------------
  //
  // Sources are placed in the scene's own space, the one bodies are posed in:
  // a demo point (x, y, z) is the scene point (x, z, -y).

  /** A click or a key: the moment a browser lets audio start. */
  function wakeSound() {
    if (!soundOnNow() || disposed || !visible) return;
    if (!demoAudio) {
      demoAudio = new DemoAudio();
      demoAudio.setOcclusionTest(soundRays ? occludedShare : null);
      demoAudio.setScrubbing(scrubbing);
      demoAudio.preloadSurfaces(pack?.collider?.surfaces || null);
    }
    demoAudio.setVolume(replayVolume());
    demoAudio.resume();
  }

  /**
   * Share of the paths from the listener to a sound that the map blocks, 0..1.
   *
   * Five rays: to the sound itself and to four points a little way off it
   * (left, right, above, below, as seen from the listener). A source half
   * round a corner is then half muffled instead of flipping between clear and
   * walled as it moves, which is how Steam Audio's volumetric occlusion
   * behaves. Positions arrive in scene coordinates; the ray world speaks the
   * demo's (x, y, z) = scene (x, -z, y).
   */
  const OCCLUSION_RADIUS = 24;
  function occludedShare(ear, src) {
    if (!soundRays) return 0;
    const from = { x: ear.x, y: -ear.z, z: ear.y };
    const to = { x: src.x, y: -src.z, z: src.y };
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy) || 1;
    // Sideways, flat on the ground, square to the line of sight.
    const sx = (-dy / len) * OCCLUSION_RADIUS;
    const sy = (dx / len) * OCCLUSION_RADIUS;
    const points = [
      to,
      { x: to.x + sx, y: to.y + sy, z: to.z },
      { x: to.x - sx, y: to.y - sy, z: to.z },
      { x: to.x, y: to.y, z: to.z + OCCLUSION_RADIUS },
      { x: to.x, y: to.y, z: to.z - OCCLUSION_RADIUS }
    ];
    let blocked = 0;
    for (const p of points) {
      const far = Math.hypot(p.x - from.x, p.y - from.y, p.z - from.z);
      const hit = soundRays.trace(from, p);
      // A hit within a couple of units of the end is the floor the source
      // stands on, not a wall in the way.
      if (hit && hit.distance < far - 2) blocked++;
    }
    return blocked / points.length;
  }

  /** Settings changed, here or in another tab: follow the switch and the volume. */
  function applySoundSettings() {
    if (!demoAudio) return;
    demoAudio.setVolume(replayVolume());
    demoAudio.setEnabled(soundOnNow());
    if (soundOnNow() && visible) demoAudio.resume();
  }

  /** True when a sound made now would be heard: on, started, and not a clip being rendered flat out. */
  function soundLive() {
    return Boolean(demoAudio?.running) && !capturing;
  }

  function soundShot(sh) {
    if (!soundLive()) return;
    const weapon = bareWeapon(sh.weapon) || String(sh.weapon || '').replace(/^weapon_/, '');
    // weapon_fire also covers a knife swing and a grenade leaving the hand.
    if (!isGun(weapon)) return;
    const who = (frame.players || []).find((p) => p.id === sh.player);
    const own = mode === 'pov' && who != null && who.slot === povSlot;
    // The shooter's feet: the sound event carries the muzzle's height itself.
    const back = Number.isFinite(sh.tick) ? (frame.tick - sh.tick) / (frame.tickRate || 64) : 0;
    demoAudio.shot(weapon, own ? null : { x: sh.x, y: sh.z || 0, z: -sh.y }, soundDelay(back));
  }

  /**
   * A bullet of the shot being traced hit a wall: the surface's own impact
   * sound, where it hit. Point and normal in the SOURCE frame, as the trace
   * reports them. The sound sits a few units off the face, on the side the
   * bullet came from, so the wall it is on does not count as a wall in the
   * way of hearing it.
   */
  const IMPACT_LIFT = 4;
  function soundImpact(point, normal, surface) {
    if (!soundLive() || !point) return;
    const n = normal && Number.isFinite(normal.x) ? normal : { x: 0, y: 0, z: 0 };
    const x = point.x + n.x * IMPACT_LIFT;
    const y = point.y + n.y * IMPACT_LIFT;
    const z = point.z + n.z * IMPACT_LIFT;
    demoAudio.impact(surface, { x, y: z, z: -y }, impactDelay);
  }

  /**
   * Seconds from now to play a sound that happened `back` demo seconds before
   * the moment on screen. The frame only learns of it now, so everything plays
   * one frame late, but at its own place within that frame: two footsteps
   * 5 ms apart stay 5 ms apart instead of landing together on the frame clock.
   */
  function soundDelay(back) {
    if (!(soundDemoDt > 0) || !(soundFrameReal > 0)) return 0;
    const f = Math.min(1, Math.max(0, back / soundDemoDt));
    return (1 - f) * soundFrameReal;
  }

  /**
   * Sound every grenade and bomb event the clock just crossed, forward and at
   * a watchable step. Also where a new round's weapons are asked for, so their
   * samples are decoded before the first shot.
   */
  function soundBlasts(tick, rate) {
    const from = lastBlastTick;
    lastBlastTick = tick;
    if (demoAudio && frame.weapons && frame.weapons !== soundWeapons) {
      soundWeapons = frame.weapons;
      demoAudio.preload(frame.weapons.map((w) => bareWeapon(w)));
    }
    const roundKey = frame.roundKey || '';
    if (roundKey !== lastBlastRound) {
      lastBlastRound = roundKey;
      return;
    }
    if (!soundLive() || from === null || !(tick > from) || tick - from > rate) return;
    const tickRate = frame.tickRate || 64;
    const ownId = mode === 'pov' ? (frame.players || []).find((p) => p.slot === povSlot)?.id : null;
    for (const g of frame.events?.grenades || NO_EVENTS) {
      const det = g.detonateTick;
      // Leaving the hand: at the thrower, or at the ear for the player being watched.
      const thrown = g.throwTick;
      if (thrown > from && thrown <= tick) {
        const own = ownId != null && g.player === ownId;
        const at = own || !g.from ? null : { x: g.from.x, y: g.from.z || 0, z: -g.from.y };
        if (own || at) demoAudio.thrown(g.type, at, soundDelay((tick - thrown) / tickRate));
      }
      // Every wall and floor it touched on the way (grenadeBounces.js), up to going off.
      if (g.throwTick <= tick && !(det != null && det <= from)) {
        for (const hit of bouncesOf(g, tickRate)) {
          if (hit.tick <= from || hit.tick > tick || (det != null && hit.tick >= det)) continue;
          demoAudio.bounce(g.type, { x: hit.x, y: hit.z, z: -hit.y }, soundDelay((tick - hit.tick) / tickRate));
        }
      }
      if (det == null || det <= from || det > tick || !g.at) continue;
      demoAudio.blast(g.type, { x: g.at.x, y: g.at.z || 0, z: -g.at.y }, soundDelay((tick - det) / tickRate));
    }
    for (const b of frame.events?.bomb || NO_EVENTS) {
      if (b.tick <= from || b.tick > tick) continue;
      // planted, defused, exploded: the pack has nothing for a drop or a pickup.
      demoAudio.bomb(b.type, { x: b.x || 0, y: b.z || 0, z: -(b.y || 0) }, soundDelay((tick - b.tick) / (frame.tickRate || 64)));
    }
  }

  /**
   * Footfalls for one live player, paced by the ground they cover, each on a
   * clock of its own (src/cs3d/footsteps.js) so a group running together is a
   * patter of separate feet rather than one stomp, and each placed at its own
   * moment inside the frame.
   */
  function soundSteps(b, s, slot, speed, duck, dt) {
    const key = `${frame.roundKey || ''}|${slot}`;
    if (b.stepKey !== key) {
      b.stepKey = key;
      b.steps = new StepClock(seedOf(key));
    }
    // Paused, or going back: the clock holds where it is.
    if (!(dt > 0)) return;
    const quiet = duck > 0.5 || (s.flags & FLAG_AIRBORNE) !== 0;
    const falls = b.steps.advance(speed, dt, quiet, _falls);
    if (!falls.length || !soundLive()) return;
    const own = mode === 'pov' && slot === povSlot;
    for (const back of falls) demoAudio.step(sideOf(slot), own ? null : { x: s.x, y: s.z, z: -s.y }, soundDelay(back));
  }

  /**
   * A jump's take-off and a landing, from the player's airborne flag.
   *
   * The flag changing between two frames says it happened in between; the
   * ticks in between say exactly when. Going up a few ticks after leaving the
   * ground is a jump (a footstep, as the game plays it); going down is a walk
   * off an edge, which is silent. A landing is as loud as the fall was fast
   * (footsteps.js landVolume), and silent from a small drop.
   */
  function soundAir(b, s, slot, tick, rate, dt) {
    const air = (s.flags & FLAG_AIRBORNE) !== 0;
    const key = `${frame.roundKey || ''}|${slot}`;
    const wasAir = b.airKey === key ? b.wasAir : null;
    const since = b.airTick;
    b.airKey = key;
    b.wasAir = air;
    b.airTick = tick;
    if (wasAir === null || wasAir === air || !(dt > 0) || !sampleSlot) return;
    if (!(tick > since) || tick - since > rate || !soundLive()) return;
    // The first tick with the new state.
    let at = tick;
    for (let t = since + 1; t < tick; t++) {
      const q = sampleSlot(slot, t, _airA);
      if (q?.alive && ((q.flags & FLAG_AIRBORNE) !== 0) === air) {
        at = t;
        break;
      }
    }
    const own = mode === 'pov' && slot === povSlot;
    const delay = soundDelay((tick - at) / rate);
    const base = sampleSlot(slot, at, _airA);
    if (!base?.alive) return;
    const z0 = base.z;
    const where = own ? null : { x: base.x, y: z0, z: -base.y };
    if (air) {
      const later = sampleSlot(slot, at + JUMP_TICKS, _airB);
      if (later?.alive && later.z - z0 > JUMP_RISE) demoAudio.jump(sideOf(slot), where, delay);
    } else {
      const before = sampleSlot(slot, at - JUMP_TICKS, _airB);
      if (!before?.alive) return;
      // The drop over the last few ticks is the speed half way through them;
      // gravity adds the rest by the moment of touching down.
      const fall = ((before.z - z0) / JUMP_TICKS) * rate + (PLAYER_GRAVITY * JUMP_TICKS) / 2 / rate;
      demoAudio.land(where, delay, landVolume(fall));
    }
  }

  /**
   * One player's ground speed and heading at `tick`, from the demo's own
   * positions SPEED_HALF_TICKS either side (see there for why not frame to
   * frame). Null where that window leaves the round or the player's life; the
   * caller falls back to the frame delta.
   */
  function groundVelocity(slot, tick, rate, range) {
    if (!sampleSlot) return null;
    let t0 = tick - SPEED_HALF_TICKS;
    let t1 = tick + SPEED_HALF_TICKS;
    if (range) {
      t0 = Math.max(range.first, t0);
      t1 = Math.min(range.last, t1);
    }
    const span = t1 - t0;
    if (!(span >= 1)) return null;
    const a = sampleSlot(slot, t0, _velA);
    if (!a?.alive) return null;
    const ax = a.x;
    const ay = a.y;
    const b = sampleSlot(slot, t1, _velB);
    if (!b?.alive) return null;
    const dx = (b.x - ax) / span;
    const dy = (b.y - ay) / span;
    const speed = Math.hypot(dx, dy) * rate;
    if (!Number.isFinite(speed) || speed > SPEED_MAX) return null;
    _vel.speed = speed;
    _vel.yaw = Math.atan2(dy, dx) * RAD;
    return _vel;
  }

  /**
   * How fast a player was moving as they died, Source units/s, from the last
   * few ticks alive: the ragdoll starts with it, as the game's does (a body
   * shot mid-run pitches forward rather than sitting down where it stood).
   */
  function deathVelocity(slot, tick, rate) {
    if (!sampleSlot) return null;
    const span = SPEED_HALF_TICKS;
    const b = sampleSlot(slot, tick - 1, {});
    const a = sampleSlot(slot, tick - 1 - span, {});
    if (!a?.alive || !b?.alive) return null;
    const k = rate / span;
    const v = { x: (b.x - a.x) * k, y: (b.y - a.y) * k, z: (b.z - a.z) * k };
    const speed = Math.hypot(v.x, v.y, v.z);
    if (!Number.isFinite(speed) || speed > SPEED_MAX) return null;
    return v;
  }

  // ---- scope ----------------------------------------------------------------

  /**
   * The watched player's scope, once per drawn frame: the field of view, the
   * lens over the screen, and (through updateViewModel) the gun going away.
   * Only the first-person camera scopes. Free and third-person views show the
   * world as it is.
   */
  function updateScope(dt) {
    if (!camera) return;
    const pov = mode === 'pov' ? povState : null;
    const spec = pov?.scoped ? scopeSpec(pov.weapon, vmAssets.stats?.(heldWeapon(pov.weapon))) : null;
    if (spec) scopeNow = spec;
    scopeAmount = mode === 'pov' ? stepScope(scopeAmount, spec ? 1 : 0, dt, scopeNow?.time) : 0;
    if (scopeAmount === 0 && !spec) scopeNow = null;
    const vFov = sourceVFovFromHFov(scopedHFov(fov, scopeNow, scopeAmount));
    if (Math.abs(camera.fov - vFov) > 1e-4) {
      camera.fov = vFov;
      camera.updateProjectionMatrix();
    }
    const lens = Boolean(scopeNow?.lens) && scopeAmount >= LENS_AT;
    crosshairXh?.setScope(lens ? 1 : 0, lens ? scopeBlur(pov?.speed) : 0);
    // The scope's own click, on the frame it goes up or comes down. Only while
    // the demo is moving forward: a seek that lands scoped did not just zoom.
    const scoped = Boolean(spec);
    if (scoped !== wasScoped) {
      wasScoped = scoped;
      if (pov && demoAnimDtForSound > 0 && soundLive()) demoAudio.zoom(bareWeapon(pov.weapon), scoped);
    }
  }

  function fireWorldShot(sh) {
    if (!worldShots?.world) return;
    const weaponName = bareWeapon(sh.weapon) || String(sh.weapon || '').replace(/^weapon_/, '');
    const stats = vmAssets.stats?.(weaponName);
    if (!stats || stats.grenade || stats.melee) return;
    demoFireWeapon = weaponName;
    let duck = 0;
    const who = (frame.players || []).find((p) => p.id === sh.player);
    if (who != null) {
      const s = sampleSlot ? sampleSlot(who.slot, sh.tick, _sample) : frame.states?.[who.slot];
      if (s) duck = s.duckAmount > 0 ? s.duckAmount : (s.flags & FLAG_DUCKING) !== 0 ? 1 : 0;
    }
    const eyeH = EYE_STAND + (EYE_DUCK - EYE_STAND) * duck;
    worldShots.fire({ x: sh.x, y: sh.y, z: (sh.z || 0) + eyeH }, bulletDirection(sh.pitch || 0, sh.yaw || 0));
    demoFireWeapon = '';
  }

  function playerTouchesDoor(o, s) {
    if (!s?.alive) return false;
    const pad = 40;
    const b = o.bounds;
    if (b?.min && b?.max) {
      return (
        s.x >= o.origin[0] + b.min[0] - pad &&
        s.x <= o.origin[0] + b.max[0] + pad &&
        s.y >= o.origin[1] + b.min[1] - pad &&
        s.y <= o.origin[1] + b.max[1] + pad &&
        s.z >= o.origin[2] + b.min[2] - pad &&
        s.z <= o.origin[2] + b.max[2] + pad
      );
    }
    const dx = s.x - o.origin[0];
    const dy = s.y - o.origin[1];
    const dz = s.z - o.origin[2];
    const r = 96 + pad;
    return dx * dx + dy * dy + dz * dz <= r * r;
  }

  function ensureDoorScan(key) {
    if (doorScanKey === key) return;
    doorOpenAt = new Map();
    const range = tickRange?.();
    if (!range || !sampleSlot || !interactives?.list.length) {
      doorScanKey = '';
      return;
    }
    doorScanKey = key;
    const doors = interactives.list.filter((o) => o.role === 'door');
    if (!doors.length) return;
    const step = Math.max(range.stride || 1, 1);
    const scratch = {};
    for (let t = range.first; t <= range.last; t += step) {
      if (doorOpenAt.size >= doors.length) break;
      for (let slot = 0; slot < PLAYER_SLOTS; slot++) {
        const s = sampleSlot(slot, t, scratch);
        if (!s?.alive) continue;
        for (const o of doors) {
          if (doorOpenAt.has(o.id)) continue;
          if (!playerTouchesDoor(o, s)) continue;
          doorOpenAt.set(o.id, t);
          if (o.linked) doorOpenAt.set(o.linked.id, t);
        }
      }
    }
  }

  function snapDoorsAt(tick) {
    for (const o of interactives.list) {
      if (o.role !== 'door') continue;
      const openAt = doorOpenAt.get(o.id);
      const linkedAt = o.linked ? doorOpenAt.get(o.linked.id) : null;
      const t0 = openAt ?? linkedAt;
      interactives.snapDoor(o, t0 != null && tick >= t0);
    }
  }

  function applyBreakablesFromTo(from, to) {
    const shots = frame.events?.shots || [];
    for (const sh of shots) {
      if (sh.tick > from && sh.tick <= to) fireWorldShot(sh);
    }
    const nades = frame.events?.grenades || [];
    for (const g of nades) {
      if (g.type !== 'hegrenade') continue;
      const det = g.detonateTick;
      if (det == null || !(det > from && det <= to)) continue;
      const at = g.at;
      if (at && Number.isFinite(at.x)) interactives.blast(at, HE_RADIUS, HE_DAMAGE);
    }
  }

  function applyInteractives() {
    if (!interactives?.loaded || !frame) return;
    const tick = frame.tick;
    const rate = frame.tickRate || 64;
    const key = frame.roundKey || '';
    ensureDoorScan(key);
    snapDoorsAt(tick);
    if (!worldShots?.world || !vmAssets.ready) return;
    const seek = ixTick == null || key !== ixRound || tick < ixTick || tick - ixTick > rate;
    if (seek) {
      interactives.reset();
      snapDoorsAt(tick);
      const start = (tickRange?.()?.first ?? 0) - 1;
      applyBreakablesFromTo(start, tick);
      ixTick = tick;
      ixRound = key;
      return;
    }
    applyBreakablesFromTo(ixTick, tick);
    ixTick = tick;
    ixRound = key;
  }

  function heldWeapon(raw) {
    const name = viewModelWeaponName(raw);
    if (!name || name === 'none') return 'knife';
    return vmAssets.stats?.(name) ? name : 'knife';
  }

  /**
   * What a body is holding, as the weapons pack names it. The frame's own
   * spelling varies by parser ("Smoke Grenade", "smoke_grenade", "AK-47"),
   * and the body picks its clip set, its run speed and the model in its hands
   * off this one name. Asked for ten bodies a frame, so remembered.
   */
  const bodyWeaponNames = new Map();
  function bodyWeapon(raw) {
    if (!raw) return '';
    let name = bodyWeaponNames.get(raw);
    if (name === undefined) {
      name = viewModelWeaponName(raw) || '';
      if (name === 'none') name = '';
      bodyWeaponNames.set(raw, name);
    }
    return name;
  }

  // ---- weapon warm-up ---------------------------------------------------------
  // A gun's material is built the first time anything draws it: 60-90 ms of
  // shader generation on the main thread, then the GPU's own compile, and no
  // frame until both are done. Left to playback that was a freeze the first
  // time each weapon came out in someone's hands, fell from a dead player or
  // came up in first person (measured: six of them in 25 s of one round, 950 ms
  // of building). So every weapon in the round's dictionary is drawn once ahead
  // of time, behind both cameras, through the same materials the real ones get
  // (playerModels `propMaterial` and `viewMaterial`, one per source material
  // and shared by every body), and the real gun finds its build waiting.
  //
  // At boot that frame is behind the boot screen; on a change of round it is
  // the first frame of the new round, which is a jump anyway.

  /** Weapons already drawn once, by the name the pack knows them by. */
  const warmedWeapons = new Set();
  /** The round whose weapons were last warmed (`frame.roundKey`). */
  let warmedRound = null;
  /** Copies waiting for the next frame, `{ world, view }`: drawPasses puts them in and takes them out. */
  let pendingDecoys = null;
  /** The first-person copies are in their pass this frame: the overlay draws it even out of first person. */
  let viewDecoys = false;

  /** The model a body puts in its hands for a frame's weapon (playerModels.js `heldName`), or ''. */
  function bodyHeldName(raw) {
    const bare = String(bodyWeapon(raw) || '')
      .toLowerCase()
      .replace(/^weapon_/, '');
    if (!bare) return '';
    if (vmAssets.stats(bare)?.file) return bare;
    if (/knife|bayonet/.test(bare) && vmAssets.stats('knife')?.file) return 'knife';
    return '';
  }

  async function warmRoundWeapons() {
    if (!frame || !vmAssets.ready || !models.ready) return;
    const key = frame.roundKey || '';
    if (key === warmedRound) return;
    warmedRound = key;
    const names = new Set();
    for (const raw of frame.weapons || []) {
      const body = bodyHeldName(raw);
      if (body) names.add(body);
      names.add(heldWeapon(raw));
    }
    const fresh = [...names].filter((n) => !warmedWeapons.has(n));
    if (!fresh.length) return;
    for (const n of fresh) warmedWeapons.add(n);
    await vmAssets.preload(fresh);
    if (disposed) return;
    const world = new THREE.Group();
    const view = new THREE.Group();
    world.name = view.name = 'weapon-warmup';
    for (const name of fresh) {
      const template = vmAssets.models.get(name);
      if (!template) continue;
      // As a body holds it, and as one on the ground or in the air is lit (dressProp): one material for all three.
      const held = cloneSkinned(template);
      models.dressProp(held);
      markXrayObject(held);
      world.add(held);
      // As the first-person pass draws it (viewModel `materialFor`).
      const fp = cloneSkinned(template);
      fp.traverse((o) => {
        if (o.isMesh && o.material && !Array.isArray(o.material)) o.material = models.viewMaterial(o.material) || o.material;
      });
      view.add(fp);
    }
    // Behind both cameras. Nothing in a weapon is frustum culled (the pack
    // turns it off), so every mesh is drawn, and no pixel of one lands.
    world.position.set(0, 0, 4096);
    view.position.set(0, 0, 1000);
    pendingDecoys = { world, view };
  }

  /**
   * The gun, once per drawn frame.
   *
   * `dt` is demo time, same as the bodies. A paused playhead must freeze the
   * clip and the bob, not settle them on wall time.
   */
  /** The gun takes the whole aim punch, flinch and spray together (as main.js does). */
  function addSpray(punch) {
    punch[0] += _spray.aim[0];
    punch[1] += _spray.aim[1];
    punch[2] += _spray.aim[2];
    return punch;
  }

  function updateViewModel(dt) {
    // Wall time while live. While a clip is made it runs faster or slower than the demo, and the trigger's
    // cycle and the gun's sway both read this.
    const vmNow = capturing ? captureVmNow : performance.now() / 1000;
    if (vmAssets.ready && !viewModel.ready) viewModel.setSide('T');
    if (!viewModel.ready) return;
    let pov = mode === 'pov' ? povState : null;
    if (!pov && mode === 'pov' && frame && povSlot >= 0) {
      const s = frame.states[povSlot];
      if (s?.alive) {
        pov = {
          side: s.side || sideOf(povSlot),
          weapon: frame.weapons?.[s.weapon] || '',
          speed: 0,
          airborne: (s.flags & FLAG_AIRBORNE) !== 0,
          yaw: s.yaw || 0,
          pitch: s.pitch || 0,
          eye: camera.position,
          scoped: (s.flags & FLAG_SCOPED) !== 0,
          shots: 0
        };
      }
    }
    // Behind a sniper's lens there is no gun on screen. An AUG or SG keeps its
    // gun up (scopeNow.lens is false for those).
    // Nor while scroll has the view magnified: the gun would stay life size
    // in front of a world that is not.
    viewModel.visible = !!pov && !(scopeNow?.lens && scopeAmount >= LENS_AT) && povZoom.z <= 1.0001;
    if (!pov) {
      vmHeld = '';
      drawCue = null;
      return;
    }
    if (!vmDrew) {
      vmDrew = true;
      console.log(`cs3d: viewmodel drawing — ${pov.side || '?'} hands, ${pov.weapon || 'no weapon in the tick'}`);
    }
    if (pov.side === 'T' || pov.side === 'CT') viewModel.setSide(pov.side);
    // The pull-out: the same player changing weapon while the demo plays
    // forward is a switch the game animated, so the viewmodel draws it. A new
    // player to watch, a seek, a paused step or a rewind shows the weapon
    // already in hand. No firing lock: the demo's shots are what happened.
    const held = heldWeapon(pov.weapon);
    const switched = demoAnimDtForSound > 0 && vmHeldSlot === povSlot && vmHeld !== '' && held !== vmHeld;
    vmHeld = held;
    vmHeldSlot = povSlot;
    viewModel.setWeapon(held, { draw: switched, lock: false });
    if (switched) drawCue = { weapon: held, next: 0, seen: false, wait: 0 };
    else if (drawCue && drawCue.weapon !== held) drawCue = null;
    if (dt > 0) {
      for (let i = 0; i < pov.shots; i++) viewModel.attack('primary', vmNow + i * 1e-4);
      pov.shots = 0;
    }
    viewModel.update(dt, {
      now: vmNow,
      speed: pov.speed,
      onGround: !pov.airborne,
      viewYaw: pov.yaw,
      viewPitch: pov.pitch,
      punch: addSpray(scaledAimPunch(povFlinch, _aimPunch)),
      viewPunch: _spray.viewPunch
    });
    runDrawCues(dt);
    const eye = pov.eye;
    const grid = pack?.probeGrid;
    // With the bodies' materials on it (viewModel.materialFor) the gun reads
    // the ambient cube itself, per pixel, and the pass's flat fill goes dark.
    const mapLit = !!viewModel.materialFor;
    if (mapLit) {
      models.setViewLight(grid && eye ? grid.sample(eye.x, eye.y, eye.z, _vmCube) : null, camera.matrixWorld);
      vmPass.setAmbient(null, 0);
    } else if (grid && eye) {
      const cube = grid.sample(eye.x, eye.y, eye.z, _vmCube);
      _vmColor.setRGB(
        (cube[6] + cube[0] + cube[3]) / 3,
        (cube[7] + cube[1] + cube[4]) / 3,
        (cube[8] + cube[2] + cube[5]) / 3
      );
      vmPass.setAmbient(_vmColor, 1.6);
    }
    if (lighting?.sun) {
      _povFeet.copy(eye);
      _povFeet.y = eye.y - EYE_STAND;
      // With the sun's map bound the gun reads it per pixel; this one number
      // for the whole gun is only the fallback.
      const shade = sunLookup?.active ? 1 : sunTracker.update(dt, _povFeet);
      _toSunView.copy(lighting.toSun).applyQuaternion(_invView.copy(camera.quaternion).invert());
      vmPass.setSun(_toSunView, lighting.sunColor, (mapLit ? lighting.sun.intensity * VIEWMODEL_MAP_LIGHT : VIEWMODEL_SUN) * shade);
      vmPass.setViewRotation(camera.quaternion);
      vmPass.setEnvironment(vmPass.scene.environment, mapLit ? scene.environmentIntensity : VIEWMODEL_ENV_INTENSITY * shade);
    }
  }

  /**
   * The pull-out's sounds, each as the draw clip on screen passes the moment
   * the game's clip plays it (demoAudio.drawCues). Read off the animation
   * rather than a timer, so they keep with it when the playhead is paused,
   * slowed or sped up. A draw that a shot cuts short goes quiet with it.
   */
  function runDrawCues(dt) {
    const cue = drawCue;
    if (!cue) return;
    if (viewModel.weaponName !== cue.weapon) {
      drawCue = null;
      return;
    }
    const p = viewModel.drawProgress();
    if (!p) {
      // Finished or cut off, once it has run; otherwise still loading the
      // weapon, which is given a second before the draw is given up on.
      if (cue.seen || (cue.wait += dt) > 1) drawCue = null;
      return;
    }
    cue.seen = true;
    const spec = demoAudio?.drawCues(cue.weapon);
    if (!spec?.cues?.length || !(p.duration > 0)) return;
    // The packed clip runs a few percent shorter than the game's (VRF times
    // frames at duration/N), so the cue times are taken as a share of it.
    const at = (p.time / p.duration) * spec.duration;
    while (cue.next < spec.cues.length && spec.cues[cue.next][0] <= at + 1e-4) {
      const event = spec.cues[cue.next++][1];
      if (soundLive() && demoAnimDtForSound > 0) demoAudio.draw(event);
    }
  }

  function duckOf(s) {
    if (!s) return 0;
    return s.duckAmount > 0 ? s.duckAmount : (s.flags & FLAG_DUCKING) !== 0 ? 1 : 0;
  }

  function rememberLive(slot, s) {
    if (!s || !Number.isFinite(s.x) || !Number.isFinite(s.y)) return;
    bodies[slot].lastLive = {
      x: s.x,
      y: s.y,
      z: s.z,
      yaw: s.yaw || 0,
      pitch: s.pitch || 0,
      duckAmount: s.duckAmount || 0,
      flags: s.flags || 0,
      weapon: s.weapon,
      side: s.side
    };
  }

  function corpseOf(slot, s) {
    if (s && Number.isFinite(s.x) && Number.isFinite(s.y)) return s;
    return bodies[slot].lastLive || null;
  }

  function collectXraySubjects() {
    if (!frame) return [];
    const out = [];
    for (let slot = 0; slot < bodies.length; slot++) {
      if (mode === 'pov' && slot === povSlot) continue;
      const b = bodies[slot];
      const obj = b.model?.group?.visible ? b.model.group : b.group.visible ? b.group : null;
      if (!obj) continue;
      const s = frame.states[slot];
      if (!s?.alive) continue;
      const pose = s;
      const p = (frame.players || []).find((x) => x.slot === slot);
      const id = p?.id;
      const st = (id && frame.stats?.[id]) || {};
      const weapon = frame.weapons?.[pose?.weapon ?? s?.weapon] || '';
      const inv = inventoryAt({
        loadout: st.loadout || [],
        grenades: frame.events?.grenades,
        itemEvents: frame.events?.items,
        playerId: id,
        tick: frame.tick,
        state: s || pose,
        activeWeapon: weapon
      });
      out.push({
        id: id || `slot-${slot}`,
        object: obj,
        name: p?.name || '',
        hp: Math.max(0, Math.min(100, s.health | 0)),
        side: pose?.side === 'T' || pose?.side === 'CT' ? pose.side : sideOf(slot),
        duck: duckOf(s),
        items: xrayIconList(inv)
      });
    }
    return out;
  }

  function hudMatchStub() {
    return {
      pruneKills() {},
      snapshot() {
        return {
          gen: 1,
          hp: 0,
          dead: true,
          side: 'T',
          money: 0,
          held: '',
          primary: '',
          pistol: '',
          knife: 'knife',
          nades: [],
          clip: '',
          reserve: '',
          roundKills: 0,
          kills: [],
          clock: 0,
          scoreT: 0,
          scoreCt: 0,
          name: ''
        };
      }
    };
  }

  function hudOverlay() {
    if (!frame || povSlot < 0) return null;
    const s = frame.states[povSlot];
    if (!s) return null;
    const p = (frame.players || []).find((x) => x.slot === povSlot);
    const id = p?.id;
    const st = (id && frame.stats?.[id]) || {};
    const weapon = frame.weapons?.[s.weapon] || '';
    const inv = inventoryAt({
      loadout: st.loadout || [],
      grenades: frame.events?.grenades,
      itemEvents: frame.events?.items,
      playerId: id,
      tick: frame.tick,
      state: s,
      activeWeapon: weapon
    });
    const nades = (inv.util || []).filter((x) => x !== 'defuser' && x !== 'c4');
    const slots = hudLoadout(inv);
    const tick = frame.tick || 0;
    const rate = frame.tickRate || 64;
    const killWindow = 8 * rate;
    const nameOf = (pid) => (frame.players || []).find((x) => x.id === pid)?.name || '';
    const sideOfId = (pid) => {
      const slot = (frame.players || []).find((x) => x.id === pid)?.slot;
      const stt = slot != null ? frame.states[slot] : null;
      return stt?.side === 'CT' ? 'CT' : 'T';
    };
    const kills = (frame.events?.kills || [])
      .filter((k) => k.tick <= tick && tick - k.tick < killWindow)
      .slice(-6)
      .map((k) => ({
        killer: nameOf(k.attacker),
        victim: nameOf(k.victim),
        weapon: k.weapon,
        killerSide: sideOfId(k.attacker),
        victimSide: sideOfId(k.victim),
        at: 0
      }));
    const roundKills = (frame.events?.kills || []).filter((k) => k.attacker === id && k.tick <= tick).length;
    return {
      hp: s.alive ? Math.max(0, s.health | 0) : 0,
      dead: !s.alive,
      side: s.side === 'CT' ? 'CT' : 'T',
      money: st.money || 0,
      held: slots.held || weapon,
      primary: slots.primary,
      pistol: slots.pistol,
      knife: 'knife',
      nades,
      clip: '',
      reserve: '',
      roundKills,
      kills,
      name: p?.name || '',
      x: s.x,
      y: s.y,
      z: s.z,
      yaw: s.yaw
    };
  }

  function hudMarks() {
    if (!frame) return [];
    const out = [];
    for (let i = 0; i < (frame.states || []).length; i++) {
      if (i === povSlot) continue;
      const s = frame.states[i];
      if (!s?.alive) continue;
      out.push({ x: s.x, y: s.y, z: s.z, yaw: s.yaw, side: s.side });
    }
    return out;
  }

  function updateMatchHud() {
    if (!matchHud || !hudOn) return;
    const over = hudOverlay();
    if (!over) {
      matchHud.update({ overlay: { dead: true, hp: 0, nades: [], kills: [] } });
      return;
    }
    let tAlive = 0;
    let ctAlive = 0;
    for (const s of frame.states || []) {
      if (!s?.alive) continue;
      if (s.side === 'CT') ctAlive++;
      else tAlive++;
    }
    // One square per player in slot order, lit while alive, the spectated
    // player's outlined — the count-based fallback outlined square #1 no
    // matter who was being watched.
    const ctSquares = [];
    const tSquares = [];
    for (let slot = 0; slot < (frame.states || []).length; slot++) {
      const s = frame.states[slot];
      if (!s) continue;
      const side = s.side === 'CT' || s.side === 'T' ? s.side : sideOf(slot);
      if (side !== 'CT' && side !== 'T') continue;
      (side === 'CT' ? ctSquares : tSquares).push({ on: !!s.alive, self: slot === povSlot });
    }
    while (ctSquares.length < 5) ctSquares.push({ on: false, self: false });
    while (tSquares.length < 5) tSquares.push({ on: false, self: false });
    matchHud.update({
      src: [over.x, over.y, over.z],
      yaw: over.yaw,
      marks: hudMarks(),
      clock: frame.clock,
      ctAlive,
      tAlive,
      ctSquares,
      tSquares,
      scoreCt: frame.scoreCt,
      scoreT: frame.scoreT,
      overlay: over
    });
  }

  function syncPointerCursor() {
    const hide = isFree() && !!controls?.locked && !altHeld;
    canvas.classList.toggle('is-pointer-lock', hide);
    canvas.parentElement?.classList.toggle('is-pointer-lock', hide);
  }

  function onAlt(e) {
    if (e.code !== 'AltLeft' && e.code !== 'AltRight' && e.key !== 'Alt') return;
    const down = e.type === 'keydown';
    if (down === altHeld) return;
    altHeld = down;
    if (down) controls?.exitLock();
    syncPointerCursor();
  }

  function onAltBlur() {
    if (!altHeld) return;
    altHeld = false;
    syncPointerCursor();
  }

  function cancelDeathFollow() {
    deathFollowUntilTick = null;
  }

  function followAfterDeath(deadSlot, live, tick) {
    const next = nextFollowSlot(deadSlot, live, {
      players: frame.players,
      kills: frame.events?.kills,
      tick
    });
    if (next === povSlot) return;
    povSlot = next;
    onModeChange?.(mode);
  }

  function applyFrame() {
    if (!ready || !frame) return;
    try {
      poseFrame();
    } catch (err) {
      reportFault('frame update', err);
    }
    if ((frame.roundKey || '') !== warmedRound) warmRoundWeapons().catch((err) => reportFault('weapon warm-up', err));
  }

  function poseFrame() {
    const live = liveSlots();
    const follow = mode === 'pov' || mode === 'third';
    const tick = frame.tick;
    const rate = frame.tickRate || 64;
    // A POV whose player died used to snap to the next live slot on this
    // frame. Playback now holds the death eye for half a second of demo
    // time, then follows the killer (or that same next-live fallback).
    // Seeks, round jumps, and the first sample still snap, so scrubbing
    // cannot land late.
    if (follow && live.length && !live.includes(povSlot) && !capturePinned) {
      if (deathFollowShouldSnap(lastTick, tick, rate)) {
        cancelDeathFollow();
        followAfterDeath(povSlot, live, tick);
      } else if (deathFollowUntilTick == null) {
        deathFollowUntilTick = tick + DEATH_FOLLOW_SECONDS * rate;
      } else if (tick >= deathFollowUntilTick) {
        cancelDeathFollow();
        followAfterDeath(povSlot, live, tick);
      }
    } else {
      cancelDeathFollow();
    }
    const holdingDeath = follow && (capturePinned || deathFollowUntilTick != null) && !live.includes(povSlot);
    // Demo seconds since the last drawn frame, signed: a rewind (hold R) or a
    // slow scrub back runs the bodies' clips backwards. A jump of more than a
    // quarter second either way is a seek, not motion.
    const dTicks = lastTick === null ? 0 : tick - lastTick;
    const animDt = dTicks !== 0 && Math.abs(dTicks) <= rate / 4 ? dTicks / rate : 0;
    lastTick = tick;
    // Added, not set: the timeline also redraws for its own reasons (a hover, a
    // caption, a store filling in) with the tick unchanged, and setting this to
    // that 0 threw away the frame's real step before the gun ever saw it.
    demoAnimDt += animDt;
    if (animDt > 0) {
      const nowMs = performance.now();
      soundDemoDt = animDt;
      soundFrameReal = lastAdvanceMs ? Math.min(0.05, Math.max(0, nowMs - lastAdvanceMs) / 1000) : 0;
      lastAdvanceMs = nowMs;
    } else if (animDt < 0 || dTicks !== 0) {
      // A rewind or a seek: the next step forward starts its timing afresh.
      lastAdvanceMs = 0;
      // Streaks fly on the demo's clock; ones from another moment go.
      tracers?.clear();
      ownTracers.length = 0;
    }
    const range = tickRange?.() || null;
    const useModels = models.ready;
    povState = null;
    const crossed = consumeShots(tick, rate);
    const hitFx = new Map();
    soundBlasts(tick, rate);
    for (const sh of crossed) {
      soundShot(sh);
      const result = fireDemoShot(sh);
      const dir = result?.dir || bulletDirection(sh.pitch || 0, sh.yaw || 0);
      for (const h of result?.hits || []) hitFx.set(h.id, { point: h.point, dir, group: h.group });
    }
    const hurts = consumeHurts(tick, rate);
    if (dTicks < 0 || dTicks > rate) resetPovFlinch(povFlinch);
    else decayPovFlinch(povFlinch, animDt);
    const kills = frame.events?.kills || [];
    for (const ev of hurts) {
      const victimSlot = (frame.players || []).find((p) => p.id === ev.victim)?.slot;
      const hit = resolveDemoHit(ev, {
        players: frame.players,
        states: frame.states,
        shots: frame.events?.shots,
        grenades: frame.events?.grenades,
        fx: victimSlot != null ? hitFx.get(victimSlot) || null : null
      });
      if (hit.slot < 0) continue;
      const kill = killedOnTick(kills, ev.victim, ev.tick);
      const punch = applyTraceHit({
        body: bodies[hit.slot]?.model,
        blood,
        damage: hit.damage,
        hitgroup: hit.group,
        armor: hit.armor,
        helmet: hit.helmet,
        blast: hit.blast,
        point: hit.point,
        dir: hit.dir,
        kill,
        carry: kill ? deathVelocity(hit.slot, ev.tick, rate) : null
      });
      if (hit.slot === povSlot) addPovFlinch(povFlinch, punch, { replacePitch: hit.blast });
    }
    scaledCameraPunch(povFlinch, _camPunch);
    // ...plus the spray's kick, which is what the shooter actually saw.
    if (mode === 'pov') {
      povSprayPunch(tick, rate);
      _camPunch[0] += _spray.camera[0];
      _camPunch[1] += _spray.camera[1];
      _camPunch[2] += _spray.camera[2];
    } else {
      _spray.aim.fill(0);
      _spray.viewPunch.fill(0);
    }

    const roundKey = frame.roundKey || '';
    if (roundKey !== corpseRound) {
      corpseRound = roundKey;
      for (const body of bodies) body.lastLive = null;
    }

    for (let slot = 0; slot < bodies.length; slot++) {
      const s = frame.states[slot];
      const b = bodies[slot];
      if (!s || !s.alive) {
        if (holdingDeath && slot === povSlot && s) {
          const duck = duckOf(s);
          const eye = EYE_STAND + (EYE_DUCK - EYE_STAND) * duck;
          orbit.target.set(s.x, s.z + eye, -s.y);
          if (mode === 'pov') {
            camera.position.copy(orbit.target);
            camera.rotation.set(
              -((s.pitch || 0) + _camPunch[0]) * DEG,
              cameraYawFromSource(s.yaw || 0) + _camPunch[1] * DEG,
              _camPunch[2] * DEG,
              'YXZ'
            );
          } else {
            applyThirdOrbit();
          }
        }
        const pose = corpseOf(slot, s);
        if (!pose) {
          b.group.visible = false;
          if (b.model) b.model.group.visible = false;
          b.prev = null;
          continue;
        }
        const visibleBody = !(mode === 'pov' && slot === povSlot);
        const duck = duckOf(pose);
        const eye = EYE_STAND + (EYE_DUCK - EYE_STAND) * duck;
        const side = pose.side === 'T' || pose.side === 'CT' ? pose.side : sideOf(slot);
        if (useModels && (side === 'T' || side === 'CT')) {
          let m = b.model;
          if (!m) {
            m = b.model = models.createBody(side);
            (pack.world || scene).add(m.group);
          } else if (m.side !== side) m.setSide(side);
          b.group.visible = false;
          m.set({
            speed: 0,
            moveYaw: pose.yaw || 0,
            viewYaw: pose.yaw || 0,
            pitch: pose.pitch || 0,
            duck,
            airborne: false,
            weapon: bodyWeapon(frame.weapons?.[pose.weapon]),
            alive: false
          });
          m.group.position.set(pose.x, pose.z, -pose.y);
          m.update(animDt);
          showBody(m.group, visibleBody ? 'shown' : 'hidden');
        } else {
          if (b.model) b.model.group.visible = false;
          b.group.visible = visibleBody;
          b.group.position.set(pose.x, pose.z, -pose.y);
          b.group.rotation.y = (pose.yaw || 0) * DEG;
          const hull = HULL_STAND + (HULL_DUCK - HULL_STAND) * duck;
          b.body.scale.y = hull;
          b.nose.position.y = eye - 4;
          const mm = mats[side] || mats.unknown;
          if (b.body.material !== mm) b.body.material = mm;
        }
        b.prev = null;
        continue;
      }
      rememberLive(slot, s);
      // Hide the body you are looking through, or you see the inside of it.
      const visible = !(mode === 'pov' && slot === povSlot);
      const duck = s.duckAmount > 0 ? s.duckAmount : (s.flags & FLAG_DUCKING) !== 0 ? 1 : 0;
      const eye = EYE_STAND + (EYE_DUCK - EYE_STAND) * duck;
      const side = sideOf(slot);

      // Velocity from the tick delta since this slot was last drawn: the same
      // numbers the radar draws, so the legs run exactly as fast as the droplet
      // moves. Nothing here is a guess about the moment being shown. Computed
      // for every slot, not only the ones with an agent model, because the
      // viewmodel's bob wants it too.
      let speed = 0;
      let moveYaw = s.yaw || 0;
      const p = b.prev;
      const vel = groundVelocity(slot, tick, rate, range);
      if (vel) {
        speed = vel.speed;
        if (speed > 1) moveYaw = vel.yaw;
      } else if (p && p.tick !== tick) {
        const dt = Math.abs(tick - p.tick);
        if (dt <= 8) {
          const dxr = (s.x - p.x) / dt;
          const dyr = (s.y - p.y) / dt;
          speed = Math.hypot(dxr, dyr) * rate;
          if (speed > 1) moveYaw = Math.atan2(dyr, dxr) * RAD;
        }
      }
      b.prev = { tick, x: s.x, y: s.y };
      soundSteps(b, s, slot, speed, duck, animDt);
      soundAir(b, s, slot, tick, rate, animDt);

      if (useModels && (side === 'T' || side === 'CT')) {
        let m = b.model;
        if (!m) {
          m = b.model = models.createBody(side);
          (pack.world || scene).add(m.group);
        } else if (m.side !== side) m.setSide(side);
        b.group.visible = false;
        m.set({
          speed,
          moveYaw,
          viewYaw: s.yaw || 0,
          pitch: s.pitch || 0,
          duck,
          airborne: (s.flags & FLAG_AIRBORNE) !== 0,
          weapon: bodyWeapon(frame.weapons?.[s.weapon]),
          alive: true
        });
        m.group.position.set(s.x, s.z, -s.y);
        m.update(animDt);
        // Through this player's eyes the body is not drawn, but its shadow is.
        showBody(m.group, visible ? 'shown' : 'shadow');
      } else {
        if (b.model) b.model.group.visible = false;
        b.group.visible = visible;
        b.group.position.set(s.x, s.z, -s.y);
        b.group.rotation.y = (s.yaw || 0) * DEG;
        const hull = HULL_STAND + (HULL_DUCK - HULL_STAND) * duck;
        b.body.scale.y = hull;
        b.nose.position.y = eye - 4;
        const mm = mats[side] || mats.unknown;
        if (b.body.material !== mm) b.body.material = mm;
      }

      if ((mode === 'pov' || mode === 'third') && slot === povSlot) {
        eyeSmooth = s.duckAmount > 0 ? eye : eyeSmooth + (eye - eyeSmooth) * 0.35;
        orbit.target.set(s.x, s.z + eyeSmooth, -s.y);
        if (mode === 'pov') {
          camera.position.copy(orbit.target);
          camera.rotation.set(
            -((s.pitch || 0) + _camPunch[0]) * DEG,
            cameraYawFromSource(s.yaw || 0) + _camPunch[1] * DEG,
            _camPunch[2] * DEG,
            'YXZ'
          );
          povState = {
            side: s.side || side,
            weapon: frame.weapons?.[s.weapon] || '',
            speed,
            airborne: (s.flags & FLAG_AIRBORNE) !== 0,
            yaw: s.yaw || 0,
            pitch: s.pitch || 0,
            eye: camera.position,
            scoped: (s.flags & FLAG_SCOPED) !== 0,
            shots: shotsForSlot(crossed, slot)
          };
        } else {
          if (!orbit.seeded) seedOrbitFromPlayer(s);
          applyThirdOrbit();
        }
      }
    }

    applyNades();
    applyDrops();
    applyInteractives();
    updateKeypresses();
  }

  function posAtEvent(playerId, tick) {
    const p = (frame.players || []).find((x) => x.id === playerId);
    if (!p) return null;
    let s = null;
    if (sampleSlot) s = sampleSlot(p.slot, tick, _sample);
    if (!s || !Number.isFinite(s.x)) s = frame.states?.[p.slot];
    if (!s || !Number.isFinite(s.x)) return null;
    return { x: s.x, y: s.y, z: s.z, yaw: s.yaw || 0 };
  }

  function desiredDrops(tick) {
    const floor = [];
    const items = frame.events?.items || NO_EVENTS;
    if (items !== dropItemsOf) {
      dropItemsOf = items;
      dropItems = items.map((e, i) => ({ e, i })).sort((a, b) => a.e.tick - b.e.tick || a.i - b.i);
    }
    for (const { e, i } of dropItems) {
      if (e.tick > tick) break;
      const name = bareWeapon(e.item) || e.item;
      if (!name || isGrenade(name) || name === 'c4') continue;
      if (e.op === 'remove' && (isGun(name) || name === 'taser')) {
        const key = `${e.tick}:${e.player}:${name}:${i}`;
        let pos = dropPosCache.get(key);
        if (!pos) {
          pos = posAtEvent(e.player, e.tick);
          if (pos) dropPosCache.set(key, { x: pos.x, y: pos.y, z: pos.z, yaw: pos.yaw || 0 });
        }
        if (pos) floor.push({ key, name, pos, yaw: pos.yaw || 0 });
      } else if (e.op === 'pickup') {
        let idx = -1;
        for (let j = floor.length - 1; j >= 0; j--) {
          if (floor[j].name === name) {
            idx = j;
            break;
          }
        }
        if (idx >= 0) floor.splice(idx, 1);
      }
    }
    const bomb = frame.events?.bomb || [];
    let bombDrop = null;
    for (const b of bomb) {
      if (b.tick > tick) continue;
      if (b.type === 'dropped' && Number.isFinite(b.x)) {
        bombDrop = { key: `bomb:${b.tick}`, name: 'c4', pos: { x: b.x, y: b.y, z: b.z || 0 }, yaw: 0 };
      } else if (b.type === 'pickup' || b.type === 'planted') {
        bombDrop = null;
      }
    }
    if (bombDrop) floor.push(bombDrop);
    return floor;
  }

  function applyDrops() {
    if (!dropped || !frame) return;
    const want = desiredDrops(frame.tick);
    const sig = want.map((d) => d.key).join('|');
    if (sig === dropSig) return;
    dropSig = sig;
    dropped.clear();
    for (const d of want) {
      const spawned = dropped.spawn({ name: d.name }, { pos: d.pos, vel: { x: 0, y: 0, z: 0 }, yaw: d.yaw });
      if (spawned) {
        spawned.resting = true;
        spawned.vel.x = spawned.vel.y = spawned.vel.z = 0;
      }
    }
  }

  /** The round's utility, drawn with the practice engine rather than placeholders. */
  function applyNades() {
    if (!demoNades || !frame) return;
    const list = frame.events?.grenades || NO_EVENTS;
    const key = frame.roundKey || '';
    // The list as well as the round. A round entered before its data has arrived
    // gets a holding paint first, from the round summary with no events in it, and
    // keying on the round alone kept that empty list for the whole round: no
    // smokes, no fires and no flashes until the round was left and come back to.
    if (key !== nadeRound || list !== nadeList) {
      nadeRound = key;
      nadeList = list;
      demoNades.setEvents(list, frame.tickRate || 64);
      dropPosCache.clear();
      dropSig = '';
      dropped?.clear();
    }
    attachWorld();
    demoNades.update(frame.tick, {
      povSlot: mode === 'pov' && povSlot >= 0 ? povSlot : null,
      povAt: samplePovAt
    });
  }

  function isFree() {
    return mode === 'fly' || mode === 'walk';
  }

  function seedOrbitFromPlayer(s) {
    player.yaw = cameraYawFromSource(s.yaw || 0);
    player.pitch = -(s.pitch || 0) * DEG;
    const cap = (89 * Math.PI) / 180;
    player.pitch = Math.max(-cap, Math.min(cap, player.pitch));
    orbit.dist = THIRD_PERSON_BACK;
    orbit.seeded = true;
  }

  function applyThirdOrbit() {
    if (!camera || !player) return;
    camera.position.copy(orbit.target);
    camera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
    placeThirdPersonCamera(camera, player.world, orbit.dist);
  }

  function setCamMode(next) {
    if (next === mode) return;
    if (next === 'fly' || next === 'walk') cancelDeathFollow();
    mode = next;
    if (next === 'third') orbit.seeded = false;
    applyPovZoom();
    // Free roam's scroll changes the FOV; following someone is their view again.
    if (!isFree() && fov !== FOV_DEFAULT && camera) {
      fov = FOV_DEFAULT;
      camera.fov = sourceVFovFromHFov(fov);
      camera.updateProjectionMatrix();
    }
    if (!player || !controls) {
      onModeChange?.(mode);
      return;
    }
    if (isFree()) {
      player.yaw = camera.rotation.y;
      player.pitch = camera.rotation.x;
      player.setMode(next === 'walk' ? 'walk' : 'fly');
      controls.setEnabled(true);
    } else {
      controls.setEnabled(false);
    }
    syncPointerCursor();
    applyFrame();
    onModeChange?.(mode);
  }

  function loop(now) {
    raf = requestAnimationFrame(loop);
    if (!frameCap.due(now, capOf(vmSettings.data.graphics3d?.fpsCap))) return;
    try {
      drawFrame(now);
    } catch (err) {
      reportFault('frame draw', err);
    }
  }

  /** The render loop runs while there is a finished scene on screen to draw, and only then. */
  function syncLoop() {
    const want = ready && visible && !capturing && !failed && !disposed;
    if (want && !raf) {
      lastNow = 0;
      frameCap.reset();
      raf = requestAnimationFrame(loop);
    } else if (!want && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  function drawFrame(now) {
    const t = now || performance.now();
    const dt = lastNow ? Math.min(0.1, (t - lastNow) / 1000) : 0;
    lastNow = t;
    if (!ready || !visible) return;
    if (isFree() && player) player.update(dt);
    else if (mode === 'third') applyThirdOrbit();
    // The gun's idle and bob only ever run forward; shots fire on forward steps.
    const vmDt = demoAnimDt;
    demoAnimDt = 0;
    demoAnimDtForSound = vmDt;
    updateScope(dt);
    demoAudio?.syncListener(camera);
    updateViewModel(Math.abs(vmDt));
    // The camera and the gun are posed now: the watched player's own streaks
    // can leave the muzzle on screen.
    flushOwnTracers();
    nadeEffects?.update(dt, t / 1000, camera);
    dynamicLights?.update(dt, camera);
    interactives?.update(dt);
    shooting?.update(dt);
    dropped?.update(dt, null, () => false);
    decals?.update(dt);
    // On the demo's clock, like the game's own demo playback: a paused replay
    // holds a streak in the air, slow motion slows it, and it is placed at the
    // moment of its shot within the frame (fireDemoShot's `age`). A streak is
    // gone 15-120 ms after its shot at 1x, which at 60 fps is a frame or two.
    tracers?.update(Math.max(0, vmDt));
    blood?.update(dt, camera);
    const flashNow = Math.max(nadeEffects?.flash || 0, demoNades?.flash || 0);
    if (flashNow !== _flashShown && flashOverlay) {
      _flashShown = flashNow;
      flashOverlay.style.opacity = _flashShown > 0.002 ? String(_flashShown) : '0';
    }
    pack?.materials?.setTime(t / 1000);
    lighting?.update();
    _xraySubjects = xray?.enabled ? collectXraySubjects() : [];
    xray?.updateLabels(camera, _xraySubjects);
    updateMatchHud();
    if (frameSubmits) frameSubmits.run(drawPasses);
    else drawPasses();
    // After the draw: the overlay projects through the camera as it was drawn.
    updateAim(t);
    // The host's own overlays (the pencil): its fault is not the view's.
    if (onFrame) {
      try {
        onFrame();
      } catch (err) {
        console.warn('[view3d] onFrame', err);
      }
    }
    if (DEBUG_3D) frameStamp.total = performance.now() - t;
  }

  /** Free roam's movement keys, bound on the gear's Keys page (viewerKeys.js), for Controls. */
  const roamBindings = createViewerKeys(vmSettings);
  function roamMoveKeys() {
    const out = {};
    for (const [name, id] of Object.entries(ROAM_KEYS)) out[name] = roamBindings.codeOf(id);
    return out;
  }

  /** graphics3d.textures as the scale MapPack shrinks textures by at decode. */
  function wantedTextureScale() {
    const t = vmSettings.data.graphics3d?.textures;
    return t === 'low' ? 0.25 : t === 'medium' ? 0.5 : 1;
  }

  /**
   * graphics3d.brightness, a percent of the map's own picture. CS2's
   * Brightness is the display gamma the grade finishes with (grade.js
   * DISPLAY_GAMMA): brighter is a lower gamma. With the game's curve off
   * (?cs2look=0) there is no gamma, so it scales the light instead.
   */
  function applyBrightness() {
    // Not for a clip rendered off screen: that one is for other people to watch.
    if (!gradeKnobs || !gradeBase || disposed || pixelRatio) return;
    const raw = Number(vmSettings.data.graphics3d?.brightness);
    const pct = Number.isFinite(raw) ? Math.min(150, Math.max(50, raw)) : 100;
    const k = pct / 100;
    if (CS2_LOOK && gradeKnobs.gamma && Number.isFinite(gradeBase.gamma)) {
      gradeKnobs.gamma.value = gradeBase.gamma / k;
      if (gradeKnobs.brightness && Number.isFinite(gradeBase.brightness)) gradeKnobs.brightness.value = gradeBase.brightness;
    } else if (gradeKnobs.brightness && Number.isFinite(gradeBase.brightness)) {
      gradeKnobs.brightness.value = gradeBase.brightness * k;
    }
  }

  /**
   * The flat view as the store has it. Not for a view made at a fixed pixel
   * ratio (a clip rendered off screen): that one is for other people to watch.
   */
  function applyFlat() {
    if (!flatView || !flatGate || disposed) return;
    flatView.setEnabled(!pixelRatio && vmSettings.data.graphics3d?.flat === true);
  }

  /** Everything that reaches the GPU in a frame: the smokes' and bodies' shadows, then the map. */
  function drawPasses() {
    // Before the world: its sun term reads the square.
    smokeVolumes?.renderShadows(camera);
    // The weapon warm-up's copies, for this one frame (warmRoundWeapons).
    const decoys = pendingDecoys;
    if (decoys) {
      pendingDecoys = null;
      camera.add(decoys.world);
      if (vmPass) {
        vmPass.camera.add(decoys.view);
        viewDecoys = true;
      }
    }
    if (bodyShadows) {
      const tb = DEBUG_3D ? performance.now() : 0;
      casters.length = 0;
      for (const b of bodies) {
        if (b.model?.group?.visible) casters.push(b.model.group);
        else if (b.group.visible) casters.push(b.group);
      }
      // A gun on the ground with no shadow under it floats.
      if (dropped) for (const d of dropped.live) if (!d.proxy) casters.push(d.group);
      if (decoys) casters.push(decoys.world);
      bodyShadows.update(scene, camera, casters);
      if (DEBUG_3D) frameStamp.bodies = performance.now() - tb;
    }
    const tr = DEBUG_3D ? performance.now() : 0;
    const culled = pack?.cullBatches?.(camera) || 0;
    if (DEBUG_3D) frameStamp.culled = culled;
    if (mapRenderer) mapRenderer.render(camera);
    else renderer.render(scene, camera);
    if (DEBUG_3D) frameStamp.render = performance.now() - tr;
    if (decoys) {
      decoys.world.removeFromParent();
      decoys.view.removeFromParent();
      viewDecoys = false;
    }
  }

  const api = {
    canvas,
    get ready() {
      return ready;
    },
    get failed() {
      return failed;
    },
    /**
     * The last failure as a report (view3dErrors.js): the step it was on, the
     * error, requests that came back with an error, the GPU. `where` adds the
     * host's rows (demo, round). Null while nothing has failed.
     */
    failureReport(where = []) {
      if (!failureCause) return null;
      return buildFailureReport({ ...failureCause, trace, renderer, where });
    },
    get mode() {
      return mode;
    },
    get isFree() {
      return isFree();
    },
    get isThird() {
      return mode === 'third';
    },
    get povSlot() {
      return povSlot;
    },
    get xray() {
      return !!(xray?.enabled ?? xrayWanted);
    },
    toggleXray() {
      xrayWanted = !xrayWanted;
      if (xray) xray.enabled = xrayWanted;
      if (!xrayWanted) xray?.updateLabels(camera, []);
      return xrayWanted;
    },
    /** Whether shots, grenades and footsteps are heard. */
    get sound() {
      return soundOnNow();
    },
    /**
     * Switch the sound on or off. It is the account setting audio.replaySound,
     * the same one the settings screen shows, so it is remembered everywhere.
     * Called from a key press, which is also what lets audio start.
     */
    toggleSound() {
      const next = !soundOnNow();
      vmSettings.update((d) => {
        d.audio = { ...(d.audio || {}), replaySound: next };
      });
      if (next) wakeSound();
      applySoundSettings();
      return next;
    },
    /** The 3D viewer's own volume, 0 to 100: audio.replays, under the master volume. */
    get volume() {
      const v = Number(vmSettings.data.audio?.replays);
      return Number.isFinite(v) ? v : 100;
    },
    /** Set it. Turning it up while the sound is off turns the sound on. */
    setVolume(pct) {
      const v = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      const wake = v > 0 && !soundOnNow();
      vmSettings.update((d) => {
        d.audio = { ...(d.audio || {}), replays: v, ...(wake ? { replaySound: true } : {}) };
      });
      if (wake) wakeSound();
      applySoundSettings();
      return v;
    },
    setImmerse(on) {
      hudOn = !!on;
      if (matchHud) matchHud.el.hidden = !hudOn || !visible;
    },

    /**
     * The timeline is being dragged, or no longer is. Every sound plays at
     * 10% for the length of the drag, so scrubbing through a firefight does
     * not fire it all at full volume.
     */
    setScrubbing(on) {
      scrubbing = !!on;
      demoAudio?.setScrubbing(scrubbing);
    },

    /** Show or hide players through walls, for a camera too far off to see them otherwise. */
    setXray(on) {
      xrayWanted = !!on;
      if (xray) xray.enabled = xrayWanted;
      if (!xrayWanted) xray?.updateLabels(camera, []);
    },

    /** Where the camera is, in the demo's own terms: what setFreeCamera takes. */
    cameraPose() {
      if (!camera) return null;
      return {
        x: camera.position.x,
        y: -camera.position.z,
        z: camera.position.y,
        yaw: sourceYawFromCamera(camera.rotation.y),
        pitch: -camera.rotation.x / DEG
      };
    },

    /**
     * Fly mode with the camera held at a place in the demo's coordinates, looking along yaw and pitch in degrees.
     * Nothing moves it from here: the keys and the mouse are left out of it, so a clip made in the background is
     * not steered by whatever is being typed in the page.
     */
    setFreeCamera({ x, y, z, yaw = 0, pitch = 0 }) {
      setCamMode('fly');
      controls?.setEnabled(false);
      if (!camera || !player) return;
      player.flyVel?.set(0, 0, 0);
      Object.assign(player.input, { fwd: 0, side: 0, up: 0, fast: false, crouch: false });
      camera.position.set(x, z, -y);
      player.yaw = cameraYawFromSource(yaw);
      player.pitch = -pitch * DEG;
      camera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
      applyFrame();
    },

    /** What the camera sees now as a small JPEG data URL, or null before there is a picture. */
    screenshot({ width = 160 } = {}) {
      if (!ready || !visible || !canvas.width) return null;
      renderer?._nodes?.nodeFrame?.update();
      drawFrame(performance.now());
      // The canvas holds that frame until this task ends.
      const out = document.createElement('canvas');
      out.width = width;
      out.height = Math.max(1, Math.round((width * canvas.height) / canvas.width));
      out.getContext('2d').drawImage(canvas, 0, 0, out.width, out.height);
      return out.toDataURL('image/jpeg', 0.7);
    },

    /** The keypress overlay over the followed player. */
    setKeypresses(on) {
      keysOn = !!on;
      updateKeypresses();
    },
    get keypresses() {
      return keysOn;
    },

    /**
     * The aim trainer's analysis over the POV player. Account settings
     * (replayAim3d), so it stays on across demos and devices like the sound.
     */
    get aimAnalysis() {
      return aimPrefs().on === true;
    },
    setAimAnalysis(on) {
      vmSettings.update((d) => {
        d.replayAim3d = { ...(d.replayAim3d || {}), on: !!on };
      });
      if (!on) aimOverlay?.hide();
      return !!on;
    },
    /** Which parts of the analysis are drawn: the trainer's seven toggles. */
    get aimOptions() {
      return { ...aimPrefs() };
    },
    setAimOption(key, on) {
      vmSettings.update((d) => {
        d.replayAim3d = { ...(d.replayAim3d || {}), [key]: !!on };
      });
    },
    get povName() {
      if (povSlot < 0 || !frame) return null;
      const p = (frame.players || []).find((x) => x.slot === povSlot);
      return p?.name || null;
    },
    cancelDeathFollow,

    // ---- GIF capture --------------------------------------------------------
    // The live loop stops while a GIF is made. Each captureFrame draws one frame
    // on the capture's own clock, 1/fps apart, so smoke, tracers and the
    // viewmodel advance with the clip and not with how long encoding takes. The
    // canvas holds that frame until the task ends, which is when the caller
    // copies it.

    /**
     * @param {{ pov?: number|null }} [opts]  the slot whose eyes the whole clip is seen through. Taken as
     *   given, alive or not: the viewer may have played on past this player's death and be on their killer.
     */
    beginCapture({ pov = null } = {}) {
      capturing = true;
      captureVmNow = performance.now() / 1000;
      if (Number.isInteger(pov) && pov >= 0) {
        povSlot = pov;
        capturePinned = true;
        cancelDeathFollow();
      }
      syncLoop();
      lastNow = 0;
    },
    /**
     * Have what a clip will show in hand before its first frame: the side's arms, and every weapon this player
     * holds in it. Nothing else gets a chance to load between frames made flat out, which is what the live view
     * has and a scene just opened in the background does not.
     *
     * @param {{ weapons?: string[], side?: string }} [opts]
     */
    async prepareCapture({ weapons = [], side = '' } = {}) {
      if ((await vmAssets.load()) === false) return;
      if (disposed) return;
      await vmAssets.preload(weapons.map(heldWeapon));
      if (disposed) return;
      if (side === 'T' || side === 'CT') viewModel.setSide(side);
      if (weapons.length) await viewModel.setWeapon(heldWeapon(weapons[0]), { draw: false });
    },
    /** Draw one frame at `nowMs` on the capture clock. Returns the canvas holding it. */
    captureFrame(nowMs) {
      if (lastNow) captureVmNow += Math.max(0, nowMs - lastNow) / 1000;
      // Three only moves its frame counter from a requestAnimationFrame of its own, and a skeleton uploads its bones
      // once per count. A clip made flat out, or in a tab nobody is looking at (which is the point of a queue), gets
      // few of those or none, so every body and gun stayed in the pose of the last one, or the rest pose if new.
      renderer?._nodes?.nodeFrame?.update();
      drawFrame(nowMs);
      return canvas;
    },
    endCapture() {
      if (!capturing) return;
      capturing = false;
      capturePinned = false;
      lastNow = 0;
      syncLoop();
    },
    /** How white a flashbang has the screen, 0 to 1. It is a DOM overlay, so a capture paints it in itself. */
    get flash() {
      return _flashShown;
    },
    /** The crosshair, when it is on screen: a canvas over the scene, so a capture paints it in too. */
    get crosshairCanvas() {
      return crosshair && !crosshair.hidden && mode === 'pov' ? crosshair : null;
    },

    /** Create the scene. Safe to call once; later calls are no-ops. */
    async start(container) {
      if (renderer || failed || disposed) return;
      container.appendChild(canvas);
      flashOverlay = document.createElement('div');
      flashOverlay.className = 'c3-flash';
      container.appendChild(flashOverlay);
      const mapInfo = cs3dMap(slug);
      matchHud = createMatchHud({
        root: container,
        map: { code: mapInfo?.code || slug, name: mapInfo?.name || slug, slug },
        match: hudMatchStub()
      });
      matchHud.el.hidden = !hudOn;
      buildKeysOverlay(container);
      aimOverlay = createAimOverlay(container);
      const mounted = mountCrosshair(container, { scaleToResolution: !pixelRatio });
      crosshair = mounted.canvas;
      crosshairXh = mounted.crosshair;
      // Mounted while the viewer may still be in 2D: start from the real state
      // rather than assuming visible.
      setCrosshairVisible(visible);
      window.addEventListener('keydown', onAlt);
      window.addEventListener('keyup', onAlt);
      window.addEventListener('blur', onAltBlur);
      window.addEventListener('mouseup', onLookUp, true);
      window.addEventListener('pointerdown', wakeSound, true);
      window.addEventListener('keydown', wakeSound, true);
      trace = createBootTrace();
      startStallWatch();
      try {
        await bootScene(container);
        if (disposed) return;
        stopStallWatch();
        trace.step('Running');
        trace.stop();
        applyFrame();
        syncLoop();
      } catch (err) {
        stopStallWatch();
        trace?.stop();
        // Closed during the boot: whatever that broke is not worth reporting.
        if (disposed) return;
        failed = String(err?.message || err);
        failureCause = { title: '3D could not load', error: err };
        ready = false;
        console.error('view3d: boot failed', err);
        boot?.finish();
      }
    },

    /** The viewer's clock, once per drawn frame. */
    setFrame(next) {
      frame = next;
      if (povSlot < 0) {
        const live = liveSlots();
        if (live.length) {
          povSlot = live[0];
          // The first frame just picked who is being watched; the host's
          // spectate label reads povName off this callback.
          onModeChange?.(mode);
        }
      }
      applyFrame();
    },

    show() {
      visible = true;
      canvas.hidden = false;
      if (flashOverlay) flashOverlay.hidden = false;
      if (boot) boot.el.hidden = false;
      setCrosshairVisible(true);
      if (soundOnNow()) demoAudio?.resume();
      if (matchHud) matchHud.el.hidden = !hudOn;
      if (isFree()) controls?.setEnabled(true);
      syncPointerCursor();
      resize();
      updateKeypresses();
      syncLoop();
    },
    hide() {
      visible = false;
      canvas.hidden = true;
      if (flashOverlay) flashOverlay.hidden = true;
      // The load carries on behind the radar, but its screen goes: it covers the
      // whole stage, transport included, and leaving it up over the radar is what
      // made a demo that was only still downloading a map look like it would not
      // play at all.
      if (boot) boot.el.hidden = true;
      // The radar has no sound; whatever was ringing stops with the 3D view.
      demoAudio?.pause();
      setCrosshairVisible(false);
      if (matchHud) matchHud.el.hidden = true;
      aimOverlay?.hide();
      xray?.updateLabels(camera, []);
      controls?.setEnabled(false);
      syncPointerCursor();
      updateKeypresses();
      syncLoop();
    },
    resize: () => resize(),

    /**
     * Cycle the selected player. `dir` +1 is left click (next), -1 is right
     * click (previous). Does not change fly/walk vs follow.
     */
    cyclePov(dir = 1) {
      cancelDeathFollow();
      const live = liveSlots();
      if (!live.length) return null;
      if (!live.includes(povSlot)) povSlot = live[0];
      else {
        const i = live.indexOf(povSlot);
        povSlot = live[(i + dir + live.length) % live.length];
      }
      applyFrame();
      onModeChange?.(mode);
      return this.povName;
    },

    /** Jump to this demo slot. From walk/fly, switches to player watch. */
    spectateSlot(slot) {
      const n = Number(slot);
      if (!Number.isFinite(n) || n < 0) return null;
      if (!canSpectateSlot(frame?.states, n | 0)) return null;
      cancelDeathFollow();
      povSlot = n | 0;
      if (isFree()) setCamMode('pov');
      else applyFrame();
      onModeChange?.(mode);
      return this.povName;
    },

    /** Wheel: walk → fly → pov → third, or the other way. */
    cycleCam(dir = 1) {
      setCamMode(nextCamMode(mode, dir));
      return mode;
    },

    /** F: from free roam, first person. From follow, pov ↔ third. */
    toggleFollow() {
      if (isFree()) setCamMode('pov');
      else setCamMode(mode === 'pov' ? 'third' : 'pov');
      return mode;
    },

    /** G: from follow, fly. From free roam, fly ↔ walk. */
    toggleFree() {
      if (!isFree()) setCamMode('fly');
      else setCamMode(mode === 'fly' ? 'walk' : 'fly');
      return mode;
    },

    /**
     * A press on the view. Following someone: left is the next player, right
     * the previous. Free roam: the right button held is mouse look (and WASD),
     * and the cursor comes back when it is let go.
     * @returns {boolean}
     */
    pointerDown(button) {
      if (!ready) return false;
      if (isFree()) {
        if (button !== 2 || !controls) return false;
        lookHeld = true;
        controls.requestLock();
        return true;
      }
      if (button === 0) this.cyclePov(1);
      else if (button === 2) this.cyclePov(-1);
      else return false;
      return true;
    },

    setMode(next) {
      if (next === 'free' || next === 'fly') setCamMode('fly');
      else if (next === 'walk') setCamMode('walk');
      else if (next === 'third') setCamMode('third');
      else setCamMode('pov');
    },

    /**
     * Scroll over the view. POV: zoom towards the cursor, and back out to the
     * player's own view. Third person: the camera in and out. Free roam: FOV.
     */
    wheel(clientX, clientY, deltaY) {
      if (!camera || !deltaY) return;
      const factor = Math.exp(-Math.max(-300, Math.min(300, deltaY)) * 0.0015);
      if (mode === 'pov') zoomPovAt(clientX, clientY, factor);
      else this.zoomBy(factor);
    },

    /** How far scroll has the POV magnified; 1 is the player's own view. */
    /**
     * Antialiasing or texture quality has changed since this scene was built:
     * both are set at build, so the host builds the view again to apply them.
     */
    get needsRebuild() {
      if (builtMsaa === null || builtTextureScale === null || pixelRatio) return false;
      return (vmSettings.data.graphics3d?.msaa === true) !== builtMsaa || wantedTextureScale() !== builtTextureScale;
    },
    /** The map in flat greys right now (graphics3d.flat, once the map is in). */
    get flat() {
      return flatView?.enabled === true;
    },
    /** The flat view as asked for (it waits for the map to be in before it shows). */
    get flatWanted() {
      return vmSettings.data.graphics3d?.flat === true;
    },
    /** Flat view on or off, as a setting: the store's onChange applies it (applyFlat). */
    toggleFlat() {
      const on = vmSettings.data.graphics3d?.flat !== true;
      vmSettings.update((d) => {
        d.graphics3d = { ...(d.graphics3d || {}), flat: on };
      });
      return on;
    },
    panPov,
    inkPoint,
    inkProjector,
    inkKey,
    get povZoom() {
      return povZoom.z;
    },

    /** Wheel: FOV in follow/free. In third person it dollies the camera. */
    zoomBy(factor) {
      if (!camera) return;
      if (mode === 'third') {
        orbit.dist = Math.max(ORBIT_MIN, Math.min(ORBIT_MAX, orbit.dist / factor));
        applyThirdOrbit();
        return;
      }
      fov = Math.max(FOV_MIN, Math.min(FOV_MAX, fov / factor));
      camera.fov = sourceVFovFromHFov(fov);
      camera.updateProjectionMatrix();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      stopStallWatch();
      trace?.stop();
      visible = false;
      ready = false;
      cancelDeathFollow();
      syncLoop();
      window.removeEventListener('keydown', onAlt);
      window.removeEventListener('keyup', onAlt);
      window.removeEventListener('blur', onAltBlur);
      window.removeEventListener('mouseup', onLookUp, true);
      window.removeEventListener('pointerdown', wakeSound, true);
      window.removeEventListener('keydown', wakeSound, true);
      const device = renderer?.backend?.device;
      // One at a time: a subsystem that throws while it is being torn down must
      // not leave the GPU device alive, or the host's own teardown unfinished.
      const steps = [
        () => controls?.setEnabled(false),
        () => controls?.dispose(),
        () => crosshairXh?.dispose(),
        () => crosshair?.remove(),
        () => {
          demoAudio?.dispose();
          demoAudio = null;
        },
        () => flashOverlay?.remove(),
        () => bodies.forEach((b) => b.model?.dispose()),
        () => {
          if (models.getProbeGrid === probeGridOf) models.getProbeGrid = probeGridBefore || (() => null);
        },
        () => {
          // The models outlive this viewer; the next scene has its own shadows.
          models.sunShade = null;
          models.viewShade = null;
          models.aoShare = null;
          models.dynamicLights = null;
          models.weapons = null;
        },
        () => bodyShadows?.dispose(),
        () => sunLookup?.dispose(),
        () => xray?.dispose(),
        () => matchHud?.el?.remove(),
        () => keysEl?.remove(),
        () => aimOverlay?.dispose(),
        () => canvas.parentElement?.classList.remove('is-match', 'is-pointer-lock'),
        () => viewModel.dispose(),
        () => demoNades?.dispose(),
        () => nadeEffects?.dispose(),
        () => smokePass?.dispose(),
        () => aoPass?.dispose(),
        () => dynamicLights?.dispose(),
        () => dropped?.dispose(),
        () => interactives?.dispose(),
        () => shooting?.dispose(),
        () => worldShots?.dispose(),
        () => decals?.dispose(),
        () => tracers?.dispose(),
        () => pack?.dispose?.(),
        () => frameSubmits?.dispose(),
        () => renderObjects?.release(),
        () => renderer?.dispose?.(),
        // three's dispose() leaves the device up, and with it every GPU resource
        // nobody freed by hand: lightmaps, sky, shadow maps, render targets.
        () => device?.destroy?.(),
        () => boot?.remove(),
        () => canvas.remove()
      ];
      for (const step of steps) {
        try {
          step();
        } catch (err) {
          reportFault('dispose', err);
        }
      }
      crosshairXh = null;
      keysEl = null;
      renderer = null;
    }
  };
  // `?c3debug=1`: the viewer's own API for the console, beside window.__c3.
  if (DEBUG_3D && typeof window !== 'undefined') window.__c3view = api;
  return api;
}
