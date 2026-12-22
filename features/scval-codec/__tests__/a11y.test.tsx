import { describe, it } from "vitest";
import { expectNoAxeViolations } from "@/core/testing/axe";
import { renderFeature, screen } from "@/core/testing/render";
import { ScvalCodecPanel } from "@/features/scval-codec/components/ScvalCodecPanel";
import { copy } from "@/features/scval-codec/copy";

describe("ScvalCodecPanel accessibility", () => {
  it("has no violations before use", async () => {
    const { container } = renderFeature(<ScvalCodecPanel />);
    await expectNoAxeViolations(container);
  });

  it("has no violations with a result on screen", async () => {
    const { container, user } = renderFeature(<ScvalCodecPanel />);
    await user.click(screen.getByRole("button", { name: copy.example }));
    await user.click(screen.getByRole("button", { name: copy.submit }));
    await screen.findByText(copy.resultJson);
    await expectNoAxeViolations(container);
  });

  it("has no violations while showing an error", async () => {
    const { container, user } = renderFeature(<ScvalCodecPanel />);
    await user.click(screen.getByRole("button", { name: copy.submit }));
    await screen.findByRole("alert");
    await expectNoAxeViolations(container);
  });
});
