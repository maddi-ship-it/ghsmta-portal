"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";

import {
  applyPromptTemplate,
  buildCommentContext,
  extractOpenAIText,
  isQuarterPointScore,
} from "@/lib/adjudication";
import { categoryBelongsToApplicationRubric } from "@/lib/application-rubric";
import { resolveScoringCategorySubjects } from "@/lib/application-scoring-subjects";
import { queuePanelReviewForOwnersIfReady } from "@/lib/adjudication-owner-review";
import {
  calculateOverallProductionScore,
  OVERALL_PRODUCTION_CATEGORY_KEY,
  scorecardCategoryLabel,
} from "@/lib/adjudication-overall-score";
import {
  ADJUDICATION_PANEL_CHAT_CHANNEL_TYPE,
  ADJUDICATION_SCHOOL_CHAT_CHANNEL_TYPE,
  buildAdjudicationReleaseAnnouncement,
  buildAdjudicationRereleaseAnnouncement,
  mergeReleasedFeedback,
} from "@/lib/adjudication-release";
import {
  canCompleteAdjudication,
  outstandingAssignedFinalComments,
} from "@/lib/adjudication-completion";
import {
  activeAdjudicatorAssignmentIds,
  allScorecardsSubmittedPanelAnnouncement,
  scorecardSubmittedOwnerNotificationBody,
  scorecardSubmissionMilestoneId,
  scorecardSubmissionOwnerNotificationId,
  submittedAdjudicatorScorecards,
  type ScorecardNotificationAssignment,
  type ScorecardNotificationProfile,
  type ScorecardNotificationScorecard,
} from "@/lib/adjudication-scorecard-notifications";
import {
  categoryCommentDraftRowChanged,
  scoreDraftRowChanged,
  type ExistingCategoryCommentDraftRow,
  type ExistingScoreDraftRow,
  type NextCategoryCommentDraftRow,
  type NextScoreDraftRow,
} from "@/lib/adjudication-scorecard-draft";
import { categoryDecisionApprovedForUser } from "@/lib/adjudication-category-decisions";
import { isValidTwoPointRange } from "@/lib/adjudication-ranges";
import { requireProfile } from "@/lib/auth";
import { loadBillingApplicationDetails } from "@/lib/billing/application-details";
import {
  PORTAL_ALL_SCORECARDS_SUBMITTED_SUBJECT,
  PORTAL_FINAL_COMMENTS_READY_SUBJECT,
} from "@/lib/chat/portal-authored";
import {
  activePanelMemberUserIds,
  finalCommentsReadyAnnouncement,
  isAssignedPanelNarrativeReviewer,
  panelNarrativeSourceAssignmentIds,
  resolveGeneratedNarrativeFinal,
  resolveOwnerPanelNarrativeApproval,
  shouldRefreshGeneratedNarrative,
} from "@/lib/panel-narrative";
import {
  buildScoringGuideContext,
  calculateLivePanelCategoryAverage,
  resolvePanelCommentScoringContext,
} from "@/lib/panel-comment-context";
import { resolvePanelCommentModel } from "@/lib/panel-comment-model";
import { resolvePanelAveragePolicy } from "@/lib/panel-average-policy";
import { OPENAI_REASONING_EFFORT } from "@/lib/openai-model";
import {
  parseOpenAIResponseUsage,
  recordAiRequestUsage,
} from "@/lib/openai-usage";
import { logEvent } from "@/lib/observability";
import { richTextHasContent, sanitizeRichTextHtml } from "@/lib/rich-text";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type {
  AdjudicationCategoryComment,
  AdjudicationScore,
  AdjudicationScorecard,
  AdjudicatorAssignment,
  AiPromptTemplate,
  Application,
  ApplicationAnswer,
  ApplicationQuestion,
  AwardCycle,
  ReleasedFeedbackSummary,
  ScoringCategory,
  ScoringCriterion,
  ScoringRubric,
  ScoringScaleLevel,
  Profile,
} from "@/lib/types";

function formText(formData: FormData, name: string) {
  return String(formData.get(name) ?? "").trim();
}

