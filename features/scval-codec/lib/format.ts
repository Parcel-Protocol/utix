import type { ScValJson } from "@/features/scval-codec/types";

/**
 * Characters that render as nothing or reorder the text around them. JSON
 * leaves them alone, but here they would misrepresent the value on screen.
 */
function isDeceptive(code: number): boolean {
  return (
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/** Pretty-printed JSON that still parses back to exactly the same value. */
export function formatJson(json: ScValJson): string {
  let output = "";
  for (const character of JSON.stringify(json, null, 2)) {
    const code = character.charCodeAt(0);
    output += isDeceptive(code) ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }
  return output;
}

export function formatBytes(count: number): string {
  return count === 1 ? "1 byte" : `${count} bytes`;
}
