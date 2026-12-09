// ---------------------------------------------------------------------------
// src/cs3d/damageIndicator.js
// Where you were shot from: the red arc round the middle of the screen that
// CS2 draws on the side the damage came from. It stays on the shooter as you
// turn and fades in about a second.
// ---------------------------------------------------------------------------

/** Seconds an arc lasts, and how many can be up at once. */
export const INDICATOR_SECONDS = 1.1;
const MAX_ARCS = 4;

const wrap180 = (a) => {
  let d = ((a + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
};

/**
 * Degrees clockwise from straight ahead to where the shot came from: 0 is in
 * front, 90 to your right, 180 behind, -90 to your left. Source frame; a
 * Source yaw grows anticlockwise, so the sign flips for the screen.
 *
 * @param {number} viewYaw  Source degrees
 * @param {{x:number,y:number}} eye
 * @param {{x:number,y:number}} from
 */
export function indicatorAngle(viewYaw, eye, from) {
  const dx = from.x - eye.x;
  const dy = from.y - eye.y;
  if (Math.hypot(dx, dy) < 1e-3) return 0;
  const to = (Math.atan2(dy, dx) * 180) / Math.PI;
  const cw = -wrap180(to - viewYaw);
  return cw === 0 ? 0 : cw;
}

/** How strong an arc is drawn `age` seconds in: full, then gone by the end. */
export function indicatorAlpha(age) {
  if (!(age >= 0) || age >= INDICATOR_SECONDS) return 0;
  const hold = 0.25;
  return age <= hold ? 1 : 1 - (age - hold) / (INDICATOR_SECONDS - hold);
}

export class DamageIndicator {
  /** @param {HTMLElement} root  the HUD layer the arcs are drawn in */
  constructor(root) {
    this.el = document.createElement('div');
    this.el.className = 'c3-dmg';
    root.appendChild(this.el);
    /** @type {{ el: HTMLElement, from: {x:number,y:number,z:number}, age: number }[]} */
    this.arcs = [];
  }

  /** A hit on you from this point (Source frame). */
  hit(from) {
    if (!from) return;
    let arc = this.arcs.length >= MAX_ARCS ? this.arcs.shift() : null;
    if (!arc) {
      const el = document.createElement('i');
      el.className = 'c3-dmg-arc';
      this.el.appendChild(el);
      arc = { el, from: null, age: 0 };
    }
    arc.from = { x: from.x, y: from.y, z: from.z };
    arc.age = 0;
    this.arcs.push(arc);
  }

  /**
   * Once per frame.
   * @param {number} dt
   * @param {{x:number,y:number}} eye  Source frame
   * @param {number} viewYaw  Source degrees
   */
  update(dt, eye, viewYaw) {
    if (!this.arcs.length) return;
    for (let i = this.arcs.length - 1; i >= 0; i--) {
      const arc = this.arcs[i];
      arc.age += dt;
      const a = indicatorAlpha(arc.age);
      if (a <= 0) {
        arc.el.remove();
        this.arcs.splice(i, 1);
        continue;
      }
      arc.el.style.opacity = a.toFixed(3);
      arc.el.style.transform = `rotate(${indicatorAngle(viewYaw, eye, arc.from).toFixed(1)}deg)`;
    }
  }

  clear() {
    for (const arc of this.arcs) arc.el.remove();
    this.arcs.length = 0;
  }

  dispose() {
    this.clear();
    this.el.remove();
  }
}
