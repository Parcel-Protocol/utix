import { Address, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { readableErrorName } from "@/features/scval-codec/lib/errorNames";
import { CodecFailure } from "@/features/scval-codec/lib/scvalCodec.errors";
import type {
  ExecutableJson,
  ScMapEntryJson,
  ScValJson,
  WideIntegerType
} from "@/features/scval-codec/types";

/** Deeper than the Soroban host allows, shallow enough to never overflow. */
export const MAX_DEPTH = 200;

export const SYMBOL = /^[A-Za-z0-9_]{0,32}$/;

const WIDE_INTEGERS: Partial<Record<string, WideIntegerType>> = {
  scvU64: "u64",
  scvI64: "i64",
  scvU128: "u128",
  scvI128: "i128",
  scvU256: "u256",
  scvI256: "i256"
};

/** Text when the bytes are exactly that text, otherwise `null`. */
function readText(raw: string | Buffer): string | null {
  const bytes = Buffer.from(raw);
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

function textNode(type: "string" | "symbol", raw: string | Buffer): ScValJson {
  const text = readText(raw);
  const readable = text !== null && (type === "string" || SYMBOL.test(text));
  return readable ? { type, value: text } : { type, hex: Buffer.from(raw).toString("hex") };
}

function mapEntries(entries: xdr.ScMapEntry[], depth: number): ScMapEntryJson[] {
  return entries.map((entry) => ({
    key: toJson(entry.key(), depth + 1),
    val: toJson(entry.val(), depth + 1)
  }));
}

function executable(value: xdr.ContractExecutable): ExecutableJson {
  return value.switch().name === "contractExecutableWasm"
    ? { type: "wasm", hash: value.wasmHash().toString("hex") }
    : { type: "stellarAsset" };
}

function errorNode(error: xdr.ScError): ScValJson {
  const category = readableErrorName(error.switch().name);
  return category === "contract"
    ? { type: "error", category: "contract", code: error.contractCode() }
    : { type: "error", category, code: readableErrorName(error.code().name) };
}

export function toJson(value: xdr.ScVal, depth = 0): ScValJson {
  if (depth > MAX_DEPTH) throw new CodecFailure("too_deep");

  const kind = value.switch().name;
  const wide = WIDE_INTEGERS[kind];
  if (wide) return { type: wide, value: String(scValToNative(value)) };

  switch (kind) {
    case "scvVoid":
      return { type: "void" };
    case "scvBool":
      return { type: "bool", value: value.b() };
    case "scvU32":
      return { type: "u32", value: value.u32() };
    case "scvI32":
      return { type: "i32", value: value.i32() };
    case "scvTimepoint":
      return { type: "timepoint", value: value.timepoint().toString() };
    case "scvDuration":
      return { type: "duration", value: value.duration().toString() };
    case "scvBytes":
      return { type: "bytes", value: value.bytes().toString("hex") };
    case "scvString":
      return textNode("string", value.str());
    case "scvSymbol":
      return textNode("symbol", value.sym());
    case "scvAddress":
      return { type: "address", value: Address.fromScVal(value).toString() };
    case "scvVec":
      return { type: "vec", value: value.vec()?.map((item) => toJson(item, depth + 1)) ?? null };
    case "scvMap": {
      const entries = value.map();
      return { type: "map", value: entries ? mapEntries(entries, depth) : null };
    }
    case "scvError":
      return errorNode(value.error());
    case "scvContractInstance": {
      const instance = value.instance();
      const storage = instance.storage();
      return {
        type: "contractInstance",
        executable: executable(instance.executable()),
        storage: storage ? mapEntries(storage, depth) : null
      };
    }
    case "scvLedgerKeyContractInstance":
      return { type: "ledgerKeyContractInstance" };
    case "scvLedgerKeyNonce":
      return { type: "ledgerKeyNonce", nonce: value.nonceKey().nonce().toString() };
    default:
      throw new CodecFailure("invalid_xdr");
  }
}
