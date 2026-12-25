import { Braces } from "lucide-react";
import type { FeatureManifest } from "@/core/registry/types";

export const manifest: FeatureManifest = {
  slug: "scval-codec",
  title: "ScVal Encoder & Decoder",
  description:
    "Turn a base64 ScVal into readable JSON and back, covering nested maps and vectors, addresses, errors and integers up to 256 bits without losing a digit.",
  character: "An interpreter who repeats every number back, digit by digit.",
  category: "soroban",
  status: "working",
  icon: Braces,
  networks: [],
  offline: true,
  keywords: ["scval", "soroban", "xdr", "base64", "json", "encode", "decode", "i128", "u256", "map", "vec"]
};
