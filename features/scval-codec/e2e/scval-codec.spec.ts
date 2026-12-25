export const spec = {
  route: "/tools/scval-codec",
  steps: [
    { action: "visit", target: "/tools/scval-codec" },
    { action: "expect", target: "heading", value: "ScVal Encoder & Decoder" },
    { action: "expect", target: "text", value: "Nothing converted yet" },

    // Decode the built-in example.
    { action: "click", target: "Use an example" },
    { action: "click", target: "Convert" },
    { action: "expect", target: "text", value: "Readable JSON" },
    { action: "expect", target: "text", value: "170141183460469231731687303715884105727" },
    { action: "expect", target: "button", value: "Copy JSON" },

    // Encode the same value back.
    { action: "select", target: "Convert", value: "JSON to base64 ScVal" },
    { action: "click", target: "Use an example" },
    { action: "click", target: "Convert" },
    { action: "expect", target: "button", value: "Copy base64 ScVal" },

    // An integer too large for its type is refused, not wrapped.
    { action: "fill", target: "Tagged JSON", value: '{"type":"u32","value":4294967296}' },
    { action: "click", target: "Convert" },
    { action: "expect", target: "alert", value: "That integer does not fit its type" },

    { action: "expectNoRequest", target: "network" }
  ]
} as const;
