import { EventEmitter } from 'events';

export type EventHandler = ((event: any) => void) | null;
export type EventListener = ((event: any) => void) | { handleEvent(event: any): void };

const listenerMap = new WeakMap<object, Map<string, Set<EventListener>>>();

function listenersFor(target: object, type: string): Set<EventListener> {
  let byType = listenerMap.get(target);
  if (!byType) {
    byType = new Map();
    listenerMap.set(target, byType);
  }
  let listeners = byType.get(type);
  if (!listeners) {
    listeners = new Set();
    byType.set(type, listeners);
  }
  return listeners;
}

export function addEventTargetListener(target: object, type: string, listener: EventListener | null): void {
  if (!listener) return;
  listenersFor(target, type).add(listener);
}

export function removeEventTargetListener(target: object, type: string, listener: EventListener | null): void {
  if (!listener) return;
  listenerMap.get(target)?.get(type)?.delete(listener);
}

export function hasEventTargetListener(target: object, type: string): boolean {
  const handler = (target as Record<string, unknown>)[`on${type}`];
  if (typeof handler === 'function') return true;
  return (listenerMap.get(target)?.get(type)?.size ?? 0) > 0;
}

function toEvent(target: object, type: string, args: unknown[]): Record<string, unknown> {
  const first = args[0];
  const event: Record<string, unknown> =
    first && typeof first === 'object' && !Buffer.isBuffer(first) && !(first instanceof Error)
      ? first as Record<string, unknown>
      : first instanceof Error
        ? { error: first, message: first.message }
        : {};

  event.type = type;
  event.target = target;
  event.currentTarget = target;
  return event;
}

export function dispatchEventTargetListeners(target: object, type: string, args: unknown[]): boolean {
  const event = toEvent(target, type, args);
  let dispatched = false;

  const handler = (target as Record<string, unknown>)[`on${type}`];
  if (typeof handler === 'function') {
    dispatched = true;
    handler.call(target, event);
  }

  const listeners = listenerMap.get(target)?.get(type);
  if (listeners) {
    for (const listener of [...listeners]) {
      dispatched = true;
      if (typeof listener === 'function') {
        listener.call(target, event);
      } else {
        listener.handleEvent(event);
      }
    }
  }

  return dispatched;
}

export function emitWithEventTarget(
  target: EventEmitter,
  type: string | symbol,
  args: unknown[],
  emitEvent: () => boolean
): boolean {
  if (typeof type !== 'string') {
    return emitEvent();
  }

  if (type === 'error' && target.listenerCount('error') === 0 && hasEventTargetListener(target, type)) {
    return dispatchEventTargetListeners(target, type, args);
  }

  const emitted = emitEvent();
  return dispatchEventTargetListeners(target, type, args) || emitted;
}