function changedScorecardFields(formData: FormData) {
  const raw = formText(formData, "_scorecard_changed_fields");
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return new Set(
      parsed.filter(
        (fieldName): fieldName is string =>
          typeof fieldName === "string" && fieldName.length > 0,
      ),
    );
  } catch {
    return null;
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const AUTOMATIC_PANEL_COMMENT_GENERATION_ENABLED =
  process.env.AUTOMATIC_PANEL_COMMENT_GENERATION_ENABLED === "true";

type PersistScorecardResult = {
  missing: string[];
  submitted: boolean;
  savedAt: string;
  savedBy: string;
  scorecardId: string;
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Unable to save the scorecard.";
}

async function announceAdjudicationRelease({
  applicationId,
  authorId,
  releaseScores,
  releaseComments,
  releasedCommentTitles = [],
  rerelease = false,
}: {
  applicationId: string;
  authorId: string;
  releaseScores: boolean;
  releaseComments: boolean;
  releasedCommentTitles?: string[];
  rerelease?: boolean;
}) {
  const admin = createAdminClient();
  const [applicationResult, channelResult] = await Promise.all([
    admin
      .from("applications")
      .select("school_name,production_title")
      .eq("id", applicationId)
      .maybeSingle(),
    admin
      .from("chat_channels")
      .select("id")
      .eq("application_id", applicationId)
      .eq("channel_type", ADJUDICATION_SCHOOL_CHAT_CHANNEL_TYPE)
      .eq("active", true)
      .limit(1)
      .maybeSingle(),
  ]);

  if (applicationResult.error || channelResult.error) {
    logEvent("warn", "adjudication.release_school_channel_lookup_failed", {
      applicationId,
      authorId,
      applicationError: applicationResult.error?.message,
      channelError: channelResult.error?.message,
    });
    return false;
  }

  if (!applicationResult.data || !channelResult.data) {
    logEvent("warn", "adjudication.release_school_channel_missing", {
      applicationId,
      authorId,
      applicationFound: Boolean(applicationResult.data),
      channelFound: Boolean(channelResult.data),
    });
    return false;
  }

  const announcement = rerelease
    ? buildAdjudicationRereleaseAnnouncement({
        schoolName: applicationResult.data.school_name,
        productionTitle: applicationResult.data.production_title,
        updatedCommentTitles: releasedCommentTitles,
      })
    : buildAdjudicationReleaseAnnouncement({
        schoolName: applicationResult.data.school_name,
        productionTitle: applicationResult.data.production_title,
        releaseScores,
        releaseComments,
        releasedCommentTitles,
      });
  const { error: postError } = await admin.from("chat_posts").insert({
    channel_id: channelResult.data.id,
    author_id: authorId,
    subject: announcement.subject,
    body: announcement.body,
  });

  if (postError) {
    logEvent("warn", "adjudication.release_school_channel_post_failed", {
      applicationId,
      authorId,
      message: postError.message,
    });
    return false;
  }

  revalidatePath("/portal/chat");
  return true;
}

async function notifyScorecardSubmission({
  applicationId,
  scorecardId,
  submittedAt,
  submittedBy,
}: {
  applicationId: string;
  scorecardId: string;
  submittedAt: string;
  submittedBy: string;
}) {
  const admin = createAdminClient();
  const [
    applicationResult,
    ownersResult,
    submitterResult,
    assignmentsResult,
    channelResult,
  ] = await Promise.all([
    admin
      .from("applications")
      .select("school_name,production_title")
      .eq("id", applicationId)
      .maybeSingle(),
    admin
      .from("profiles")
      .select("id")
      .eq("role", "owner")
      .eq("active", true),
    admin
      .from("profiles")
      .select("full_name")
      .eq("id", submittedBy)
      .maybeSingle(),
    admin
      .from("adjudicator_assignments")
      .select(
        "id,adjudicator_user_id,can_score,participant_role,removed_at",
      )
      .eq("application_id", applicationId)
      .is("removed_at", null),
    admin
      .from("chat_channels")
      .select("id")
      .eq("application_id", applicationId)
      .eq("channel_type", ADJUDICATION_PANEL_CHAT_CHANNEL_TYPE)
      .eq("active", true)
      .limit(1)
      .maybeSingle(),
  ]);

  const lookupError =
    applicationResult.error ??
    ownersResult.error ??
    submitterResult.error ??
    assignmentsResult.error;
  if (lookupError || !applicationResult.data) {
    console.error("Unable to prepare scorecard submission notifications.", {
      applicationId,
      scorecardId,
      error: lookupError?.message ?? "Application not found.",
    });
    return;
  }

  const application = applicationResult.data;
  const ownerIds = (ownersResult.data ?? []).map((owner) => owner.id);
  if (ownerIds.length > 0) {
    const adjudicatorName =
      submitterResult.data?.full_name?.trim() || "An adjudicator";
    const { error: ownerNotificationError } = await admin
      .from("user_notifications")
      .insert(
        ownerIds.map((ownerId) => ({
          id: scorecardSubmissionOwnerNotificationId({
            ownerId,
            scorecardId,
            submittedAt,
          }),
          user_id: ownerId,
          notification_type: "adjudicator_scorecard_submitted",
          title: "Adjudicator scorecard submitted",
          body: scorecardSubmittedOwnerNotificationBody({
            adjudicatorName,
            schoolName: application.school_name,
            productionTitle: application.production_title,
          }),
          href: `/portal/adjudication/${applicationId}`,
          related_application_id: applicationId,
        })),
      );
    if (ownerNotificationError && ownerNotificationError.code !== "23505") {
      console.error("Unable to notify Owners about a submitted scorecard.", {
        applicationId,
        scorecardId,
        ownerNotificationError,
      });
    }
  }

  const assignments = (assignmentsResult.data ??
    []) as ScorecardNotificationAssignment[];
  const panelUserIds = [
    ...new Set(
      assignments.map((assignment) => assignment.adjudicator_user_id),
    ),
  ];
  if (panelUserIds.length === 0) return;

  const [profilesResult, scorecardsResult] = await Promise.all([
    admin.from("profiles").select("id,role").in("id", panelUserIds),
    admin
      .from("adjudication_scorecards")
      .select("assignment_id,status,submitted_at")
      .eq("application_id", applicationId),
  ]);
  if (profilesResult.error || scorecardsResult.error) {
    console.error("Unable to check panel scorecard completion.", {
      applicationId,
      profileError: profilesResult.error?.message,
      scorecardError: scorecardsResult.error?.message,
    });
    return;
  }

  const adjudicatorAssignmentIds = activeAdjudicatorAssignmentIds({
    assignments,
    profiles: (profilesResult.data ?? []) as ScorecardNotificationProfile[],
  });
  const submittedScorecards = submittedAdjudicatorScorecards({
    assignmentIds: adjudicatorAssignmentIds,
    scorecards: (scorecardsResult.data ??
      []) as ScorecardNotificationScorecard[],
  });
  if (submittedScorecards.length === 0) return;

  if (channelResult.error || !channelResult.data) {
    console.error(
      "Unable to locate the panel channel after all scorecards were submitted.",
      { applicationId, channelError: channelResult.error?.message },
    );
    return;
  }

  const milestoneId = scorecardSubmissionMilestoneId({
    applicationId,
    scorecards: submittedScorecards,
  });
  const { error: panelPostError } = await admin.from("chat_posts").insert({
    id: milestoneId,
    channel_id: channelResult.data.id,
    author_id: submittedBy,
    subject: PORTAL_ALL_SCORECARDS_SUBMITTED_SUBJECT,
    body: allScorecardsSubmittedPanelAnnouncement({
      schoolName: application.school_name,
      productionTitle: application.production_title,
      adjudicatorCount: adjudicatorAssignmentIds.length,
    }),
  });
  if (panelPostError && panelPostError.code !== "23505") {
    console.error(
      "Unable to announce completed adjudicator scorecards in the panel channel.",
      { applicationId, panelPostError },
    );
  }
}

async function persistAdjudicatorScorecard(
  applicationId: string,
  submit: boolean,
  formData: FormData,
): Promise<PersistScorecardResult> {
  const adjudicator = await requireProfile(["adjudicator", "advisory_member"]);
  const supabase = await createClient();

  const { data: assignment, error: assignmentReadError } = await supabase
    .from("adjudicator_assignments")
    .select("id,can_score,can_comment,removed_at")
    .eq("application_id", applicationId)
    .eq("adjudicator_user_id", adjudicator.id)
    .is("removed_at", null)
    .maybeSingle();

  if (assignmentReadError) {
    throw new Error(assignmentReadError.message);
  }
  if (!assignment || (!assignment.can_score && !assignment.can_comment)) {
    throw new Error("You are not assigned to score or comment on this application.");
  }

  const canScore = Boolean(assignment.can_score);
  const canComment = Boolean(assignment.can_comment);
  const canWriteBigPicture =
    canComment && adjudicator.role === "advisory_member";
  const changedFields = submit ? null : changedScorecardFields(formData);
  const shouldPersistField = (fieldName: string) =>
    changedFields == null || changedFields.has(fieldName);
  const scoreValuesChanged =
    changedFields == null ||
    [...changedFields].some((fieldName) => fieldName.startsWith("score_"));

  const { data: scorecardId, error: scorecardError } = await supabase.rpc(
    "ensure_adjudication_scorecard",
    { p_application_id: applicationId },
  );
  if (scorecardError || !scorecardId) {
    throw new Error(scorecardError?.message ?? "Unable to create the scorecard.");
  }

  const { data: scorecardData, error: cardReadError } = await supabase
    .from("adjudication_scorecards")
    .select("*")
    .eq("id", scorecardId)
    .single();
  if (cardReadError || !scorecardData) throw new Error("Scorecard not found.");
  const scorecard = scorecardData as AdjudicationScorecard;
  if (scorecard.status === "submitted" || scorecard.status === "locked") {
    throw new Error("This scorecard has already been submitted.");
  }

  const { data: rubricData, error: rubricError } = await supabase
    .from("scoring_rubrics")
    .select("score_min, score_max")
    .eq("id", scorecard.rubric_id)
    .single();

  if (rubricError || !rubricData) {
    throw new Error(rubricError?.message ?? "Scoring rubric not found.");
  }

  const scoreMinimum = Number(rubricData.score_min);
  const scoreMaximum = Number(rubricData.score_max);

  const { data: categoryData, error: categoryError } = await supabase
    .from("scoring_categories")
    .select("*")
    .eq("rubric_id", scorecard.rubric_id)
    .eq("active", true)
    .order("sort_order");
  if (categoryError) throw new Error(categoryError.message);
  const categories = (categoryData ?? []) as ScoringCategory[];

  const { data: proposalData, error: proposalError } = await supabase
    .from("adjudication_category_proposals")
    .select("id,category_id,is_eligible,range_min,range_max,status")
    .eq("application_id", applicationId)
    .neq("status", "draft");

  if (proposalError) throw new Error(proposalError.message);

  const proposalIds = (proposalData ?? []).map((proposal) => proposal.id);
  const { data: ownApprovalData, error: ownApprovalError } = proposalIds.length
    ? await supabase
        .from("adjudication_category_approvals")
        .select("proposal_id,response")
        .eq("adjudicator_user_id", adjudicator.id)
        .in("proposal_id", proposalIds)
    : { data: [], error: null };

  if (ownApprovalError) throw new Error(ownApprovalError.message);

  const ownApprovalByProposalId = new Map(
    (ownApprovalData ?? []).map((approval) => [
      approval.proposal_id,
      approval.response,
    ]),
  );

  const { data: scoreabilityData, error: scoreabilityError } = await supabase
    .from("adjudication_category_scoreability")
    .select("category_id,is_scoreable")
    .eq("application_id", applicationId);

  if (scoreabilityError) throw new Error(scoreabilityError.message);

  const unscoreableCategoryIds = new Set(
    (scoreabilityData ?? [])
      .filter((decision) => decision.is_scoreable === false)
      .map((decision) => decision.category_id),
  );

  const officialProposalMap = new Map(
    (proposalData ?? []).map((proposal) => [proposal.category_id, proposal]),
  );

  const categoryIds = categories.map((category) => category.id);
  const { data: criterionData, error: criterionError } = categoryIds.length
    ? await supabase
      .from("scoring_criteria")
      .select("*")
      .in("category_id", categoryIds)
      .eq("active", true)
      .order("sort_order")
    : { data: [], error: null };
  if (criterionError) throw new Error(criterionError.message);
  const criteria = (criterionData ?? []) as ScoringCriterion[];

  const { data: applicationSourceData, error: applicationSourceError } =
    await supabase
      .from("applications")
      .select("form_version_id,form_data,archived_payload")
      .eq("id", applicationId)
      .single();

  if (applicationSourceError || !applicationSourceData) {
    throw new Error(
      applicationSourceError?.message ?? "Application source data not found.",
    );
  }

  const [applicationQuestionsResult, applicationAnswersResult] =
    applicationSourceData.form_version_id
      ? await Promise.all([
          supabase
            .from("application_questions")
            .select(
              "id,form_version_id,section_id,question_key,label,description,question_type,required,options,settings,visibility_rule,sort_order,active,source_column_index,source_label,imported,created_at,updated_at",
            )
            .eq("form_version_id", applicationSourceData.form_version_id),
          supabase
            .from("application_answers")
            .select("id,application_id,question_id,value,updated_at")
            .eq("application_id", applicationId),
        ])
      : [
          { data: [], error: null },
          { data: [], error: null },
        ];

  if (applicationQuestionsResult.error) {
    throw new Error(applicationQuestionsResult.error.message);
  }

  if (applicationAnswersResult.error) {
    throw new Error(applicationAnswersResult.error.message);
  }

  const categorySubjectDefaults = resolveScoringCategorySubjects({
    application: {
      form_data: applicationSourceData.form_data ?? {},
      archived_payload: applicationSourceData.archived_payload ?? {},
    },
    questions: (applicationQuestionsResult.data ?? []) as ApplicationQuestion[],
    answers: (applicationAnswersResult.data ?? []) as ApplicationAnswer[],
  });

  const [existingScoresResult, existingCommentsResult] = await Promise.all([
    supabase
      .from("adjudication_scores")
      .select("criterion_id,score,observation")
      .eq("scorecard_id", scorecard.id),
    supabase
      .from("adjudication_category_comments")
      .select(
        "category_id,subject_name,is_applicable,is_eligible,not_applicable_reason,score_range_min,score_range_max,private_notes",
      )
      .eq("scorecard_id", scorecard.id),
  ]);
  if (existingScoresResult.error) {
    throw new Error(existingScoresResult.error.message);
  }
  if (existingCommentsResult.error) {
    throw new Error(existingCommentsResult.error.message);
  }

  const existingScoreByCriterionId = new Map(
    ((existingScoresResult.data ?? []) as ExistingScoreDraftRow[]).map(
      (score) => [score.criterion_id, score],
    ),
  );
  const existingCommentByCategoryId = new Map(
    (
      (existingCommentsResult.data ?? []) as ExistingCategoryCommentDraftRow[]
    ).map((comment) => [comment.category_id, comment]),
  );
  const scoreRows: Array<NextScoreDraftRow & { scorecard_id: string }> = [];
  const commentRows: Array<
    NextCategoryCommentDraftRow & { scorecard_id: string }
  > = [];
  const missing: string[] = [];
  const sourceScores = new Map<string, number | null>();

  for (const category of categories) {
    if (
      category.category_key === OVERALL_PRODUCTION_CATEGORY_KEY ||
      unscoreableCategoryIds.has(category.id)
    ) {
      continue;
    }

    const categoryLabel = scorecardCategoryLabel(category);

    const officialProposal = officialProposalMap.get(category.id);
    const isEligible = Boolean(officialProposal?.is_eligible ?? true);
    const rangeMinimum =
      officialProposal?.range_min == null
        ? null
        : Number(officialProposal.range_min);
    const rangeMaximum =
      officialProposal?.range_max == null
        ? null
        : Number(officialProposal.range_max);

    const validRange =
      rangeMinimum != null &&
      rangeMaximum != null &&
      isQuarterPointScore(
        rangeMinimum,
        scoreMinimum,
        scoreMaximum - 2,
      ) &&
      isValidTwoPointRange(
        rangeMinimum,
        rangeMaximum,
        scoreMinimum,
        scoreMaximum,
      );

    if (
      canScore &&
      (officialProposal?.range_min != null ||
        officialProposal?.range_max != null) &&
      !validRange
    ) {
      throw new Error(
        `The ${categoryLabel} range must span exactly two points within the scoring scale.`,
      );
    }

    if (
      submit &&
      (!officialProposal ||
        !categoryDecisionApprovedForUser({
          proposalStatus: officialProposal.status,
          ownResponse: ownApprovalByProposalId.get(officialProposal.id),
        }))
    ) {
      missing.push(`${categoryLabel}: your eligibility and range approval`);
    }

    if (submit && !validRange) {
      missing.push(`${categoryLabel}: Committee must set a 2-point scoring range`);
    }

    if (
      submit &&
      category.subject_label &&
      !formText(formData, `subject_name_${category.id}`)
    ) {
      missing.push(`${categoryLabel}: ${category.subject_label}`);
    }

    const commentRow: NextCategoryCommentDraftRow & {
      scorecard_id: string;
    } = {
      scorecard_id: scorecard.id,
      category_id: category.id,
      subject_name: formText(formData, `subject_name_${category.id}`) ||
        categorySubjectDefaults[category.category_key] ||
        null,
      is_applicable: true,
      is_eligible: isEligible,
      not_applicable_reason: null,
      score_range_min: validRange ? rangeMinimum : null,
      score_range_max: validRange ? rangeMaximum : null,
    };
    if (canComment) {
      commentRow.private_notes =
        formText(formData, `private_notes_${category.id}`) || null;
    }
    commentRows.push(commentRow);

    const categoryCriteria = criteria.filter(
      (item) => item.category_id === category.id,
    );
    const categoryNumericScores: number[] = [];

    for (const criterion of categoryCriteria) {
      const scoreFieldName = `score_${criterion.id}`;
      const observationFieldName = `observation_${criterion.id}`;
      const rawScore = formText(formData, scoreFieldName);
      const observation = sanitizeRichTextHtml(
        formText(formData, observationFieldName),
      );
      const numericScore = rawScore ? Number(rawScore) : null;
      const validScore =
        numericScore != null &&
        isQuarterPointScore(numericScore, scoreMinimum, scoreMaximum);

      if (canScore && rawScore && !validScore) {
        throw new Error(
          `Scores must be entered between ${scoreMinimum} and ${scoreMaximum} in 0.25-point increments.`,
        );
      }

      if (canScore && validScore && numericScore != null) {
        categoryNumericScores.push(numericScore);
      }

      if (submit && canScore && !validScore) {
        missing.push(`${categoryLabel}: ${criterion.title} score`);
      }

      if (
        submit &&
        canComment &&
        !richTextHasContent(observation)
      ) {
        missing.push(`${categoryLabel}: ${criterion.title} observation`);
      }

      const scoreRow: NextScoreDraftRow & { scorecard_id: string } = {
        scorecard_id: scorecard.id,
        criterion_id: criterion.id,
        ...(canScore && shouldPersistField(scoreFieldName)
          ? { score: validScore ? numericScore : null }
          : {}),
      };
      if (canComment && shouldPersistField(observationFieldName)) {
        scoreRow.observation = observation || null;
      }
      if (
        Object.prototype.hasOwnProperty.call(scoreRow, "score") ||
        Object.prototype.hasOwnProperty.call(scoreRow, "observation")
      ) {
        scoreRows.push(scoreRow);
      }
      if (canScore) {
        sourceScores.set(
          criterion.id,
          validScore && numericScore != null ? numericScore : null,
        );
      }
    }

    if (
      submit &&
      canScore &&
      validRange &&
      rangeMinimum != null &&
      rangeMaximum != null &&
      categoryCriteria.length > 0 &&
      categoryNumericScores.length === categoryCriteria.length
    ) {
      const categoryAverage =
        categoryNumericScores.reduce((sum, score) => sum + score, 0) /
        categoryNumericScores.length;

      if (
        categoryAverage < rangeMinimum - 0.0001 ||
        categoryAverage > rangeMaximum + 0.0001
      ) {
        missing.push(
          `${categoryLabel}: category average must be within ${rangeMinimum.toFixed(2)}–${rangeMaximum.toFixed(2)}`,
        );
      }
    }
  }

  const overallCategory = categories.find(
    (category) =>
      category.category_key === OVERALL_PRODUCTION_CATEGORY_KEY,
  );
  if (
    (canScore || canWriteBigPicture) &&
    overallCategory &&
    !unscoreableCategoryIds.has(overallCategory.id)
  ) {
    const overallCriteria = criteria.filter(
      (criterion) => criterion.category_id === overallCategory.id,
    );
    const overall = calculateOverallProductionScore({
      categories,
      criteria,
      scores: sourceScores,
      unscoreableCategoryIds,
    });

    if (
      submit &&
      canScore &&
      (overall.score == null ||
        overall.completedCategoryCount !== overall.scoreableCategoryCount)
    ) {
      missing.push("Overall Production: complete every applicable category");
    }

    commentRows.push({
      scorecard_id: scorecard.id,
      category_id: overallCategory.id,
      subject_name: null,
      is_applicable: true,
      is_eligible: true,
      not_applicable_reason: null,
      score_range_min: null,
      score_range_max: null,
      ...(canWriteBigPicture
        ? {
            private_notes:
              formText(formData, `private_notes_${overallCategory.id}`) || null,
          }
        : {}),
    });

    for (const criterion of overallCriteria) {
      const observationFieldName = `observation_${criterion.id}`;
      const observation = sanitizeRichTextHtml(
        formText(formData, observationFieldName),
      );

      if (
        submit &&
        canWriteBigPicture &&
        !richTextHasContent(observation)
      ) {
        missing.push(
          `${scorecardCategoryLabel(overallCategory)}: ${criterion.title} observation`,
        );
      }

      const overallScoreRow: NextScoreDraftRow & { scorecard_id: string } = {
        scorecard_id: scorecard.id,
        criterion_id: criterion.id,
        ...(canScore && (submit || scoreValuesChanged)
          ? { score: overall.score }
          : {}),
        ...(canWriteBigPicture && shouldPersistField(observationFieldName)
          ? { observation: observation || null }
          : {}),
      };
      if (
        Object.prototype.hasOwnProperty.call(overallScoreRow, "score") ||
        Object.prototype.hasOwnProperty.call(overallScoreRow, "observation")
      ) {
        scoreRows.push(overallScoreRow);
      }
    }
  }

  const changedScoreRows = scoreRows.filter((row) =>
    scoreDraftRowChanged(
      existingScoreByCriterionId.get(row.criterion_id),
      row,
    ),
  );
  const changedCommentRows = commentRows.filter((row) =>
    categoryCommentDraftRowChanged(
      existingCommentByCategoryId.get(row.category_id),
      row,
    ),
  );

  if (changedScoreRows.length > 0) {
    const { error } = await supabase
      .from("adjudication_scores")
      .upsert(changedScoreRows, {
        onConflict: "scorecard_id,criterion_id",
      });
    if (error) throw new Error(error.message);
  }

  if (changedCommentRows.length > 0) {
    const { error } = await supabase
      .from("adjudication_category_comments")
      .upsert(changedCommentRows, {
        onConflict: "scorecard_id,category_id",
      });
    if (error) throw new Error(error.message);
  }

  const now = new Date().toISOString();
  const hasMissingItems = missing.length > 0;
  const shouldSubmit = submit && !hasMissingItems;
  const nextStatus = shouldSubmit
    ? "submitted"
    : scorecard.status === "reopened"
      ? "reopened"
      : "draft";

  const scorecardUpdate: Record<string, unknown> = {
    status: nextStatus,
    submitted_at: shouldSubmit ? now : null,
  };
  if (canComment && shouldPersistField("scorecard_internal_notes")) {
    scorecardUpdate.internal_notes =
      formText(formData, "scorecard_internal_notes") || null;
  }
  if (canComment && shouldPersistField("scorecard_post_show_notes")) {
    scorecardUpdate.post_show_notes =
      formText(formData, "scorecard_post_show_notes") || null;
  }

  const scorecardUpdateQuery = supabase
    .from("adjudication_scorecards")
    .update(scorecardUpdate)
    .eq("id", scorecard.id)
    .eq("adjudicator_user_id", adjudicator.id);
  const { data: savedCard, error: cardUpdateError } = shouldSubmit
    ? await scorecardUpdateQuery
        .in("status", ["draft", "reopened"])
        .select("id")
        .maybeSingle()
    : await scorecardUpdateQuery.select("id").maybeSingle();
  if (cardUpdateError) throw new Error(cardUpdateError.message);
  if (!savedCard) {
    throw new Error(
      shouldSubmit
        ? "This scorecard has already been submitted."
        : "The scorecard could not be saved.",
    );
  }

  const admin = createAdminClient();
  const { data: updatedAssignment, error: assignmentError } = await admin
    .from("adjudicator_assignments")
    .update({ status: shouldSubmit ? "submitted" : "in_progress" })
    .eq("id", assignment.id)
    .eq("adjudicator_user_id", adjudicator.id)
    .is("removed_at", null)
    .select("id")
    .maybeSingle();
  if (assignmentError || !updatedAssignment) {
    throw new Error(
      assignmentError?.message ?? "Unable to update your assignment workflow.",
    );
  }

  return {
    missing,
    submitted: shouldSubmit,
    savedAt: now,
    savedBy: adjudicator.id,
    scorecardId: scorecard.id,
  };
}

export async function autosaveAdjudicatorScorecard(
  applicationId: string,
  formData: FormData,
) {
  try {
    const result = await persistAdjudicatorScorecard(applicationId, false, formData);
    if (AUTOMATIC_PANEL_COMMENT_GENERATION_ENABLED) {
      after(async () => {
        try {
          await refreshLivePanelNarratives(applicationId, result.savedBy);
        } catch (error) {
          console.error("Unable to refresh the live panel narratives.", error);
        }
      });
    }
    return { ok: true as const, savedAt: result.savedAt };
  } catch (error) {
    console.error("[adjudication:autosave] Unable to save scorecard draft.", {
      applicationId,
      error: errorMessage(error),
    });
    return { ok: false as const, error: errorMessage(error) };
  }
}

export async function saveAdjudicatorScorecard(
  applicationId: string,
  submit: boolean,
  formData: FormData,
) {
  const result = await persistAdjudicatorScorecard(applicationId, submit, formData);

  if (AUTOMATIC_PANEL_COMMENT_GENERATION_ENABLED) {
    after(async () => {
      try {
        await refreshLivePanelNarratives(applicationId, result.savedBy);
      } catch (error) {
        console.error("Unable to refresh the live panel narratives.", error);
      }
    });
  }

  if (result.submitted) {
    after(async () => {
      try {
        await notifyScorecardSubmission({
          applicationId,
          scorecardId: result.scorecardId,
          submittedAt: result.savedAt,
          submittedBy: result.savedBy,
        });
      } catch (error) {
        console.error("Unable to send scorecard submission notifications.", {
          applicationId,
          scorecardId: result.scorecardId,
          submittedAt: result.savedAt,
          error,
        });
      }
    });
  }

  if (result.missing.length > 0) {
    revalidatePath(`/portal/adjudication/${applicationId}`);
    redirect(`/portal/adjudication/${applicationId}?error=required&missing=${result.missing.length}`);
  }

  revalidatePath(`/portal/adjudication/${applicationId}`);
  revalidatePath("/portal/adjudication");
  redirect(`/portal/adjudication/${applicationId}?${result.submitted ? "submitted" : "saved"}=1`);
}

export async function completeAdjudication(
  applicationId: string,
  formData: FormData,
) {
  void formData;
  const adjudicator = await requireProfile(["adjudicator", "advisory_member"]);
  const admin = createAdminClient();

  const { data: assignment, error: assignmentError } = await admin
    .from("adjudicator_assignments")
    .select("id,status,participant_role,retain_role_until_panel_complete,removed_at")
    .eq("application_id", applicationId)
    .eq("adjudicator_user_id", adjudicator.id)
    .is("removed_at", null)
    .maybeSingle();

  if (assignmentError) throw new Error(assignmentError.message);
  if (!assignment) {
    throw new Error("This adjudication assignment is no longer active.");
  }
  if (
    (assignment.participant_role ?? adjudicator.role) !== "adjudicator"
  ) {
    throw new Error("An adjudicator assignment is required to complete this scorecard.");
  }

  const [scorecardResult, feedbackResult] = await Promise.all([
    admin
      .from("adjudication_scorecards")
      .select("id,status")
      .eq("assignment_id", assignment.id)
      .eq("application_id", applicationId)
      .eq("adjudicator_user_id", adjudicator.id)
      .maybeSingle(),
    admin
      .from("adjudication_panel_feedback")
      .select("id,assigned_to,approved_by,status")
      .eq("application_id", applicationId)
      .eq("assigned_to", adjudicator.id),
  ]);

  if (scorecardResult.error) throw new Error(scorecardResult.error.message);
  if (feedbackResult.error) throw new Error(feedbackResult.error.message);
  if (!scorecardResult.data) {
    throw new Error("Submit your scorecard before completing adjudication.");
  }

  const feedback = feedbackResult.data ?? [];
  const outstandingComments = outstandingAssignedFinalComments(
    feedback,
    adjudicator.id,
  );

  if (
    !canCompleteAdjudication({
      adjudicatorUserId: adjudicator.id,
      feedback,
      scorecardStatus: scorecardResult.data.status,
    })
  ) {
    if (!["submitted", "locked"].includes(scorecardResult.data.status)) {
      throw new Error("Submit your scorecard before completing adjudication.");
    }

    throw new Error(
      `Return ${outstandingComments.length} assigned final comment${
        outstandingComments.length === 1 ? "" : "s"
      } to the Owners before completing adjudication.`,
    );
  }

  const completedAt = new Date().toISOString();
  const { error: scorecardLockError } = await admin
    .from("adjudication_scorecards")
    .update({ status: "locked" })
    .eq("id", scorecardResult.data.id)
    .in("status", ["submitted", "locked"]);

  if (scorecardLockError) throw new Error(scorecardLockError.message);

  const { data: completedAssignment, error: completionError } = await admin
    .from("adjudicator_assignments")
    .update({
      status: "complete",
      removed_at: assignment.retain_role_until_panel_complete
        ? null
        : completedAt,
    })
    .eq("id", assignment.id)
    .eq("adjudicator_user_id", adjudicator.id)
    .is("removed_at", null)
    .select("id")
    .maybeSingle();

  if (completionError) throw new Error(completionError.message);
  if (!completedAssignment) {
    throw new Error("This adjudication assignment is no longer active.");
  }

  const panelCompleteResult = assignment.retain_role_until_panel_complete
    ? await admin.rpc("adjudication_panel_complete", {
        p_application_id: applicationId,
      })
    : { data: false, error: null };

  if (panelCompleteResult.error) {
    throw new Error(panelCompleteResult.error.message);
  }

  revalidatePath(`/portal/adjudication/${applicationId}`);
  revalidatePath("/portal/adjudication");
  revalidatePath("/portal/files");
  revalidatePath("/portal/chat");
  const completionState = assignment.retain_role_until_panel_complete
    ? panelCompleteResult.data
      ? "&school_role=advisory"
      : "&school_role=retained"
    : "";
  redirect(`/portal/adjudication?completed=1${completionState}`);
}

export async function reopenAdjudicatorScorecard(
  applicationId: string,
  scorecardId: string,
) {
  await requireProfile(["owner"]);
  const supabase = await createClient();
  const now = new Date().toISOString();

  const { data: card, error: cardError } = await supabase
    .from("adjudication_scorecards")
    .update({ status: "reopened", reopened_at: now, submitted_at: null })
    .eq("id", scorecardId)
    .select("assignment_id")
    .single();
  if (cardError || !card) throw new Error(cardError?.message ?? "Scorecard not found.");

  const { error: assignmentError } = await supabase
    .from("adjudicator_assignments")
    .update({ status: "reopened", removed_at: null })
    .eq("id", card.assignment_id);
  if (assignmentError) throw new Error(assignmentError.message);

  revalidatePath(`/portal/adjudication/${applicationId}`);
  revalidatePath("/portal/adjudication");
}

async function requirePanelNarrativeEditor(applicationId: string) {
  const profile = await requireProfile([
    "adjudicator",
    "advisory_member",
    "owner",
  ]);

  if (profile.role === "owner") return profile;

  const supabase = await createClient();
  const { data: assignment, error } = await supabase
    .from("adjudicator_assignments")
    .select("can_comment")
    .eq("application_id", applicationId)
    .eq("adjudicator_user_id", profile.id)
    .is("removed_at", null)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!assignment?.can_comment) {
    throw new Error("Commenting is disabled for this assignment.");
  }

  return profile;
}

