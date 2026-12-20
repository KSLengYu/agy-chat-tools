import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeFields,
  encodeAgyhubSummaries,
  encodeFields,
  extractMetadataInfo,
  parseAgyhubSummaries,
  rewriteRawSummary,
  rewriteTrajectoryMetadata,
  WIRE_FIXED32,
  WIRE_FIXED64,
  WIRE_LEN,
  WIRE_VARINT,
} from '../shared/protobuf-wire.mjs';

function utf8(fieldNumber, str) {
  return { fieldNumber, wireType: WIRE_LEN, value: Buffer.from(str, 'utf8') };
}

test('protobuf wire round-trip preserves varint, BigInt, fixed32, fixed64, and unknown fields', () => {
  const original = encodeFields([
    { fieldNumber: 1, wireType: WIRE_VARINT, value: 1797695402n },
    { fieldNumber: 2, wireType: WIRE_VARINT, value: 999999999999999n },
    { fieldNumber: 3, wireType: WIRE_FIXED64, value: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) },
    { fieldNumber: 4, wireType: WIRE_FIXED32, value: Buffer.from([9, 10, 11, 12]) },
    utf8(99, 'unknown-preserved-中文'),
  ]);
  const decoded = decodeFields(original);
  const reencoded = encodeFields(decoded);
  assert.ok(reencoded.equals(original));
  assert.equal(decoded[1].value, 999999999999999n);
  assert.equal(decoded[4].value.toString('utf8'), 'unknown-preserved-中文');
});

test('rewriteTrajectoryMetadata and rewriteRawSummary update lengths cleanly and preserve unknown fields', () => {
  const tmb = encodeFields([
    { fieldNumber: 1, wireType: WIRE_LEN, value: encodeFields([utf8(1, 'file:///Users/alice/Desktop')]) },
    { fieldNumber: 2, wireType: WIRE_LEN, value: encodeFields([{ fieldNumber: 1, wireType: WIRE_VARINT, value: 1797694300n }]) },
    utf8(3, 'orig-root'),
    utf8(6, '11111111-1111-4111-8111-111111111111'),
    utf8(7, 'file:///Users/alice/Desktop'),
    { fieldNumber: 15, wireType: WIRE_LEN, value: Buffer.from('opaque-binary-data') },
    utf8(18, 'proj-mac'),
    { fieldNumber: 25, wireType: WIRE_VARINT, value: 1n },
  ]);

  const rawSummary = encodeFields([
    utf8(1, 'Old Title'),
    { fieldNumber: 2, wireType: WIRE_VARINT, value: 12n },
    utf8(4, '22222222-2222-4222-8222-222222222222'),
    { fieldNumber: 9, wireType: WIRE_LEN, value: encodeFields([utf8(1, 'file:///Users/alice/Desktop')]) },
    { fieldNumber: 15, wireType: WIRE_LEN, value: encodeFields([utf8(1, 'Old Title'), { fieldNumber: 21, wireType: WIRE_VARINT, value: 1n }]) },
    { fieldNumber: 17, wireType: WIRE_LEN, value: tmb },
    { fieldNumber: 28, wireType: WIRE_VARINT, value: 4n },
  ]);

  const uriRewriter = (u) => (u === 'file:///Users/alice/Desktop' ? 'file:///C:/Users/Administrator/Desktop/VeryLongFolderName' : u);
  const newCid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const newTraj = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const newTitle = '[冲突副本 - WindowsPC] Old Title 非常长的中文标题';

  const rewritten = rewriteRawSummary(rawSummary, {
    title: newTitle,
    stepCount: 42,
    trajectoryId: newTraj,
    conversationId: newCid,
    uriRewriter,
    projectId: 'proj-win',
  });

  const top = decodeFields(rewritten);
  assert.equal(top.find((f) => f.fieldNumber === 1).value.toString('utf8'), newTitle);
  assert.equal(top.find((f) => f.fieldNumber === 2).value, 42n);
  assert.equal(top.find((f) => f.fieldNumber === 4).value.toString('utf8'), newTraj);
  assert.equal(top.find((f) => f.fieldNumber === 28).value, 4n);

  const f9 = decodeFields(top.find((f) => f.fieldNumber === 9).value);
  assert.equal(f9.find((f) => f.fieldNumber === 1).value.toString('utf8'), 'file:///C:/Users/Administrator/Desktop/VeryLongFolderName');

  const f15 = decodeFields(top.find((f) => f.fieldNumber === 15).value);
  assert.equal(f15.find((f) => f.fieldNumber === 1).value.toString('utf8'), newTitle);
  assert.equal(f15.find((f) => f.fieldNumber === 21).value, 1n);

  const f17Buf = top.find((f) => f.fieldNumber === 17).value;
  const info = extractMetadataInfo(f17Buf);
  assert.equal(info.conversationId, newCid);
  assert.equal(info.projectId, 'proj-win');
  assert.deepEqual(info.uris, ['file:///C:/Users/Administrator/Desktop/VeryLongFolderName']);

  const f17 = decodeFields(f17Buf);
  assert.equal(f17.find((f) => f.fieldNumber === 15).value.toString('utf8'), 'opaque-binary-data');
  assert.equal(f17.find((f) => f.fieldNumber === 25).value, 1n);
});

test('parseAgyhubSummaries / encodeAgyhubSummaries round-trips and supports upsert/delete', () => {
  const b1 = encodeFields([utf8(1, 'One')]);
  const b2 = encodeFields([utf8(1, 'Two')]);
  const initial = encodeAgyhubSummaries(new Map([
    ['cid-1', b1],
    ['cid-2', b2],
  ]));

  const parsed = parseAgyhubSummaries(initial);
  assert.equal(parsed.entries.size, 2);
  assert.ok(encodeAgyhubSummaries(parsed).equals(initial));

  parsed.entries.set('cid-3', encodeFields([utf8(1, 'Three')]));
  parsed.order.push('cid-3');
  parsed.entries.delete('cid-1');
  const updated = parseAgyhubSummaries(encodeAgyhubSummaries(parsed));
  assert.deepEqual([...updated.entries.keys()].sort(), ['cid-2', 'cid-3']);
  assert.ok(updated.entries.get('cid-2').equals(b2));
});
