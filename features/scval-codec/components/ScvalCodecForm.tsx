"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/core/ui/Button";
import { Field } from "@/core/ui/Field";
import { Select, Textarea } from "@/core/ui/Input";
import { copy, directionLabels } from "@/features/scval-codec/copy";
import { exampleBase64, exampleJson } from "@/features/scval-codec/lib/example";
import { isCodecDirection } from "@/features/scval-codec/schema";
import type { CodecDirection } from "@/features/scval-codec/types";

export function ScvalCodecForm({
  onSubmit,
  onReset
}: {
  onSubmit: (direction: CodecDirection, value: string) => void;
  onReset: () => void;
}) {
  const [direction, setDirection] = useState<CodecDirection>("decode");
  const [value, setValue] = useState("");
  const decoding = direction === "decode";

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit(direction, value);
  }

  function clear(next: CodecDirection) {
    setDirection(next);
    setValue("");
    onReset();
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <Field label={copy.directionLabel}>
        {({ inputId, describedBy }) => (
          <Select
            id={inputId}
            aria-describedby={describedBy}
            value={direction}
            onChange={(event) => {
              if (isCodecDirection(event.target.value)) clear(event.target.value);
            }}
          >
            <option value="decode">{directionLabels.decode}</option>
            <option value="encode">{directionLabels.encode}</option>
          </Select>
        )}
      </Field>

      <Field
        label={decoding ? copy.base64Label : copy.jsonLabel}
        hint={decoding ? copy.base64Hint : copy.jsonHint}
        required
      >
        {({ inputId, describedBy, required }) => (
          <Textarea
            id={inputId}
            aria-describedby={describedBy}
            required={required}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            rows={decoding ? 4 : 10}
            className="font-mono"
          />
        )}
      </Field>

      <div className="flex flex-wrap gap-3">
        <Button type="submit">{copy.submit}</Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => setValue(decoding ? exampleBase64 : exampleJson)}
        >
          {copy.example}
        </Button>
        <Button type="button" variant="secondary" onClick={() => clear("decode")}>
          {copy.reset}
        </Button>
      </div>
    </form>
  );
}
