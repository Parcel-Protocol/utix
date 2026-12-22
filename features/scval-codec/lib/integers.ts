import type { IntegerType } from "@/features/scval-codec/types";

const RANGES: Record<IntegerType, { bits: bigint; signed: boolean }> = {
  u32: { bits: 32n, signed: false },
  i32: { bits: 32n, signed: true },
  u64: { bits: 64n, signed: false },
  i64: { bits: 64n, signed: true },
  timepoint: { bits: 64n, signed: false },
  duration: { bits: 64n, signed: false },
  u128: { bits: 128n, signed: false },
  i128: { bits: 128n, signed: true },
  u256: { bits: 256n, signed: false },
  i256: { bits: 256n, signed: true }
};

const DECIMAL = /^-?\d+$/;

/** 2^256 has 78 digits, so anything longer is out of range before BigInt runs. */
const MAX_DIGITS = 80;

export type IntegerProblem = "invalid_value" | "unsafe_number" | "integer_out_of_range";

export function isIntegerType(type: string): type is IntegerType {
  return Object.hasOwn(RANGES, type);
}

export function integerBounds(type: IntegerType): { min: bigint; max: bigint } {
  const { bits, signed } = RANGES[type];
  return signed
    ? { min: -(1n << (bits - 1n)), max: (1n << (bits - 1n)) - 1n }
    : { min: 0n, max: (1n << bits) - 1n };
}

/**
 * Reads an integer and checks it fits its type.
 *
 * The range check cannot be left to the SDK: its 128-bit encoder keeps only
 * the low bits, so 2^128 as a u128 would silently become 0.
 */
export function readInteger(
  type: IntegerType,
  raw: unknown
): { ok: true; value: bigint } | { ok: false; problem: IntegerProblem } {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) return { ok: false, problem: "invalid_value" };
    // JSON.parse has already rounded it, so the original digits are gone.
    if (!Number.isSafeInteger(raw)) return { ok: false, problem: "unsafe_number" };
  } else if (typeof raw !== "string" || !DECIMAL.test(raw)) {
    return { ok: false, problem: "invalid_value" };
  } else if (raw.length > MAX_DIGITS) {
    return { ok: false, problem: "integer_out_of_range" };
  }

  const value = BigInt(raw);
  const { min, max } = integerBounds(type);
  return value < min || value > max
    ? { ok: false, problem: "integer_out_of_range" }
    : { ok: true, value };
}
