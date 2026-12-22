import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { search, secretSeed } from "@/features/sep12-fields/fixtures/sep12Fields.fixture";
import { useSep12Fields } from "@/features/sep12-fields/hooks/useSep12Fields";

describe("useSep12Fields", () => {
  it("goes from idle through loading to a result", async () => {
    const { result } = renderHook(() => useSep12Fields());
    expect(result.current.state).toEqual({ status: "idle" });

    let pending = Promise.resolve();
    act(() => {
      pending = result.current.submit(search("birth_date"));
    });
    expect(result.current.state).toEqual({ status: "loading" });

    await act(() => pending);
    expect(result.current.state).toMatchObject({
      status: "success",
      result: { verdict: { kind: "standard", field: "birth_date" } }
    });
  });

  it("keeps only the latest of two overlapping searches", async () => {
    const { result } = renderHook(() => useSep12Fields());
    await act(async () => {
      await Promise.all([
        result.current.submit(search("birth_date")),
        result.current.submit(search("tax_id"))
      ]);
    });
    expect(result.current.state).toMatchObject({ result: { verdict: { field: "tax_id" } } });
  });

  it("passes the closest name along with a failed search", async () => {
    const { result } = renderHook(() => useSep12Fields());
    await act(() => result.current.submit(search("firstName", { group: "card" })));
    expect(result.current.state).toEqual({
      status: "error",
      code: "no_match",
      suggestion: "first_name"
    });
  });

  it("never keeps a secret key, and asks for the field to be cleared", async () => {
    const { result } = renderHook(() => useSep12Fields());
    await act(() => result.current.submit(search(secretSeed)));
    expect(result.current.state).toEqual({ status: "error", code: "secret_key_rejected" });
    expect(result.current.redactions).toBe(1);
  });
});
