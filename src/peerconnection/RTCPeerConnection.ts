/**
 * @file RTCPeerConnection.ts
 * @description WebRTC peer connection driving a real ICE/DTLS/SCTP/DCEP stack.
 * @module peerconnection/RTCPeerConnection
 *
 * This orchestrates signaling (offer/answer + ICE candidate trickle) on top of
 * src/transport-stack.ts, which implements the actual on-the-wire protocols.
 * It interoperates with browser RTCPeerConnection for data channels.
 */

'use strict';

import { EventEmitter } from 'events';
import RTCCertificate from '../dtls/RTCCertificate';
import RTCIceCandidate from '../ice/RTCIceCandidate';
import { RTCSessionDescription, RTCSdpType, RTCSessionDescriptionInit } from '../sdp/RTCSessionDescription';
import { RTCDataChannel, RTCDataChannelEvents, RTCDataChannelInit } from '../datachannel/RTCDataChannel';
import * as sdpUtils from '../sdp/sdp-utils';
import { IceCredentials, Fingerprint } from '../sdp/sdp-utils';
import { TransportStack } from '../transport-stack';
import type { OpenRequestInfo } from '../sctp/datachannel-manager';
import { createDOMException } from '../foundation/dom-exception';
import {
  addEventTargetListener,
  dispatchEventTargetListeners,
  emitWithEventTarget,
  EventHandler,
  EventListener,
  EventListenerOptions,
  removeEventTargetListener,
} from '../foundation/EventTargetShim';

/** Configuration accepted by {@link RTCPeerConnection}. */
export interface RTCConfiguration {
  iceServers?: unknown[];
  iceTransportPolicy?: 'all' | 'relay';
  certificates?: RTCCertificate[];
}

/** A queued local channel awaiting an established SCTP association. */
interface PendingChannel {
  channel: RTCDataChannel;
  init: RTCDataChannelInit;
}

/** Candidate descriptor emitted by the ICE agent through the stack. */
interface StackCandidate {
  sdp: string;
}

export const RTCSignalingState = Object.freeze({
  STABLE: 'stable',
  HAVE_LOCAL_OFFER: 'have-local-offer',
  HAVE_REMOTE_OFFER: 'have-remote-offer',
  HAVE_LOCAL_PRANSWER: 'have-local-pranswer',
  HAVE_REMOTE_PRANSWER: 'have-remote-pranswer',
  CLOSED: 'closed',
});

export const RTCIceGatheringState = Object.freeze({ NEW: 'new', GATHERING: 'gathering', COMPLETE: 'complete' });

export const RTCIceConnectionState = Object.freeze({
  NEW: 'new',
  CHECKING: 'checking',
  CONNECTED: 'connected',
  COMPLETED: 'completed',
  DISCONNECTED: 'disconnected',
  FAILED: 'failed',
  CLOSED: 'closed',
});

export const RTCPeerConnectionState = Object.freeze({
  NEW: 'new',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  FAILED: 'failed',
  CLOSED: 'closed',
});

export class RTCPeerConnection extends EventTarget {
  onconnectionstatechange: EventHandler = null;
  ondatachannel: EventHandler = null;
  onerror: EventHandler = null;
  onicecandidate: EventHandler = null;
  oniceconnectionstatechange: EventHandler = null;
  onicegatheringstatechange: EventHandler = null;
  onnegotiationneeded: EventHandler = null;
  onsignalingstatechange: EventHandler = null;

  #emitter: EventEmitter;
  #configuration: RTCConfiguration;
  #signalingState: string;
  #iceGatheringState: string;
  #iceConnectionState: string;
  #connectionState: string;

  #currentLocalDescription: RTCSessionDescription | null;
  #currentRemoteDescription: RTCSessionDescription | null;
  #pendingLocalDescription: RTCSessionDescription | null;
  #pendingRemoteDescription: RTCSessionDescription | null;

  #certificate: RTCCertificate | null;
  #localIce: IceCredentials;
  #remoteIce: sdpUtils.IceParameters | null;
  #remoteFingerprints: Fingerprint[];
  #remoteSetup: string | null;
  #remoteMaxMessageSize: number;

  #stack: TransportStack | null;
  #isOfferer: boolean;
  #isClosed: boolean;

  #pendingChannels: PendingChannel[];
  #channels: Set<RTCDataChannel>;
  #localCandidates: RTCIceCandidateInit[];
  #canTrickleIceCandidates: boolean | null;

