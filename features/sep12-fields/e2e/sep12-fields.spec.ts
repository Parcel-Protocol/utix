export const spec = {
  route: "/tools/sep12-fields",
  steps: [
    { action: "visit", target: "/tools/sep12-fields" },
    { action: "expect", target: "heading", value: "SEP-12 KYC Field Reference" },
    { action: "expect", target: "text", value: "No search yet" },

    // A standard name is confirmed, with its type and format.
    { action: "fill", target: "Field name or description", value: "birth_date" },
    { action: "click", target: "Search fields" },
    { action: "expect", target: "status", value: "birth_date is a standard field name" },
    { action: "expect", target: "button", value: "Copy birth_date" },

    // A near miss is called out instead of quietly matching.
    { action: "fill", target: "Field name or description", value: "firstName" },
    { action: "click", target: "Search fields" },
    { action: "expect", target: "status", value: "firstName is not a standard field name" },

    // An unknown name explains where to look next.
    { action: "fill", target: "Field name or description", value: "favourite_colour" },
    { action: "click", target: "Search fields" },
    { action: "expect", target: "alert", value: "No standard field matches" },

    { action: "expectNoRequest", target: "network" }
  ]
} as const;
