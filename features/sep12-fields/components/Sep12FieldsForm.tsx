"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/core/ui/Button";
import { Field } from "@/core/ui/Field";
import { Input, Select } from "@/core/ui/Input";
import { copy, groupLabels } from "@/features/sep12-fields/copy";
import { isGroupFilter } from "@/features/sep12-fields/schema";
import type { FieldSearch, GroupFilter } from "@/features/sep12-fields/types";

export function Sep12FieldsForm({ onSubmit }: { onSubmit: (search: FieldSearch) => void }) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<GroupFilter>("all");
  const [commonOnly, setCommonOnly] = useState(false);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit({ query, group, commonOnly });
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <Field label={copy.queryLabel} hint={copy.queryHint}>
        {({ inputId, describedBy }) => (
          <Input
            id={inputId}
            aria-describedby={describedBy}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        )}
      </Field>

      <Field label={copy.groupLabel}>
        {({ inputId, describedBy }) => (
          <Select
            id={inputId}
            aria-describedby={describedBy}
            value={group}
            onChange={(event) => {
              if (isGroupFilter(event.target.value)) setGroup(event.target.value);
            }}
          >
            {Object.entries(groupLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        )}
      </Field>

      <label className="flex items-center gap-2 text-sm font-bold text-[#172033]">
        <input
          type="checkbox"
          checked={commonOnly}
          onChange={(event) => setCommonOnly(event.target.checked)}
          className="h-4 w-4"
        />
        {copy.commonLabel}
      </label>

      <Button type="submit">{copy.submit}</Button>
    </form>
  );
}
