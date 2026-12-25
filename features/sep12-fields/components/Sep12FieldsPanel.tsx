"use client";

import { Card } from "@/core/ui/Card";
import { SkeletonRows } from "@/core/ui/Skeleton";
import { StatusMessage } from "@/core/ui/StatusMessage";
import { Sep12FieldsEmptyState } from "@/features/sep12-fields/components/Sep12FieldsEmptyState";
import { Sep12FieldsForm } from "@/features/sep12-fields/components/Sep12FieldsForm";
import { Sep12FieldsResult } from "@/features/sep12-fields/components/Sep12FieldsResult";
import { copy, errorCopy } from "@/features/sep12-fields/copy";
import { useSep12Fields } from "@/features/sep12-fields/hooks/useSep12Fields";

export function Sep12FieldsPanel() {
  const { state, submit, redactions } = useSep12Fields();

  return (
    <div className="space-y-5">
      <Card>
        {/* A new key remounts the form, which wipes a refused secret key. */}
        <Sep12FieldsForm key={redactions} onSubmit={submit} />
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
            state.suggestion ? copy.suggestion(state.suggestion) : errorCopy[state.code].description
          }
        />
      ) : null}

      {state.status === "success" ? <Sep12FieldsResult result={state.result} /> : null}

      {state.status === "idle" ? <Sep12FieldsEmptyState /> : null}
    </div>
  );
}
