import { Badge } from "@/core/ui/Badge";
import { Card, CardHeader, CardTitle } from "@/core/ui/Card";
import { CopyableValue } from "@/core/ui/CopyableValue";
import { DataList, type DataListItem } from "@/core/ui/DataList";
import { StatusMessage } from "@/core/ui/StatusMessage";
import { copy, groupLabels } from "@/features/sep12-fields/copy";
import { formatCount, formatType, SEP9_VERSION } from "@/features/sep12-fields/lib/format";
import type { FieldSearchResult, KycField, NameVerdict } from "@/features/sep12-fields/types";

function Verdict({ verdict }: { verdict: NameVerdict }) {
  if (verdict.kind === "search") return null;
  if (verdict.kind === "near_miss") {
    return (
      <StatusMessage
        type="warning"
        title={copy.nearMissTitle(verdict.name)}
        description={copy.nearMissDescription(verdict.suggestion)}
      />
    );
  }
  return (
    <StatusMessage
      type="success"
      title={copy.standardTitle(verdict.name)}
      description={verdict.suffix ? copy.suffixDescription[verdict.suffix] : undefined}
    />
  );
}

function FieldEntry({ field }: { field: KycField }) {
  const items: DataListItem[] = [
    { label: copy.labelType, value: formatType(field) },
    { label: copy.labelGroup, value: groupLabels[field.group] }
  ];
  if (field.format) items.push({ label: copy.labelFormat, value: field.format });
  if (field.alias) items.push({ label: copy.labelAlias, value: field.alias, mono: true });
  if (field.replacedBy) {
    items.push({ label: copy.labelReplacedBy, value: field.replacedBy, mono: true });
  }

  return (
    <li className="py-4">
      <div className="flex flex-wrap items-center gap-2">
        <CopyableValue label={field.name} value={field.name} full />
        {field.common ? <Badge tone="info">{copy.commonBadge}</Badge> : null}
        {field.replacedBy ? <Badge tone="warning">{copy.deprecatedBadge}</Badge> : null}
      </div>
      <p className="mt-1 text-sm text-[#4e5c73]">{field.description}</p>
      <DataList items={items} />
    </li>
  );
}

export function Sep12FieldsResult({ result }: { result: FieldSearchResult }) {
  const { fields, verdict } = result;

  return (
    <div className="space-y-5">
      <Verdict verdict={verdict} />

      <Card>
        <CardHeader>
          <CardTitle>
            {copy.resultTitle}: {formatCount(fields.length)}
          </CardTitle>
        </CardHeader>
        <ul className="divide-y divide-[#c7d6e8]">
          {fields.map((field) => (
            <FieldEntry key={field.name} field={field} />
          ))}
        </ul>
        {fields.some((field) => field.group === "financial") ? (
          <p className="mt-3 text-xs leading-5 text-[#68758a]">{copy.organizationNote}</p>
        ) : null}
        <p className="mt-3 text-xs leading-5 text-[#68758a]">{copy.source(SEP9_VERSION)}</p>
      </Card>

      <StatusMessage
        type="info"
        title={copy.authorityTitle}
        description={copy.authorityDescription}
      />
    </div>
  );
}
