import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import {
  categoryCommentDraftRowChanged,
  saveCriterionDraftChanges,
  scoreDraftRowChanged,
  type ExistingScoreDraftRow,
} from "./adjudication-scorecard-draft";

describe("scorecard draft change detection", () => {
  it("does not rewrite an unchanged score and observation", () => {
    expect(
      scoreDraftRowChanged(
        { criterion_id: "criterion-1", observation: "Good detail", score: 8 },
        { criterion_id: "criterion-1", observation: "Good detail", score: 8 },
      ),
    ).toBe(false);
  });

  it("detects a changed observation", () => {
    expect(
      scoreDraftRowChanged(
        { criterion_id: "criterion-1", observation: "Earlier note", score: 8 },
        { criterion_id: "criterion-1", observation: "Updated note", score: 8 },
      ),
    ).toBe(true);
  });

  it("does not compare fields the current role cannot edit", () => {
    expect(
      scoreDraftRowChanged(
        { criterion_id: "criterion-1", observation: "Panel note", score: 8 },
        { criterion_id: "criterion-1", score: 8 },
      ),
    ).toBe(false);
  });

  it("does not rewrite an unchanged category comment", () => {
    const existing = {
      category_id: "category-1",
      subject_name: "Jordan Lee",
      is_applicable: true,
      is_eligible: true,
      not_applicable_reason: null,
      score_range_min: 7,
      score_range_max: 9,
      private_notes: "Existing note",
    };

    expect(categoryCommentDraftRowChanged(existing, existing)).toBe(false);
  });

  it("preserves private notes when the current role cannot edit them", () => {
    expect(
      categoryCommentDraftRowChanged(
        {
          category_id: "category-1",
          subject_name: null,
          is_applicable: true,
          is_eligible: true,
          not_applicable_reason: null,
          score_range_min: 7,
          score_range_max: 9,
          private_notes: "Panel note",
        },
        {
          category_id: "category-1",
          subject_name: null,
          is_applicable: true,
          is_eligible: true,
          not_applicable_reason: null,
          score_range_min: 7,
          score_range_max: 9,
        },
      ),
    ).toBe(false);
  });
});

function draftStore(initial: ExistingScoreDraftRow[]) {
  const stored = new Map(initial.map((row) => [row.criterion_id, { ...row }]));
  const requests: string[][] = [];
  const supabase = createClient("https://example.test", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe("/rest/v1/adjudication_scores");
        expect(init?.method).toBe("POST");
        expect(url.searchParams.get("on_conflict")).toBe("scorecard_id,criterion_id");
        const columns = (url.searchParams.get("columns") ?? "")
          .split(",")
          .map((column) => column.replaceAll('"', ""));
        const fields = columns.filter((column) =>
          column === "score" || column === "observation",
        );
        requests.push(fields);

        // Match the Data API's bulk behavior: a selected column omitted from
        // any individual row becomes NULL for that row.
        for (const inputRow of JSON.parse(String(init?.body))) {
          const criterion = inputRow.criterion_id;
          const row = stored.get(criterion) ?? {
            criterion_id: criterion,
            score: null,
            observation: null,
          };
          if (fields.includes("score")) row.score = inputRow.score ?? null;
          if (fields.includes("observation")) {
            row.observation = inputRow.observation ?? null;
          }
          stored.set(criterion, row);
        }
        return new Response(null, { status: 201 });
      },
    },
  });

  return { supabase, stored, requests };
}

describe("criterion draft database writes", () => {
  it("preserves saved comments and scores when a single autosave edits different fields", async () => {
    const initial = [
      { criterion_id: "scored", observation: "Keep this comment", score: null },
      { criterion_id: "commented", observation: "Old comment", score: 8 },
      { criterion_id: "both", observation: "First draft", score: 7 },
    ];
    const { supabase, stored, requests } = draftStore(initial);

    await saveCriterionDraftChanges(
      supabase,
      new Map(initial.map((row) => [row.criterion_id, row])),
      [
        { scorecard_id: "draft", criterion_id: "scored", score: 8.25 },
        { scorecard_id: "draft", criterion_id: "commented", observation: "New comment" },
        { scorecard_id: "draft", criterion_id: "both", score: 7.5, observation: "Second draft" },
      ],
    );

    expect(requests).toEqual([["score"], ["observation"]]);
    expect([...stored.values()]).toEqual([
      { criterion_id: "scored", observation: "Keep this comment", score: 8.25 },
      { criterion_id: "commented", observation: "New comment", score: 8 },
      { criterion_id: "both", observation: "Second draft", score: 7.5 },
    ]);
  });

  it("can create or explicitly clear a field without touching the other field", async () => {
    const initial = { criterion_id: "existing", observation: "Remove this", score: 9 };
    const { supabase, stored, requests } = draftStore([initial]);

    await saveCriterionDraftChanges(supabase, new Map([["existing", initial]]), [
      { scorecard_id: "draft", criterion_id: "existing", observation: null, score: 9 },
      { scorecard_id: "draft", criterion_id: "new", observation: "First comment" },
    ]);

    expect(requests).toEqual([["observation"]]);
    expect(stored.get("existing")).toEqual({ ...initial, observation: null });
    expect(stored.get("new")).toEqual({
      criterion_id: "new", observation: "First comment", score: null,
    });
  });
});
