import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Direction } from "./components/Direction";

describe("Direction", () => {
  it("is read as 'English to Nederlands', and draws the arrow instead of using a character", () => {
    const { container } = render(<Direction from="English" to="Nederlands" />);
    expect(screen.getByText("English to Nederlands")).toBeInTheDocument();
    // What is seen is hidden from screen readers, so they do not read the words twice.
    const visual = container.querySelector(".direction-visual")!;
    expect(visual).toHaveAttribute("aria-hidden", "true");
    expect(visual.querySelector("svg")).not.toBeNull();
    expect(container.textContent).not.toContain("→");
  });
});
