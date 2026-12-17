// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createPlaceholderNode } from "@/components/ui/template-badge-editor";

describe("createPlaceholderNode", () => {
  it("renders markup in the placeholder as literal text", () => {
    const payload = 'Enter <img src=x onerror="window.__hit=1"> value';

    const node = createPlaceholderNode(payload);

    expect(node.textContent).toBe(payload);
    expect(node.querySelector("img")).toBeNull();
    expect(node.childNodes).toHaveLength(1);
    expect(node.firstChild?.nodeType).toBe(Node.TEXT_NODE);
  });

  it("keeps the muted placeholder styling", () => {
    const node = createPlaceholderNode("Enter uint256 value");

    expect(node.tagName).toBe("SPAN");
    expect(node.className).toBe("text-muted-foreground pointer-events-none");
    expect(node.textContent).toBe("Enter uint256 value");
  });

  it("is empty when no placeholder is given", () => {
    expect(createPlaceholderNode(undefined).textContent).toBe("");
  });
});