async function generatePanelCommentDraft(
  applicationId: string,
  categoryId: string,
  generatedBy: string,
  expectedClaimedAt: string,
  replaceOwnerDraft = false,
) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured in Vercel.");

  const admin = createAdminClient();
  const { data: applicationData, error: applicationError } = await admin
    .from("applications")
    .select("*")
    .eq("id", applicationId)
    .single();
  if (applicationError || !applicationData) throw new Error("Application not found.");
  const application = applicationData as Application;

  const [
    categoryResult,
    criteriaResult,
    cardsResult,
    assignmentsResult,
    cycleResult,
    applicationDetails,
  ] = await Promise.all([
    admin.from("scoring_categories").select("*").eq("id", categoryId).single(),
    admin
      .from("scoring_criteria")
      .select("*")
      .eq("category_id", categoryId)
      .eq("active", true)
      .order("sort_order"),
    admin
      .from("adjudication_scorecards")
      .select("*")
      .eq("application_id", applicationId)
      .in("status", ["draft", "reopened", "submitted", "locked"]),
    admin
      .from("adjudicator_assignments")
      .select(
        "id,adjudicator_user_id,participant_role,can_score,can_comment",
      )
      .eq("application_id", applicationId)
      .is("removed_at", null),
    admin.from("award_cycles").select("*").eq("id", application.cycle_id).single(),
    loadBillingApplicationDetails(admin, [application]),
  ]);

  if (categoryResult.error || !categoryResult.data) {
    throw new Error(categoryResult.error?.message ?? "Scoring category not found.");
  }
  if (criteriaResult.error) throw new Error(criteriaResult.error.message);
  if (cardsResult.error) throw new Error(cardsResult.error.message);
  if (assignmentsResult.error) throw new Error(assignmentsResult.error.message);
  if (cycleResult.error || !cycleResult.data) {
    throw new Error(cycleResult.error?.message ?? "Award cycle not found.");
  }

  const categoryData = categoryResult.data;
  const category = categoryData as ScoringCategory;
  const [rubricResult, scaleResult] = await Promise.all([
    admin.from("scoring_rubrics").select("*").eq("id", category.rubric_id).single(),
    admin
      .from("scoring_scale_levels")
      .select("*")
      .eq("rubric_id", category.rubric_id)
      .order("score", { ascending: false }),
  ]);
  const { data: applicationForm, error: applicationFormError } =
    application.form_version_id
      ? await admin
          .from("application_form_versions")
          .select("scoring_rubric_id")
          .eq("id", application.form_version_id)
          .maybeSingle()
      : { data: null, error: null };
  if (
    rubricResult.error ||
    !rubricResult.data ||
    applicationFormError ||
    !categoryBelongsToApplicationRubric({
      applicationFormRubricId: applicationForm?.scoring_rubric_id,
      categoryRubricId: category.rubric_id,
    })
  ) {
    throw new Error("This scoring category does not belong to the application.");
  }
  if (scaleResult.error) throw new Error(scaleResult.error.message);

  const activeAssignmentIds = new Set(
    (assignmentsResult.data ?? []).map((assignment) => assignment.id),
  );
  const panelAssignments = (assignmentsResult.data ?? []) as Pick<
    AdjudicatorAssignment,
    | "id"
    | "adjudicator_user_id"
    | "participant_role"
    | "can_score"
    | "can_comment"
  >[];
  const panelUserIds = [
    ...new Set(
      panelAssignments.map((assignment) => assignment.adjudicator_user_id),
    ),
  ];
  const { data: panelProfiles, error: panelProfilesError } = panelUserIds.length
    ? await admin
        .from("profiles")
        .select("id,role")
        .in("id", panelUserIds)
    : { data: [], error: null };
  if (panelProfilesError) throw new Error(panelProfilesError.message);
  const panelAveragePolicy = resolvePanelAveragePolicy(
    panelAssignments,
    (panelProfiles ?? []) as Pick<Profile, "id" | "role">[],
  );
  const criteria = (criteriaResult.data ?? []) as ScoringCriterion[];
  const scorecards = ((cardsResult.data ?? []) as AdjudicationScorecard[]).filter(
    (scorecard) => activeAssignmentIds.has(scorecard.assignment_id),
  );
  const narrativeAssignmentIds = panelNarrativeSourceAssignmentIds(
    panelAssignments,
    panelAveragePolicy.contributorUserIds,
  );
  const narrativeScorecardIds = new Set(
    scorecards
      .filter((scorecard) =>
        narrativeAssignmentIds.has(scorecard.assignment_id),
      )
      .map((scorecard) => scorecard.id),
  );
  const cycle = cycleResult.data as AwardCycle;
  const rubric = rubricResult.data as ScoringRubric;
  const scaleLevels = (scaleResult.data ?? []) as ScoringScaleLevel[];
  if (scorecards.length === 0) throw new Error("No adjudicator scorecards are available.");

  const scorecardIds = scorecards.map((card) => card.id);
  const criterionIds = criteria.map((criterion) => criterion.id);

  const [commentsResult, scoresResult] = await Promise.all([
    narrativeScorecardIds.size
      ? admin
          .from("adjudication_category_comments")
          .select("*")
          .eq("category_id", categoryId)
          .in("scorecard_id", [...narrativeScorecardIds])
      : Promise.resolve({ data: [], error: null }),
    criterionIds.length
      ? admin
          .from("adjudication_scores")
          .select("*")
          .in("scorecard_id", scorecardIds)
          .in("criterion_id", criterionIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (commentsResult.error) {
    throw new Error(commentsResult.error.message);
  }
  if (scoresResult.error) {
    throw new Error(scoresResult.error.message);
  }

  const comments = (commentsResult.data ?? []) as AdjudicationCategoryComment[];
  const scores = (scoresResult.data ?? []) as AdjudicationScore[];
  const { criterionText, rawComments } = buildCommentContext(
    category,
    criteria,
    comments,
    scores.filter((score) => narrativeScorecardIds.has(score.scorecard_id)),
  );
  if (!rawComments.trim()) {
    throw new Error(
      "No category comments or criterion observations are available to synthesize.",
    );
  }

  const { data: claimedFeedback, error: claimedFeedbackError } = await admin
    .from("adjudication_panel_feedback")
    .select("generated_comment,final_comment")
    .eq("application_id", applicationId)
    .eq("category_id", categoryId)
    .eq("status", "draft")
    .eq("generated_at", expectedClaimedAt)
    .maybeSingle();
  if (claimedFeedbackError) throw new Error(claimedFeedbackError.message);
  if (!claimedFeedback) {
    return {
      generated: false as const,
      generatedComment: "",
      preservedOwnerDraft: false,
    };
  }

  const { data: cyclePromptData } = await admin
    .from("ai_prompt_templates")
    .select("*")
    .eq("template_key", "panel_category_comment")
    .eq("active", true)
    .eq("cycle_id", application.cycle_id)
    .order("version_number", { ascending: false })
    .limit(1)
    .maybeSingle();

  let prompt = cyclePromptData as AiPromptTemplate | null;
  if (!prompt) {
    const { data: globalPromptData, error: globalPromptError } = await admin
      .from("ai_prompt_templates")
      .select("*")
      .eq("template_key", "panel_category_comment")
      .eq("active", true)
      .is("cycle_id", null)
      .order("version_number", { ascending: false })
      .limit(1)
      .single();
    if (globalPromptError || !globalPromptData) throw new Error("No active AI narrative prompt is configured.");
    prompt = globalPromptData as AiPromptTemplate;
  }

  const panelAverage = calculateLivePanelCategoryAverage(
    category.id,
    criteria,
    scorecards.filter((scorecard) =>
      panelAveragePolicy.contributorUserIds.has(
        scorecard.adjudicator_user_id,
      ),
    ),
    scores,
  );
  const scoringContext = resolvePanelCommentScoringContext({
    selectedTrack: applicationDetails.get(application.id)?.selectedTrack ?? null,
    cycleProgramType: cycle.program_type,
    panelAverage,
  });

  const userPrompt = applyPromptTemplate(prompt.user_prompt_template, {
    school_name: application.school_name,
    production_title: application.production_title ?? "Untitled production",
    category_title: category.title,
    program_track: scoringContext.programTrack,
    scoring_mode: scoringContext.scoringMode,
    average_panel_score: scoringContext.averagePanelScore,
    scoring_guide: buildScoringGuideContext(rubric, scaleLevels),
    criteria: criterionText,
    raw_comments: rawComments,
  });

  const model = resolvePanelCommentModel(prompt.model);
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      store: false,
      input: [
        { role: "system", content: prompt.system_prompt },
        { role: "user", content: userPrompt },
      ],
      text: {
        format: { type: "text" },
        verbosity: "high",
      },
      reasoning: {
        effort: OPENAI_REASONING_EFFORT.panelComment,
      },
    }),
  });

  const payload = await response.json();
  if (!response.ok) {
    const apiMessage = payload?.error?.message ?? `OpenAI returned ${response.status}.`;
    throw new Error(apiMessage);
  }

  await recordAiRequestUsage({
    feature: "panel_category_comment",
    fallbackModel: model,
    requestedBy: generatedBy,
    applicationId,
    responseId: response.headers.get("x-request-id"),
    usage: parseOpenAIResponseUsage(payload),
    metadata: {
      categoryId,
      promptTemplateId: prompt.id,
    },
  });

  const generatedComment = extractOpenAIText(payload);
  if (!generatedComment) throw new Error("OpenAI returned an empty narrative.");

  const resolvedNarrative = resolveGeneratedNarrativeFinal({
    currentGeneratedComment: claimedFeedback.generated_comment,
    currentFinalComment: claimedFeedback.final_comment,
    nextGeneratedComment: generatedComment,
    replaceOwnerDraft,
  });

  const requestId = response.headers.get("x-request-id");
  const generatedAt = new Date().toISOString();
  const { data: savedFeedback, error: saveError } = await admin
    .from("adjudication_panel_feedback")
    .update({
      application_id: applicationId,
      category_id: categoryId,
      status: "generated",
      generated_comment: generatedComment,
      final_comment: resolvedNarrative.finalComment,
      prompt_template_id: prompt.id,
      prompt_snapshot: `${prompt.system_prompt}\n\n${userPrompt}`,
      model,
      openai_request_id: requestId,
      generated_by: generatedBy,
      generated_at: generatedAt,
      approved_by: null,
      approved_at: null,
    })
    .eq("application_id", applicationId)
    .eq("category_id", categoryId)
    .eq("status", "draft")
    .eq("generated_at", expectedClaimedAt)
    .select("id")
    .maybeSingle();
  if (saveError) throw new Error(saveError.message);
  if (!savedFeedback) {
    return {
      generated: false as const,
      generatedComment: "",
      preservedOwnerDraft: false,
    };
  }

  const { error: reviewResetError } = await admin
    .from("adjudication_reviews")
    .update({ status: "advisory_review" })
    .eq("application_id", applicationId)
    .eq("status", "ready_for_owner");
  if (reviewResetError) throw new Error(reviewResetError.message);

  return {
    generated: true as const,
    generatedComment,
    generatedAt,
    preservedOwnerDraft: resolvedNarrative.preservedOwnerDraft,
  };
}

