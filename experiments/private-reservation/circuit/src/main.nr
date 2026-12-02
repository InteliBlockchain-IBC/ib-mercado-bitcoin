fn main(
    context_digest: pub [u8; 32],
    before_commitment: pub [u8; 32],
    after_commitment: pub [u8; 32],
    amount_cents: pub u64,
    amount_micros: pub u64,
    total_micros: pub u64,
    direction: pub u8,
    before_buckets: [u64; 4],
    after_buckets: [u64; 4],
    before_remainders: [u16; 2],
    after_remainders: [u16; 2],
    before_salt: [u8; 32],
    after_salt: [u8; 32],
) {
    let sql_max: u64 = 9223372036854775807;
    assert(amount_cents > 0, "positive amount");
    assert(amount_cents <= 922337203685477, "amount range");
    assert(amount_micros > 0 & amount_micros <= sql_max, "micros range");
    assert(total_micros > 0 & total_micros <= sql_max, "total range");
    assert(amount_cents as u128 * 10000 == amount_micros as u128, "amount units");
    assert(direction <= 1, "direction");
    for i in 0..4 {
        assert(before_buckets[i] <= sql_max & after_buckets[i] <= sql_max, "bucket range");
    }
    for i in 0..2 {
        assert(before_remainders[i] < 10000 & after_remainders[i] < 10000, "remainder range");
        assert(before_remainders[i] == after_remainders[i], "unchanged remainder");
    }
    let source: u32 = if direction == 0 { 0 } else { 2 };
    let destination: u32 = if direction == 0 { 2 } else { 0 };
    assert(before_buckets[source] >= amount_cents, "insufficient available");
    assert(after_buckets[source] as u128 + amount_cents as u128 == before_buckets[source] as u128, "available delta");
    assert(after_buckets[source + 1] as u128 == before_buckets[source + 1] as u128 + amount_cents as u128, "reserved delta");
    assert(after_buckets[destination] == before_buckets[destination], "unchanged destination");
    assert(after_buckets[destination + 1] == before_buckets[destination + 1], "unchanged destination");
    assert(total(before_buckets, before_remainders) == total_micros as u128, "before total");
    assert(total(after_buckets, after_remainders) == total_micros as u128, "after total");
    assert(commitment("mbwb.reserve.before.v1".as_bytes(), context_digest, before_buckets, before_remainders, before_salt) == before_commitment, "before commitment");
    assert(commitment("mbwb.reserve.after.v1".as_bytes(), context_digest, after_buckets, after_remainders, after_salt) == after_commitment, "after commitment");
}

fn total(buckets: [u64;4], remainders: [u16;2]) -> u128 {
    let mut cents: u128 = 0;
    for i in 0..4 { cents += buckets[i] as u128; }
    cents * 10000 + remainders[0] as u128 + remainders[1] as u128
}

fn commitment<let N: u32>(domain: [u8;N], context: [u8;32], buckets: [u64;4], remainders: [u16;2], salt: [u8;32]) -> [u8;32] {
    let mut input: [u8; N + 100] = [0; N + 100];
    for i in 0..N { input[i] = domain[i]; }
    for i in 0..32 { input[N + i] = context[i]; }
    for i in 0..4 {
        for j in 0..8 { input[N + 32 + i * 8 + j] = (buckets[i] >> ((7 - j) as u64 * 8)) as u8; }
    }
    for i in 0..2 {
        for j in 0..2 { input[N + 64 + i * 2 + j] = (remainders[i] >> ((1 - j) as u16 * 8)) as u8; }
    }
    for i in 0..32 { input[N + 68 + i] = salt[i]; }
    sha256_frame(input)
}

fn sha256_frame<let N: u32>(input: [u8;N]) -> [u8;32] {
    // Both domain-separated frames occupy three SHA256 blocks after padding.
    let mut padded: [u8; 192] = [0;192];
    for i in 0..N { padded[i] = input[i]; }
    padded[N] = 128;
    let bits: u16 = (N * 8) as u16;
    padded[190] = (bits >> 8) as u8;
    padded[191] = bits as u8;
    let mut state: [u32;8] = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    for b in 0..3 {
        let mut block: [u32;16] = [0;16];
        for w in 0..16 {
            let offset = b * 64 + w * 4;
            block[w] = (padded[offset] as u32 << 24) | (padded[offset+1] as u32 << 16) | (padded[offset+2] as u32 << 8) | padded[offset+3] as u32;
        }
        state = std::hash::sha256_compression(block, state);
    }
    let mut out: [u8;32] = [0;32];
    for w in 0..8 { for b in 0..4 { out[w*4+b] = (state[w] >> ((3-b) as u32 * 8)) as u8; } }
    out
}

