"use client";

import { Card } from "@/core/ui/Card";
import { SkeletonRows } from "@/core/ui/Skeleton";
import { StatusMessage } from "@/core/ui/StatusMessage";
import { ScvalCodecEmptyState } from "@/features/scval-codec/components/ScvalCodecEmptyState";
import { ScvalCodecForm } from "@/features/scval-codec/components/ScvalCodecForm";
import { ScvalCodecResult } from "@/features/scval-codec/components/ScvalCodecResult";
import { copy, errorCopy } from "@/features/scval-codec/copy";
import { useScvalCodec } from "@/features/scval-codec/hooks/useScvalCodec";

export function ScvalCodecPanel() {
  const { state, submit, reset, redactions } = useScvalCodec();

  return (
    <div className="space-y-5">
      <Card>
        {/* A new key remounts the form, which wipes a refused secret key. */}
        <ScvalCodecForm key={redactions} onSubmit={submit} onReset={reset} />
      </Card>

      {state.status === "loading" ? (
        <Card>
          <SkeletonRows rows={3} />
        </Card>
      ) : null}

      {state.status === "error" ? (
        <StatusMessage
          type="error"
          title={errorCopy[state.code].title}
          description={
            <>
              {errorCopy[state.code].description}
              {state.path ? (
                <span className="mt-1 block">
                  {copy.locationPrefix} <code className="break-all">{state.path}</code>
                </span>
              ) : null}
            </>
          }
        />
      ) : null}

      {state.status === "success" ? <ScvalCodecResult result={state.result} /> : null}

      {state.status === "idle" ? <ScvalCodecEmptyState /> : null}
    </div>
  );
}