  constructor(configuration: RTCConfiguration = {}) {
    super();
    this.#emitter = new EventEmitter();
    this.#configuration = configuration;
    this.#signalingState = RTCSignalingState.STABLE;
    this.#iceGatheringState = RTCIceGatheringState.NEW;
    this.#iceConnectionState = RTCIceConnectionState.NEW;
    this.#connectionState = RTCPeerConnectionState.NEW;

    this.#currentLocalDescription = null;
    this.#currentRemoteDescription = null;
    this.#pendingLocalDescription = null;
    this.#pendingRemoteDescription = null;

    this.#certificate = null;
    this.#localIce = sdpUtils.generateIceCredentials();
    this.#remoteIce = null;
    this.#remoteFingerprints = [];
    this.#remoteSetup = null;
    this.#remoteMaxMessageSize = 262144;

    this.#stack = null;
    this.#isOfferer = false;
    this.#isClosed = false;

    // Data channels created locally before the stack is ready are queued and
    // opened once SCTP is established.
    this.#pendingChannels = [];
    this.#channels = new Set();
    this.#localCandidates = [];
    this.#canTrickleIceCandidates = null;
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

  // ---- lazy init ----------------------------------------------------------

  async #ensureCertificate(): Promise<RTCCertificate> {
    if (!this.#certificate) {
      if (this.#configuration.certificates && this.#configuration.certificates[0]) {
        if (this.#configuration.certificates[0].isExpired()) {
          throw createDOMException('Configured RTCCertificate has expired', 'InvalidAccessError');
        }
        if (this.#configuration.certificates[0].getKeyType() !== 'ec') {
          throw createDOMException('This DTLS transport only supports ECDSA P-256 certificates', 'NotSupportedError');
        }
        this.#certificate = this.#configuration.certificates[0];
      } else {
        this.#certificate = await RTCCertificate.generateCertificate();
      }
    }
    return this.#certificate;
  }

