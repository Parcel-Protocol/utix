import { xdr } from "@stellar/stellar-sdk";

/** Readable names for the host error codes, in protocol order. */
export const ERROR_CODES: Record<string, () => xdr.ScErrorCode> = {
  arithDomain: () => xdr.ScErrorCode.scecArithDomain(),
  indexBounds: () => xdr.ScErrorCode.scecIndexBounds(),
  invalidInput: () => xdr.ScErrorCode.scecInvalidInput(),
  missingValue: () => xdr.ScErrorCode.scecMissingValue(),
  existingValue: () => xdr.ScErrorCode.scecExistingValue(),
  exceededLimit: () => xdr.ScErrorCode.scecExceededLimit(),
  invalidAction: () => xdr.ScErrorCode.scecInvalidAction(),
  internalError: () => xdr.ScErrorCode.scecInternalError(),
  unexpectedType: () => xdr.ScErrorCode.scecUnexpectedType(),
  unexpectedSize: () => xdr.ScErrorCode.scecUnexpectedSize()
};

/** Host error categories. `contract` is separate: it carries a number instead. */
export const ERROR_CATEGORIES: Record<string, (code: xdr.ScErrorCode) => xdr.ScError> = {
  wasmVm: (code) => xdr.ScError.sceWasmVm(code),
  context: (code) => xdr.ScError.sceContext(code),
  storage: (code) => xdr.ScError.sceStorage(code),
  object: (code) => xdr.ScError.sceObject(code),
  crypto: (code) => xdr.ScError.sceCrypto(code),
  events: (code) => xdr.ScError.sceEvents(code),
  budget: (code) => xdr.ScError.sceBudget(code),
  value: (code) => xdr.ScError.sceValue(code),
  auth: (code) => xdr.ScError.sceAuth(code)
};

/** `scecInvalidInput` → `invalidInput`, `sceWasmVm` → `wasmVm`. */
export function readableErrorName(name: string): string {
  const bare = name.replace(/^scec?(?=[A-Z])/, "");
  return bare.charAt(0).toLowerCase() + bare.slice(1);
}