#[test]
fn accepts_mb_with_existing_reservation() {
    main([3;32], [132,213,222,224,91,220,39,189,9,4,12,238,197,43,112,173,133,245,164,139,139,30,112,129,0,76,210,57,93,189,236,165], [193,52,90,164,6,188,223,197,249,206,147,138,178,39,115,131,15,36,198,171,19,45,49,108,11,29,149,200,241,212,93,160], 10, 100000, 1570010, 0, [100,5,50,2], [90,15,50,2], [3,7], [3,7], [7;32], [9;32]);
}

#[test]
fn accepts_wallet_and_exact_available() {
    main([3;32], [132,213,222,224,91,220,39,189,9,4,12,238,197,43,112,173,133,245,164,139,139,30,112,129,0,76,210,57,93,189,236,165], [238,211,16,110,8,218,108,102,129,224,104,151,218,82,237,53,98,252,126,111,34,233,32,168,223,30,92,254,162,206,142,13], 50, 500000, 1570010, 1, [100,5,50,2], [100,5,0,52], [3,7], [3,7], [7;32], [9;32]);
}

#[test]
fn accepts_sql_total_boundary() {
    main([3;32], [200,77,32,62,222,43,92,116,47,97,230,36,47,133,80,207,133,2,190,143,245,160,48,221,39,39,219,147,95,249,86,41], [45,113,184,104,221,202,25,69,38,200,67,108,143,87,19,169,55,41,110,96,104,117,108,250,249,32,249,16,49,13,64,16], 1, 10000, 9223372036854775807, 0, [922337203685477,0,0,0], [922337203685476,1,0,0], [5807,0], [5807,0], [7;32], [9;32]);
}

#[test(should_fail_with = "insufficient available")]
fn rejects_available_shortfall() {
    main([3;32], [11,9,200,4,40,70,212,245,250,247,185,226,120,45,23,26,78,230,27,151,166,167,83,70,179,237,97,197,234,45,139,59], [241,192,197,62,157,227,56,121,165,134,154,111,225,61,80,2,133,153,93,50,72,36,77,6,25,105,148,51,70,4,213,243], 10, 100000, 660000, 0, [9,5,50,2], [0,14,50,2], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "positive amount")]
fn rejects_zero_amount() {
    main([3;32], [126,214,223,101,196,56,229,37,30,226,187,31,172,218,104,236,23,56,160,192,194,210,16,59,143,32,131,218,27,102,228,61], [149,30,86,43,74,157,248,197,101,216,254,233,79,171,176,206,184,124,23,17,51,238,4,208,97,244,159,171,112,31,61,170], 0, 0, 1570000, 0, [100,5,50,2], [100,5,50,2], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "direction")]
fn rejects_invalid_direction() {
    main([3;32], [126,214,223,101,196,56,229,37,30,226,187,31,172,218,104,236,23,56,160,192,194,210,16,59,143,32,131,218,27,102,228,61], [179,146,229,55,252,44,199,225,89,117,98,153,157,53,134,130,142,100,162,114,220,250,10,205,137,103,181,187,193,191,84,219], 10, 100000, 1570000, 2, [100,5,50,2], [90,15,50,2], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "bucket range")]
fn rejects_sql_bucket_overflow() {
    main([3;32], [152,240,252,79,25,211,207,242,7,81,57,148,238,142,142,156,140,199,46,240,118,167,107,241,234,223,164,245,64,245,60,193], [123,92,201,42,88,2,136,32,106,147,231,58,146,76,221,84,112,62,185,94,77,48,50,123,225,230,179,222,87,155,76,79], 1, 10000, 10000, 0, [9223372036854775808,0,0,0], [9223372036854775807,1,0,0], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "total range")]
fn rejects_sql_total_overflow() {
    main([3;32], [135,209,52,130,99,247,222,204,103,186,221,53,104,114,55,120,226,85,167,2,46,90,226,248,150,156,209,156,41,34,115,29], [217,150,43,199,95,8,164,38,31,243,246,22,182,249,20,231,249,118,146,120,78,252,147,89,159,19,107,104,196,74,216,92], 1, 10000, 9223372036854780000, 0, [922337203685477,1,0,0], [922337203685476,2,0,0], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "amount range")]