async function refreshLivePanelNarratives(
  applicationId: string,
  generatedBy: string,
) {
  if (!AUTOMATIC_PANEL_COMMENT_GENERATION_ENABLED) return;

  const admin = createAdminClient();
  const [scorecardResult, assignmentResult] = await Promise.all([
    admin
      .from("adjudication_scorecards")
      .select("id,rubric_id,assignment_id")
      .eq("application_id", applicationId),
    admin
      .from("adjudicator_assignments")
      .select(
        "id,adjudicator_user_id,participant_role,can_score,can_comment,removed_at,status",
      )
      .eq("application_id", applicationId)
      .or("removed_at.is.null,status.eq.complete"),
  ]);
  const { data: allScorecards, error: scorecardError } = scorecardResult;
  if (scorecardError) throw new Error(scorecardError.message);
  if (assignmentResult.error) throw new Error(assignmentResult.error.message);
  const refreshAssignments = (assignmentResult.data ?? []) as Pick<
    AdjudicatorAssignment,
    | "id"
    | "adjudicator_user_id"
    | "participant_role"
    | "can_score"
    | "can_comment"
    | "removed_at"
    | "status"
  >[];
  const refreshPanelUserIds = [
    ...new Set(
      refreshAssignments.map(
        (assignment) => assignment.adjudicator_user_id,
      ),
    ),
  ];
  const { data: refreshPanelProfiles, error: refreshPanelProfilesError } =
    refreshPanelUserIds.length
      ? await admin
          .from("profiles")
          .select("id,role")
          .in("id", refreshPanelUserIds)
      : { data: [], error: null };
  if (refreshPanelProfilesError) {
    throw new Error(refreshPanelProfilesError.message);
  }
  const refreshPanelPolicy = resolvePanelAveragePolicy(
    refreshAssignments,
    (refreshPanelProfiles ?? []) as Pick<Profile, "id" | "role">[],
  );
  const narrativeAssignmentIds = panelNarrativeSourceAssignmentIds(
    refreshAssignments,
    refreshPanelPolicy.contributorUserIds,
  );
  const scorecards = (allScorecards ?? []).filter((scorecard) =>
    narrativeAssignmentIds.has(scorecard.assignment_id),
  );
  if (!scorecards?.length) return;

  const rubricId = scorecards[0]?.rubric_id;
  if (!rubricId) return;

  const scorecardIds = scorecards.map((scorecard) => scorecard.id);
  const [categoriesResult, commentsResult, feedbackResult] =
    await Promise.all([
      admin
        .from("scoring_categories")
        .select("id,category_key")
        .eq("rubric_id", rubricId)
        .eq("active", true)
        .order("sort_order"),
      admin
        .from("adjudication_category_comments")
        .select(
          "category_id,successes,success_examples,growth_areas,growth_examples,updated_at",
        )
        .in("scorecard_id", scorecardIds),
      admin
        .from("adjudication_panel_feedback")
        .select(
          "category_id,status,generated_comment,final_comment,generated_at,updated_at",
        )
        .eq("application_id", applicationId),
    ]);
  const firstError = [
    categoriesResult.error,
    commentsResult.error,
    feedbackResult.error,
  ].find(Boolean);
  if (firstError) throw new Error(firstError.message);

  const categories = (categoriesResult.data ?? []).filter(
    (category) =>
      category.category_key !== OVERALL_PRODUCTION_CATEGORY_KEY,
  );
  const categoryIds = categories.map((category) => category.id);
  const { data: criteria, error: criteriaError } = categoryIds.length
    ? await admin
        .from("scoring_criteria")
        .select("id,category_id")
        .in("category_id", categoryIds)
        .eq("active", true)
    : { data: [], error: null };
  if (criteriaError) throw new Error(criteriaError.message);
  const criterionIds = criteria.map((criterion) => criterion.id);
  const { data: scores, error: scoreError } = criterionIds.length
    ? await admin
        .from("adjudication_scores")
        .select("criterion_id,observation,updated_at")
        .in("scorecard_id", scorecardIds)
        .in("criterion_id", criterionIds)
    : { data: [], error: null };
  if (scoreError) throw new Error(scoreError.message);

  const feedbackByCategory = new Map(
    (feedbackResult.data ?? []).map((item) => [item.category_id, item]),
  );
  const now = Date.now();
  const generationCooldownMs = 90_000;
  const categoriesToRefresh = categories.filter((category) => {
    const categoryCriterionIds = new Set(
      criteria
        .filter((criterion) => criterion.category_id === category.id)
        .map((criterion) => criterion.id),
    );
    const sourceTimestamps = [
      ...(commentsResult.data ?? [])
        .filter(
          (comment) =>
            comment.category_id === category.id &&
            [
              comment.successes,
              comment.success_examples,
              comment.growth_areas,
              comment.growth_examples,
            ].some(richTextHasContent),
        )
        .map((comment) => Date.parse(comment.updated_at)),
      ...(scores ?? [])
        .filter(
          (score) =>
            categoryCriterionIds.has(score.criterion_id) &&
            richTextHasContent(score.observation),
        )
        .map((score) => Date.parse(score.updated_at)),
    ].filter(Number.isFinite);
    if (sourceTimestamps.length === 0) return false;

    const latestSourceUpdate = Math.max(...sourceTimestamps);
    const feedback = feedbackByCategory.get(category.id);
    if (feedback?.status === "approved") return false;
    return shouldRefreshGeneratedNarrative({
      status: feedback?.status,
      generatedAt: feedback?.generated_at,
      latestSourceUpdate,
      now,
      cooldownMs: generationCooldownMs,
    });
  });

  if (categoriesToRefresh.length === 0) return;

  const claimedAt = new Date().toISOString();
  const claimResults = await Promise.all(
    categoriesToRefresh.map(async (category) => {
      const existingFeedback = feedbackByCategory.get(category.id);
      if (existingFeedback) {
        const { data, error } = await admin
          .from("adjudication_panel_feedback")
          .update({
            status: "draft",
            generated_by: generatedBy,
            generated_at: claimedAt,
          })
          .eq("application_id", applicationId)
          .eq("category_id", category.id)
          .eq("updated_at", existingFeedback.updated_at)
          .in("status", ["draft", "generated"])
          .select("category_id")
          .maybeSingle();
        if (error) throw new Error(error.message);
        return data?.category_id ?? null;
      }

      const { data, error } = await admin
        .from("adjudication_panel_feedback")
        .insert({
          application_id: applicationId,
          category_id: category.id,
          status: "draft",
          generated_by: generatedBy,
          generated_at: claimedAt,
        })
        .select("category_id")
        .maybeSingle();
      if (error?.code === "23505") return null;
      if (error) throw new Error(error.message);
      return data?.category_id ?? null;
    }),
  );
  const claimedCategoryIds = new Set(
    claimResults.filter((categoryId): categoryId is string => Boolean(categoryId)),
  );
  const claimedCategories = categoriesToRefresh.filter((category) =>
    claimedCategoryIds.has(category.id),
  );
  if (claimedCategories.length === 0) return;

  const generationBatchSize = 3;
  for (let index = 0; index < claimedCategories.length; index += generationBatchSize) {
    const batch = claimedCategories.slice(index, index + generationBatchSize);
    const results = await Promise.allSettled(
      batch.map((category) =>
        generatePanelCommentDraft(
          applicationId,
          category.id,
          generatedBy,
          claimedAt,
        ),
      ),
    );
    results.forEach((result, resultIndex) => {
      if (result.status === "rejected") {
        console.error(
          `Unable to generate the live narrative for category ${batch[resultIndex]?.id}.`,
          result.reason,
        );
      }
    });
  }

  revalidatePath(`/portal/adjudication/${applicationId}`);
}

