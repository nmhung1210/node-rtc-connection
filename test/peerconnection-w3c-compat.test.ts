/**
 * @file peerconnection-w3c-compat.test.ts
 * @description Regressions for browser-shaped RTCPeerConnection APIs.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { RTCPeerConnection } from '../src/peerconnection/RTCPeerConnection';
import * as sdpUtils from '../src/sdp/sdp-utils';

describe('RTCPeerConnection W3C compatibility', () => {
  it('fires property handlers/addEventListener and embeds gathered candidates in local SDP', async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      let propertyCandidates = 0;
      let listenerCandidates = 0;
      const gatheringStates: string[] = [];

      assert.strictEqual('onicecandidate' in pc, true);
      assert.strictEqual(typeof pc.addEventListener, 'function');

      pc.onicecandidate = (event: any) => {
        if (event.candidate) {
          propertyCandidates++;
          assert.strictEqual(typeof event.candidate.toJSON, 'function');
        }
      };
      pc.addEventListener('icecandidate', (event: any) => {
        assert.strictEqual(event.type, 'icecandidate');
        assert.strictEqual(event.target, pc);
        if (event.candidate) listenerCandidates++;
      });
      pc.onicegatheringstatechange = () => {
        gatheringStates.push(pc.iceGatheringState);
      };

      pc.createDataChannel('c');
      await pc.setLocalDescription(await pc.createOffer());

      assert.strictEqual(pc.iceGatheringState, 'complete');
      assert.ok(gatheringStates.includes('gathering'));
      assert.ok(gatheringStates.includes('complete'));
      assert.ok(propertyCandidates > 0);
      assert.ok(listenerCandidates > 0);

      const localSdp = pc.localDescription?.sdp ?? '';
      assert.match(localSdp, /^a=candidate:/m);
      assert.match(localSdp, /^a=end-of-candidates$/m);
    } finally {
      pc.close();
    }
  });

  it('keeps current/pending descriptions separate for local offers', async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      pc.createDataChannel('c');
      await pc.setLocalDescription(await pc.createOffer());

      assert.strictEqual(pc.signalingState, 'have-local-offer');
      assert.strictEqual(pc.currentLocalDescription, null);
      assert.strictEqual(pc.pendingLocalDescription?.type, 'offer');
      assert.strictEqual(pc.localDescription, pc.pendingLocalDescription);
    } finally {
      pc.close();
    }
  });

  it('allows valid offer and pranswer updates, and rejects invalid rollback states', async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      pc.createDataChannel('c');
      await pc.setLocalDescription(await pc.createOffer());
      const replacementOffer = await pc.createOffer();
      await pc.setLocalDescription(replacementOffer);
      assert.strictEqual(pc.signalingState, 'have-local-offer');
      await pc.setLocalDescription({ type: 'rollback' });
      assert.strictEqual(pc.signalingState, 'stable');

      const remoteOffer = sdpUtils.generateOffer({
        iceUfrag: 'ufr1',
        icePwd: 'pwd-value-pwd-value-pwd',
        fingerprint: { algorithm: 'sha-256', value: 'AA:BB:CC' },
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: remoteOffer });
      const updatedRemoteOffer = sdpUtils.generateOffer({
        iceUfrag: 'ufr2',
        icePwd: 'pwd-value-pwd-value-pwd',
        fingerprint: { algorithm: 'sha-256', value: 'AA:BB:CC' },
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: updatedRemoteOffer });
      assert.strictEqual(pc.signalingState, 'have-remote-offer');

      const pranswerSdp = sdpUtils.generateAnswer({
        iceUfrag: 'loc1',
        icePwd: 'pwd-value-pwd-value-pwd',
        fingerprint: { algorithm: 'sha-256', value: 'AA:BB:CC' },
      });
      await pc.setLocalDescription({ type: 'pranswer', sdp: pranswerSdp });
      await pc.setLocalDescription({ type: 'pranswer', sdp: pranswerSdp });
      assert.strictEqual(pc.signalingState, 'have-local-pranswer');
      await assert.rejects(
        pc.setLocalDescription({ type: 'rollback' }),
        (err: any) => err.name === 'InvalidStateError'
      );
    } finally {
      pc.close();
    }
  });

  it('implicitly rolls back local glare when applying a remote offer', async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      pc.createDataChannel('c');
      await pc.setLocalDescription(await pc.createOffer());
      const remoteOffer = sdpUtils.generateOffer({
        iceUfrag: 'glre',
        icePwd: 'pwd-value-pwd-value-pwd',
        fingerprint: { algorithm: 'sha-256', value: 'AA:BB:CC' },
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: remoteOffer });
      assert.strictEqual(pc.signalingState, 'have-remote-offer');
      assert.strictEqual(pc.pendingLocalDescription, null);
      assert.strictEqual(pc.pendingRemoteDescription?.type, 'offer');
    } finally {
      pc.close();
    }
  });

  it('validates addIceCandidate using W3C error conditions', async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      await assert.rejects(
        pc.addIceCandidate({ candidate: 'candidate:1 1 udp 2130706431 127.0.0.1 5000 typ host' } as any),
        TypeError
      );
      await assert.rejects(
        pc.addIceCandidate({ candidate: 'candidate:1 1 udp 2130706431 127.0.0.1 5000 typ host', sdpMid: '0' }),
        (err: any) => err.name === 'InvalidStateError'
      );
      await assert.rejects(
        pc.addIceCandidate(null),
        (err: any) => err.name === 'InvalidStateError'
      );
      await assert.rejects(
        pc.addIceCandidate({ candidate: '', sdpMid: '0' }),
        (err: any) => err.name === 'InvalidStateError'
      );

      const remoteSdp = sdpUtils.generateOffer({
        iceUfrag: 'ufrg',
        icePwd: 'pwd-value-pwd-value-pwd',
        fingerprint: { algorithm: 'sha-256', value: 'AA:BB:CC' },
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });

      await assert.doesNotReject(pc.addIceCandidate(null));
      await assert.doesNotReject(pc.addIceCandidate({ candidate: '', sdpMid: '0' }));
      await assert.doesNotReject(pc.addIceCandidate({ sdpMid: '0' }));
      await assert.doesNotReject(
        pc.addIceCandidate({
          candidate: 'candidate:1 1 udp 2130706431 127.0.0.1 5000 typ host',
          sdpMid: '0',
          sdpMLineIndex: 99,
          usernameFragment: 'ufrg',
        })
      );

      await assert.rejects(
        pc.addIceCandidate({ candidate: 'candidate:bad', sdpMid: '0' }),
        (err: any) => err.name === 'OperationError'
      );
      await assert.rejects(
        pc.addIceCandidate({ candidate: 'candidate:1 1 udp 2130706431 127.0.0.1 5000 typ host' } as any),
        TypeError
      );
    } finally {
      pc.close();
    }
  });

  it('derives canTrickleIceCandidates from the remote description', async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      assert.strictEqual(pc.canTrickleIceCandidates, null);
      const remoteSdp = sdpUtils.generateOffer({
        iceUfrag: 'ufrg',
        icePwd: 'pwd-value-pwd-value-pwd',
        fingerprint: { algorithm: 'sha-256', value: 'AA:BB:CC' },
      }).replace('a=ice-options:trickle\r\n', '');

      await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
      assert.strictEqual(pc.canTrickleIceCandidates, false);
    } finally {
      pc.close();
    }
  });

  it('validates createDataChannel options and closed ICE state', () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    assert.throws(() => pc.createDataChannel('bad', { negotiated: true }), TypeError);
    assert.throws(() => pc.createDataChannel('bad', { negotiated: true, id: 65535 }), TypeError);
    assert.throws(() => pc.createDataChannel('bad', { maxPacketLifeTime: 1, maxRetransmits: 1 }), TypeError);
    assert.throws(() => pc.createDataChannel('unsupported', { maxRetransmits: 1 }), (err: any) => err.name === 'NotSupportedError');
    pc.close();
    assert.strictEqual(pc.iceConnectionState, 'closed');
    assert.strictEqual(pc.connectionState, 'closed');
  });

  it('generates W3C-required ECDSA and RSA certificate algorithms', async () => {
    const ecdsa = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
    const rsa = await RTCPeerConnection.generateCertificate({
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    });

    assert.strictEqual(ecdsa.getKeyType(), 'ec');
    assert.strictEqual(rsa.getKeyType(), 'rsa');
    await assert.rejects(
      RTCPeerConnection.generateCertificate({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 1024 }),
      (err: any) => err.name === 'NotSupportedError'
    );
  });

  it('fires ondatachannel and RTCDataChannel property handlers on a connected pair', async () => {
    const offerer = new RTCPeerConnection({ iceServers: [] });
    const answerer = new RTCPeerConnection({ iceServers: [] });
    try {
      offerer.onicecandidate = (event: any) => {
        if (event.candidate) void answerer.addIceCandidate(event.candidate).catch(() => {});
      };
      answerer.onicecandidate = (event: any) => {
        if (event.candidate) void offerer.addIceCandidate(event.candidate).catch(() => {});
      };

      const remoteChannelP = new Promise<any>((resolve) => {
        answerer.ondatachannel = (event: any) => resolve(event.channel);
      });

      const local = offerer.createDataChannel('chat');
      const localOpen = new Promise<void>((resolve) => {
        local.onopen = () => resolve();
      });

      const offer = await offerer.createOffer();
      await offerer.setLocalDescription(offer);
      await answerer.setRemoteDescription(offerer.localDescription as any);
      const answer = await answerer.createAnswer();
      await answerer.setLocalDescription(answer);
      await offerer.setRemoteDescription(answerer.localDescription as any);

      const remote = await remoteChannelP;
      await localOpen;

      const got = new Promise<string>((resolve) => {
        remote.onmessage = (event: any) => resolve(event.data);
      });
      local.send('hello-property-handlers');

      assert.strictEqual(await got, 'hello-property-handlers');
    } finally {
      offerer.close();
      answerer.close();
    }
  });
});
