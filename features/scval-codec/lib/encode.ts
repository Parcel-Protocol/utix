import { Address, XdrLargeInt, xdr } from "@stellar/stellar-sdk";
import { MAX_DEPTH, SYMBOL } from "@/features/scval-codec/lib/decode";
import { ERROR_CATEGORIES, ERROR_CODES } from "@/features/scval-codec/lib/errorNames";
import { isIntegerType, readInteger } from "@/features/scval-codec/lib/integers";
import { CodecFailure } from "@/features/scval-codec/lib/scvalCodec.errors";
import type { IntegerType, JsonPath } from "@/features/scval-codec/types";

type Node = Record<string, unknown>;

const HEX = /^(?:[0-9a-fA-F]{2})*$/;
const WASM_HASH_BYTES = 32;

function invalid(path: JsonPath): never {
  throw new CodecFailure("invalid_value", path);
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hexBytes(raw: unknown, path: JsonPath): Buffer {
  if (typeof raw !== "string" || !HEX.test(raw)) invalid(path);
  return Buffer.from(raw, "hex");
}

function integer(type: IntegerType, raw: unknown, path: JsonPath): bigint {
  const read = readInteger(type, raw);
  if (!read.ok) throw new CodecFailure(read.problem, path);
  return read.value;
}

function integerVal(type: IntegerType, raw: unknown, path: JsonPath): xdr.ScVal {
  const value = integer(type, raw, path);
  switch (type) {
    case "u32":
      return xdr.ScVal.scvU32(Number(value));
    case "i32":
      return xdr.ScVal.scvI32(Number(value));
    case "timepoint":
      return xdr.ScVal.scvTimepoint(xdr.Uint64.fromString(value.toString()));
    case "duration":
      return xdr.ScVal.scvDuration(xdr.Uint64.fromString(value.toString()));
    default:
      return new XdrLargeInt(type, value.toString()).toScVal();
  }
}

function textBytes(node: Node, path: JsonPath): Buffer {
  if ("hex" in node) return hexBytes(node.hex, `${path}.hex`);
  const text = node.value;
  if (typeof text !== "string") invalid(`${path}.value`);
  if (node.type === "symbol" && !SYMBOL.test(text)) invalid(`${path}.value`);

  const bytes = Buffer.from(text, "utf8");
  // A lone surrogate has no UTF-8 form and would be replaced without notice.
  if (bytes.toString("utf8") !== text) invalid(`${path}.value`);
  return bytes;
}

function list(raw: unknown, path: JsonPath): unknown[] | null {
  if (raw === null) return null;
  return Array.isArray(raw) ? raw : invalid(path);
}

/** Entries keep the order they were written in; see the README. */
function mapEntries(raw: unknown, path: JsonPath, depth: number): xdr.ScMapEntry[] | null {
  return (
    list(raw, path)?.map((entry, index) => {
      const at = `${path}[${index}]`;
      if (!isNode(entry)) invalid(at);
      return new xdr.ScMapEntry({
        key: toScVal(entry.key, `${at}.key`, depth + 1),
        val: toScVal(entry.val, `${at}.val`, depth + 1)
      });
    }) ?? null
  );
}

function errorVal(node: Node, path: JsonPath): xdr.ScVal {
  if (node.category === "contract") {
    const code = integer("u32", node.code, `${path}.code`);
    return xdr.ScVal.scvError(xdr.ScError.sceContract(Number(code)));
  }

  const { category, code } = node;
  if (typeof category !== "string" || !Object.hasOwn(ERROR_CATEGORIES, category)) {
    invalid(`${path}.category`);
  }
  if (typeof code !== "string" || !Object.hasOwn(ERROR_CODES, code)) invalid(`${path}.code`);
  return xdr.ScVal.scvError(ERROR_CATEGORIES[category](ERROR_CODES[code]()));
}

function executable(raw: unknown, path: JsonPath): xdr.ContractExecutable {
  if (isNode(raw) && raw.type === "stellarAsset") {
    return xdr.ContractExecutable.contractExecutableStellarAsset();
  }
  if (!isNode(raw) || raw.type !== "wasm") invalid(`${path}.type`);

  const hash = hexBytes(raw.hash, `${path}.hash`);
  if (hash.length !== WASM_HASH_BYTES) invalid(`${path}.hash`);
  return xdr.ContractExecutable.contractExecutableWasm(hash);
}

function addressVal(raw: unknown, path: JsonPath): xdr.ScVal {
  if (typeof raw !== "string") invalid(path);
  try {
    return Address.fromString(raw).toScVal();
  } catch {
    return invalid(path);
  }
}

export function toScVal(node: unknown, path: JsonPath = "$", depth = 0): xdr.ScVal {
  if (depth > MAX_DEPTH) throw new CodecFailure("too_deep");
  if (!isNode(node)) invalid(path);

  const { type } = node;
  if (typeof type !== "string") throw new CodecFailure("unknown_type", path);
  if (isIntegerType(type)) return integerVal(type, node.value, `${path}.value`);

  switch (type) {
    case "void":
      return xdr.ScVal.scvVoid();
    case "bool":
      if (typeof node.value !== "boolean") invalid(`${path}.value`);
      return xdr.ScVal.scvBool(node.value);
    case "bytes":
      return xdr.ScVal.scvBytes(hexBytes(node.value, `${path}.value`));
    case "string":
      return xdr.ScVal.scvString(textBytes(node, path));
    case "symbol": {
      const bytes = textBytes(node, path);
      if (bytes.length > 32) invalid(`${path}.hex`);
      return xdr.ScVal.scvSymbol(bytes);
    }
    case "address":
      return addressVal(node.value, `${path}.value`);
    case "vec": {
      const items = list(node.value, `${path}.value`);
      return xdr.ScVal.scvVec(
        items?.map((item, index) => toScVal(item, `${path}.value[${index}]`, depth + 1)) ?? null
      );
    }
    case "map":
      return xdr.ScVal.scvMap(mapEntries(node.value, `${path}.value`, depth));
    case "error":
      return errorVal(node, path);
    case "contractInstance":
      return xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: executable(node.executable, `${path}.executable`),
          storage: mapEntries(node.storage, `${path}.storage`, depth)
        })
      );
    case "ledgerKeyContractInstance":
      return xdr.ScVal.scvLedgerKeyContractInstance();
    case "ledgerKeyNonce": {
      const nonce = integer("i64", node.nonce, `${path}.nonce`);
      return xdr.ScVal.scvLedgerKeyNonce(
        new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(nonce.toString()) })
      );
    }
    default:
      throw new CodecFailure("unknown_type", `${path}.type`);
  }
}
