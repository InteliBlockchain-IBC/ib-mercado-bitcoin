import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { createReservationCapture, parseReservationCapture, parseReservationContext, parseReservationExpected, publicReservation, reservationExpected, reservationPublicInputs, reservationNoirInputs, verifyReservationAttestation, parseReservationCertificate, serializeReservationCertificate, parseReservationCertificateBytes } from "../../src/lib/domain/reservation-certificate.ts";
import type { ReservationContext } from "../../src/lib/domain/reservation-types.ts";
const context: ReservationContext = ["mbwb.reservation.context.v1","11111111-1111-1111-1111-111111111111","22222222-2222-2222-2222-222222222222","33333333-3333-3333-3333-333333333333","simulated","11155111",`0x${"a".repeat(40)}`,null,null,null,"2","20000",0,"0","100007"];
const keys = generateKeyPairSync("ed25519");
const signer = (bytes: Uint8Array) => ({ keyId: createHash("sha256").update(keys.publicKey.export({format:"der",type:"spki"})).digest("hex"), signature: sign(null,bytes,keys.privateKey).toString("base64") });
const capture = () => createReservationCapture(context,{buckets:["10","0","0","0"],remainders:["7","0"]},{buckets:["8","2","0","0"],remainders:["7","0"]},signer);
const trust = {circuitDigest:"a".repeat(64),verificationKeyDigest:"b".repeat(64),proofBytes:3};
function certificate() { const c = capture(); return {...publicReservation(c),schema:"mbwb.reservation.certificate.v1",protocol:"ultrahonk-evm-zk",proof:{circuitDigest:trust.circuitDigest,verificationKeyDigest:trust.verificationKeyDigest,publicInputs:reservationPublicInputs(c),proof:"AQID"}}; }
describe("reservation protocol",()=>{
 it("authenticates captures and independently frames hashes and fields",()=>{
  const c=capture(); expect(verifyReservationAttestation(c,keys.publicKey)).toBe(true);
  const digest=createHash("sha256").update(JSON.stringify(context)).digest();
  const words=Buffer.alloc(36); words.writeBigUInt64BE(10n); words.writeUInt16BE(7,32);
  expect(c.beforeCommitment).toBe(createHash("sha256").update(Buffer.concat([Buffer.from("mbwb.reserve.before.v1"),digest,words,Buffer.from(c.witness.beforeSalt,"hex")])).digest("hex"));
  const afterWords=Buffer.alloc(36); afterWords.writeBigUInt64BE(8n); afterWords.writeBigUInt64BE(2n,8); afterWords.writeUInt16BE(7,32);
  expect(c.afterCommitment).toBe(createHash("sha256").update(Buffer.concat([Buffer.from("mbwb.reserve.after.v1"),digest,afterWords,Buffer.from(c.witness.afterSalt,"hex")])).digest("hex"));
  const signedPayload=Buffer.from(JSON.stringify(["mbwb.reservation.attestation.v1",digest.toString("hex"),c.beforeCommitment,c.afterCommitment]));
  expect(verify(null,signedPayload,keys.publicKey,Buffer.from(c.signature,"base64"))).toBe(true);
  expect(reservationPublicInputs(c).slice(0,96)).toEqual([...digest,...Buffer.from(c.beforeCommitment,"hex"),...Buffer.from(c.afterCommitment,"hex")].map(n=>`0x${n.toString(16).padStart(64,"0")}`));
  const inputs=reservationPublicInputs(c); expect(inputs).toHaveLength(100); expect(inputs[0]).toBe(`0x${BigInt(digest[0]).toString(16).padStart(64,"0")}`); expect(inputs.slice(96)).toEqual([2n,20000n,100007n,0n].map(n=>`0x${n.toString(16).padStart(64,"0")}`));
  expect(publicReservation(c)).not.toHaveProperty("witness"); expect(parseReservationCapture(c)).toEqual(c);
  expect(verifyReservationAttestation({...publicReservation(c),context:[...context.slice(0,10),"3",...context.slice(11)]},keys.publicKey)).toBe(false);
 });
 it("rejects false deltas, total mismatches, ranges and altered private state",()=>{
  const c=capture(); expect(()=>parseReservationCapture({...c,witness:{...c.witness,afterBuckets:["7","3","0","0"]}})).toThrow();
  for(const value of ["-1","01","9223372036854775808"]) expect(()=>createReservationCapture(context,{buckets:[value,"0","0","0"],remainders:["7","0"]},{buckets:["8","2","0","0"],remainders:["7","0"]},signer)).toThrow();
  expect(()=>createReservationCapture(context,{buckets:["10","0","0","0"],remainders:["10000","0"]},{buckets:["8","2","0","0"],remainders:["7","0"]},signer)).toThrow();
 });
 it("requires independent expected and canonical complete UTF8 bytes",()=>{
  const raw=certificate(), proof=raw.proof;
  const cert=parseReservationCertificate(raw,reservationExpected(context),trust);
  const text=serializeReservationCertificate(cert); expect(text.endsWith("\n")).toBe(true);
  expect(parseReservationCertificateBytes(Buffer.from(text),reservationExpected(context),trust)).toEqual(cert);
  for(const bytes of [Buffer.from(text+"\n"),Buffer.from("\ufeff"+text),Buffer.from(text.replace('{','{"schema":"duplicate",')),Buffer.from(text.replace('"schema":','"schema" :')),Buffer.from([0xff]),Buffer.alloc(57345)]) expect(()=>parseReservationCertificateBytes(bytes,reservationExpected(context),trust)).toThrow();
  expect(()=>parseReservationCertificate(cert,{...reservationExpected(context),operationId:context[1]},trust)).toThrow();
  expect(()=>parseReservationCertificate({...cert,proof:{...proof,proof:"AQID="}},reservationExpected(context),trust)).toThrow();
  expect(()=>parseReservationCertificate({...cert,witness:capture().witness},reservationExpected(context),trust)).toThrow();
 });
 it("accepts both directions, full available balance, nonzero reserved and SQL maximum total",()=>{
  const maximum="9223372036854775807";
  const c: ReservationContext=[...context.slice(0,10),"922337203685477","9223372036854770000",1,"9007199254740991",maximum] as unknown as ReservationContext;
  const before={buckets:["0","0","922337203685477","0"] as const,remainders:["5807","0"] as const};
  const after={buckets:["0","0","0","922337203685477"] as const,remainders:["5807","0"] as const};
  const result=createReservationCapture(c,before,after,signer);
  expect(reservationPublicInputs(result)[99]).toBe(`0x${"0".repeat(63)}1`);
  expect(reservationNoirInputs(result)).toMatchObject({before_buckets:before.buckets,after_buckets:after.buckets,before_remainders:before.remainders,amount_cents:c[10],direction:1});
  expect(reservationNoirInputs(result).before_salt).toEqual([...Buffer.from(result.witness.beforeSalt,"hex")]);
  const reserved=createReservationCapture(context,{buckets:["8","2","0","0"],remainders:["7","0"]},{buckets:["6","4","0","0"],remainders:["7","0"]},signer);
  expect(parseReservationCapture(reserved)).toEqual(reserved);
 });
 it("validates context and expected independently without coercion or route ambiguity",()=>{
  for(const [index,value] of [[0,"other"],[1,context[1].toUpperCase().replace("1","A")],[4,"live"],[5,"1"],[6,"0xABC"],[7,context[6]],[10,"0"],[10,"922337203685478"],[11,"20001"],[12,2],[12,"0"],[13,"9007199254740992"],[14,"0"],[14,"9223372036854775808"]] as const) {
   const changed=context.map((v,i)=>i===index?value:v);
   expect(()=>parseReservationContext(changed),`field ${index}`).toThrow();
  }
  const privy=[...context.slice(0,4),"privy",...context.slice(5,7),context[6],context[6],context[6],...context.slice(10)];
  expect(parseReservationContext(privy)[4]).toBe("privy");
  expect(()=>parseReservationContext([...privy.slice(0,7),null,...privy.slice(8)])).toThrow();
  const expected=reservationExpected(context);
  for(const value of [null,[],{...expected,extra:1},{...expected,amountMicros:"20001"},{...expected,direction:"0"},{...expected,mode:"live"}]) expect(()=>parseReservationExpected(value)).toThrow();
 });
 it("rejects every changed public field, malformed signature, wrong key and untrusted pins",()=>{
  const raw=certificate();
  for(let i=0;i<100;i++) {
   const publicInputs=raw.proof.publicInputs.map((v,j)=>i===j?`0x${"f".repeat(64)}`:v);
   expect(()=>parseReservationCertificate({...raw,proof:{...raw.proof,publicInputs}},reservationExpected(context),trust)).toThrow();
  }
  expect(verifyReservationAttestation(raw,generateKeyPairSync("ed25519").publicKey)).toBe(false);
  expect(verifyReservationAttestation(raw,keys.privateKey)).toBe(false);
  for(const signature of [raw.signature.slice(0,-1),raw.signature+"\\n","A".repeat(88),null]) expect(verifyReservationAttestation({...raw,signature},keys.publicKey)).toBe(false);
  for(const changed of [{...raw,keyId:"0".repeat(64)},{...raw,beforeCommitment:"0".repeat(64)},{...raw,afterCommitment:"0".repeat(64)}]) expect(verifyReservationAttestation(changed,keys.publicKey)).toBe(false);
  for(const changed of [{...trust,circuitDigest:"c".repeat(64)},{...trust,verificationKeyDigest:"c".repeat(64)},{...trust,proofBytes:4},{...trust,proofBytes:0},{...trust,proofBytes:32769}]) expect(()=>parseReservationCertificate(raw,reservationExpected(context),changed)).toThrow();
 });
 it("accepts the maximum raw proof, rejects its first excess byte and canonical variants",()=>{
  const raw=certificate(), largeTrust={...trust,proofBytes:32768};
  const cert=parseReservationCertificate({...raw,proof:{...raw.proof,proof:Buffer.alloc(32768).toString("base64")}},reservationExpected(context),largeTrust);
  const text=serializeReservationCertificate(cert);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(57344);
  expect(parseReservationCertificateBytes(Buffer.from(text),reservationExpected(context),largeTrust)).toEqual(cert);
  expect(()=>parseReservationCertificate({...cert,proof:{...cert.proof,proof:Buffer.alloc(32769).toString("base64")}},reservationExpected(context),largeTrust)).toThrow();
  for(const changed of [text.slice(0,-1),text.replace("\n","\r\n")," "+text,text+"null",JSON.stringify({...cert,context:[...cert.context],schema:cert.schema},null,2)+"\n"]) expect(()=>parseReservationCertificateBytes(Buffer.from(changed),reservationExpected(context),largeTrust)).toThrow();
  const reordered=JSON.stringify({protocol:cert.protocol,schema:cert.schema,...publicReservation(cert),proof:cert.proof})+"\n";
  expect(()=>parseReservationCertificateBytes(Buffer.from(reordered),reservationExpected(context),largeTrust)).toThrow();
 });
 it("rejects sparse buckets and remainders before signing and roundtrips every accepted capture",()=>{
  const zeroRemainderContext: ReservationContext=[...context.slice(0,14),"100000"] as unknown as ReservationContext;
  const before={buckets:["10","0","0","0"] as const,remainders:["0","0"] as const};
  const after={buckets:["8","2","0","0"] as const,remainders:["0","0"] as const};
  for(const field of ["buckets","remainders"] as const) {
   for(let index=0;index<before[field].length;index++) {
    const sparse=Object.assign(new Array<string>(before[field].length),Object.fromEntries(before[field].map((value,i)=>[i,value]).filter(([i])=>i!==index)));
    const sparseBefore={...before,[field]:sparse};
    let signed=false;
    expect(()=>createReservationCapture(zeroRemainderContext,sparseBefore as typeof before,after,bytes=>{ signed=true; return signer(bytes); }),`${field}[${index}]`).toThrow();
    expect(signed).toBe(false);
    expect(()=>createReservationCapture(zeroRemainderContext,before,{...after,[field]:sparse} as typeof after,signer)).toThrow();
   }
  }
  for(const accepted of [capture(),createReservationCapture(zeroRemainderContext,before,after,signer)]) expect(parseReservationCapture(JSON.parse(JSON.stringify(accepted)))).toEqual(accepted);
 });
});
