/** Minimal event dispatcher (used for 'dispose' notifications from geometries, materials and textures). */
export interface BaseEvent<T extends string = string> {
  type: T;
  target?: unknown;
  [key: string]: unknown;
}

export type EventListener = (event: BaseEvent) => void;

export class EventDispatcher {
  private _listeners?: Map<string, EventListener[]>;

  addEventListener(type: string, listener: EventListener): void {
    if (!this._listeners) this._listeners = new Map();
    const list = this._listeners.get(type);
    if (!list) this._listeners.set(type, [listener]);
    else if (!list.includes(listener)) list.push(listener);
  }

  hasEventListener(type: string, listener: EventListener): boolean {
    return !!this._listeners?.get(type)?.includes(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    const list = this._listeners?.get(type);
    if (!list) return;
    const i = list.indexOf(listener);
    if (i >= 0) list.splice(i, 1);
  }

  dispatchEvent(event: BaseEvent): void {
    const list = this._listeners?.get(event.type);
    if (!list || list.length === 0) return;
    event.target = this;
    for (const l of list.slice()) l.call(this, event);
    event.target = undefined;
  }
}
