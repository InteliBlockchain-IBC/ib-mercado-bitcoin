export type ReservationContext = readonly ["mbwb.reservation.context.v1", string, string, string, "simulated" | "privy", "11155111", string, string | null, string | null, string | null, string, string, 0 | 1, string, string];
export interface ReservationState {
  readonly buckets: readonly [string, string, string, string];
  readonly remainders: readonly [string, string];
}
export interface ReservationWitness {
  readonly beforeBuckets: ReservationState["buckets"];
  readonly afterBuckets: ReservationState["buckets"];
  readonly beforeRemainders: ReservationState["remainders"];
  readonly afterRemainders: ReservationState["remainders"];
  readonly beforeSalt: string;
  readonly afterSalt: string;
}
export type ReservationSigner = (bytes: Uint8Array) => { keyId: string; signature: string };
export interface ReservationAttestation {
  readonly context: ReservationContext;
  readonly beforeCommitment: string;
  readonly afterCommitment: string;
  readonly keyId: string;
  readonly signature: string;
}
export interface ReservationCapture extends ReservationAttestation { readonly witness: ReservationWitness }
export interface ReservationExpected {
  readonly ledgerId: string;
  readonly accountId: string;
  readonly operationId: string;
  readonly mode: "simulated" | "privy";
  readonly amountMicros: string;
  readonly direction: 0 | 1;
}
export interface ProofTrust {
  readonly circuitDigest: string;
  readonly verificationKeyDigest: string;
  readonly proofBytes: number;
}
export interface ReservationCertificate extends ReservationAttestation {
  readonly schema: "mbwb.reservation.certificate.v1";
  readonly protocol: "ultrahonk-evm-zk";
  readonly proof: {
    readonly circuitDigest: string;
    readonly verificationKeyDigest: string;
    readonly publicInputs: readonly string[];
    readonly proof: string;
  };
}
