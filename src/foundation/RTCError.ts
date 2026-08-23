/**
 * @file RTCError - WebRTC-specific DOMException subtype.
 */

'use strict';

const RTCErrorDetailType = Object.freeze({
  DATA_CHANNEL_FAILURE: 'data-channel-failure',
  DTLS_FAILURE: 'dtls-failure',
  FINGERPRINT_FAILURE: 'fingerprint-failure',
  SCTP_FAILURE: 'sctp-failure',
  SDP_SYNTAX_ERROR: 'sdp-syntax-error',
  HARDWARE_ENCODER_NOT_AVAILABLE: 'hardware-encoder-not-available',
  HARDWARE_ENCODER_ERROR: 'hardware-encoder-error',
} as const);

type RTCErrorDetail = typeof RTCErrorDetailType[keyof typeof RTCErrorDetailType];

interface RTCErrorInit {
  errorDetail: RTCErrorDetail | string;
  sdpLineNumber?: number | null;
  sctpCauseCode?: number | null;
  receivedAlert?: number | null;
  sentAlert?: number | null;
}

interface NativeRTCError {
  error_detail?: string;
  sctp_cause_code?: number;
  message?: string;
}

interface RTCErrorJSON {
  name: string;
  message: string;
  errorDetail: string;
  sdpLineNumber?: number;
  sctpCauseCode?: number;
  receivedAlert?: number;
  sentAlert?: number;
}

function isRTCErrorDetail(value: string): value is RTCErrorDetail {
  return (Object.values(RTCErrorDetailType) as string[]).includes(value);
}

class RTCError extends DOMException {
  static readonly DetailType = RTCErrorDetailType;

  #errorDetail: RTCErrorDetail;
  #sdpLineNumber: number | null;
  #sctpCauseCode: number | null;
  #receivedAlert: number | null;
  #sentAlert: number | null;

  constructor(init: RTCErrorInit, message = '') {
    if (!init || typeof init.errorDetail !== 'string') {
      throw new TypeError('RTCErrorInit.errorDetail is required');
    }
    if (!isRTCErrorDetail(init.errorDetail)) {
      throw new TypeError(`Invalid RTCErrorDetailType: ${init.errorDetail}`);
    }

    super(message, 'OperationError');

    this.#errorDetail = init.errorDetail;
    this.#sdpLineNumber = this.#validateInteger(init.sdpLineNumber, 'sdpLineNumber');
    this.#sctpCauseCode = this.#validateUnsignedLong(init.sctpCauseCode, 'sctpCauseCode');
    this.#receivedAlert = this.#validateUnsignedLong(init.receivedAlert, 'receivedAlert');
    this.#sentAlert = this.#validateUnsignedLong(init.sentAlert, 'sentAlert');
  }

  #validateInteger(value: number | null | undefined, fieldName: string): number | null {
    if (value === undefined || value === null) return null;
    const num = Number(value);
    if (!Number.isInteger(num)) {
      throw new TypeError(`${fieldName} must be an integer`);
    }
    return num;
  }

  #validateUnsignedLong(value: number | null | undefined, fieldName: string): number | null {
    if (value === undefined || value === null) return null;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 0 || num > 0xffffffff) {
      throw new TypeError(`${fieldName} must be an unsigned long`);
    }
    return num;
  }

  get errorDetail(): RTCErrorDetail {
    return this.#errorDetail;
  }

  get sdpLineNumber(): number | null {
    return this.#sdpLineNumber;
  }

  get sctpCauseCode(): number | null {
    return this.#sctpCauseCode;
  }

  get receivedAlert(): number | null {
    return this.#receivedAlert;
  }

  get sentAlert(): number | null {
    return this.#sentAlert;
  }

  toJSON(): RTCErrorJSON {
    const json: RTCErrorJSON = {
      name: this.name,
      message: this.message,
      errorDetail: this.#errorDetail,
    };
    if (this.#sdpLineNumber !== null) json.sdpLineNumber = this.#sdpLineNumber;
    if (this.#sctpCauseCode !== null) json.sctpCauseCode = this.#sctpCauseCode;
    if (this.#receivedAlert !== null) json.receivedAlert = this.#receivedAlert;
    if (this.#sentAlert !== null) json.sentAlert = this.#sentAlert;
    return json;
  }

  static fromNative(nativeError: NativeRTCError): RTCError {
    const detail = nativeError.error_detail && isRTCErrorDetail(nativeError.error_detail)
      ? nativeError.error_detail
      : nativeError.sctp_cause_code !== undefined
        ? RTCErrorDetailType.SCTP_FAILURE
        : RTCErrorDetailType.DATA_CHANNEL_FAILURE;
    return new RTCError({
      errorDetail: detail,
      sctpCauseCode: nativeError.sctp_cause_code,
    }, nativeError.message || 'Unknown error');
  }
}

export default RTCError;
export { RTCError, RTCErrorDetailType };
export type { RTCErrorInit, RTCErrorDetail, NativeRTCError, RTCErrorJSON };