async function generateOwnerPanelNarrative(
  applicationId: string,
  categoryId: string,
  ownerId: string,
) {
  const admin = createAdminClient();
  const [applicationResult, categoryResult] = await Promise.all([
    admin
      .from("applications")
      .select("form_version_id")
      .eq("id", applicationId)
      .single(),
    admin.from("scoring_categories").select("rubric_id").eq("id", categoryId).single(),
  ]);

  if (applicationResult.error || categoryResult.error) {
    throw new Error("The application or scoring category could not be found.");
  }

  const { data: applicationForm, error: applicationFormError } =
    applicationResult.data.form_version_id
      ? await admin
          .from("application_form_versions")
          .select("scoring_rubric_id")
          .eq("id", applicationResult.data.form_version_id)
          .maybeSingle()
      : { data: null, error: null };
  if (
    applicationFormError ||
    !categoryBelongsToApplicationRubric({
      applicationFormRubricId: applicationForm?.scoring_rubric_id,
      categoryRubricId: categoryResult.data.rubric_id,
    })
  ) {
    throw new Error("This scoring category does not belong to the application.");
  }

  const claimedAt = new Date().toISOString();
  const { data: existingFeedback, error: existingFeedbackError } = await admin
    .from("adjudication_panel_feedback")
    .select("id,status")
    .eq("application_id", applicationId)
    .eq("category_id", categoryId)
    .maybeSingle();
  if (existingFeedbackError) throw new Error(existingFeedbackError.message);

  let claimed = false;
  if (existingFeedback) {
    const { data, error } = await admin
      .from("adjudication_panel_feedback")
      .update({
        status: "draft",
        generated_by: ownerId,
        generated_at: claimedAt,
      })
      .eq("id", existingFeedback.id)
      .in("status", ["draft", "generated"])
      .select("id")
      .maybeSingle();
    if (error) throw new Error(error.message);
    claimed = Boolean(data);
  } else {
    const { data, error } = await admin
      .from("adjudication_panel_feedback")
      .insert({
        application_id: applicationId,
        category_id: categoryId,
        status: "draft",
        generated_by: ownerId,
        generated_at: claimedAt,
      })
      .select("id")
      .maybeSingle();
    if (error) throw new Error(error.message);
    claimed = Boolean(data);
  }

  if (!claimed) {
    throw new Error(
      "This comment has already been sent to the panel. Return it to Owner draft before regenerating it.",
    );
  }

  const result = await generatePanelCommentDraft(
    applicationId,
    categoryId,
    ownerId,
    claimedAt,
    true,
  );
  if (!result.generated) {
    throw new Error("The Owner draft changed while it was being generated. Try again.");
  }
  return result;
}

export async function generatePanelNarrativeNow(
  applicationId: string,
  categoryId: string,
) {
  try {
    const owner = await requireProfile(["owner"]);
    const result = await generateOwnerPanelNarrative(
      applicationId,
      categoryId,
      owner.id,
    );
    revalidatePath(`/portal/adjudication/${applicationId}`);
    return { ok: true as const, ...result };
  } catch (error) {
    console.error("[adjudication:narrative] Manual Owner draft generation failed.", {
      applicationId,
      categoryId,
      error: errorMessage(error),
    });
    return { ok: false as const, error: errorMessage(error) };
  }
}

export async function generateAllPanelNarrativesNow(applicationId: string) {
  try {
    const owner = await requireProfile(["owner"]);
    const admin = createAdminClient();
    const { data: application, error: applicationError } = await admin
      .from("applications")
      .select("form_version_id")
      .eq("id", applicationId)
      .single();
    if (applicationError || !application?.form_version_id) {
      throw new Error("The application form could not be found.");
    }

    const { data: applicationForm, error: applicationFormError } = await admin
      .from("application_form_versions")
      .select("scoring_rubric_id")
      .eq("id", application.form_version_id)
      .single();
    if (applicationFormError || !applicationForm?.scoring_rubric_id) {
      throw new Error("No scoring rubric is assigned to this application.");
    }

    const [categoriesResult, scoreabilityResult, feedbackResult] =
      await Promise.all([
        admin
          .from("scoring_categories")
          .select("id,title,category_key")
          .eq("rubric_id", applicationForm.scoring_rubric_id)
          .eq("active", true)
          .order("sort_order"),
        admin
          .from("adjudication_category_scoreability")
          .select("category_id,is_scoreable")
          .eq("application_id", applicationId),
        admin
          .from("adjudication_panel_feedback")
          .select("category_id,status")
          .eq("application_id", applicationId),
      ]);
    const firstError = [
      categoriesResult.error,
      scoreabilityResult.error,
      feedbackResult.error,
    ].find(Boolean);
    if (firstError) throw new Error(firstError.message);

    const unscoreableCategoryIds = new Set(
      (scoreabilityResult.data ?? [])
        .filter((decision) => !decision.is_scoreable)
        .map((decision) => decision.category_id),
    );
    const feedbackByCategory = new Map(
      (feedbackResult.data ?? []).map((item) => [item.category_id, item]),
    );
    const categories = (categoriesResult.data ?? []).filter(
      (category) =>
        category.category_key !== OVERALL_PRODUCTION_CATEGORY_KEY &&
        !unscoreableCategoryIds.has(category.id),
    );

    const results: Array<{
      categoryId: string;
      error?: string;
      generatedAt?: string;
      generatedComment?: string;
      status: "error" | "generated" | "skipped";
      title: string;
    }> = [];
    const generationBatchSize = 3;
    for (let index = 0; index < categories.length; index += generationBatchSize) {
      const batch = categories.slice(index, index + generationBatchSize);
      const batchResults = await Promise.all(
        batch.map(async (category) => {
          if (feedbackByCategory.get(category.id)?.status === "approved") {
            return {
              categoryId: category.id,
              error: "Already sent to the panel.",
              status: "skipped" as const,
              title: category.title,
            };
          }

          try {
            const result = await generateOwnerPanelNarrative(
              applicationId,
              category.id,
              owner.id,
            );
            return {
              categoryId: category.id,
              generatedAt: result.generatedAt,
              generatedComment: result.generatedComment,
              status: "generated" as const,
              title: category.title,
            };
          } catch (error) {
            console.error("[adjudication:narrative] Batch Owner draft generation failed.", {
              applicationId,
              categoryId: category.id,
              error: errorMessage(error),
            });
            return {
              categoryId: category.id,
              error: errorMessage(error),
              status: "error" as const,
              title: category.title,
            };
          }
        }),
      );
      results.push(...batchResults);
    }

    revalidatePath(`/portal/adjudication/${applicationId}`);
    return { ok: true as const, results };
  } catch (error) {
    console.error("[adjudication:narrative] Batch Owner generation failed.", {
      applicationId,
      error: errorMessage(error),
    });
    return { ok: false as const, error: errorMessage(error) };
  }
}

