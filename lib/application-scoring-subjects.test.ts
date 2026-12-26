import { describe, expect, it } from "vitest";

import {
  resolveScoringCategorySubjects,
  scorecardSubjectName,
} from "./application-scoring-subjects";

describe("application scoring subjects", () => {
  it("formats individual performing categories as name, pronouns, and role", () => {
    const subjects = resolveScoringCategorySubjects({
      application: {
        form_data: {
          leading_actress_name: "Jordan Smith",
          leading_actress_pronouns: "She/Her",
          leading_actress_role: "Fantine",
          supporting_performer_a_name: "Avery Jones",
          supporting_performer_a_pronouns: "They/Them",
          supporting_performer_a_role: "Thenardier",
          featured_performer_name: "Morgan Lee",
          featured_performer_pronouns: "He/Him",
          featured_performer_role: "Gavroche",
        },
        archived_payload: {},
      },
      questions: [],
      answers: [],
    });

    expect(subjects.leading_actress).toBe(
      "Jordan Smith | She/Her | Fantine",
    );
    expect(subjects.supporting_performer_a).toBe(
      "Avery Jones | They/Them | Thenardier",
    );
    expect(subjects.featured_performer).toBe(
      "Morgan Lee | He/Him | Gavroche",
    );
  });

  it("keeps the student name when an application has no role value", () => {
    const subjects = resolveScoringCategorySubjects({
      application: {
        form_data: { leading_actor_name: "Taylor Green" },
        archived_payload: {},
      },
      questions: [],
      answers: [],
    });

    expect(subjects.leading_actor).toBe(
      "Taylor Green | Not provided | Not provided",
    );
  });

  it("matches imported Acceptd question keys for the candidate fields", () => {
    const subjects = resolveScoringCategorySubjects({
      application: { form_data: {}, archived_payload: {} },
      questions: [
        {
          id: "name-question",
          question_key: "acceptd_c347_leading_actress_name",
          label: "Leading Actress Name",
          source_label: null,
        },
        {
          id: "pronouns-question",
          question_key: "acceptd_c351_leading_actress_pronouns",
          label: "Leading Actress Pronouns",
          source_label: null,
        },
        {
          id: "role-question",
          question_key: "acceptd_c352_leading_actress_role",
          label: "Leading Actress Role",
          source_label: null,
        },
      ] as never,
      answers: [
        { question_id: "name-question", value: "Mia DeMartino" },
        { question_id: "pronouns-question", value: "She/Her" },
        { question_id: "role-question", value: "Eurydice" },
      ] as never,
    });

    expect(subjects.leading_actress).toBe(
      "Mia DeMartino | She/Her | Eurydice",
    );
  });

  it("distinguishes the imported director from other roles in any answer order", () => {
    const questions = [
      { id: "music", label: "Music Director Name" },
      { id: "tech", label: "Technical Director Name" },
      { id: "director", label: "Director Name" },
    ] as never;
    const answers = [
      { question_id: "music", value: "Music Lead" },
      { question_id: "tech", value: "Technical Lead" },
      { question_id: "director", value: "Production Lead" },
    ];

    for (const orderedAnswers of [answers, [...answers].reverse()]) {
      const subjects = resolveScoringCategorySubjects({
        application: { form_data: {}, archived_payload: {} },
        questions,
        answers: orderedAnswers as never,
      });

      expect(subjects.direction).toBe("Production Lead");
      expect(subjects.music_direction).toBe("Music Lead");
      expect(subjects.technical_execution).toBe("Technical Director: Technical Lead");
    }
  });

  it("uses the exact director question in archived Acceptd keys without matching other directors", () => {
    const archivedPayload = {
      acceptd_c269_music_director_name: "Music Lead",
      acceptd_c270_technical_director_name: "Technical Lead",
    };
    const resolveDirection = (archived_payload: Record<string, string>) =>
      resolveScoringCategorySubjects({
        application: { form_data: {}, archived_payload },
        questions: [],
        answers: [],
      }).direction;

    expect(resolveDirection(archivedPayload)).toBe("");
    expect(resolveDirection({
      ...archivedPayload,
      acceptd_c268_director_name: "Production Lead",
    })).toBe("Production Lead");
  });

  it("prefers an explicit live director over an archived one", () => {
    expect(resolveScoringCategorySubjects({
      application: {
        form_data: { production_director_name: "Current Director" },
        archived_payload: { acceptd_c268_director_name: "Earlier Director" },
      },
      questions: [],
      answers: [],
    }).direction).toBe("Current Director");
  });

  it("never displays stale scorecard metadata for Direction", () => {
    expect(scorecardSubjectName("direction", "Production Lead", "Music Lead"))
      .toBe("Production Lead");
    expect(scorecardSubjectName("direction", "", "Music Lead")).toBe("");
    expect(scorecardSubjectName("music_direction", "", "Music Lead")).toBe("Music Lead");
  });
});
