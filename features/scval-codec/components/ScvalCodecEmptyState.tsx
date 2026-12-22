import { Braces } from "lucide-react";
import { EmptyState } from "@/core/ui/EmptyState";
import { copy } from "@/features/scval-codec/copy";

export function ScvalCodecEmptyState() {
  return <EmptyState icon={Braces} title={copy.emptyTitle} description={copy.emptyDescription} />;
}
