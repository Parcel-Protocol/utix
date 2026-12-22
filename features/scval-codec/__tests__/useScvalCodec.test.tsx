import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { secretSeed, validBase64 } from "@/features/scval-codec/fixtures/scvalCodec.fixture";
import { useScvalCodec } from "@/features/scval-codec/hooks/useScvalCodec";

describe("useScvalCodec", () => {
  it("starts idle", () => {
    const { result } = renderHook(() => useScvalCodec());
    expect(result.current.state).toEqual({ status: "idle" });
  });

  it("goes through loading to a result", async () => {
    const { result } = renderHook(() => useScvalCodec());

    let pending = Promise.resolve();
    act(() => {
      pending = result.current.submit("decode", validBase64);
    });
    expect(result.current.state).toEqual({ status: "loading" });

    await act(() => pending);
    expect(result.current.state).toMatchObject({
      status: "success",
      result: { json: { type: "u32", value: 42 } }
    });
  });

  it("reports the code and where it happened", async () => {
    const { result } = renderHook(() => useScvalCodec());
    await act(() => result.current.submit("encode", '{"type":"u32","value":-1}'));
    expect(result.current.state).toEqual({
      status: "error",
      code: "integer_out_of_range",
      path: "$.value"
    });
  });

  it("ignores a conversion that finishes after a reset", async () => {
    const { result } = renderHook(() => useScvalCodec());
    await act(async () => {
      const pending = result.current.submit("decode", validBase64);
      result.current.reset();
      await pending;
    });
    expect(result.current.state).toEqual({ status: "idle" });
  });

  it("never keeps a secret key, and asks for the field to be cleared", async () => {
    const { result } = renderHook(() => useScvalCodec());
    await act(() => result.current.submit("decode", secretSeed));
    expect(result.current.state).toEqual({ status: "error", code: "secret_key_rejected" });
    expect(result.current.redactions).toBe(1);
  });
});
