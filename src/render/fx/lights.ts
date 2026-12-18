/**
 * Pool of MAX_FLASH PointLights that live in the scene permanently (the light set never changes: no
 * pipeline variants). A flash takes the light with the least remaining energy, jumps to its peak and
 * decays smoothly. The engine only uploads point lights with intensity > 0, so idle slots cost nothing;
 * the particle shaders read the same lights from the Frame uniforms, so explosions also illuminate
 * nearby smoke, spray and debris.
 */
import { Color, Group, PointLight } from '../../gpu';
import type { ColorRepresentation } from '../../gpu';
import { MAX_FLASH } from './shaders';

interface Slot {
  light: PointLight;
  color: Color;
  start: number;
  duration: number;
  peak: number;
  radius: number;
  x: number;
  y: number;
  z: number;
}

export class FlashLights {
  readonly group = new Group();
  private slots: Slot[] = [];
  /** Global multiplier (quality / preset tuning). */
  gain = 1;

  constructor() {
    this.group.name = 'fx.flashLights';
    for (let i = 0; i < MAX_FLASH; i++) {
      const light = new PointLight(0xffffff, 0, 10, 2);
      light.castShadow = false;
      light.name = 'fx.flash' + i;
      light.position.set(0, -1e4, 0);
      this.group.add(light);
      this.slots.push({ light, color: new Color(), start: -1e9, duration: 1, peak: 0, radius: 10, x: 0, y: -1e4, z: 0 });
    }
  }

  private energyLeft(s: Slot, now: number): number {
    const u = (now - s.start) / s.duration;
    if (u >= 1 || u < 0) return 0;
    const k = 1 - u;
    return s.peak * k * k * s.duration * k;
  }

  flash(now: number, x: number, y: number, z: number, color: ColorRepresentation, intensity: number, radius: number, duration: number): void {
    if (!(intensity > 0) || !(duration > 0)) return;
    let best = 0;
    let bestE = Infinity;
    for (let i = 0; i < this.slots.length; i++) {
      const e = this.energyLeft(this.slots[i], now);
      if (e < bestE) {
        bestE = e;
        best = i;
      }
    }
    const newE = intensity * duration;
    // keep a stronger ongoing flash rather than replacing it with a much weaker one
    if (bestE > newE * 1.5) return;
    const s = this.slots[best];
    s.color.set(color);
    s.start = now;
    s.duration = duration;
    s.peak = intensity;
    s.radius = Math.max(1, radius);
    s.x = x;
    s.y = y;
    s.z = z;
  }

  update(now: number): void {
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const u = (now - s.start) / s.duration;
      let I = 0;
      if (u >= 0 && u < 1) {
        // 30 ms attack, then a smooth fall-off (fast at first, like a real fireball flash)
        const att = Math.min(1, (now - s.start) / 0.03);
        const k = 1 - u;
        I = s.peak * att * k * k * (0.35 + 0.65 * k);
      }
      I *= this.gain;
      const l = s.light;
      l.intensity = I;
      l.distance = s.radius;
      l.color.copy(s.color);
      l.visible = I > 0;
      l.position.set(s.x, I > 0 ? s.y : -1e4, s.z);
    }
  }

  /** Live flashes (diagnostics). */
  get active(): number {
    let n = 0;
    for (const s of this.slots) if (s.light.intensity > 0) n++;
    return n;
  }

  clear(): void {
    for (const s of this.slots) s.start = -1e9;
  }

  dispose(): void {
    for (const s of this.slots) s.light.dispose();
    this.group.removeFromParent();
  }
}
