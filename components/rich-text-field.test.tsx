import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RichTextField } from "@/components/rich-text-field";

describe("RichTextField", () => {
  it("identifies its named field for scorecard autosave", () => {
    const html = renderToString(
      <RichTextField
        id="observation-1"
        label="Observation"
        name="observation_criterion-id"
      />,
    );

    expect(html).toContain(
      'data-scorecard-field-name="observation_criterion-id"',
    );
  });
});
