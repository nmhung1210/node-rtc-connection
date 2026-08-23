/**
 * @file datachannel-send-on-open.test.ts
 * @description Tests the RTCDataChannel transport contract. A channel delivers
 * outbound data by emitting the internal SEND event (which the SCTP data
 * channel manager listens for), and the transport drives the channel via the
 * internal OPEN / SET_ID / RECEIVE events.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { RTCDataChannel, RTCDataChannelEvents } from '../src/datachannel/RTCDataChannel';

describe('Data Channel transport contract', () => {
  it('emits SEND with (Buffer, isBinary=false) for strings', () => {
    const channel = new RTCDataChannel('test');
    const sent: Array<{ data: Buffer; isBinary: boolean }> = [];
    channel.on(RTCDataChannelEvents.SEND, (data: Buffer, isBinary: boolean) => { sent.push({ data, isBinary }); });
    channel.emit(RTCDataChannelEvents.OPEN);

    channel.send('hello');
    assert.strictEqual(sent.length, 1);
    assert.ok(Buffer.isBuffer(sent[0]!.data));
    assert.strictEqual(sent[0]!.data.toString(), 'hello');
    assert.strictEqual(sent[0]!.isBinary, false);
  });

  it('emits SEND with isBinary=true for ArrayBuffer/typed arrays', () => {
    const channel = new RTCDataChannel('test');
    const sent: Array<{ data: Buffer; isBinary: boolean }> = [];
    channel.on(RTCDataChannelEvents.SEND, (data: Buffer, isBinary: boolean) => { sent.push({ data, isBinary }); });
    channel.emit(RTCDataChannelEvents.OPEN);

    channel.send(Uint8Array.from([1, 2, 3]).buffer);
    assert.strictEqual(sent.length, 1);
    assert.ok(Buffer.isBuffer(sent[0]!.data));
    assert.deepStrictEqual([...sent[0]!.data], [1, 2, 3]);
    assert.strictEqual(sent[0]!.isBinary, true);
  });

  it('emits SEND with isBinary=true for Blob data', async () => {
    const channel = new RTCDataChannel('test');
    const sent: Array<{ data: Buffer; isBinary: boolean }> = [];
    channel.on(RTCDataChannelEvents.SEND, (data: Buffer, isBinary: boolean) => { sent.push({ data, isBinary }); });
    channel.emit(RTCDataChannelEvents.OPEN);

    channel.send(new Blob([Uint8Array.from([4, 5, 6])]));
    await new Promise((resolve) => setImmediate(resolve));

    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual([...sent[0]!.data], [4, 5, 6]);
    assert.strictEqual(sent[0]!.isBinary, true);
  });

  it('throws if send() is called while not open', () => {
    const channel = new RTCDataChannel('test');
    channel.on(RTCDataChannelEvents.SEND, () => {});
    assert.throws(() => channel.send('x'), /readyState is not "open"/);
  });

  it('keeps bufferedAmount until the transport reports drained bytes', () => {
    const channel = new RTCDataChannel('test');
    channel.on(RTCDataChannelEvents.SEND, () => {});
    channel.emit(RTCDataChannelEvents.OPEN);
    channel.send('abcde');
    assert.strictEqual(channel.bufferedAmount, 5);
    channel.emit(RTCDataChannelEvents.BUFFERED_AMOUNT_DECREASE, 5);
    assert.strictEqual(channel.bufferedAmount, 0);
  });

  it('supports W3C property handlers and addEventListener', () => {
    const channel = new RTCDataChannel('test');
    let propertyOpen = false;
    let listenerOpen = false;

    assert.strictEqual('onopen' in channel, true);
    assert.strictEqual('onbufferedamountlow' in channel, true);
    assert.strictEqual(typeof channel.addEventListener, 'function');

    channel.onopen = (event: any) => {
      propertyOpen = event.type === 'open' && event.target === channel;
    };
    channel.addEventListener('open', (event: any) => {
      listenerOpen = event.type === 'open' && event.currentTarget === channel;
    });

    channel.emit(RTCDataChannelEvents.OPEN);

    assert.strictEqual(propertyOpen, true);
    assert.strictEqual(listenerOpen, true);
  });

  it('fires the public open event and assigns the id from transport events', () => {
    const channel = new RTCDataChannel('test');
    let opened = false;
    channel.on('open', () => { opened = true; });
    channel.emit(RTCDataChannelEvents.SET_ID, 7);
    channel.emit(RTCDataChannelEvents.OPEN);
    assert.strictEqual(channel.id, 7);
    assert.strictEqual(channel.readyState, 'open');
    assert.strictEqual(opened, true);
  });

  it('is an EventTarget and preserves once listeners re-added during dispatch', () => {
    const channel = new RTCDataChannel('test');
    const calls: string[] = [];
    const listener = () => {
      calls.push('listener');
      channel.addEventListener('open', listener, { once: true });
    };

    assert.strictEqual(channel instanceof EventTarget, true);
    channel.addEventListener('open', listener, { once: true });
    channel.emit(RTCDataChannelEvents.OPEN);
    channel.emit(RTCDataChannelEvents.FIRE_OPEN);

    assert.deepStrictEqual(calls, ['listener', 'listener']);
  });

  it('throws TypeError when a message exceeds max-message-size', () => {
    const channel = new RTCDataChannel('test', { maxMessageSize: 3 });
    channel.on(RTCDataChannelEvents.SEND, () => {});
    channel.emit(RTCDataChannelEvents.OPEN);

    assert.throws(() => channel.send('abcd'), TypeError);
    assert.doesNotThrow(() => channel.send('abc'));
  });
});
