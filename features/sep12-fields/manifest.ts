import { IdCard } from "lucide-react";
import type { FeatureManifest } from "@/core/registry/types";

export const manifest: FeatureManifest = {
  slug: "sep12-fields",
  title: "SEP-12 KYC Field Reference",
  description:
    "Search every standard SEP-9 field name anchors use for SEP-12 KYC, with its type, format and how often it is asked for, and catch near-miss names.",
  character: "A registrar who knows that firstName and first_name are not the same person.",
  category: "standards",
  status: "working",
  icon: IdCard,
  networks: [],
  offline: true,
  keywords: ["sep-12", "sep-9", "sep12", "sep9", "kyc", "anchor", "customer", "fields", "aml"]
};
