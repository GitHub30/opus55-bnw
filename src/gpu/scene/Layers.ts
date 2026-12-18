/** 32 visibility layers as a bit mask (three.js-compatible). Objects render when they share a layer with the camera. */
export class Layers {
  mask = 1;

  set(layer: number): void {
    this.mask = ((1 << layer) | 0) >>> 0;
  }
  enable(layer: number): void {
    this.mask |= (1 << layer) | 0;
  }
  enableAll(): void {
    this.mask = 0xffffffff | 0;
  }
  toggle(layer: number): void {
    this.mask ^= (1 << layer) | 0;
  }
  disable(layer: number): void {
    this.mask &= ~((1 << layer) | 0);
  }
  disableAll(): void {
    this.mask = 0;
  }
  test(layers: Layers): boolean {
    return (this.mask & layers.mask) !== 0;
  }
  isEnabled(layer: number): boolean {
    return (this.mask & ((1 << layer) | 0)) !== 0;
  }
}
