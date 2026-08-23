/**
 * @file peerconnection-w3c-compat.test.ts
 * @description Regressions for browser-shaped RTCPeerConnection APIs.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { RTCPeerConnection } from '../src/peerconnection/RTCPeerConnection';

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
        if (event.candidate) propertyCandidates++;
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

  it('fires ondatachannel and RTCDataChannel property handlers on a connected pair', async () => {
    const offerer = new RTCPeerConnection({ iceServers: [] });
    const answerer = new RTCPeerConnection({ iceServers: [] });
    try {
      offerer.onicecandidate = (event: any) => {
        if (event.candidate) answerer.addIceCandidate(event.candidate);
      };
      answerer.onicecandidate = (event: any) => {
        if (event.candidate) offerer.addIceCandidate(event.candidate);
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
      await answerer.setRemoteDescription(offer as any);
      const answer = await answerer.createAnswer();
      await answerer.setLocalDescription(answer);
      await offerer.setRemoteDescription(answer as any);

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
