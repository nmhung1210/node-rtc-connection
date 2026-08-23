/**
 * @file RTCDataChannel.ts
 * @description WebRTC DataChannel implementation for peer-to-peer data transfer.
 * @module datachannel/RTCDataChannel
 *
 * Implements the W3C RTCDataChannel interface
 * (https://www.w3.org/TR/webrtc/#rtcdatachannel).
 */

import { EventEmitter } from 'events';
import {
  addEventTargetListener,
  dispatchEventTargetListeners,
  emitWithEventTarget,
  EventHandler,
  EventListener,
  EventListenerOptions,
  removeEventTargetListener,
} from '../foundation/EventTargetShim';
import { createDOMException } from '../foundation/dom-exception';

/**
 * RTCDataChannelState - Current state of the data channel
 * @readonly
 * @enum {string}
 */
export const RTCDataChannelState = Object.freeze({
  CONNECTING: 'connecting',
  OPEN: 'open',
  CLOSING: 'closing',
  CLOSED: 'closed'
});

type RTCDataChannelReadyState = 'connecting' | 'open' | 'closing' | 'closed';
type RTCDataChannelBinaryType = 'arraybuffer' | 'blob';

/**
 * Package-internal events that wire an RTCDataChannel to the SCTP transport.
 * They are keyed by Symbol so they never collide with or leak into the
 * public event surface ('open'/'message'/'close'/'error'/'bufferedamountlow').
 * The SCTP data-channel manager and the channel communicate purely by emitting
 * these through the channel's internal EventEmitter:
 *
 *   - SEND    channel -> transport: outbound frame `(data: Buffer, isBinary: boolean)`
 *   - RECEIVE transport -> channel: inbound frame  `(data: Buffer, isBinary: boolean)`
 *   - OPEN    transport -> channel: transition the channel to 'open'
 *   - SET_ID  transport -> channel: assign the SCTP stream id `(id: number)`
 *   - CLOSE   channel -> transport: the channel reached 'closed'; the manager
 *             drops its entry and detaches its SEND handler so a churned
 *             channel doesn't leak.
 */
export const RTCDataChannelEvents = Object.freeze({
  SEND: Symbol('rtcdatachannel:send'),
  RECEIVE: Symbol('rtcdatachannel:receive'),
  OPEN: Symbol('rtcdatachannel:open'),
  OPEN_SILENT: Symbol('rtcdatachannel:openSilent'),
  FIRE_OPEN: Symbol('rtcdatachannel:fireOpen'),
  SET_ID: Symbol('rtcdatachannel:setId'),
  SET_MAX_MESSAGE_SIZE: Symbol('rtcdatachannel:setMaxMessageSize'),
  CLOSE_REQUEST: Symbol('rtcdatachannel:closeRequest'),
  REMOTE_CLOSE: Symbol('rtcdatachannel:remoteClose'),
  FORCE_CLOSE: Symbol('rtcdatachannel:forceClose'),
  CLOSE: Symbol('rtcdatachannel:close'),
  BUFFERED_AMOUNT_DECREASE: Symbol('rtcdatachannel:bufferedAmountDecrease'),
});

const DEFAULT_MAX_MESSAGE_SIZE = 262144;

/**
 * RTCDataChannelInit - Configuration for creating a data channel
 * @typedef {Object} RTCDataChannelInit
 * @property {boolean} [ordered=true] - Whether messages must arrive in order
 * @property {number} [maxPacketLifeTime] - Partial reliability lifetime in
 * milliseconds; rejected by RTCPeerConnection until PR-SCTP abandon semantics
 * are implemented
 * @property {number} [maxRetransmits] - Partial reliability retransmission
 * limit; rejected by RTCPeerConnection until PR-SCTP abandon semantics are
 * implemented
 * @property {string} [protocol=''] - Subprotocol name
 * @property {boolean} [negotiated=false] - Whether channel was negotiated out-of-band
 * @property {number} [id] - Channel ID (required if negotiated is true)
 */
export interface RTCDataChannelInit {
  ordered?: boolean;
  maxPacketLifeTime?: number;
  maxRetransmits?: number;
  protocol?: string;
  negotiated?: boolean;
  id?: number;
  /** @internal negotiated SCTP max-message-size */
  maxMessageSize?: number;
}

