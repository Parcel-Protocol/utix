import { Address, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import type { ScValJson } from "@/features/scval-codec/types";

/** Derived from fixed seeds, because hand-typed addresses have bad checksums. */
const keypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
export const accountId = keypair.publicKey();
export const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
/** Used only to prove a secret key is refused and never echoed. */
export const secretSeed = keypair.secret();

export const toBase64 = (value: xdr.ScVal) => value.toXDR("base64");

const hash = Buffer.alloc(32, 0xab);
const symbol = (name: string) => xdr.ScVal.scvSymbol(name);

/**
 * One case per ScVal kind. The base64 side is built with the SDK directly, so
 * these check the codec against an independent encoder, not against itself.
 */
export const everyKind: ReadonlyArray<{ name: string; val: xdr.ScVal; json: ScValJson }> = [
  { name: "void", val: xdr.ScVal.scvVoid(), json: { type: "void" } },
  { name: "bool", val: xdr.ScVal.scvBool(false), json: { type: "bool", value: false } },
  { name: "u32", val: xdr.ScVal.scvU32(4_294_967_295), json: { type: "u32", value: 4_294_967_295 } },
  { name: "i32", val: xdr.ScVal.scvI32(-2_147_483_648), json: { type: "i32", value: -2_147_483_648 } },
  {
    name: "timepoint",
    val: xdr.ScVal.scvTimepoint(xdr.Uint64.fromString("1700000000")),
    json: { type: "timepoint", value: "1700000000" }
  },
  {
    name: "duration",
    val: xdr.ScVal.scvDuration(xdr.Uint64.fromString("18446744073709551615")),
    json: { type: "duration", value: "18446744073709551615" }
  },
  ...(
    [
      ["u64", (1n << 64n) - 1n],
      ["i64", -(1n << 63n)],
      ["u128", (1n << 128n) - 1n],
      ["i128", -(1n << 127n)],
      ["u256", (1n << 256n) - 1n],
      ["i256", -(1n << 255n)]
    ] as const
  ).map(([type, value]) => ({
    name: type,
    val: nativeToScVal(value, { type }),
    json: { type, value: value.toString() } as ScValJson
  })),
  { name: "bytes", val: xdr.ScVal.scvBytes(Buffer.from("00ff", "hex")), json: { type: "bytes", value: "00ff" } },
  { name: "string", val: xdr.ScVal.scvString("héllo 🦝"), json: { type: "string", value: "héllo 🦝" } },
  {
    name: "string that is not text",
    val: xdr.ScVal.scvString(Buffer.from("fffe", "hex")),
    json: { type: "string", hex: "fffe" }
  },
  { name: "symbol", val: symbol("transfer"), json: { type: "symbol", value: "transfer" } },
  { name: "symbol outside its alphabet", val: symbol("a b"), json: { type: "symbol", hex: "612062" } },
  { name: "account address", val: new Address(accountId).toScVal(), json: { type: "address", value: accountId } },
  { name: "contract address", val: new Address(contractId).toScVal(), json: { type: "address", value: contractId } },
  { name: "empty vec", val: xdr.ScVal.scvVec([]), json: { type: "vec", value: [] } },
  { name: "absent vec", val: xdr.ScVal.scvVec(null), json: { type: "vec", value: null } },
  { name: "empty map", val: xdr.ScVal.scvMap([]), json: { type: "map", value: [] } },
  { name: "absent map", val: xdr.ScVal.scvMap(null), json: { type: "map", value: null } },
  {
    name: "map nested in a vec nested in a map",
    val: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: symbol("rows"),
        val: xdr.ScVal.scvVec([
          xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(1), val: xdr.ScVal.scvVoid() })])
        ])
      })
    ]),
    json: {
      type: "map",
      value: [
        {
          key: { type: "symbol", value: "rows" },
          val: {
            type: "vec",
            value: [{ type: "map", value: [{ key: { type: "u32", value: 1 }, val: { type: "void" } }] }]
          }
        }
      ]
    }
  },
  {
    name: "contract error",
    val: xdr.ScVal.scvError(xdr.ScError.sceContract(10)),
    json: { type: "error", category: "contract", code: 10 }
  },
  {
    name: "host error",
    val: xdr.ScVal.scvError(xdr.ScError.sceWasmVm(xdr.ScErrorCode.scecInvalidAction())),
    json: { type: "error", category: "wasmVm", code: "invalidAction" }
  },
  {
    name: "wasm contract instance",
    val: xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(hash),
        storage: [new xdr.ScMapEntry({ key: symbol("admin"), val: xdr.ScVal.scvBool(true) })]
      })
    ),
    json: {
      type: "contractInstance",
      executable: { type: "wasm", hash: hash.toString("hex") },
      storage: [{ key: { type: "symbol", value: "admin" }, val: { type: "bool", value: true } }]
    }
  },
  {
    name: "asset contract instance",
    val: xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        storage: null
      })
    ),
    json: { type: "contractInstance", executable: { type: "stellarAsset" }, storage: null }
  },
  {
    name: "ledger key for a contract instance",
    val: xdr.ScVal.scvLedgerKeyContractInstance(),
    json: { type: "ledgerKeyContractInstance" }
  },
  {
    name: "ledger key nonce",
    val: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString("-9223372036854775808") })),
    json: { type: "ledgerKeyNonce", nonce: "-9223372036854775808" }
  }
];

export const validBase64 = toBase64(xdr.ScVal.scvU32(42));

/** Valid XDR of another kind, a common thing to paste by mistake. */
export const notAnScVal = Buffer.alloc(8, 0xff).toString("base64");
