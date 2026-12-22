import { describe, expect, it } from "vitest";
import { renderFeatureSlice } from "@/core/testing/contract";
import { screen } from "@/core/testing/render";
import { Sep12FieldsPanel } from "@/features/sep12-fields/components/Sep12FieldsPanel";
import { copy, errorCopy } from "@/features/sep12-fields/copy";
import { secretSeed } from "@/features/sep12-fields/fixtures/sep12Fields.fixture";

const renderPanel = () => renderFeatureSlice("sep12-fields", <Sep12FieldsPanel />);

type User = ReturnType<typeof renderPanel>["user"];

async function searchFor(user: User, text: string) {
  await user.click(screen.getByLabelText(copy.queryLabel));
  if (text) await user.paste(text);
  await user.click(screen.getByRole("button", { name: copy.submit }));
}

describe("Sep12FieldsPanel", () => {
  it("starts empty, shows loading, then the field with its type and format", async () => {
    const slice = renderPanel();
    slice.expectEmptyState();

    const submitted = searchFor(slice.user, "birth_date");
    await slice.waitForState("loading");
    await submitted;

    expect(await screen.findByText(copy.standardTitle("birth_date"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy birth_date" })).toBeInTheDocument();
    expect(screen.getByText("ISO 8601 date, e.g. 1976-07-04")).toBeInTheDocument();
  });

  it("warns that a near-miss name is not standard", async () => {
    const { user } = renderPanel();
    await searchFor(user, "firstName");

    expect(await screen.findByText(copy.nearMissTitle("firstName"))).toBeInTheDocument();
    expect(screen.getByText(copy.nearMissDescription("first_name"))).toBeInTheDocument();
  });

  it("lists everything for an empty search and says who decides", async () => {
    const { user } = renderPanel();
    await searchFor(user, "");

    expect(await screen.findByText(`${copy.resultTitle}: 76 fields`)).toBeInTheDocument();
    expect(screen.getByText(copy.authorityTitle)).toBeInTheDocument();
  });

  it("applies both filters", async () => {
    const { user } = renderPanel();
    await user.selectOptions(screen.getByLabelText(copy.groupLabel), "financial");
    await user.click(screen.getByLabelText(copy.commonLabel));
    await searchFor(user, "");

    expect(await screen.findByText(`${copy.resultTitle}: 2 fields`)).toBeInTheDocument();
  });

  it("says when nothing matches", async () => {
    const slice = renderPanel();
    await searchFor(slice.user, "favourite_colour");
    await slice.waitForState("error");
    expect(screen.getByText(errorCopy.no_match.description)).toBeInTheDocument();
  });

  it("clears a secret key and never shows it", async () => {
    const { container, user } = renderPanel();
    await searchFor(user, secretSeed);

    expect(await screen.findByText(errorCopy.secret_key_rejected.title)).toBeInTheDocument();
    expect(screen.getByLabelText<HTMLInputElement>(copy.queryLabel).value).toBe("");
    expect(container.innerHTML).not.toContain(secretSeed);
  });
});
