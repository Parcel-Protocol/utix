import { describe, it } from "vitest";
import { expectNoAxeViolations } from "@/core/testing/axe";
import { renderFeature, screen } from "@/core/testing/render";
import { Sep12FieldsPanel } from "@/features/sep12-fields/components/Sep12FieldsPanel";
import { copy } from "@/features/sep12-fields/copy";

async function searchFor(text: string) {
  const { container, user } = renderFeature(<Sep12FieldsPanel />);
  await user.click(screen.getByLabelText(copy.queryLabel));
  await user.paste(text);
  await user.click(screen.getByRole("button", { name: copy.submit }));
  return container;
}

describe("Sep12FieldsPanel accessibility", () => {
  it("has no violations before use", async () => {
    const { container } = renderFeature(<Sep12FieldsPanel />);
    await expectNoAxeViolations(container);
  });

  it("has no violations with results and a warning on screen", async () => {
    const container = await searchFor("firstName");
    await screen.findByText(copy.nearMissTitle("firstName"));
    await expectNoAxeViolations(container);
  });

  it("has no violations while showing an error", async () => {
    const container = await searchFor("favourite_colour");
    await screen.findByRole("alert");
    await expectNoAxeViolations(container);
  });
});