fn rejects_amount_product_overflow() {
    main([3;32], [165,161,143,20,47,103,110,104,221,116,18,219,175,188,63,118,180,8,72,205,117,126,75,109,129,92,41,168,174,192,146,213], [9,28,170,216,22,52,191,78,35,134,218,224,179,157,9,48,38,187,48,18,39,183,175,247,133,66,7,208,193,183,182,49], 922337203685478, 10000, 10000, 0, [1,0,0,0], [0,1,0,0], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "amount units")]
fn rejects_micros_mismatch() {
    main([3;32], [126,214,223,101,196,56,229,37,30,226,187,31,172,218,104,236,23,56,160,192,194,210,16,59,143,32,131,218,27,102,228,61], [179,146,229,55,252,44,199,225,89,117,98,153,157,53,134,130,142,100,162,114,220,250,10,205,137,103,181,187,193,191,84,219], 10, 100001, 1570000, 0, [100,5,50,2], [90,15,50,2], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "remainder range")]
fn rejects_remainder_10000() {
    main([3;32], [206,121,38,161,214,127,192,51,76,106,84,145,131,236,9,42,86,92,72,193,71,142,192,195,182,130,11,18,78,45,51,26], [138,142,130,76,153,225,147,97,187,121,71,55,113,16,120,146,98,112,3,46,15,154,49,14,68,186,135,85,20,168,22,203], 10, 100000, 1580000, 0, [100,5,50,2], [90,15,50,2], [10000,0], [10000,0], [7;32], [9;32]);
}

#[test(should_fail_with = "before total")]
fn rejects_false_total() {
    main([3;32], [126,214,223,101,196,56,229,37,30,226,187,31,172,218,104,236,23,56,160,192,194,210,16,59,143,32,131,218,27,102,228,61], [179,146,229,55,252,44,199,225,89,117,98,153,157,53,134,130,142,100,162,114,220,250,10,205,137,103,181,187,193,191,84,219], 10, 100000, 1570001, 0, [100,5,50,2], [90,15,50,2], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "unchanged remainder")]
fn rejects_changed_remainders_with_same_total() {
    main([3;32], [132,213,222,224,91,220,39,189,9,4,12,238,197,43,112,173,133,245,164,139,139,30,112,129,0,76,210,57,93,189,236,165], [101,77,97,56,21,60,126,99,23,95,52,198,74,78,118,208,44,180,24,220,213,196,29,103,119,207,222,205,153,99,9,80], 10, 100000, 1570010, 0, [100,5,50,2], [90,15,50,2], [3,7], [4,6], [7;32], [9;32]);
}

#[test(should_fail_with = "reserved delta")]
fn rejects_wrong_reserved_bucket_despite_conservation() {
    main([3;32], [126,214,223,101,196,56,229,37,30,226,187,31,172,218,104,236,23,56,160,192,194,210,16,59,143,32,131,218,27,102,228,61], [240,149,75,224,245,186,180,81,138,221,196,57,155,238,143,100,140,62,30,98,149,0,127,140,64,141,109,67,249,243,203,218], 10, 100000, 1570000, 0, [100,5,50,2], [90,5,50,12], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "unchanged destination")]
fn rejects_changed_other_available() {
    main([3;32], [126,214,223,101,196,56,229,37,30,226,187,31,172,218,104,236,23,56,160,192,194,210,16,59,143,32,131,218,27,102,228,61], [107,221,54,131,244,75,250,74,136,98,162,87,130,218,217,185,245,135,114,37,238,41,7,207,167,122,214,245,221,143,99,243], 10, 100000, 1570000, 0, [100,5,50,2], [90,15,49,3], [0,0], [0,0], [7;32], [9;32]);
}

#[test(should_fail_with = "available delta")]
fn rejects_incorrect_available_delta() {
    main([3;32], [126,214,223,101,196,56,229,37,30,226,187,31,172,218,104,236,23,56,160,192,194,210,16,59,143,32,131,218,27,102,228,61], [58,199,203,160,123,217,31,55,67,129,234,78,71,62,149,53,170,52,176,222,183,242,176,212,37,163,195,224,74,254,151,40], 10, 100000, 1570000, 0, [100,5,50,2], [91,14,50,2], [0,0], [0,0], [7;32], [9;32]);
}