  /**
   * Create the transport stack once roles are known.
   * @param {'controlling'|'controlled'} iceRole
   * @param {'client'|'server'} dtlsRole
   */
  #createStack(iceRole: 'controlling' | 'controlled', dtlsRole: 'client' | 'server'): TransportStack {
    if (this.#stack) return this.#stack;

    const certificate = this.#certificate;
    if (!certificate) {
      throw new Error('Certificate not initialized');
    }
    const certDer = certificate.getCertificateDer();
    if (!certDer) {
      throw new Error('Certificate has no DER encoding');
    }

    const stack = new TransportStack({
      iceRole,
      dtlsRole,
      localUfrag: this.#localIce.usernameFragment,
      localPwd: this.#localIce.password,
      certDer,
      privateKey: certificate.getPrivateKeyObject(),
      verifyFingerprint: (fp: { algorithm: string; value: string }) => this.#verifyRemoteFingerprint(fp),
    });

    stack.on('candidate', (c: StackCandidate) => {
      const init: RTCIceCandidateInit = { candidate: c.sdp, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: this.#localIce.usernameFragment };
      const rtcCandidate = new RTCIceCandidate(init);
      this.#localCandidates.push(init);
      this.#syncLocalDescriptionCandidates(false);
      this.emit('icecandidate', { candidate: rtcCandidate });
    });

    stack.on('iceconnected', () => {
      this.#setIceConnectionState(RTCIceConnectionState.CONNECTED);
      this.#setConnectionState(RTCPeerConnectionState.CONNECTING);
    });
    stack.on('sctpconnected', () => {
      this.#setIceConnectionState(RTCIceConnectionState.CONNECTED);
      this.#setConnectionState(RTCPeerConnectionState.CONNECTED);
    });
    stack.on('error', (e: unknown) => {
      // A transport error (e.g. the peer sending an SCTP ABORT when it closes)
      // must not crash the host process. Node throws if 'error' is emitted with
      // no listener, so only emit when one is attached; the connection-state
      // change to 'failed' is what callers observe in all cases.
      if (this.listenerCount('error') > 0) this.emit('error', e);
      this.#setIceConnectionState(RTCIceConnectionState.FAILED);
      this.#setConnectionState(RTCPeerConnectionState.FAILED);
    });
    stack.on('close', () => {
      if (!this.#isClosed) {
        this.#setIceConnectionState(RTCIceConnectionState.DISCONNECTED);
        this.#setConnectionState(RTCPeerConnectionState.DISCONNECTED);
      }
    });

    // Inbound (remotely-initiated) data channels.
    stack.on('datachannel-request', (info: OpenRequestInfo) => {
      const channel = new RTCDataChannel(info.label, {
        ordered: info.ordered,
        protocol: info.protocol,
        id: info.streamId,
        maxRetransmits: info.maxRetransmits,
        maxPacketLifeTime: info.maxPacketLifeTime,
        maxMessageSize: this.#remoteMaxMessageSize,
      });
      stack.acceptChannel(channel, info);
      this.#channels.add(channel);
      this.emit('datachannel', { channel });
      setImmediate(() => channel.emit(RTCDataChannelEvents.FIRE_OPEN));
    });

    // Open any queued local channels when SCTP is ready.
    stack.on('ready', () => {
      for (const { channel, init } of this.#pendingChannels) {
        stack.openChannel(channel, init);
      }
      this.#pendingChannels = [];
    });

    this.#stack = stack;
    return stack;
  }

  #verifyRemoteFingerprint(fp: { algorithm: string; value: string }): boolean {
    return this.#remoteFingerprints.some(
      (rf) => rf.algorithm === fp.algorithm && rf.value.toUpperCase() === fp.value.toUpperCase()
    );
  }

  // ---- data channels ------------------------------------------------------

  createDataChannel(label: string, options: RTCDataChannelInit = {}): RTCDataChannel {
    if (this.#isClosed) throw createDOMException('RTCPeerConnection is closed', 'InvalidStateError');
    const init = this.#normalizeDataChannelInit(label, options);
    const channel = new RTCDataChannel(label, init);
    channel.emit(RTCDataChannelEvents.SET_MAX_MESSAGE_SIZE, this.#remoteMaxMessageSize);
    this.#channels.add(channel);

    if (this.#stack && this.#stack.isReady()) {
      this.#stack.openChannel(channel, init);
    } else {
      this.#pendingChannels.push({ channel, init });
    }

    setImmediate(() => { if (!this.#isClosed) this.emit('negotiationneeded'); });
    return channel;
  }

  #normalizeDataChannelInit(label: string, options: RTCDataChannelInit): RTCDataChannelInit {
    if (typeof label !== 'string') {
      throw new TypeError('label must be a string');
    }
    if (Buffer.byteLength(label, 'utf8') > 65535) {
      throw new TypeError('label is too long');
    }
    const protocol = options.protocol ?? '';
    if (typeof protocol !== 'string') {
      throw new TypeError('protocol must be a string');
    }
    if (Buffer.byteLength(protocol, 'utf8') > 65535) {
      throw new TypeError('protocol is too long');
    }
    if (options.maxPacketLifeTime !== undefined && options.maxRetransmits !== undefined) {
      throw new TypeError('maxPacketLifeTime and maxRetransmits cannot both be set');
    }
    if (options.maxPacketLifeTime !== undefined || options.maxRetransmits !== undefined) {
      throw createDOMException('Partial-reliability data channels are not supported by this SCTP implementation', 'NotSupportedError');
    }

    const negotiated = options.negotiated === true;
    if (negotiated && options.id === undefined) {
      throw new TypeError('id is required when negotiated is true');
    }
    if (options.id !== undefined) {
      if (!Number.isInteger(options.id) || options.id < 0 || options.id > 65534) {
        throw new TypeError('id must be an integer in the range 0-65534');
      }
    }

    return {
      ordered: options.ordered !== false,
      protocol,
      negotiated,
      id: negotiated ? options.id : undefined,
    };
  }

  // ---- signaling ----------------------------------------------------------

  async createOffer(): Promise<RTCSessionDescription> {
    if (this.#isClosed) throw createDOMException('RTCPeerConnection is closed', 'InvalidStateError');
    await this.#ensureCertificate();

    const fp = this.#pickFingerprint();
    const sdp = sdpUtils.generateOffer({
      iceUfrag: this.#localIce.usernameFragment,
      icePwd: this.#localIce.password,
      fingerprint: fp,
      setup: 'actpass',
      candidates: [],
    });
    return new RTCSessionDescription({ type: RTCSdpType.OFFER, sdp });
  }

  async createAnswer(): Promise<RTCSessionDescription> {
    if (this.#isClosed) throw createDOMException('RTCPeerConnection is closed', 'InvalidStateError');
    if (!this.#pendingRemoteDescription || this.#pendingRemoteDescription.type !== 'offer') {
      throw createDOMException('Cannot create answer without remote offer', 'InvalidStateError');
    }
    await this.#ensureCertificate();

    // Answerer takes the active (DTLS client) role when offer is actpass.
    const fp = this.#pickFingerprint();
    const sdp = sdpUtils.generateAnswer({
      iceUfrag: this.#localIce.usernameFragment,
      icePwd: this.#localIce.password,
      fingerprint: fp,
      setup: 'active',
      candidates: [],
    });
    return new RTCSessionDescription({ type: RTCSdpType.ANSWER, sdp });
  }

  #pickFingerprint(): Fingerprint | undefined {
    const certificate = this.#certificate;
    if (!certificate) {
      throw new Error('Certificate not initialized');
    }
    const fps = certificate.getFingerprints();
    return fps.find((f) => f.algorithm === 'sha-256') || fps[0];
  }

  async setLocalDescription(description?: RTCSessionDescriptionInit | RTCSessionDescription): Promise<void> {
    if (this.#isClosed) throw createDOMException('RTCPeerConnection is closed', 'InvalidStateError');
    const desc = description
      ? this.#toSessionDescription(description)
      : await this.#createImplicitLocalDescription();
    await this.#ensureCertificate();
    this.#validateLocalDescriptionTransition(desc);

    if (desc.type === 'rollback') {
      this.#rollback();
      this.emit('signalingstatechange');
      return;
    }

    this.#commitLocalDescription(desc);
    this.emit('signalingstatechange');

    // Determine roles and bring up the stack so we start gathering immediately.
    this.#setupRolesAndStack(desc, /*local*/ true);

    if (this.#stack && this.#iceGatheringState === RTCIceGatheringState.NEW) {
      this.#iceGatheringState = RTCIceGatheringState.GATHERING;
      this.emit('icegatheringstatechange');
      await this.#stack.gather({
        iceServers: this.#configuration.iceServers || [],
        iceTransportPolicy: this.#configuration.iceTransportPolicy || 'all',
      });
      this.#syncLocalDescriptionCandidates(true);
      this.#iceGatheringState = RTCIceGatheringState.COMPLETE;
      this.emit('icegatheringstatechange');
      // Signal end-of-candidates.
      this.emit('icecandidate', { candidate: null });
      this.#maybeStartChecks();
    }
  }

  #syncLocalDescriptionCandidates(includeEndOfCandidates: boolean): void {
    const localDescription = this.localDescription;
    if (!localDescription || !localDescription.sdp) return;
    const updated = new RTCSessionDescription({
      type: localDescription.type,
      sdp: sdpUtils.withCandidates(
      localDescription.sdp,
      this.#localCandidates,
      includeEndOfCandidates
      ),
    });
    this.#replaceLocalDescription(updated);
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    if (this.#isClosed) throw createDOMException('RTCPeerConnection is closed', 'InvalidStateError');
    const desc = this.#toSessionDescription(description);
    await this.#ensureCertificate();
    this.#validateRemoteDescriptionTransition(desc);

    if (desc.type === 'rollback') {
      this.#rollback();
      this.emit('signalingstatechange');
      return;
    }
    if (!desc.sdp) throw new TypeError('Session description SDP is required');

    const remoteIce = sdpUtils.parseIceParameters(desc.sdp);
    const dtls = sdpUtils.parseDtlsParameters(desc.sdp);
    if (!dtls.fingerprints.some((fp) => fp.algorithm === 'sha-256')) {
      throw createDOMException('Remote SDP is missing a supported DTLS fingerprint', 'OperationError');
    }
    const remoteCandidates = sdpUtils.parseCandidates(desc.sdp);
    const canTrickle = sdpUtils.hasTrickleIce(desc.sdp);
    const remoteSctp = sdpUtils.parseSctpParameters(desc.sdp);

    if (desc.type === 'offer' &&
        (this.#signalingState === RTCSignalingState.HAVE_LOCAL_OFFER ||
         this.#signalingState === RTCSignalingState.HAVE_LOCAL_PRANSWER)) {
      this.#rollback();
    }
    this.#commitRemoteDescription(desc);
    this.#remoteIce = remoteIce;
    this.#remoteFingerprints = dtls.fingerprints;
    this.#remoteSetup = dtls.setup ?? null;
    this.#canTrickleIceCandidates = canTrickle;
    this.#remoteMaxMessageSize = remoteSctp.maxMessageSize;
    for (const channel of this.#channels) {
      channel.emit(RTCDataChannelEvents.SET_MAX_MESSAGE_SIZE, this.#remoteMaxMessageSize);
    }

    this.#setupRolesAndStack(desc, /*local*/ false);

    // Apply remote credentials + any in-SDP candidates, then start checks.
    if (this.#stack && remoteIce.usernameFragment) {
      this.#stack.setRemote(remoteIce.usernameFragment, remoteIce.password ?? '');
      for (const c of remoteCandidates) {
        this.#stack.addRemoteCandidate(c);
      }
    }
    this.#maybeStartChecks();
    this.emit('signalingstatechange');
  }

  async #createImplicitLocalDescription(): Promise<RTCSessionDescription> {
    if (this.#signalingState === RTCSignalingState.HAVE_REMOTE_OFFER ||
        this.#signalingState === RTCSignalingState.HAVE_LOCAL_PRANSWER) {
      return this.createAnswer();
    }
    return this.createOffer();
  }

  #toSessionDescription(description: RTCSessionDescriptionInit | RTCSessionDescription): RTCSessionDescription {
    if (description instanceof RTCSessionDescription) {
      return new RTCSessionDescription({ type: description.type, sdp: description.sdp });
    }
    return new RTCSessionDescription(description);
  }

  #validateLocalDescriptionTransition(desc: RTCSessionDescription): void {
    const state = this.#signalingState;
    if (desc.type === 'offer' &&
        (state === RTCSignalingState.STABLE || state === RTCSignalingState.HAVE_LOCAL_OFFER)) return;
    if (desc.type === 'answer' &&
        (state === RTCSignalingState.HAVE_REMOTE_OFFER || state === RTCSignalingState.HAVE_LOCAL_PRANSWER)) return;
    if (desc.type === 'pranswer' &&
        (state === RTCSignalingState.HAVE_REMOTE_OFFER || state === RTCSignalingState.HAVE_LOCAL_PRANSWER)) return;
    if (desc.type === 'rollback' && state === RTCSignalingState.HAVE_LOCAL_OFFER) return;
    throw createDOMException(`Cannot set local ${desc.type} in signalingState ${state}`, 'InvalidStateError');
  }

  #validateRemoteDescriptionTransition(desc: RTCSessionDescription): void {
    const state = this.#signalingState;
    if (desc.type === 'offer' &&
        state !== RTCSignalingState.CLOSED &&
        state !== RTCSignalingState.HAVE_REMOTE_PRANSWER) return;
    if (desc.type === 'answer' &&
        (state === RTCSignalingState.HAVE_LOCAL_OFFER || state === RTCSignalingState.HAVE_REMOTE_PRANSWER)) return;
    if (desc.type === 'pranswer' &&
        (state === RTCSignalingState.HAVE_LOCAL_OFFER || state === RTCSignalingState.HAVE_REMOTE_PRANSWER)) return;
    if (desc.type === 'rollback' && state === RTCSignalingState.HAVE_REMOTE_OFFER) return;
    throw createDOMException(`Cannot set remote ${desc.type} in signalingState ${state}`, 'InvalidStateError');
  }

  #commitLocalDescription(desc: RTCSessionDescription): void {
    if (desc.type === 'offer') {
      this.#isOfferer = true;
      this.#pendingLocalDescription = desc;
      this.#signalingState = RTCSignalingState.HAVE_LOCAL_OFFER;
      return;
    }
    if (desc.type === 'pranswer') {
      this.#pendingLocalDescription = desc;
      this.#signalingState = RTCSignalingState.HAVE_LOCAL_PRANSWER;
      return;
    }
    if (desc.type === 'answer') {
      this.#currentLocalDescription = desc;
      if (this.#pendingRemoteDescription) {
        this.#currentRemoteDescription = this.#pendingRemoteDescription;
      }
      this.#pendingLocalDescription = null;
      this.#pendingRemoteDescription = null;
      this.#signalingState = RTCSignalingState.STABLE;
    }
  }

  #commitRemoteDescription(desc: RTCSessionDescription): void {
    if (desc.type === 'offer') {
      this.#isOfferer = false;
      this.#pendingRemoteDescription = desc;
      this.#signalingState = RTCSignalingState.HAVE_REMOTE_OFFER;
      return;
    }
    if (desc.type === 'pranswer') {
      this.#pendingRemoteDescription = desc;
      this.#signalingState = RTCSignalingState.HAVE_REMOTE_PRANSWER;
      return;
    }
    if (desc.type === 'answer') {
      this.#currentRemoteDescription = desc;
      if (this.#pendingLocalDescription) {
        this.#currentLocalDescription = this.#pendingLocalDescription;
      }
      this.#pendingLocalDescription = null;
      this.#pendingRemoteDescription = null;
      this.#signalingState = RTCSignalingState.STABLE;
    }
  }

  #rollback(): void {
    this.#pendingLocalDescription = null;
    this.#pendingRemoteDescription = null;
    this.#signalingState = RTCSignalingState.STABLE;
  }

  #replaceLocalDescription(description: RTCSessionDescription): void {
    if (this.#pendingLocalDescription) {
      this.#pendingLocalDescription = description;
    } else if (this.#currentLocalDescription) {
      this.#currentLocalDescription = description;
    }
  }

  #replaceRemoteDescription(description: RTCSessionDescription): void {
    if (this.#pendingRemoteDescription) {
      this.#pendingRemoteDescription = description;
    } else if (this.#currentRemoteDescription) {
      this.#currentRemoteDescription = description;
    }
  }

  /**
   * Decide ICE controlling/controlled and DTLS client/server, then create the
   * stack. Offerer is ICE-controlling. DTLS roles follow a=setup: the side that
   * ends up 'active' is the DTLS client.
   */
  #setupRolesAndStack(_description: RTCSessionDescriptionInit | RTCSessionDescription, _isLocal: boolean): void {
    if (this.#stack) return;

    const iceRole: 'controlling' | 'controlled' = this.#isOfferer ? 'controlling' : 'controlled';

    // Determine our DTLS role.
    let dtlsRole: 'client' | 'server';
    if (this.#isOfferer) {
      // We offered actpass; the answerer chooses. We learn it from their answer
      // (setup:active => they are client => we are server). Until we see the
      // answer we default to server (passive), which matches answerer=active.
      if (this.#remoteSetup === 'active') dtlsRole = 'server';
      else if (this.#remoteSetup === 'passive') dtlsRole = 'client';
      else dtlsRole = 'server';
    } else {
      // We are the answerer; we chose 'active' in createAnswer => DTLS client.
      dtlsRole = 'client';
    }

    this.#createStack(iceRole, dtlsRole);
  }

  #maybeStartChecks(): void {
    // Once both local gathering started and remote creds exist, checks run.
    if (this.#stack && this.#remoteIce && this.#remoteIce.usernameFragment) {
      this.#stack.setRemote(this.#remoteIce.usernameFragment, this.#remoteIce.password ?? '');
    }
  }

  async addIceCandidate(candidate: RTCIceCandidateInit | RTCIceCandidate | null): Promise<void> {
    if (this.#isClosed) throw createDOMException('RTCPeerConnection is closed', 'InvalidStateError');
    if (!candidate) {
      if (!this.remoteDescription) {
        throw createDOMException('Remote description is not set', 'InvalidStateError');
      }
      return; // end-of-candidates
    }

    const init = candidate instanceof RTCIceCandidate ? candidate.toJSON() : candidate;
    const rtcCandidate = new RTCIceCandidate(init);
    if (rtcCandidate.candidate !== '' &&
        rtcCandidate.sdpMid === null &&
        rtcCandidate.sdpMLineIndex === null) {
      throw new TypeError('sdpMid and sdpMLineIndex are both null');
    }
    if (!this.remoteDescription) {
      throw createDOMException('Remote description is not set', 'InvalidStateError');
    }

    if (rtcCandidate.candidate === '') {
      if (rtcCandidate.sdpMid !== null || rtcCandidate.sdpMLineIndex !== null) {
        this.#validateRemoteCandidateTarget(rtcCandidate);
      }
      this.#validateRemoteCandidateGeneration(rtcCandidate);
      return; // end-of-candidates
    }

    this.#validateRemoteCandidateTarget(rtcCandidate);
    this.#validateRemoteCandidateGeneration(rtcCandidate);

    const candidateStr = rtcCandidate.candidate;
    const parsed = sdpUtils.parseCandidateLine(candidateStr);
    if (!parsed) {
      throw createDOMException('Could not parse ICE candidate', 'OperationError');
    }
    if (!this.#stack) {
      throw createDOMException('ICE transport is not ready', 'InvalidStateError');
    }
    this.#stack.addRemoteCandidate(parsed);
    this.#appendRemoteCandidateToDescriptions(rtcCandidate);
  }

  #validateRemoteCandidateTarget(candidate: RTCIceCandidate): void {
    const remoteSdp = this.remoteDescription?.sdp ?? '';
    if (candidate.sdpMid === null && candidate.sdpMLineIndex === null) {
      throw new TypeError('sdpMid and sdpMLineIndex are both null');
    }
    if (candidate.sdpMid !== null && !sdpUtils.hasMid(remoteSdp, candidate.sdpMid)) {
      throw createDOMException('sdpMid does not match the remote description', 'OperationError');
    } else if (candidate.sdpMid === null && candidate.sdpMLineIndex !== null) {
      const mediaCount = sdpUtils.countMediaSections(remoteSdp);
      if (candidate.sdpMLineIndex < 0 || candidate.sdpMLineIndex >= mediaCount) {
        throw createDOMException('sdpMLineIndex does not match the remote description', 'OperationError');
      }
    }
  }

  #validateRemoteCandidateGeneration(candidate: RTCIceCandidate): void {
    if (candidate.usernameFragment === null) return;
    if (this.#remoteDescriptionsForCandidate(candidate).some((entry) => entry.matchesGeneration)) return;
    throw createDOMException('ICE usernameFragment does not match the remote description', 'OperationError');
  }

  #remoteDescriptionsForCandidate(candidate: RTCIceCandidate): Array<{
    kind: 'current' | 'pending';
    description: RTCSessionDescription;
    matchesGeneration: boolean;
  }> {
    const entries: Array<{
      kind: 'current' | 'pending';
      description: RTCSessionDescription;
      matchesGeneration: boolean;
    }> = [];
    const add = (kind: 'current' | 'pending', description: RTCSessionDescription | null): void => {
      if (!description) return;
      if (entries.some((entry) => entry.description === description)) return;
      const ice = sdpUtils.parseIceParameters(description.sdp);
      entries.push({
        kind,
        description,
        matchesGeneration: candidate.usernameFragment === null ||
          ice.usernameFragment === null ||
          ice.usernameFragment === candidate.usernameFragment,
      });
    };

    add('pending', this.#pendingRemoteDescription);
    add('current', this.#currentRemoteDescription);
    return entries;
  }

  #appendRemoteCandidateToDescriptions(candidate: RTCIceCandidate): void {
    const entries = this.#remoteDescriptionsForCandidate(candidate);
    if (entries.length === 0) return;

    let appended = false;
    for (const entry of entries) {
      if (!entry.matchesGeneration) continue;
      const updated = new RTCSessionDescription({
        type: entry.description.type,
        sdp: sdpUtils.withCandidate(entry.description.sdp, candidate.candidate),
      });
      if (entry.kind === 'pending') this.#pendingRemoteDescription = updated;
      else this.#currentRemoteDescription = updated;
      appended = true;
    }

    if (!appended && candidate.usernameFragment === null) {
      const remoteDescription = this.remoteDescription;
      if (!remoteDescription) return;
      const updated = new RTCSessionDescription({
        type: remoteDescription.type,
        sdp: sdpUtils.withCandidate(remoteDescription.sdp, candidate.candidate),
      });
      this.#replaceRemoteDescription(updated);
    }
  }

  // ---- state --------------------------------------------------------------

  #setConnectionState(state: string): void {
    if (this.#connectionState !== state) {
      this.#connectionState = state;
      this.emit('connectionstatechange');
    }
  }

  #setIceConnectionState(state: string): void {
    if (this.#iceConnectionState !== state) {
      this.#iceConnectionState = state;
      this.emit('iceconnectionstatechange');
    }
  }

  getConfiguration(): RTCConfiguration { return { ...this.#configuration }; }
  setConfiguration(configuration: RTCConfiguration): void {
    if (this.#isClosed) throw createDOMException('RTCPeerConnection is closed', 'InvalidStateError');
    this.#configuration = { ...configuration };
  }

  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#signalingState = RTCSignalingState.CLOSED;
    this.#iceConnectionState = RTCIceConnectionState.CLOSED;
    this.#connectionState = RTCPeerConnectionState.CLOSED;
    for (const channel of this.#channels) {
      try { channel.close(); } catch (_) { /* best-effort */ }
    }
    if (this.#stack) {
      try { this.#stack.close(); } catch (_) { /* best-effort */ }
      try { this.#stack.removeAllListeners(); } catch (_) { /* best-effort */ }
      this.#stack = null;
    }
    // Drop retained references so closing the connection releases the stack and
    // channel graph rather than pinning it for the lifetime of the object.
    this.#channels.clear();
    this.#pendingChannels = [];
    this.#localCandidates = [];
  }

  get signalingState(): string { return this.#signalingState; }
  get iceGatheringState(): string { return this.#iceGatheringState; }
  get iceConnectionState(): string { return this.#iceConnectionState; }
  get connectionState(): string { return this.#connectionState; }
  get localDescription(): RTCSessionDescription | null { return this.#pendingLocalDescription ?? this.#currentLocalDescription; }
  get remoteDescription(): RTCSessionDescription | null { return this.#pendingRemoteDescription ?? this.#currentRemoteDescription; }
  get currentLocalDescription(): RTCSessionDescription | null { return this.#currentLocalDescription; }
  get currentRemoteDescription(): RTCSessionDescription | null { return this.#currentRemoteDescription; }
  get pendingLocalDescription(): RTCSessionDescription | null { return this.#pendingLocalDescription; }
  get pendingRemoteDescription(): RTCSessionDescription | null { return this.#pendingRemoteDescription; }
  get canTrickleIceCandidates(): boolean | null { return this.#canTrickleIceCandidates; }
  get sctp(): TransportStack['sctp'] { return this.#stack ? this.#stack.sctp : null; }

  static async generateCertificate(keygenAlgorithm: unknown): Promise<RTCCertificate> {
    const options = RTCPeerConnection.#normalizeCertificateAlgorithm(keygenAlgorithm);
    return RTCCertificate.generateCertificate(options);
  }

  static #normalizeCertificateAlgorithm(keygenAlgorithm: unknown): { expires?: number; keyType?: 'ECDSA' | 'RSA'; rsaModulusLength?: number } {
    if (!keygenAlgorithm || typeof keygenAlgorithm !== 'object') {
      throw new TypeError('AlgorithmIdentifier must be an object');
    }
    const algorithm = keygenAlgorithm as {
      name?: unknown;
      namedCurve?: unknown;
      modulusLength?: unknown;
      publicExponent?: unknown;
      expires?: unknown;
    };
    const name = typeof algorithm.name === 'string' ? algorithm.name.toUpperCase() : '';
    let options: { expires?: number; keyType?: 'ECDSA' | 'RSA'; rsaModulusLength?: number };
    if (name === 'ECDSA' && algorithm.namedCurve === 'P-256') {
      options = { keyType: 'ECDSA' };
    } else if ((name === 'RSA' || name === 'RSASSA-PKCS1-V1_5') &&
        (algorithm.modulusLength === undefined || algorithm.modulusLength === 2048) &&
        RTCPeerConnection.#isRsaPublicExponent65537(algorithm.publicExponent)) {
      options = { keyType: 'RSA', rsaModulusLength: 2048 };
    } else {
      throw createDOMException('Unsupported certificate keygen algorithm', 'NotSupportedError');
    }
    if (algorithm.expires === undefined) return options;
    const expires = Number(algorithm.expires);
    if (!Number.isFinite(expires) || expires < 0) {
      throw new TypeError('expires must be a non-negative finite duration');
    }
    return { ...options, expires };
  }

  static #isRsaPublicExponent65537(publicExponent: unknown): boolean {
    if (publicExponent === undefined) return true;
    if (publicExponent instanceof Uint8Array) {
      return publicExponent.length === 3 &&
        publicExponent[0] === 1 &&
        publicExponent[1] === 0 &&
        publicExponent[2] === 1;
    }
    if (Array.isArray(publicExponent)) {
      return publicExponent.length === 3 &&
        publicExponent[0] === 1 &&
        publicExponent[1] === 0 &&
        publicExponent[2] === 1;
    }
    return false;
  }
}

/** ICE candidate init shape (subset of the W3C dictionary). */
interface RTCIceCandidateInit {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}
