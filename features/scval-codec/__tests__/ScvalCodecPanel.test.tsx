import { describe, expect, it } from "vitest";
import { renderFeatureSlice } from "@/core/testing/contract";
import { screen } from "@/core/testing/render";
import { ScvalCodecPanel } from "@/features/scval-codec/components/ScvalCodecPanel";
import { copy, errorCopy } from "@/features/scval-codec/copy";
import { accountId, secretSeed } from "@/features/scval-codec/fixtures/scvalCodec.fixture";
import { exampleBase64 } from "@/features/scval-codec/lib/example";

const renderPanel = () => renderFeatureSlice("scval-codec", <ScvalCodecPanel />);

type User = ReturnType<typeof renderPanel>["user"];

async function convert(user: User, label: string, text: string) {
  await user.click(screen.getByLabelText(label));
  await user.paste(text);
  await user.click(screen.getByRole("button", { name: copy.submit }));
}

describe("ScvalCodecPanel", () => {
  it("starts empty, shows loading, then decodes the example", async () => {
    const slice = renderPanel();
    slice.expectEmptyState();

    await slice.user.click(screen.getByRole("button", { name: copy.example }));
    const submitted = slice.user.click(screen.getByRole("button", { name: copy.submit }));
    await slice.waitForState("loading");
    await submitted;

    expect(await screen.findByText(copy.resultJson)).toBeInTheDocument();
    expect(slice.container.textContent).toContain("170141183460469231731687303715884105727");
  });

  it("encodes JSON and shows the bytes first", async () => {
    const { user } = renderPanel();
    await user.selectOptions(screen.getByLabelText(copy.directionLabel), "encode");
    await user.click(screen.getByRole("button", { name: copy.example }));
    await user.click(screen.getByRole("button", { name: copy.submit }));

    expect(await screen.findByTitle(exampleBase64)).toBeInTheDocument();
    expect(screen.getByText(copy.mapOrderNote)).toBeInTheDocument();
  });

  it("says what is wrong and where", async () => {
    const slice = renderPanel();
    await slice.user.selectOptions(screen.getByLabelText(copy.directionLabel), "encode");
    await convert(slice.user, copy.jsonLabel, '{"type":"vec","value":[{"type":"address","value":"G1"}]}');

    await slice.waitForState("error");
    expect(screen.getByText(errorCopy.invalid_value.title)).toBeInTheDocument();
    expect(screen.getByText("$.value[0].value")).toBeInTheDocument();
  });

  it("clears a secret key and never shows it", async () => {
    const { container, user } = renderPanel();
    await convert(user, copy.base64Label, secretSeed);

    expect(await screen.findByText(errorCopy.secret_key_rejected.title)).toBeInTheDocument();
    expect(screen.getByLabelText<HTMLTextAreaElement>(copy.base64Label).value).toBe("");
    expect(container.innerHTML).not.toContain(secretSeed);
  });

  it("accepts a public address", async () => {
    const { container, user } = renderPanel();
    await user.selectOptions(screen.getByLabelText(copy.directionLabel), "encode");
    await convert(user, copy.jsonLabel, `{"type":"address","value":"${accountId}"}`);
    await screen.findByText(copy.resultJson);
    expect(container.textContent).toContain(accountId);
  });

  it("clears the field and the result when the direction changes", async () => {
    const slice = renderPanel();
    await slice.user.click(screen.getByRole("button", { name: copy.example }));
    await slice.user.click(screen.getByRole("button", { name: copy.submit }));
    await screen.findByText(copy.resultJson);

    await slice.user.selectOptions(screen.getByLabelText(copy.directionLabel), "encode");
    slice.expectEmptyState();
    expect(screen.getByLabelText<HTMLTextAreaElement>(copy.jsonLabel).value).toBe("");
  });
});
