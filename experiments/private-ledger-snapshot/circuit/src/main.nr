fn main(
    snapshot_id: pub [u8; 16],
    environment: pub [u8; 32],
    total_micros: pub u64,
    commitment: pub [u8; 32],
    buckets: [u64; 4],
    remainders: [u16; 2],
    salt: [u8; 32],
) {
    assert(total_micros == 10000000000);
    let mut cents: u128 = 0;
    for i in 0..4 {
        assert(buckets[i] <= 1000000);
        cents = cents + buckets[i] as u128;
    }
    assert(remainders[0] < 10000);
    assert(remainders[1] < 10000);
    let total = cents * 10000 + remainders[0] as u128 + remainders[1] as u128;
    assert(total == total_micros as u128);

    let mut encoded: [u8; 148] = [0; 148];
    let domain = "mbwb.private.snapshot.v1".as_bytes();
    for i in 0..24 { encoded[i] = domain[i]; }
    for i in 0..16 { encoded[24 + i] = snapshot_id[i]; }
    for i in 0..32 { encoded[40 + i] = environment[i]; }
    for i in 0..8 {
        encoded[72 + i] = (total_micros >> ((7 - i) as u64 * 8)) as u8;
    }
    for i in 0..4 {
        for j in 0..8 {
            encoded[80 + i * 8 + j] = (buckets[i] >> ((7 - j) as u64 * 8)) as u8;
        }
    }
    for i in 0..2 {
        for j in 0..2 {
            encoded[112 + i * 2 + j] = (remainders[i] >> ((1 - j) as u16 * 8)) as u8;
        }
    }
    for i in 0..32 { encoded[116 + i] = salt[i]; }
    let digest = sha256_fixed_148(encoded);
    for i in 0..32 { assert(digest[i] == commitment[i]); }
}

fn sha256_fixed_148(input: [u8; 148]) -> [u8; 32] {
    let mut padded: [u8; 192] = [0; 192];
    for i in 0..148 { padded[i] = input[i]; }
    padded[148] = 128;
    padded[190] = 4;
    padded[191] = 160;
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    for block_index in 0..3 {
        let mut block: [u32; 16] = [0; 16];
        for word in 0..16 {
            let start = block_index * 64 + word * 4;
            block[word] = (padded[start] as u32 << 24)
                | (padded[start + 1] as u32 << 16)
                | (padded[start + 2] as u32 << 8)
                | padded[start + 3] as u32;
        }
        state = std::hash::sha256_compression(block, state);
    }
    let mut output: [u8; 32] = [0; 32];
    for word in 0..8 {
        for byte in 0..4 {
            output[word * 4 + byte] = (state[word] >> ((3 - byte) as u32 * 8)) as u8;
        }
    }
    output
}

fn fixture_id() -> [u8; 16] {
    let mut result = [0; 16];
    for i in 0..16 { result[i] = i as u8; }
    result
}

fn fixture_environment() -> [u8; 32] {
    let mut result = [0; 32];
    for i in 0..32 { result[i] = i as u8; }
    result
}

fn valid_commitment() -> [u8; 32] {
    [0x9c,0xb5,0x1d,0xb0,0x5c,0x1a,0xfc,0x46,0x72,0x10,0x9b,0x67,0x5e,0xf8,0x4c,0xc1,0xaf,0xcd,0x5a,0xe6,0xf0,0xc0,0x75,0x29,0xe0,0x23,0xd4,0xa3,0xb6,0x25,0x25,0xbc]
}

#[test]
fn accepts_reserved_snapshot_with_independent_sha256_vector() {
    main(fixture_id(), fixture_environment(), 10000000000, valid_commitment(), [900000,100000,0,0], [0,0], [7;32]);
}

#[test(should_fail)]
fn rejects_total_mismatch_even_with_matching_commitment() {
    let digest = [0xe0,0xf3,0x5e,0x0e,0x89,0x0b,0xfb,0x78,0x0f,0xb6,0x98,0x82,0xdc,0x7f,0x7e,0x06,0xea,0x35,0xac,0x96,0xfa,0x26,0x5f,0x7f,0x4f,0x02,0xcf,0xf0,0xe5,0x08,0x29,0x8d];
    main(fixture_id(), fixture_environment(), 10000000000, digest, [899999,100000,0,0], [0,0], [7;32]);
}

#[test(should_fail)]
fn rejects_out_of_range_remainder_despite_conserved_total() {
    let digest = [0x6d,0x44,0x7d,0x76,0x80,0x62,0x9d,0xc6,0x55,0x00,0x87,0xd7,0x13,0x19,0xe0,0xe0,0xc3,0x4c,0x3c,0x39,0xd7,0x5f,0xd7,0x60,0xa3,0x7d,0xd1,0xaf,0x31,0x40,0xaf,0x78];
    main(fixture_id(), fixture_environment(), 10000000000, digest, [899999,100000,0,0], [10000,0], [7;32]);
}

#[test(should_fail)]
fn rejects_commitment_from_another_snapshot() {
    let mut id = fixture_id();
    id[0] = 99;
    main(id, fixture_environment(), 10000000000, valid_commitment(), [900000,100000,0,0], [0,0], [7;32]);
}

#[test(should_fail)]
fn rejects_commitment_from_another_environment() {
    let mut environment = fixture_environment();
    environment[0] = 99;
    main(fixture_id(), environment, 10000000000, valid_commitment(), [900000,100000,0,0], [0,0], [7;32]);
}

#[test]
fn sha256_fixed_zero_vector() {
    let expected = [0x3b,0x18,0xc5,0x8c,0x73,0x97,0x16,0xe7,0x64,0x29,0x63,0x4a,0x61,0x37,0x5c,0x45,0xb3,0xb5,0xcd,0x47,0x0c,0x22,0xab,0x6d,0x3e,0x14,0xce,0xe2,0x3d,0xd9,0x92,0xe1];
    let result = sha256_fixed_148([0;148]);
    for i in 0..32 { assert(result[i] == expected[i]); }
}

#[test]
fn sha256_fixed_ff_vector() {
    let expected = [0xb0,0x88,0x3d,0xb6,0xa4,0xd7,0x42,0xca,0xa0,0xd1,0x11,0xa0,0xb0,0x67,0xc4,0xe9,0x66,0xd0,0x9e,0xab,0x65,0x0e,0x88,0x9b,0x18,0x36,0xde,0x04,0xb2,0x59,0x98,0x8f];
    let result = sha256_fixed_148([255;148]);
    for i in 0..32 { assert(result[i] == expected[i]); }
}

#[test]
fn sha256_fixed_sequence_vector() {
    let mut input: [u8;148] = [0;148];
    for i in 0..148 { input[i] = i as u8; }
    let expected = [0x83,0x17,0xb3,0xfb,0x21,0x81,0x15,0x8c,0xfd,0xcc,0xfa,0xeb,0x8f,0x8a,0x17,0x36,0x96,0x14,0x76,0x71,0x78,0x01,0xae,0x9d,0xe7,0xc9,0xa5,0x9d,0xc3,0x95,0xef,0x1c];
    let result = sha256_fixed_148(input);
    for i in 0..32 { assert(result[i] == expected[i]); }
}
