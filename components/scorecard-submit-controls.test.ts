import { describe, expect, it, vi } from "vitest";

import type { ScoringCategory, ScoringCriterion } from "@/lib/types";
import { evaluateScorecardCompletion } from "./scorecard-submit-controls";

vi.mock("@/app/portal/adjudication/[id]/actions", () => ({}));

const technicalExecution: ScoringCategory = {
  id: "technical",
  rubric_id: "rubric",
  category_key: "technical_execution",
  title: "Technical Execution",
  description: null,
  guidance: null,
  subject_label: "Name of Technical Director or Stage Manager",
  sort_order: 1,
  required: true,
  allow_not_applicable: false,
  active: true,
  created_at: "",
  updated_at: "",
};

const criterion: ScoringCriterion = {
  id: "transitions",
  category_id: technicalExecution.id,
  criterion_key: "transitions",
  title: "Stage transitions",
  description: null,
  weight: 1,
  sort_order: 1,
  active: true,
  created_at: "",
  updated_at: "",
};

function completedPanelFields() {
  const form = new FormData();
  form.set("category_decision_finalized_technical", "1");
  form.set("score_range_start_technical", "7.75");
  form.set("score_transitions", "8.5");
  form.set("observation_transitions", "Scene changes were well coordinated.");
  return form;
}

describe("scorecard submission readiness", () => {
  it.each([undefined, ""])("allows submission with application name %j", (name) => {
    const form = completedPanelFields();
    if (name !== undefined) form.set("subject_name_technical", name);

    expect(evaluateScorecardCompletion(form, [technicalExecution], [criterion], true, false))
      .toEqual({ complete: true, missingCount: 0, reasons: [] });
  });

  it("still requires the panel's score, comment, and approval", () => {
    const form = completedPanelFields();
    form.set("category_decision_finalized_technical", "0");
    form.delete("score_transitions");
    form.delete("observation_transitions");

    expect(evaluateScorecardCompletion(form, [technicalExecution], [criterion], true, false))
      .toEqual({
        complete: false,
        missingCount: 3,
        reasons: [
          "Technical Execution: eligibility and two-point range approval is pending.",
          "Technical Execution: 1 criterion score is missing.",
          "Technical Execution: 1 criterion comment is missing.",
        ],
      });
  });
});
