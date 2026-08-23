export type EventHandler = ((event: any) => void) | null;
export type EventListener = ((event: any) => void) | { handleEvent(event: any): void };
export type EventListenerOptions = boolean | {
  capture?: boolean;
  once?: boolean;
  signal?: AbortSignal;
};

interface ListenerRecord {
  listener: EventListener;
  capture: boolean;
  once: boolean;
  signal?: AbortSignal;
  abortHandler?: () => void;
}

interface DispatchResult {
  dispatched: boolean;
  notCanceled: boolean;
}

interface EventEmitterLike {
  listenerCount(eventName: string | symbol): number;
}

const listenerMap = new WeakMap<object, Map<string, ListenerRecord[]>>();

function normalizeOptions(options?: EventListenerOptions): { capture: boolean; once: boolean; signal?: AbortSignal } {
  if (typeof options === 'boolean') {
    return { capture: options, once: false };
  }
  return {
    capture: !!options?.capture,
    once: !!options?.once,
    signal: options?.signal,
  };
}

function listenersFor(target: object, type: string): ListenerRecord[] {
  let byType = listenerMap.get(target);
  if (!byType) {
    byType = new Map();
    listenerMap.set(target, byType);
  }
  let listeners = byType.get(type);
  if (!listeners) {
    listeners = [];
    byType.set(type, listeners);
  }
  return listeners;
}

export function addEventTargetListener(
  target: object,
  type: string,
  listener: EventListener | null,
  options?: EventListenerOptions
): void {
  if (!listener) return;
  const normalized = normalizeOptions(options);
  if (normalized.signal?.aborted) return;

  const listeners = listenersFor(target, type);
  if (listeners.some((record) => record.listener === listener && record.capture === normalized.capture)) {
    return;
  }

  const record: ListenerRecord = {
    listener,
    capture: normalized.capture,
    once: normalized.once,
    signal: normalized.signal,
  };
  if (normalized.signal) {
    record.abortHandler = () => removeEventTargetListener(target, type, listener, normalized.capture);
    normalized.signal.addEventListener('abort', record.abortHandler, { once: true });
  }
  listeners.push(record);
}

export function removeEventTargetListener(
  target: object,
  type: string,
  listener: EventListener | null,
  options?: EventListenerOptions
): void {
  if (!listener) return;
  const capture = typeof options === 'boolean' ? options : !!options?.capture;
  const listeners = listenerMap.get(target)?.get(type);
  if (!listeners) return;

  const index = listeners.findIndex((record) => record.listener === listener && record.capture === capture);
  if (index === -1) return;

  const [record] = listeners.splice(index, 1);
  if (record?.signal && record.abortHandler) {
    record.signal.removeEventListener('abort', record.abortHandler);
  }
}

export function hasEventTargetListener(target: object, type: string): boolean {
  const handler = (target as Record<string, unknown>)[`on${type}`];
  if (typeof handler === 'function') return true;
  return (listenerMap.get(target)?.get(type)?.length ?? 0) > 0;
}

function toEvent(target: object, type: string, args: unknown[]): Record<string, unknown> {
  const first = args[0];
  const event: Record<string, unknown> =
    first && typeof first === 'object' && !Buffer.isBuffer(first) && !(first instanceof Error)
      ? first as Record<string, unknown>
      : first instanceof Error
        ? { error: first, message: first.message }
        : {};

  defineEventField(event, 'type', type);
  defineEventField(event, 'target', target);
  defineEventField(event, 'currentTarget', target);
  return event;
}

function defineEventField(event: Record<string, unknown>, key: string, value: unknown): void {
  try {
    event[key] = value;
  } catch {
    try {
      Object.defineProperty(event, key, { value, configurable: true });
    } catch {
      // Some native Event fields are intentionally not configurable.
    }
  }
}

function dispatchToEventTargetListeners(target: object, type: string, args: unknown[]): DispatchResult {
  const event = toEvent(target, type, args);
  let dispatched = false;

  const handler = (target as Record<string, unknown>)[`on${type}`];
  if (typeof handler === 'function') {
    dispatched = true;
    handler.call(target, event);
  }

  const listeners = listenerMap.get(target)?.get(type);
  if (listeners) {
    for (const record of [...listeners]) {
      if (!listeners.includes(record)) continue;
      dispatched = true;
      const { listener } = record;
      if (record.once) {
        removeEventTargetListener(target, type, record.listener, record.capture);
      }
      if (typeof listener === 'function') {
        listener.call(target, event);
      } else {
        listener.handleEvent(event);
      }
    }
  }

  const cancelable = event.cancelable === true;
  const defaultPrevented = event.defaultPrevented === true;
  return { dispatched, notCanceled: !(cancelable && defaultPrevented) };
}

export function dispatchEventTargetListeners(target: object, type: string, args: unknown[]): boolean {
  return dispatchToEventTargetListeners(target, type, args).notCanceled;
}

export function emitWithEventTarget(
  target: EventEmitterLike & object,
  type: string | symbol,
  args: unknown[],
  emitEvent: () => boolean
): boolean {
  if (typeof type !== 'string') {
    return emitEvent();
  }

  if (type === 'error' && target.listenerCount('error') === 0) {
    if (hasEventTargetListener(target, type)) {
      return dispatchToEventTargetListeners(target, type, args).dispatched;
    }
    return false;
  }

  const emitted = emitEvent();
  return dispatchToEventTargetListeners(target, type, args).dispatched || emitted;
}
