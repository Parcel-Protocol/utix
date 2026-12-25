import { Card, CardHeader, CardTitle } from "@/core/ui/Card";
import { CodeBlock } from "@/core/ui/CodeBlock";
import { CopyableValue } from "@/core/ui/CopyableValue";
import { DataList } from "@/core/ui/DataList";
import { copy } from "@/features/scval-codec/copy";
import { formatBytes, formatJson } from "@/features/scval-codec/lib/format";
import type { ScvalCodecResult as ScvalCodecResultValue } from "@/features/scval-codec/types";

export function ScvalCodecResult({ result }: { result: ScvalCodecResultValue }) {
  const json = formatJson(result.json);

  const jsonCard = (
    <Card key="json">
      <CardHeader>
        <CardTitle>{copy.resultJson}</CardTitle>
      </CardHeader>
      <CodeBlock>{json}</CodeBlock>
      <CopyableValue label={copy.copyJson} value={json} className="mt-3" />
    </Card>
  );

  const base64Card = (
    <Card key="base64">
      <CardHeader>
        <CardTitle>{copy.resultBase64}</CardTitle>
      </CardHeader>
      <DataList
        items={[
          { label: copy.labelType, value: result.json.type, mono: true },
          { label: copy.labelSize, value: formatBytes(result.byteLength) },
          {
            label: copy.resultBase64,
            value: <CopyableValue label={copy.copyBase64} value={result.base64} visible={16} />
          }
        ]}
      />
      {result.direction === "encode" ? (
        <p className="mt-3 text-xs leading-5 text-[#68758a]">{copy.mapOrderNote}</p>
      ) : null}
    </Card>
  );

  // The converted side comes first: it is what the user asked for.
  return (
    <div className="space-y-5">
      {result.direction === "decode" ? [jsonCard, base64Card] : [base64Card, jsonCard]}
    </div>
  );
}