/**
 * @class RTCDataChannel
 * @extends EventTarget
 * @description Represents a bidirectional data channel between peers.
 * Provides reliable data transfer with configurable ordering.
 *
 * Events:
 * - 'open': Fired when the channel opens
 * - 'message': Fired when a message is received
 * - 'bufferedamountlow': Fired when bufferedAmount drops below threshold
 * - 'error': Fired when an error occurs
 * - 'closing': Fired when the channel is closing
 * - 'close': Fired when the channel closes
 *
 * @example
 * const dataChannel = peerConnection.createDataChannel('myChannel', {
 *   ordered: true
 * });
 *
 * dataChannel.on('open', () => {
 *   console.log('Channel opened');
 *   dataChannel.send('Hello!');
 * });
 *
 * dataChannel.on('message', (event) => {
 *   console.log('Received:', event.data);
 * });
 */
export class RTCDataChannel extends EventTarget {
  onbufferedamountlow: EventHandler = null;
  onclose: EventHandler = null;
  onclosing: EventHandler = null;
  onerror: EventHandler = null;
  onmessage: EventHandler = null;
  onopen: EventHandler = null;

  #emitter: EventEmitter;
  #label: string;
  #ordered: boolean;
  #maxPacketLifeTime: number | null;
  #maxRetransmits: number | null;
  #protocol: string;
  #negotiated: boolean;
  #id: number | null;
  #maxMessageSize: number;
  #readyState: RTCDataChannelReadyState;
  #bufferedAmount: number;
  #bufferedAmountLowThreshold: number;
  #binaryType: RTCDataChannelBinaryType;
  /** Whether a transport is listening for outbound SEND events. */
  #connected: boolean;
  // Internal (Symbol-keyed) transport listeners, retained so they can be
  // detached when the channel closes.
  #onSetId: (id: number) => void;
  #onSetMaxMessageSize: (size: number) => void;
  #onOpenInternal: () => void;
  #onOpenSilentInternal: () => void;
  #onFireOpenInternal: () => void;
  #onReceiveInternal: (data: Buffer, isBinary: boolean) => void;
  #onBufferedAmountDecreaseInternal: (byteLength: number) => void;
  #onRemoteCloseInternal: () => void;
  #onForceCloseInternal: () => void;
  #sendQueue: Promise<void>;
  #pendingAsyncSends: number;

