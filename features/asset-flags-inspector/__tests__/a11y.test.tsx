import { describe, expect, it } from "vitest";
import { renderFeature, screen, within } from "@/core/testing/render";
import { expectNoAxeViolations } from "@/core/testing/axe";
import { AssetFlagsInspectorPanel } from "@/features/asset-flags-inspector/components/AssetFlagsInspectorPanel";
import { AssetFlagsInspectorResult } from "@/features/asset-flags-inspector/components/AssetFlagsInspectorResult";
import { immutableIssuerFixture } from "@/features/asset-flags-inspector/fixtures/assetFlagsInspector.fixture";

describe("AssetFlagsInspectorPanel accessibility (#595)", () => {
  it("has no WCAG A/AA violations in its initial state", async () => {
    const { container } = renderFeature(<AssetFlagsInspectorPanel />);
    await expectNoAxeViolations(container);
  });

  it("keeps the dense authorization table accessible with populated results", async () => {
    const { container } = renderFeature(
      <AssetFlagsInspectorResult result={immutableIssuerFixture} />
    );
    const table = screen.getByRole("table", {
      name: `Authorization flags for issuer ${immutableIssuerFixture.issuerId}`
    });

    expect(within(table).getAllByRole("columnheader")).toHaveLength(3);
    expect(within(table).getAllByRole("rowheader")).toHaveLength(4);
    await expectNoAxeViolations(container);
  });
});