export async function sendAllPanelNarrativesToPanel(
  applicationId: string,
  comments: Array<{
    categoryId: string;
    finalComment: string;
    generatedAt: string;
  }>,
) {
  try {
    const owner = await requireProfile(["owner"]);
    if (comments.length === 0) {
      throw new Error("Generate at least one Owner comment before sending to the panel.");
    }
    if (new Set(comments.map((comment) => comment.categoryId)).size !== comments.length) {
      throw new Error("A comment category was included more than once.");
    }

    const admin = createAdminClient();
    const { data: application, error: applicationError } = await admin
      .from("applications")
      .select("form_version_id,school_name,production_title")
      .eq("id", applicationId)
      .single();
    if (applicationError || !application?.form_version_id) {
      throw new Error("The application form could not be found.");
    }

    const { data: applicationForm, error: applicationFormError } = await admin
      .from("application_form_versions")
      .select("scoring_rubric_id")
      .eq("id", application.form_version_id)
      .single();
    if (applicationFormError || !applicationForm?.scoring_rubric_id) {
      throw new Error("No scoring rubric is assigned to this application.");
    }

    const categoryIds = comments.map((comment) => comment.categoryId);
    const [
      categoriesResult,
      feedbackResult,
      panelAssignmentsResult,
      scoreabilityResult,
    ] =
      await Promise.all([
        admin
          .from("scoring_categories")
          .select("id,title,category_key,rubric_id")
          .in("id", categoryIds)
          .eq("active", true),
        admin
          .from("adjudication_panel_feedback")
          .select("id,category_id,status,generated_at")
          .eq("application_id", applicationId)
          .in("category_id", categoryIds),
        admin
          .from("adjudicator_assignments")
          .select("adjudicator_user_id,can_score,can_comment,removed_at")
          .eq("application_id", applicationId)
          .is("removed_at", null),
        admin
          .from("adjudication_category_scoreability")
          .select("category_id,is_scoreable")
          .eq("application_id", applicationId)
          .in("category_id", categoryIds),
      ]);
    const firstError = [
      categoriesResult.error,
      feedbackResult.error,
      panelAssignmentsResult.error,
      scoreabilityResult.error,
    ].find(Boolean);
    if (firstError) throw new Error(firstError.message);

    const validCategoryIds = new Set(
      (categoriesResult.data ?? [])
        .filter(
          (category) =>
            category.category_key !== OVERALL_PRODUCTION_CATEGORY_KEY &&
            categoryBelongsToApplicationRubric({
              applicationFormRubricId: applicationForm.scoring_rubric_id,
              categoryRubricId: category.rubric_id,
            }),
        )
        .map((category) => category.id),
    );
    const unscoreableCategoryIds = new Set(
      (scoreabilityResult.data ?? [])
        .filter((decision) => !decision.is_scoreable)
        .map((decision) => decision.category_id),
    );
    if (comments.some((comment) => !validCategoryIds.has(comment.categoryId))) {
      throw new Error("A comment category does not belong to this application rubric.");
    }
    if (comments.some((comment) => unscoreableCategoryIds.has(comment.categoryId))) {
      throw new Error("An ineligible category cannot be sent to the panel.");
    }

    const feedbackByCategory = new Map(
      (feedbackResult.data ?? []).map((item) => [item.category_id, item]),
    );
    for (const comment of comments) {
      const feedback = feedbackByCategory.get(comment.categoryId);
      if (!comment.finalComment.trim()) {
        throw new Error("Every Owner comment must include text before it is sent.");
      }
      if (
        !feedback ||
        feedback.status === "approved" ||
        !comment.generatedAt ||
        feedback.generated_at !== comment.generatedAt
      ) {
        throw new Error(
          "One or more comments changed after the review window opened. Refresh the drafts before sending them.",
        );
      }
    }

    const panelUserIds = activePanelMemberUserIds(
      panelAssignmentsResult.data ?? [],
    );
    if (panelUserIds.length === 0) {
      throw new Error("No active panel members are assigned to this application.");
    }

    const approvedAt = new Date().toISOString();
    for (const comment of comments) {
      const feedback = feedbackByCategory.get(comment.categoryId)!;
      const { data: savedFeedback, error: saveError } = await admin
        .from("adjudication_panel_feedback")
        .update({
          final_comment: comment.finalComment.trim(),
          status: "approved",
          approved_by: owner.id,
          approved_at: approvedAt,
        })
        .eq("id", feedback.id)
        .eq("generated_at", comment.generatedAt)
        .in("status", ["draft", "generated"])
        .select("id")
        .maybeSingle();
      if (saveError) throw new Error(saveError.message);
      if (!savedFeedback) {
        throw new Error(
          "A comment changed while it was being sent. Refresh the drafts and try again.",
        );
      }
    }

    const { error: notificationError } = await admin
      .from("user_notifications")
      .insert(
        panelUserIds.map((userId) => ({
          user_id: userId,
          notification_type: "panel_narrative_ready",
          title: "Final comments ready for panel review",
          body: `${application.school_name} — ${application.production_title ?? "Untitled production"}`,
          href: `/portal/adjudication/${applicationId}`,
          related_application_id: applicationId,
        })),
      );
    if (notificationError) {
      console.error("Unable to notify the panel about the batch of final comments.", {
        applicationId,
        notificationError,
      });
    }

    const { data: panelChannel, error: panelChannelError } = await admin
      .from("chat_channels")
      .select("id")
      .eq("application_id", applicationId)
      .eq("channel_type", ADJUDICATION_PANEL_CHAT_CHANNEL_TYPE)
      .eq("active", true)
      .limit(1)
      .maybeSingle();
    if (panelChannelError) {
      console.error("Unable to locate the panel channel for final comments.", {
        applicationId,
        panelChannelError,
      });
    } else if (panelChannel) {
      const categoryTitleById = new Map(
        (categoriesResult.data ?? []).map((category) => [
          category.id,
          category.title,
        ]),
      );
      const { error: panelPostError } = await admin.from("chat_posts").insert({
        channel_id: panelChannel.id,
        author_id: owner.id,
        subject: PORTAL_FINAL_COMMENTS_READY_SUBJECT,
        body: finalCommentsReadyAnnouncement({
          schoolName: application.school_name,
          productionTitle: application.production_title,
          categoryTitles: comments.map(
            (comment) =>
              categoryTitleById.get(comment.categoryId) ?? "Final comment",
          ),
        }),
      });
      if (panelPostError) {
        console.error("Unable to post the final-comment panel announcement.", {
          applicationId,
          panelPostError,
        });
      }
    }

    revalidatePath(`/portal/adjudication/${applicationId}`);
    revalidatePath("/portal/chat");
    return { ok: true as const, sentCount: comments.length };
  } catch (error) {
    console.error("[adjudication:narrative] Batch send to panel failed.", {
      applicationId,
      error: errorMessage(error),
    });
    return { ok: false as const, error: errorMessage(error) };
  }
}

const STALE_PANEL_FEEDBACK_ERROR =
  "This final comment was regenerated after this page loaded. Refresh before saving.";

export async function savePanelFeedback(
  applicationId: string,
  categoryId: string,
  formData: FormData,
) {
  const editor = await requirePanelNarrativeEditor(applicationId);
  const finalComment = formText(formData, "final_comment");
  const sourceGeneratedAt = formText(formData, "source_generated_at");
  const ownerRequestedPanelReview = formData.get("approved") === "on";
  if (!finalComment) throw new Error("The final panel comment cannot be blank.");

  const admin = createAdminClient();
  const [categoryResult, applicationResult, existingFeedbackResult] =
    await Promise.all([
      admin
        .from("scoring_categories")
        .select("title,rubric_id")
        .eq("id", categoryId)
        .single(),
      admin
        .from("applications")
        .select("form_version_id,school_name,production_title")
        .eq("id", applicationId)
        .single(),
      admin
        .from("adjudication_panel_feedback")
        .select("id,status,assigned_to,approved_by,approved_at,generated_at")
        .eq("application_id", applicationId)
        .eq("category_id", categoryId)
        .maybeSingle(),
    ]);

  const { data: category, error: categoryError } = categoryResult;
  const { data: application, error: applicationError } = applicationResult;
  const { data: existingFeedback, error: existingFeedbackError } =
    existingFeedbackResult;
  const { data: applicationForm, error: applicationFormError } =
    application?.form_version_id
      ? await admin
          .from("application_form_versions")
          .select("scoring_rubric_id")
          .eq("id", application.form_version_id)
          .maybeSingle()
    : { data: null, error: null };

  if (
    categoryError ||
    applicationError ||
    existingFeedbackError ||
    applicationFormError ||
    !application ||
    !categoryBelongsToApplicationRubric({
      applicationFormRubricId: applicationForm?.scoring_rubric_id,
      categoryRubricId: category?.rubric_id,
    })
  ) {
    throw new Error("This scoring category does not belong to the application.");
  }

  const { data: existingApprover } = existingFeedback?.approved_by
    ? await admin
        .from("profiles")
        .select("role")
        .eq("id", existingFeedback.approved_by)
        .maybeSingle()
    : { data: null };
  const panelAlreadyApproved = ["adjudicator", "advisory_member"].includes(
    existingApprover?.role ?? "",
  );

  if (
    existingFeedback &&
    (!sourceGeneratedAt || sourceGeneratedAt !== existingFeedback.generated_at)
  ) {
    throw new Error(STALE_PANEL_FEEDBACK_ERROR);
  }

  if (editor.role !== "owner") {
    if (
      existingFeedback?.status !== "approved" ||
      existingApprover?.role !== "owner"
    ) {
      throw new Error(
        "The Owner has not sent this final comment to the panel, or it has already been panel-approved.",
      );
    }
    if (
      !isAssignedPanelNarrativeReviewer({
        assignedTo: existingFeedback.assigned_to,
        reviewerId: editor.id,
      })
    ) {
      throw new Error(
        "This final comment is assigned to another panel member.",
      );
    }
  }

  const savedAt = new Date().toISOString();
  const approvalState =
    editor.role === "owner"
      ? resolveOwnerPanelNarrativeApproval({
          existingApprovedAt: existingFeedback?.approved_at,
          existingApprovedBy: existingFeedback?.approved_by,
          ownerId: editor.id,
          ownerRequestedPanelReview,
          panelAlreadyApproved,
          savedAt,
        })
      : {
          approved: true,
          approvedAt: savedAt,
          approvedBy: editor.id,
        };
  const { approved, approvedAt, approvedBy } = approvalState;

  let panelApprovalSaved = false;

  if (editor.role === "owner") {
    const { error } = await admin.from("adjudication_panel_feedback").upsert(
      {
        application_id: applicationId,
        category_id: categoryId,
        final_comment: finalComment,
        status: approved ? "approved" : "generated",
        approved_by: approvedBy,
        approved_at: approvedAt,
      },
      { onConflict: "application_id,category_id" },
    );
    if (error) throw new Error(error.message);
  } else {
    const { data: savedApproval, error } = await admin
      .from("adjudication_panel_feedback")
      .update({
        final_comment: finalComment,
        status: "approved",
        approved_by: editor.id,
        approved_at: approvedAt,
      })
      .eq("id", existingFeedback!.id)
      .eq("approved_by", existingFeedback!.approved_by!)
      .select("id")
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!savedApproval) {
      throw new Error(
        "This final comment was already reviewed by another panel member. Refresh to see the latest version.",
      );
    }
    panelApprovalSaved = true;
  }

  const sentToPanel =
    editor.role === "owner" &&
    approved &&
    existingFeedback?.status !== "approved";

  if (sentToPanel) {
    const { data: panelAssignments, error: panelAssignmentError } = await admin
      .from("adjudicator_assignments")
      .select("adjudicator_user_id,can_score,can_comment,removed_at")
      .eq("application_id", applicationId)
      .is("removed_at", null);
    if (panelAssignmentError) throw new Error(panelAssignmentError.message);

    const panelUserIds = activePanelMemberUserIds(panelAssignments ?? []);
    if (panelUserIds.length > 0) {
      const { error: notificationError } = await admin
        .from("user_notifications")
        .insert(
          panelUserIds.map((userId) => ({
            user_id: userId,
            notification_type: "panel_narrative_ready",
            title: "Final comment ready for panel review",
            body: `${application.school_name} — ${application.production_title ?? "Untitled production"}`,
            href: `/portal/adjudication/${applicationId}`,
            related_application_id: applicationId,
          })),
        );
      if (notificationError) {
        console.error("Unable to notify the full panel about the final comment.", {
          applicationId,
          categoryId,
          notificationError,
        });
      }
    }

    const { data: panelChannel, error: panelChannelError } = await admin
      .from("chat_channels")
      .select("id")
      .eq("application_id", applicationId)
      .eq("channel_type", ADJUDICATION_PANEL_CHAT_CHANNEL_TYPE)
      .eq("active", true)
      .limit(1)
      .maybeSingle();
    if (panelChannelError) {
      console.error("Unable to locate the panel channel for the final comment.", {
        applicationId,
        categoryId,
        panelChannelError,
      });
    } else if (panelChannel) {
      const { error: panelPostError } = await admin.from("chat_posts").insert({
        channel_id: panelChannel.id,
        author_id: editor.id,
        subject: PORTAL_FINAL_COMMENTS_READY_SUBJECT,
        body: finalCommentsReadyAnnouncement({
          schoolName: application.school_name,
          productionTitle: application.production_title,
          categoryTitles: [category.title],
        }),
      });
      if (panelPostError) {
        console.error("Unable to post the final-comment panel announcement.", {
          applicationId,
          categoryId,
          panelPostError,
        });
      } else {
        revalidatePath("/portal/chat");
      }
    }
  }

  if (approved && editor.role !== "owner") {
    if (panelApprovalSaved) {
      const { data: panelChannel, error: panelChannelError } = await admin
        .from("chat_channels")
        .select("id")
        .eq("application_id", applicationId)
        .eq("channel_type", ADJUDICATION_PANEL_CHAT_CHANNEL_TYPE)
        .eq("active", true)
        .maybeSingle();

      if (panelChannelError) {
        console.error("Unable to locate the panel channel after final-comment approval.", {
          applicationId,
          categoryId,
          panelChannelError,
        });
      } else if (panelChannel) {
        const reviewerName =
          editor.full_name?.trim() || editor.email || "A panel member";
        const { error: panelPostError } = await admin.from("chat_posts").insert({
          channel_id: panelChannel.id,
          author_id: editor.id,
          subject: `Final comment approved: ${category.title}`,
          body: `${reviewerName} approved the final comment for ${category.title}. It has been returned to the Owners for final review.`,
        });

        if (panelPostError) {
          console.error("Unable to notify the panel channel about final-comment approval.", {
            applicationId,
            categoryId,
            panelPostError,
          });
        } else {
          revalidatePath("/portal/chat");
        }
      }
    }

    try {
      await queuePanelReviewForOwnersIfReady(applicationId, editor.id);
    } catch (reviewQueueError) {
      console.error("Unable to refresh the Owner review queue after final-comment approval.", {
        applicationId,
        categoryId,
        reviewQueueError,
      });
    }
  } else if (!approved) {
    const { data: review } = await admin
      .from("adjudication_reviews")
      .select("status")
      .eq("application_id", applicationId)
      .maybeSingle();

    if (review?.status === "ready_for_owner") {
      const { error: reviewError } = await admin
        .from("adjudication_reviews")
        .update({ status: "advisory_review" })
        .eq("application_id", applicationId);
      if (reviewError) throw new Error(reviewError.message);
    }
  }

  revalidatePath(`/portal/adjudication/${applicationId}`);
}

