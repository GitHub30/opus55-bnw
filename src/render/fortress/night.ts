/**
 * Night factor (0 = day … 1 = night) for the fortress and scenery lights: window glow, floodlights,
 * light cones, harbour lights. With an Environment attached (`useEnvironment(env)` on the visuals) it is
 * derived exactly like before from the preset's recommended exposure (the environment raises the exposure
 * at night) and the sun/moon intensity (dusk gets a little window glow). Without one (sandbox pages, or
 * until the integration attaches it) it falls back to the shadow-casting DirectionalLight found in the
 * scene: a weak key light (moon) reads as night.
 */
import type { DirectionalLight, Object3D, Scene } from '../../gpu';
import type { Environment } from '../contracts';
import { smoothstep } from './noise';

/** The old renderer-exposure rule: night from the env exposure, plus a dusk term from a weak sun. */
export function nightFactor(exposure: number, sunIntensity: number): number {
  const night = smoothstep(1.4, 1.85, exposure);
  return Math.max(night, 0.35 * smoothstep(1.0, 0.45, sunIntensity) * smoothstep(1.2, 1.45, exposure));
}

export class NightProbe {
  private env: Environment | null = null;
  private explicit: number | null = null;
  private sun: DirectionalLight | null = null;
  private scan = 0;
  constructor(private readonly scene: Scene) {}

  useEnvironment(env: Environment | null): void {
    this.env = env;
  }

  /** Force a value (null = automatic). */
  set(k: number | null): void {
    this.explicit = k === null ? null : Math.min(1, Math.max(0, k));
  }

  /** Current target night factor. */
  value(): number {
    if (this.explicit !== null) return this.explicit;
    if (this.env) return nightFactor(this.env.exposure, this.env.sun.intensity);
    if (this.sun && !this.sun.parent) this.sun = null;
    if (!this.sun && this.scan-- <= 0) {
      this.scan = 120;
      this.scene.traverse((o: Object3D) => {
        const l = o as unknown as DirectionalLight;
        if (!this.sun && l.isDirectionalLight && l.castShadow) this.sun = l;
      });
    }
    const s = this.sun;
    if (!s) return 0;
    const c = s.color;
    const lum = s.intensity * (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b);
    return smoothstep(0.5, 0.2, lum);
  }
}
