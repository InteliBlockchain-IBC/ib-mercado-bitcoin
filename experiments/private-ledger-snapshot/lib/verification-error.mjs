// These two proof-decoding errors were observed with the pinned bb.js SDK.
// Runtime, CRS, allocation and unrecognized backend failures must still throw.
export function invalidProofEncoding(error) {
  if (!(error instanceof Error)) return false;
  return error.message === 'Cannot aggregate: incoming pairing points are at infinity (probably uninitialized).'
    || /^Assertion failed: \(vec\[0\] < uint256_t\(bb::fr::modulus\)\)\r?\n\s*Left\s*: 0x[0-9a-f]{64}\r?\n\s*Right\s*: 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001\r?\n\s*Reason\s*: Non-canonical scalar field element: value >= fr::modulus$/.test(error.message);
}