export type OwnerPanelFeedbackSyncResult =
  | { ok: true }
  | {
      ok: false;
      code: "stale";
      latestFinalComment: string;
      latestGeneratedAt: string;
      message: string;
    }
  | { ok: false; code: "error"; message: string };

export async function syncOwnerPanelFeedbackDraft(
  applicationId: string,
  categoryId: string,
  formData: FormData,
): Promise<OwnerPanelFeedbackSyncResult> {
  try {
    await savePanelFeedback(applicationId, categoryId, formData);
    return { ok: true };
  } catch (error) {
    const message = errorMessage(error);
    if (message !== STALE_PANEL_FEEDBACK_ERROR) {
      console.error("Unable to sync the Owner panel narrative draft.", {
        applicationId,
        categoryId,
        error: message,
      });
      return {
        ok: false,
        code: "error",
        message:
          "The panel narrative could not be synced. Your draft is still saved on this device.",
      };
    }

    try {
      await requireProfile(["owner"]);
      const admin = createAdminClient();
      const { data: latestFeedback, error: latestFeedbackError } = await admin
        .from("adjudication_panel_feedback")
        .select("final_comment,generated_at")
        .eq("application_id", applicationId)
        .eq("category_id", categoryId)
        .maybeSingle();

      if (latestFeedbackError || !latestFeedback?.generated_at) {
        throw new Error(
          latestFeedbackError?.message ?? "The newer narrative was not found.",
        );
      }

      return {
        ok: false,
        code: "stale",
        latestFinalComment: latestFeedback.final_comment ?? "",
        latestGeneratedAt: latestFeedback.generated_at,
        message:
          "A newer live narrative was generated while you were editing. Choose which version to keep.",
      };
    } catch (recoveryError) {
      console.error("Unable to load the newer panel narrative version.", {
        applicationId,
        categoryId,
        error: errorMessage(recoveryError),
      });
      return {
        ok: false,
        code: "error",
        message:
          "A newer panel narrative exists, but it could not be loaded. Your draft is still saved on this device.",
      };
    }
  }
}

export async function autosavePanelFeedbackDraft(
  applicationId: string,
  categoryId: string,
  draftComment: string,
  sourceGeneratedAt: string,
) {
  const editor = await requirePanelNarrativeEditor(applicationId);
  if (editor.role === "owner") {
    throw new Error("Owner comments use the Owner review autosave workflow.");
  }

  const finalComment = draftComment.trim();
  if (!finalComment) {
    throw new Error("The final comment cannot be blank.");
  }

  const admin = createAdminClient();
  const { data: existingFeedback, error: feedbackError } = await admin
    .from("adjudication_panel_feedback")
    .select("id,status,assigned_to,approved_by,generated_at")
    .eq("application_id", applicationId)
    .eq("category_id", categoryId)
    .maybeSingle();

  if (feedbackError) throw new Error(feedbackError.message);
  if (
    !sourceGeneratedAt ||
    sourceGeneratedAt !== existingFeedback?.generated_at
  ) {
    throw new Error(
      "This final comment was regenerated after this page loaded. Refresh before editing.",
    );
  }
  if (!existingFeedback?.approved_by || existingFeedback.status !== "approved") {
    throw new Error(
      "The Owner has not sent this final comment to the panel, or it has already been panel-approved.",
    );
  }
  if (
    !isAssignedPanelNarrativeReviewer({
      assignedTo: existingFeedback.assigned_to,
      reviewerId: editor.id,
    })
  ) {
    throw new Error("This final comment is assigned to another panel member.");
  }

  const { data: existingApprover, error: approverError } = await admin
    .from("profiles")
    .select("role")
    .eq("id", existingFeedback.approved_by)
    .maybeSingle();

  if (approverError) throw new Error(approverError.message);
  if (existingApprover?.role !== "owner") {
    throw new Error("This final comment has already completed panel review.");
  }

  const { data: savedDraft, error: saveError } = await admin
    .from("adjudication_panel_feedback")
    .update({ final_comment: finalComment })
    .eq("id", existingFeedback.id)
    .eq("status", "approved")
    .eq("assigned_to", editor.id)
    .eq("approved_by", existingFeedback.approved_by)
    .eq("generated_at", sourceGeneratedAt)
    .select("updated_at")
    .maybeSingle();

  if (saveError) throw new Error(saveError.message);
  if (!savedDraft) {
    throw new Error(
      "This final comment changed while it was saving. Refresh to see the latest version.",
    );
  }

  return { savedAt: savedDraft.updated_at ?? new Date().toISOString() };
}

export async function assignPanelNarrativeReviewer(
  applicationId: string,
  categoryId: string,
  assigneeFieldName: string,
  formData: FormData,
) {
  const advisoryMember = await requireProfile(["advisory_member"]);
  const assigneeId = formText(formData, assigneeFieldName);
  const returnPath = `/portal/adjudication/${applicationId}`;
  if (!assigneeId) redirect(`${returnPath}?error=assignment`);

  let assignmentError: unknown = null;
  try {
    const supabase = await createClient();
    const { data: canReview, error: accessError } = await supabase.rpc(
      "can_advisory_review_application",
      {
        p_application_id: applicationId,
        p_user_id: advisoryMember.id,
      },
    );
    if (accessError) throw new Error(accessError.message);
    if (!canReview) {
      throw new Error("You do not have panel review access for this school.");
    }

    const admin = createAdminClient();
    const [
      feedbackResult,
      assignmentResult,
      assigneeResult,
      categoryResult,
      applicationResult,
    ] = await Promise.all([
        admin
          .from("adjudication_panel_feedback")
          .select("id,status,approved_by,assigned_to")
          .eq("application_id", applicationId)
          .eq("category_id", categoryId)
          .maybeSingle(),
        admin
          .from("adjudicator_assignments")
          .select("id")
          .eq("application_id", applicationId)
          .eq("adjudicator_user_id", assigneeId)
          .eq("can_comment", true)
          .is("removed_at", null)
          .maybeSingle(),
        admin
          .from("profiles")
          .select("id,full_name,email,role,active")
          .eq("id", assigneeId)
          .maybeSingle(),
        admin
          .from("scoring_categories")
          .select("title,rubric_id")
          .eq("id", categoryId)
          .maybeSingle(),
        admin
          .from("applications")
          .select("form_version_id")
          .eq("id", applicationId)
          .maybeSingle(),
      ]);

    const firstError = [
      feedbackResult.error,
      assignmentResult.error,
      assigneeResult.error,
      categoryResult.error,
      applicationResult.error,
    ].find(Boolean);
    if (firstError) throw new Error(firstError.message);
    if (!assignmentResult.data || !assigneeResult.data?.active) {
      throw new Error("Choose an active commenting member of this panel.");
    }
    if (
      !["adjudicator", "advisory_member"].includes(
        assigneeResult.data.role,
      )
    ) {
      throw new Error("Choose an adjudicator or Advisory Committee member.");
    }

    if (!categoryResult.data || !applicationResult.data?.form_version_id) {
      throw new Error("This category does not belong to the application.");
    }
    const { data: formVersion, error: formVersionError } = await admin
      .from("application_form_versions")
      .select("scoring_rubric_id")
      .eq("id", applicationResult.data.form_version_id)
      .maybeSingle();
    if (formVersionError) throw new Error(formVersionError.message);
    if (
      !formVersion?.scoring_rubric_id ||
      formVersion.scoring_rubric_id !== categoryResult.data.rubric_id
    ) {
      throw new Error("This category does not belong to the application.");
    }

    const { data: approver } = feedbackResult.data?.approved_by
      ? await admin
          .from("profiles")
          .select("role")
          .eq("id", feedbackResult.data.approved_by)
          .maybeSingle()
      : { data: null };
    const readyForPanelReview =
      feedbackResult.data?.status === "approved" &&
      approver?.role === "owner";

    const assignmentSaveResult = feedbackResult.data
      ? await admin
          .from("adjudication_panel_feedback")
          .update({ assigned_to: assigneeId })
          .eq("id", feedbackResult.data.id)
      : await admin.from("adjudication_panel_feedback").insert({
          application_id: applicationId,
          category_id: categoryId,
          assigned_to: assigneeId,
          status: "draft",
        });
    if (assignmentSaveResult.error) {
      throw new Error(assignmentSaveResult.error.message);
    }

    if (feedbackResult.data?.assigned_to !== assigneeId) {
      const { error: notificationError } = await admin
        .from("user_notifications")
        .insert({
          user_id: assigneeId,
          notification_type: "panel_narrative_assigned",
          title: "Final comment assigned to you",
          body: readyForPanelReview
            ? `${categoryResult.data.title} is ready for your review.`
            : `${categoryResult.data.title} will be available after the Owner sends it to the panel.`,
          href: returnPath,
          related_application_id: applicationId,
        });
      if (notificationError) {
        console.error(
          "Unable to create the panel narrative assignment notification.",
          {
            applicationId,
            categoryId,
            assigneeId,
            notificationError,
          },
        );
      }
    }
  } catch (error) {
    assignmentError = error;
  }

  if (assignmentError) {
    console.error("Unable to assign the panel narrative reviewer.", {
      applicationId,
      categoryId,
      assigneeId,
      error: assignmentError,
    });
    redirect(`${returnPath}?error=assignment`);
  }

  revalidatePath(returnPath);
  redirect(`${returnPath}?assigned=1`);
}

