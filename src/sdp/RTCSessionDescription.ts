/**
 * @file RTCSessionDescription.ts
 * @description Session Description Protocol (SDP) representation
 * @module sdp/RTCSessionDescription
 *
 * Implements the W3C RTCSessionDescription interface
 * (https://www.w3.org/TR/webrtc/#rtcsessiondescription-class).
 */

'use strict';

/**
 * RTCSdpType - Types of session descriptions
 * @readonly
 * @enum {string}
 */
export const RTCSdpType: Readonly<Record<string, string>> = Object.freeze({
  OFFER: 'offer',
  PRANSWER: 'pranswer',
  ANSWER: 'answer',
  ROLLBACK: 'rollback'
});

/**
 * Session description init object.
 */
export interface RTCSessionDescriptionInit {
  type: string;
  sdp?: string;
}

/**
 * JSON representation of an RTCSessionDescription.
 */
export interface RTCSessionDescriptionJSON {
  type: string;
  sdp: string;
}

/**
 * @class RTCSessionDescription
 * @description Represents a WebRTC session description (offer/answer)
 *
 * @example
 * const desc = new RTCSessionDescription({
 *   type: 'offer',
 *   sdp: 'v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\n...'
 * });
 */
export class RTCSessionDescription {
  #type: string;
  #sdp: string;

  /**
   * Create an RTCSessionDescription instance.
   * @param {Object} [init] - Session description init
   * @param {string} [init.type] - SDP type (offer/answer/pranswer/rollback)
   * @param {string} [init.sdp] - SDP string
   */
  constructor(init: RTCSessionDescriptionInit) {
    if (!init || !init.type) {
      throw new TypeError('RTCSessionDescriptionInit.type is required');
    }
    this.#type = init.type;
    this.#sdp = init.sdp ?? '';

    // Validate type if provided
    if (!Object.values(RTCSdpType).includes(this.#type)) {
      throw new TypeError(`Invalid SDP type: ${this.#type}`);
    }
  }

  /**
   * Get the SDP type.
   * @returns {string|null} SDP type
   */
  get type(): string {
    return this.#type;
  }

  /**
   * Get the SDP string.
   * @returns {string|null} SDP string
   */
  get sdp(): string {
    return this.#sdp;
  }

  /**
   * Convert to JSON representation.
   * @returns {Object} JSON representation
   */
  toJSON(): RTCSessionDescriptionJSON {
    return {
      type: this.#type,
      sdp: this.#sdp
    };
  }
}