  /**
   * Create an RTCDataChannel instance.
   * @param {string} label - Channel label
   * @param {RTCDataChannelInit} [init] - Channel configuration
   */
  constructor(label: string, init: RTCDataChannelInit = {}) {
    super();
    this.#emitter = new EventEmitter();

    if (typeof label !== 'string') {
      throw new TypeError('label must be a string');
    }

    // Channel configuration
    this.#label = label;
    this.#ordered = init.ordered !== undefined ? init.ordered : true;
    this.#maxPacketLifeTime = init.maxPacketLifeTime ?? null;
    this.#maxRetransmits = init.maxRetransmits ?? null;
    this.#protocol = init.protocol || '';
    this.#negotiated = init.negotiated || false;
    this.#id = init.id !== undefined ? init.id : null;
    this.#maxMessageSize = init.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE;

    // State
    this.#readyState = RTCDataChannelState.CONNECTING as RTCDataChannelReadyState;
    this.#bufferedAmount = 0;
    this.#bufferedAmountLowThreshold = 0;
    this.#binaryType = 'arraybuffer'; // or 'blob'
    this.#connected = false;
    this.#sendQueue = Promise.resolve();
    this.#pendingAsyncSends = 0;

    // Transport drives the channel via internal (Symbol-keyed) events. Keep
    // references so they can be detached on close (see #teardownInternal).
    this.#onSetId = (id: number) => { this.#id = id; };
    this.#onSetMaxMessageSize = (size: number) => {
      this.#maxMessageSize = size;
    };
    this.#onOpenInternal = () => {
      this.#connected = true;
      this.#setState(RTCDataChannelState.OPEN as RTCDataChannelReadyState);
    };
    this.#onOpenSilentInternal = () => {
      this.#connected = true;
      this.#readyState = RTCDataChannelState.OPEN as RTCDataChannelReadyState;
    };
    this.#onFireOpenInternal = () => {
      if (this.#readyState === RTCDataChannelState.OPEN) {
        this.emit('open');
      }
    };
    this.#onReceiveInternal = (data: Buffer, isBinary: boolean) => {
      this.#receiveMessage(data, isBinary);
    };
    this.#onBufferedAmountDecreaseInternal = (byteLength: number) => {
      this.#decreaseBufferedAmount(byteLength);
    };
    this.#onRemoteCloseInternal = () => {
      this.#connected = false;
      if (this.#readyState !== RTCDataChannelState.CLOSING &&
          this.#readyState !== RTCDataChannelState.CLOSED) {
        this.#setState(RTCDataChannelState.CLOSING as RTCDataChannelReadyState);
      }
      setImmediate(() => {
        if (this.#readyState === RTCDataChannelState.CLOSING) {
          this.#setState(RTCDataChannelState.CLOSED as RTCDataChannelReadyState);
        }
      });
    };
    this.#onForceCloseInternal = () => {
      this.#connected = false;
      if (this.#readyState !== RTCDataChannelState.CLOSED) {
        this.#setState(RTCDataChannelState.CLOSED as RTCDataChannelReadyState);
      }
    };
    this.on(RTCDataChannelEvents.SET_ID, this.#onSetId);
    this.on(RTCDataChannelEvents.SET_MAX_MESSAGE_SIZE, this.#onSetMaxMessageSize);
    this.on(RTCDataChannelEvents.OPEN, this.#onOpenInternal);
    this.on(RTCDataChannelEvents.OPEN_SILENT, this.#onOpenSilentInternal);
    this.on(RTCDataChannelEvents.FIRE_OPEN, this.#onFireOpenInternal);
    this.on(RTCDataChannelEvents.RECEIVE, this.#onReceiveInternal);
    this.on(RTCDataChannelEvents.BUFFERED_AMOUNT_DECREASE, this.#onBufferedAmountDecreaseInternal);
    this.on(RTCDataChannelEvents.REMOTE_CLOSE, this.#onRemoteCloseInternal);
    this.on(RTCDataChannelEvents.FORCE_CLOSE, this.#onForceCloseInternal);
  }

  on(eventName: string | symbol, listener: (...args: any[]) => void): this {
    this.#emitter.on(eventName, listener);
    return this;
  }

  once(eventName: string | symbol, listener: (...args: any[]) => void): this {
    this.#emitter.once(eventName, listener);
    return this;
  }

  off(eventName: string | symbol, listener: (...args: any[]) => void): this {
    this.#emitter.off(eventName, listener);
    return this;
  }

  removeListener(eventName: string | symbol, listener: (...args: any[]) => void): this {
    this.#emitter.removeListener(eventName, listener);
    return this;
  }

  removeAllListeners(eventName?: string | symbol): this {
    this.#emitter.removeAllListeners(eventName);
    return this;
  }

  listenerCount(eventName: string | symbol): number {
    return this.#emitter.listenerCount(eventName);
  }

  emit(eventName: string | symbol, ...args: unknown[]): boolean {
    return emitWithEventTarget(this, eventName, args, () => this.#emitter.emit(eventName, ...args));
  }

  override addEventListener(type: string, listener: EventListener | null, options?: EventListenerOptions): void {
    addEventTargetListener(this, type, listener, options);
  }

  override removeEventListener(type: string, listener: EventListener | null, options?: EventListenerOptions): void {
    removeEventTargetListener(this, type, listener, options);
  }

  override dispatchEvent(event: Event): boolean {
    if (typeof event.type !== 'string') {
      throw new TypeError('event.type must be a string');
    }
    return dispatchEventTargetListeners(this, event.type, [event]);
  }

  /**
   * Get the channel label.
   * @returns {string} Channel label
   */
  get label(): string {
    return this.#label;
  }

  /**
   * Check if messages are delivered in order.
   * @returns {boolean} True if ordered
   */
  get ordered(): boolean {
    return this.#ordered;
  }

  /**
   * Get the maximum packet lifetime in milliseconds.
   * @returns {number|null} Maximum lifetime or null if not set
   */
  get maxPacketLifeTime(): number | null {
    return this.#maxPacketLifeTime;
  }

  /**
   * Get the maximum number of retransmissions.
   * @returns {number|null} Maximum retransmits or null if not set
   */
  get maxRetransmits(): number | null {
    return this.#maxRetransmits;
  }

  /**
   * Get the subprotocol name.
   * @returns {string} Protocol name
   */
  get protocol(): string {
    return this.#protocol;
  }

  /**
   * Check if the channel was negotiated out-of-band.
   * @returns {boolean} True if negotiated
   */
  get negotiated(): boolean {
    return this.#negotiated;
  }

  /**
   * Get the channel ID.
   * @returns {number|null} Channel ID or null if not assigned
   */
  get id(): number | null {
    return this.#id;
  }

  /**
   * Get the current state of the channel.
   * @returns {string} Channel state
   */
  get readyState(): RTCDataChannelReadyState {
    return this.#readyState;
  }

  /**
   * Get the number of bytes queued to send.
   * @returns {number} Buffered amount in bytes
   */
  get bufferedAmount(): number {
    return this.#bufferedAmount;
  }

  /**
   * Get the threshold for bufferedamountlow event.
   * @returns {number} Threshold in bytes
   */
  get bufferedAmountLowThreshold(): number {
    return this.#bufferedAmountLowThreshold;
  }

  /**
   * Set the threshold for bufferedamountlow event.
   * @param {number} value - Threshold in bytes
   */
  set bufferedAmountLowThreshold(value: number) {
    this.#bufferedAmountLowThreshold = value;
  }

  /**
   * Get the binary data type.
   * @returns {string} 'arraybuffer' or 'blob'
   */
  get binaryType(): RTCDataChannelBinaryType {
    return this.#binaryType;
  }

  /**
   * Set the binary data type.
   * @param {string} value - 'arraybuffer' or 'blob'
   * @throws {TypeError} If value is invalid
   */
  set binaryType(value: RTCDataChannelBinaryType) {
    if (value !== 'arraybuffer' && value !== 'blob') {
      throw new TypeError('binaryType must be "arraybuffer" or "blob"');
    }
    this.#binaryType = value;
  }

  /**
   * Check if the channel is reliable (deprecated).
   * @returns {boolean} True if ordered and no packet lifetime/retransmit limits
   * @deprecated Use ordered, maxPacketLifeTime, and maxRetransmits instead
   */
  get reliable(): boolean {
    return this.#ordered &&
           this.#maxPacketLifeTime === null &&
           this.#maxRetransmits === null;
  }

  /**
   * Send a message through the channel.
   * @param {string|ArrayBuffer|ArrayBufferView|Blob} data - Data to send
   * @throws {Error} If channel is not open or data is invalid
   */
  send(data: string | ArrayBuffer | ArrayBufferView | Buffer | Blob): void {
    if (this.#readyState !== RTCDataChannelState.OPEN) {
      throw createDOMException('RTCDataChannel.readyState is not "open"', 'InvalidStateError');
    }

    let dataToSend: Buffer;
    let byteLength = 0;
    let isBinary: boolean;

    if (typeof data === 'string') {
      dataToSend = Buffer.from(data, 'utf8');
      byteLength = dataToSend.length;
      isBinary = false;
    } else if (data instanceof ArrayBuffer) {
      dataToSend = Buffer.from(data);
      byteLength = data.byteLength;
      isBinary = true;
    } else if (ArrayBuffer.isView(data)) {
      dataToSend = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      byteLength = data.byteLength;
      isBinary = true;
    } else if (Buffer.isBuffer(data)) {
      dataToSend = data as Buffer;
      byteLength = (data as Buffer).length;
      isBinary = true;
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      byteLength = data.size;
      this.#validateMessageSize(byteLength);
      if (!this.#connected) {
        throw createDOMException('Data channel not connected to a transport', 'OperationError');
      }
      this.#bufferedAmount += byteLength;
      this.#enqueueAsyncSend(async () => {
        const arrayBuffer = await data.arrayBuffer().catch((err) => {
          this.#bufferedAmount = Math.max(0, this.#bufferedAmount - byteLength);
          throw err;
        });
        this.#emitQueuedSend(Buffer.from(arrayBuffer), true, byteLength);
      });
      return;
    } else {
      throw new TypeError('Invalid data type');
    }

    this.#validateMessageSize(byteLength);

    if (!this.#connected) {
      throw createDOMException('Data channel not connected to a transport', 'OperationError');
    }

    // SCTP reports the drain later when DATA chunks are acknowledged by SACK.
    this.#bufferedAmount += byteLength;
    if (this.#pendingAsyncSends > 0) {
      this.#enqueueAsyncSend(() => {
        this.#emitQueuedSend(dataToSend, isBinary, byteLength);
      });
      return;
    }
    this.#emitQueuedSend(dataToSend, isBinary, byteLength);
  }

  #enqueueAsyncSend(task: () => void | Promise<void>): void {
    this.#pendingAsyncSends++;
    this.#sendQueue = this.#sendQueue
      .then(task)
      .catch((err) => {
        this.emit('error', err);
      })
      .finally(() => {
        this.#pendingAsyncSends--;
      });
  }

  #emitQueuedSend(dataToSend: Buffer, isBinary: boolean, byteLength: number): void {
    if (!this.#connected) {
      this.#bufferedAmount = Math.max(0, this.#bufferedAmount - byteLength);
      throw createDOMException('Data channel not connected to a transport', 'OperationError');
    }
    try {
      this.emit(RTCDataChannelEvents.SEND, dataToSend, isBinary);
    } catch (err) {
      this.#bufferedAmount = Math.max(0, this.#bufferedAmount - byteLength);
      this.emit('error', err);
      throw err;
    }
  }

  #validateMessageSize(byteLength: number): void {
    if (this.#maxMessageSize > 0 && byteLength > this.#maxMessageSize) {
      throw new TypeError('Message size exceeds negotiated SCTP max-message-size');
    }
  }

  /** Decrease bufferedAmount after SCTP confirms bytes have drained. */
  #decreaseBufferedAmount(byteLength: number): void {
    if (byteLength <= 0) return;
    const previous = this.#bufferedAmount;
    this.#bufferedAmount = Math.max(0, previous - byteLength);
    if (previous > this.#bufferedAmountLowThreshold &&
        this.#bufferedAmount <= this.#bufferedAmountLowThreshold) {
      this.emit('bufferedamountlow');
    }
  }

  /**
   * Close the data channel.
   */
  close(): void {
    if (this.#readyState === RTCDataChannelState.CLOSING ||
        this.#readyState === RTCDataChannelState.CLOSED) {
      return;
    }

    this.#setState(RTCDataChannelState.CLOSING as RTCDataChannelReadyState);
    if (this.#connected && this.listenerCount(RTCDataChannelEvents.CLOSE_REQUEST) > 0) {
      this.emit(RTCDataChannelEvents.CLOSE_REQUEST);
    } else {
      setImmediate(() => {
        if (this.#readyState === RTCDataChannelState.CLOSING) {
          this.#setState(RTCDataChannelState.CLOSED as RTCDataChannelReadyState);
        }
      });
    }
  }

  /** Set the channel state and emit the matching lifecycle event. */
  #setState(newState: RTCDataChannelReadyState): void {
    const oldState = this.#readyState;
    if (oldState === newState) {
      return;
    }

    this.#readyState = newState;

    // Emit state-specific events
    if (newState === RTCDataChannelState.OPEN) {
      this.emit('open');
    } else if (newState === RTCDataChannelState.CLOSING) {
      this.emit('closing');
    } else if (newState === RTCDataChannelState.CLOSED) {
      this.emit('close');
      // Let the transport drop its reference + SEND handler, then detach the
      // transport-driven internal listeners so a closed channel doesn't pin
      // itself or keep receiving frames.
      this.emit(RTCDataChannelEvents.CLOSE);
      this.#teardownInternal();
    }
  }

  /** Detach the internal (Symbol-keyed) transport listeners. */
  #teardownInternal(): void {
    this.removeListener(RTCDataChannelEvents.SET_ID, this.#onSetId);
    this.removeListener(RTCDataChannelEvents.SET_MAX_MESSAGE_SIZE, this.#onSetMaxMessageSize);
    this.removeListener(RTCDataChannelEvents.OPEN, this.#onOpenInternal);
    this.removeListener(RTCDataChannelEvents.OPEN_SILENT, this.#onOpenSilentInternal);
    this.removeListener(RTCDataChannelEvents.FIRE_OPEN, this.#onFireOpenInternal);
    this.removeListener(RTCDataChannelEvents.RECEIVE, this.#onReceiveInternal);
    this.removeListener(RTCDataChannelEvents.BUFFERED_AMOUNT_DECREASE, this.#onBufferedAmountDecreaseInternal);
    this.removeListener(RTCDataChannelEvents.REMOTE_CLOSE, this.#onRemoteCloseInternal);
    this.removeListener(RTCDataChannelEvents.FORCE_CLOSE, this.#onForceCloseInternal);
  }

  /**
   * Deliver a received message to listeners.
   *
   * Mirrors the browser RTCDataChannel: text frames surface as a string;
   * binary frames surface as an ArrayBuffer (binaryType 'arraybuffer') or a
   * Blob (binaryType 'blob').
   */
  #receiveMessage(data: Buffer, isBinary: boolean): void {
    if (this.#readyState !== RTCDataChannelState.OPEN) return;
    let payload: string | ArrayBuffer | Blob;
    if (!isBinary) {
      payload = data.toString('utf8');
    } else if (this.#binaryType === 'arraybuffer') {
      payload = (data.buffer as ArrayBuffer).slice(data.byteOffset, data.byteOffset + data.byteLength);
    } else {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      payload = new Blob([copy.buffer]);
    }
    this.emit('message', { data: payload });
  }
}