export async function releaseSelectedAdjudicationFeedback(
  applicationId: string,
  categoryIds: string[],
) {
  try {
    const owner = await requireProfile(["owner"]);
    const selectedCategoryIds = [
      ...new Set(categoryIds.map((categoryId) => categoryId.trim())),
    ];

    if (!UUID_PATTERN.test(applicationId)) {
      return { ok: false as const, error: "The application is not valid." };
    }
    if (
      selectedCategoryIds.length === 0 ||
      selectedCategoryIds.some((categoryId) => !UUID_PATTERN.test(categoryId))
    ) {
      return {
        ok: false as const,
        error: "Choose at least one approved comment to release.",
      };
    }

    const admin = createAdminClient();
    const { data: application, error: applicationError } = await admin
      .from("applications")
      .select("id,form_version_id,is_archived")
      .eq("id", applicationId)
      .maybeSingle();

    if (applicationError) throw new Error(applicationError.message);
    if (!application || application.is_archived) {
      return {
        ok: false as const,
        error: "This school application is no longer available.",
      };
    }

    const { data: formVersion, error: formVersionError } = await admin
      .from("application_form_versions")
      .select("scoring_rubric_id")
      .eq("id", application.form_version_id)
      .maybeSingle();

    if (formVersionError) throw new Error(formVersionError.message);
    if (!formVersion?.scoring_rubric_id) {
      return {
        ok: false as const,
        error: "This application does not have an assigned scoring rubric.",
      };
    }

    const [categoriesResult, feedbackResult, releaseResult] = await Promise.all([
      admin
        .from("scoring_categories")
        .select("id,title,sort_order,rubric_id")
        .in("id", selectedCategoryIds)
        .eq("rubric_id", formVersion.scoring_rubric_id)
        .eq("active", true),
      admin
        .from("adjudication_panel_feedback")
        .select("category_id,final_comment,status,approved_by")
        .eq("application_id", applicationId)
        .in("category_id", selectedCategoryIds),
      admin
        .from("adjudication_releases")
        .select("id,feedback_snapshot")
        .eq("application_id", applicationId)
        .maybeSingle(),
    ]);

    if (categoriesResult.error) throw new Error(categoriesResult.error.message);
    if (feedbackResult.error) throw new Error(feedbackResult.error.message);
    if (releaseResult.error) throw new Error(releaseResult.error.message);

    const categories = categoriesResult.data ?? [];
    const feedback = feedbackResult.data ?? [];
    const feedbackByCategory = new Map(
      feedback.map((item) => [item.category_id, item]),
    );
    const approverIds = [
      ...new Set(
        feedback
          .map((item) => item.approved_by)
          .filter((userId): userId is string => Boolean(userId)),
      ),
    ];
    const { data: approvers, error: approverError } = approverIds.length
      ? await admin
          .from("profiles")
          .select("id,role")
          .in("id", approverIds)
      : { data: [], error: null };

    if (approverError) throw new Error(approverError.message);
    const panelApproverIds = new Set(
      (approvers ?? [])
        .filter((approver) =>
          ["adjudicator", "advisory_member"].includes(approver.role),
        )
        .map((approver) => approver.id),
    );

    if (categories.length !== selectedCategoryIds.length) {
      return {
        ok: false as const,
        error: "One or more selected categories are not part of this rubric.",
      };
    }

    const selectedFeedback: ReleasedFeedbackSummary[] = [];
    for (const category of categories) {
      const item = feedbackByCategory.get(category.id);
      if (
        !item ||
        item.status !== "approved" ||
        !item.approved_by ||
        !panelApproverIds.has(item.approved_by) ||
        !item.final_comment?.trim()
      ) {
        return {
          ok: false as const,
          error:
            "Every selected comment must be approved by its assigned panel reviewer before school release.",
        };
      }

      selectedFeedback.push({
        category_id: category.id,
        final_comment: item.final_comment.trim(),
        sort_order: category.sort_order,
        title: category.title,
      });
    }

    const currentSnapshot = Array.isArray(releaseResult.data?.feedback_snapshot)
      ? (releaseResult.data.feedback_snapshot as ReleasedFeedbackSummary[])
      : [];
    const mergedSnapshot = mergeReleasedFeedback(
      currentSnapshot,
      selectedFeedback,
    );
    const releasedAt = new Date().toISOString();
    const saveResult = releaseResult.data
      ? await admin
          .from("adjudication_releases")
          .update({
            feedback_released_at: releasedAt,
            feedback_snapshot: mergedSnapshot,
            released_by: owner.id,
          })
          .eq("id", releaseResult.data.id)
      : await admin.from("adjudication_releases").insert({
          application_id: applicationId,
          feedback_released_at: releasedAt,
          feedback_snapshot: mergedSnapshot,
          released_by: owner.id,
        });

    if (saveResult.error) throw new Error(saveResult.error.message);

    const schoolChannelNotified = await announceAdjudicationRelease({
      applicationId,
      authorId: owner.id,
      releaseScores: false,
      releaseComments: true,
      releasedCommentTitles: [...selectedFeedback]
        .sort((left, right) => left.sort_order - right.sort_order)
        .map((item) => item.title),
    });

    revalidatePath(`/portal/adjudication/${applicationId}`);
    revalidatePath("/portal/results");
    revalidatePath("/portal/schedule");
    revalidatePath("/portal/admin/reports");

    return {
      ok: true as const,
      releasedCategoryIds: selectedCategoryIds,
      releasedCount: selectedCategoryIds.length,
      schoolChannelNotified,
    };
  } catch (error) {
    console.error("Unable to release selected adjudication comments.", {
      applicationId,
      categoryIds,
      error,
    });
    return {
      ok: false as const,
      error:
        error instanceof Error
          ? error.message
          : "The selected comments could not be released.",
    };
  }
}

export async function rereleaseAdjudicationFeedback(applicationId: string) {
  try {
    const owner = await requireProfile(["owner"]);

    if (!UUID_PATTERN.test(applicationId)) {
      return { ok: false as const, error: "The application is not valid." };
    }

    const admin = createAdminClient();
    const [applicationResult, releaseResult] = await Promise.all([
      admin
        .from("applications")
        .select("id,form_version_id,is_archived")
        .eq("id", applicationId)
        .maybeSingle(),
      admin
        .from("adjudication_releases")
        .select("id,feedback_snapshot,updated_at")
        .eq("application_id", applicationId)
        .maybeSingle(),
    ]);

    if (applicationResult.error) {
      throw new Error(applicationResult.error.message);
    }
    if (releaseResult.error) throw new Error(releaseResult.error.message);
    if (!applicationResult.data || applicationResult.data.is_archived) {
      return {
        ok: false as const,
        error: "This school application is no longer available.",
      };
    }

    const currentSnapshot = Array.isArray(
      releaseResult.data?.feedback_snapshot,
    )
      ? (releaseResult.data.feedback_snapshot as ReleasedFeedbackSummary[])
      : [];
    const releasedCategoryIds = [
      ...new Set(
        currentSnapshot
          .map((item) => item.category_id)
          .filter((categoryId) => UUID_PATTERN.test(categoryId)),
      ),
    ];

    if (!releaseResult.data || releasedCategoryIds.length === 0) {
      return {
        ok: false as const,
        error: "There are no released comments to refresh yet.",
      };
    }

    const { data: formVersion, error: formVersionError } = await admin
      .from("application_form_versions")
      .select("scoring_rubric_id")
      .eq("id", applicationResult.data.form_version_id)
      .maybeSingle();

    if (formVersionError) throw new Error(formVersionError.message);
    if (!formVersion?.scoring_rubric_id) {
      return {
        ok: false as const,
        error: "This application does not have an assigned scoring rubric.",
      };
    }

    const [categoriesResult, feedbackResult] = await Promise.all([
      admin
        .from("scoring_categories")
        .select("id,title,sort_order,rubric_id")
        .in("id", releasedCategoryIds)
        .eq("rubric_id", formVersion.scoring_rubric_id),
      admin
        .from("adjudication_panel_feedback")
        .select("category_id,final_comment,status")
        .eq("application_id", applicationId)
        .in("category_id", releasedCategoryIds),
    ]);

    if (categoriesResult.error) throw new Error(categoriesResult.error.message);
    if (feedbackResult.error) throw new Error(feedbackResult.error.message);

    const categories = categoriesResult.data ?? [];
    const feedbackByCategory = new Map(
      (feedbackResult.data ?? []).map((item) => [item.category_id, item]),
    );
    if (categories.length !== releasedCategoryIds.length) {
      return {
        ok: false as const,
        error:
          "One or more released categories are no longer part of this rubric.",
      };
    }

    const refreshedFeedback: ReleasedFeedbackSummary[] = [];
    for (const category of categories) {
      const item = feedbackByCategory.get(category.id);
      if (
        !item ||
        item.status !== "approved" ||
        !item.final_comment?.trim()
      ) {
        return {
          ok: false as const,
          error:
            "Every released category needs a current panel-approved comment before the report can be re-released.",
        };
      }

      refreshedFeedback.push({
        category_id: category.id,
        final_comment: item.final_comment.trim(),
        sort_order: category.sort_order,
        title: category.title,
      });
    }

    const currentByCategory = new Map(
      currentSnapshot.map((item) => [item.category_id, item]),
    );
    const changedFeedback = refreshedFeedback.filter((item) => {
      const released = currentByCategory.get(item.category_id);
      return (
        !released ||
        released.final_comment.trim() !== item.final_comment ||
        released.title !== item.title ||
        released.sort_order !== item.sort_order
      );
    });

    if (changedFeedback.length === 0) {
      return {
        ok: true as const,
        refreshedCount: 0,
        schoolChannelNotified: false,
      };
    }

    const mergedSnapshot = mergeReleasedFeedback(
      currentSnapshot,
      refreshedFeedback,
    );
    const { data: savedRelease, error: saveError } = await admin
      .from("adjudication_releases")
      .update({
        feedback_released_at: new Date().toISOString(),
        feedback_snapshot: mergedSnapshot,
        released_by: owner.id,
      })
      .eq("id", releaseResult.data.id)
      .eq("updated_at", releaseResult.data.updated_at)
      .select("id")
      .maybeSingle();

    if (saveError) throw new Error(saveError.message);
    if (!savedRelease) {
      return {
        ok: false as const,
        error:
          "The released report changed while you were refreshing it. Reopen Review All Comments and try again.",
      };
    }

    const schoolChannelNotified = await announceAdjudicationRelease({
      applicationId,
      authorId: owner.id,
      releaseScores: false,
      releaseComments: true,
      releasedCommentTitles: [...changedFeedback]
        .sort((left, right) => left.sort_order - right.sort_order)
        .map((item) => item.title),
      rerelease: true,
    });

    revalidatePath(`/portal/adjudication/${applicationId}`);
    revalidatePath("/portal/results");
    revalidatePath("/portal/schedule");
    revalidatePath("/portal/admin/reports");

    return {
      ok: true as const,
      refreshedCount: changedFeedback.length,
      schoolChannelNotified,
    };
  } catch (error) {
    console.error("Unable to re-release adjudication comments.", {
      applicationId,
      error,
    });
    return {
      ok: false as const,
      error:
        error instanceof Error
          ? error.message
          : "The released report could not be refreshed.",
    };
  }
}

export async function releaseAdjudicationResults(
  applicationId: string,
  formData: FormData,
) {
  const owner = await requireProfile(["owner"]);
  const releaseScores = formData.get("release_scores") === "on";
  const releaseFeedback = formData.get("release_feedback") === "on";
  const releaseNotes = formText(formData, "release_notes");
  if (!releaseScores && !releaseFeedback) throw new Error("Choose scores, feedback, or both.");

  if (releaseFeedback) {
    const readiness = await queuePanelReviewForOwnersIfReady(
      applicationId,
      owner.id,
    );
    if (readiness === "not_ready") {
      throw new Error(
        "Every final comment must be approved by the panel before it can be released to the school.",
      );
    }
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("release_adjudication", {
    p_application_id: applicationId,
    p_release_scores: releaseScores,
    p_release_feedback: releaseFeedback,
    p_release_notes: releaseNotes || null,
  });
  if (error) throw new Error(error.message);

  const schoolChannelNotified = await announceAdjudicationRelease({
    applicationId,
    authorId: owner.id,
    releaseScores,
    releaseComments: releaseFeedback,
  });

  revalidatePath(`/portal/adjudication/${applicationId}`);
  revalidatePath("/portal/results");
  revalidatePath("/portal/schedule");
  revalidatePath("/portal/admin/reports");
  redirect(
    `/portal/adjudication/${applicationId}?released=1&channel_notice=${
      schoolChannelNotified ? "sent" : "failed"
    }`,
  );
}
