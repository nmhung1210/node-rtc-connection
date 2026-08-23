/**
 * Test suite for the W3C-shaped RTCError.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import RTCError from '../src/foundation/RTCError';

describe('RTCError', () => {
  describe('construction', () => {
    it('creates an OperationError DOMException with required errorDetail', () => {
      const error = new RTCError({ errorDetail: 'dtls-failure' }, 'DTLS failed');

      assert.strictEqual(error.name, 'OperationError');
      assert.strictEqual(error.message, 'DTLS failed');
      assert.strictEqual(error.errorDetail, 'dtls-failure');
      assert.ok(error instanceof DOMException);
      assert.ok(error instanceof RTCError);
    });

    it('stores optional WebRTC fields', () => {
      const error = new RTCError({
        errorDetail: 'sdp-syntax-error',
        sdpLineNumber: 10,
        sctpCauseCode: 1,
        receivedAlert: 20,
        sentAlert: 30
      }, 'SDP parse error');

      assert.strictEqual(error.errorDetail, 'sdp-syntax-error');
      assert.strictEqual(error.sdpLineNumber, 10);
      assert.strictEqual(error.sctpCauseCode, 1);
      assert.strictEqual(error.receivedAlert, 20);
      assert.strictEqual(error.sentAlert, 30);
    });
  });

  describe('validation', () => {
    it('requires errorDetail', () => {
      assert.throws(() => new RTCError({} as any), TypeError);
    });

    it('rejects non-enum errorDetail values', () => {
      assert.throws(() => new RTCError({ errorDetail: 'none' as any }), TypeError);
      assert.throws(() => new RTCError({ errorDetail: 123 as any }), TypeError);
    });

    it('validates numeric fields', () => {
      assert.throws(() => new RTCError({ errorDetail: 'sdp-syntax-error', sdpLineNumber: 1.5 }), TypeError);
      assert.throws(() => new RTCError({ errorDetail: 'dtls-failure', receivedAlert: -1 }), TypeError);
      assert.throws(() => new RTCError({ errorDetail: 'dtls-failure', sentAlert: 0x100000000 }), TypeError);
      assert.throws(() => new RTCError({ errorDetail: 'sctp-failure', sctpCauseCode: -1 }), TypeError);
      assert.doesNotThrow(() => new RTCError({ errorDetail: 'dtls-failure', sentAlert: 256 }));
    });

    it('accepts null values for optional fields', () => {
      const error = new RTCError({
        errorDetail: 'dtls-failure',
        sdpLineNumber: null,
        receivedAlert: undefined
      }, 'Test');

      assert.strictEqual(error.sdpLineNumber, null);
      assert.strictEqual(error.receivedAlert, null);
    });
  });

  describe('toJSON', () => {
    it('serializes minimal error', () => {
      const error = new RTCError({ errorDetail: 'data-channel-failure' }, 'Test message');

      assert.deepStrictEqual(error.toJSON(), {
        name: 'OperationError',
        message: 'Test message',
        errorDetail: 'data-channel-failure'
      });
    });

    it('serializes complete error', () => {
      const error = new RTCError({
        errorDetail: 'sctp-failure',
        sdpLineNumber: 5,
        sctpCauseCode: 3,
        receivedAlert: 10,
        sentAlert: 20
      }, 'Data channel error');

      assert.deepStrictEqual(error.toJSON(), {
        name: 'OperationError',
        message: 'Data channel error',
        errorDetail: 'sctp-failure',
        sdpLineNumber: 5,
        sctpCauseCode: 3,
        receivedAlert: 10,
        sentAlert: 20
      });
    });
  });

  describe('static methods', () => {
    it('creates from native error', () => {
      const error = RTCError.fromNative({
        error_detail: 'sctp-failure',
        sctp_cause_code: 42,
        message: 'SCTP error occurred'
      });

      assert.strictEqual(error.errorDetail, 'sctp-failure');
      assert.strictEqual(error.sctpCauseCode, 42);
      assert.strictEqual(error.message, 'SCTP error occurred');
    });

    it('uses a valid fallback detail for native errors with missing fields', () => {
      const error = RTCError.fromNative({ message: 'Unknown error' });
      assert.strictEqual(error.errorDetail, 'data-channel-failure');
      assert.strictEqual(error.message, 'Unknown error');
    });
  });

  describe('DetailType constant', () => {
    it('exposes W3C error detail types', () => {
      assert.strictEqual(RTCError.DetailType.DATA_CHANNEL_FAILURE, 'data-channel-failure');
      assert.strictEqual(RTCError.DetailType.DTLS_FAILURE, 'dtls-failure');
      assert.strictEqual(RTCError.DetailType.FINGERPRINT_FAILURE, 'fingerprint-failure');
      assert.strictEqual(RTCError.DetailType.SCTP_FAILURE, 'sctp-failure');
      assert.strictEqual(RTCError.DetailType.SDP_SYNTAX_ERROR, 'sdp-syntax-error');
      assert.strictEqual('NONE' in RTCError.DetailType, false);
    });

    it('is frozen', () => {
      'use strict';
      assert.throws(() => {
        (RTCError.DetailType as any).DATA_CHANNEL_FAILURE = 'modified';
      }, TypeError);
    });
  });
});
