'use strict';

function varint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  while (remaining >= 128n) {
    bytes.push(Number((remaining & 127n) | 128n));
    remaining >>= 7n;
  }
  return Buffer.from([...bytes, Number(remaining)]);
}

function field(number, value) {
  if (typeof value === 'number') return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function message(...fields) {
  return Buffer.concat(fields.map(([number, value]) => field(number, value)));
}

function generation(responseId, input, output = 15) {
  return message([1, message([4, message(
    [2, input], [3, output], [4, 2], [5, 6], [9, 5], [10, 10],
    ...(responseId ? [[11, responseId]] : [])
  )])]);
}

module.exports = { varint, field, message, generation };
