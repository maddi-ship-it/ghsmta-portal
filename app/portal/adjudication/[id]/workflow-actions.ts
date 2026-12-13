"use server";

import { revalidatePath } from "next/cache";

import { queuePanelReviewForOwnersIfReady } from "@/lib/adjudication-owner-review";
import { syncActingCandidatesFromCategoryReview } from "@/app/portal/adjudication/[id]/candidate-actions";
import {
  completedNarrativeAssignmentsNow,
  narrativeAssignmentAnnouncement,
} from "@/lib/adjudication-narrative-assignments";
import {
  isValidTwoPointRange,
  twoPointRangeFromStart,
} from "@/lib/adjudication-ranges";
import { PORTAL_NARRATIVE_ASSIGNMENTS_SUBJECT } from "@/lib/chat/portal-authored";
import {
  categoryDecisionRangeIsReady,
  categoryDecisionNeedsSave,
  type CategorySaveIntent,
  type CategoryDecision,
  type ExistingCategoryProposal,
} from "@/lib/adjudication-category-decisions";
import { requireProfile } from "@/lib/auth";
import { logEvent } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type { AppRole } from "@/lib/types";

function text(formData: FormData, key: string) {
  return String(formData.get(key) ?? "").trim();
}

export type CategoryProposalSaveResult = {
  ok: boolean;
  error?: string;
  message?: string;
  changedCount?: number;
  attemptId?: string;
  intent?: CategorySaveIntent;
};

export type PanelAssignmentAnnouncementResult = {
  ok: boolean;
  error?: string;
  message?: string;
  sentCount?: number;
  attemptId?: string;
};

export type PanelAssignmentSaveResult = {
  ok: boolean;
  categoryId: string;
  assignedTo: string | null;
  error?: string;
  changedCount?: number;
  attemptId?: string;
};

export type FullScoreRangeSaveResult = {
  ok: boolean;
  error?: string;
  message?: string;
  changedCount?: number;
  attemptId?: string;
};

const ACTIVE_APPLICATION_ERROR = "The active application was not found.";

export async function saveFullScoreCategoryRanges(
  applicationId: string,
  categoryEligibilityDefaults: Record<string, boolean>,
  _previous: FullScoreRangeSaveResult,
  formData: FormData,
): Promise<FullScoreRangeSaveResult> {
  const profile = await requireProfile(["advisory_member", "owner"]);
  const attemptId = new Date().toISOString();
  const categoryIds = [
    ...new Set(
      formData
        .getAll("range_category_id")
        .map(String)
        .filter(Boolean),
    ),
  ];

  if (categoryIds.length === 0) {
    return {
      ok: false,
      error: "No category ranges were submitted.",
      attemptId,
    };
  }

  const selectedRanges = new Map<
    string,
    { rangeMinimum: number; rangeMaximum: number } | null
  >();

  for (const categoryId of categoryIds) {
    const selectedValue = text(formData, `full_score_range_${categoryId}`);
    const range = selectedValue ? twoPointRangeFromStart(selectedValue) : null;

    if (selectedValue && !range) {
      return {
        ok: false,
        error: "Choose a valid two-point range for every edited category.",
        attemptId,
      };
    }
    selectedRanges.set(categoryId, range);
  }

  const supabase = await createClient();
  const { data: canReview, error: accessError } = await supabase.rpc(
    "can_advisory_review_application",
    {
      p_application_id: applicationId,
      p_user_id: profile.id,
    },
  );

  if (accessError || !canReview) {
    return {
      ok: false,
      error: accessError
        ? "We couldn't confirm access to this review. Please try again."
        : "You are no longer assigned to review this application.",
      attemptId,
    };
  }

  const { data: existingRows, error: existingError } = await supabase
    .from("adjudication_category_proposals")
    .select(
      "category_id,is_eligible,range_min,range_max,status,advisory_note,owner_override_note",
    )
    .eq("application_id", applicationId)
    .in("category_id", categoryIds);

  if (existingError) {
    logEvent("error", "adjudication.full_score_range_load_failed", {
      applicationId,
      actorId: profile.id,
      code: existingError.code,
      message: existingError.message,
    });
    return {
      ok: false,
      error: "We couldn't load the saved category ranges. Please try again.",
      attemptId,
    };
  }

  const existingByCategory = new Map(
    (existingRows ?? []).map((proposal) => [proposal.category_id, proposal]),
  );
  const decisions = categoryIds.flatMap((categoryId) => {
    const existing = existingByCategory.get(categoryId);
    const selectedRange = selectedRanges.get(categoryId) ?? null;
    const rangeMinimum = selectedRange?.rangeMinimum ?? null;
    const rangeMaximum = selectedRange?.rangeMaximum ?? null;

    if (
      (!existing && selectedRange == null) ||
      (existing &&
        numbersMatch(existing.range_min, rangeMinimum) &&
        numbersMatch(existing.range_max, rangeMaximum))
    ) {
      return [];
    }

    return [
      {
        category_id: categoryId,
        is_eligible:
          existing?.is_eligible ??
          categoryEligibilityDefaults[categoryId] ??
          true,
        range_min: rangeMinimum,
        range_max: rangeMaximum,
        advisory_note: existing?.advisory_note ?? null,
        owner_override_note: existing?.owner_override_note ?? null,
      },
    ];
  });

  if (decisions.length === 0) {
    return {
      ok: true,
      changedCount: 0,
      message: "The two-point ranges are already up to date.",
      attemptId,
    };
  }

  const { data: changedCount, error: saveError } = await supabase.rpc(
    "save_adjudication_category_proposal_drafts",
    {
      p_application_id: applicationId,
      p_decisions: decisions,
    },
  );

  if (saveError) {
    logEvent("error", "adjudication.full_score_range_save_failed", {
      applicationId,
      actorId: profile.id,
      code: saveError.code,
      message: saveError.message,
    });
    return {
      ok: false,
      error: "We couldn't save the two-point ranges. Please try again.",
      attemptId,
    };
  }

  const savedCount = Number(changedCount ?? decisions.length);
  revalidatePath(`/portal/adjudication/${applicationId}`);

  return {
    ok: true,
    changedCount: savedCount,
    message: `${savedCount} two-point range${savedCount === 1 ? "" : "s"} saved to Review All Categories.`,
    attemptId,
  };
}

function numbersMatch(
  left: number | string | null,
  right: number | null,
) {
  if (left == null || right == null) return left == null && right == null;
  return Number(left) === right;
}

async function autoApproveAdvisorySubmittedCategories({
  applicationId,
  advisoryUserId,
  categoryIds,
}: {
  applicationId: string;
  advisoryUserId: string;
  categoryIds: string[];
}) {
  const admin = createAdminClient();
  const { data: assignment, error: assignmentError } = await admin
    .from("adjudicator_assignments")
    .select("id")
    .eq("application_id", applicationId)
    .eq("adjudicator_user_id", advisoryUserId)
    .eq("can_score", true)
    .is("removed_at", null)
    .maybeSingle();

  if (assignmentError) throw new Error(assignmentError.message);
  if (!assignment || categoryIds.length === 0) return 0;

  const { data: proposals, error: proposalError } = await admin
    .from("adjudication_category_proposals")
    .select("id,range_min,range_max,status")
    .eq("application_id", applicationId)
    .neq("status", "draft")
    .in("category_id", categoryIds);

  if (proposalError) throw new Error(proposalError.message);

  const validProposals = (proposals ?? []).filter((proposal) =>
    proposal.status !== "approved" &&
    proposal.status !== "overridden" &&
    isValidTwoPointRange(proposal.range_min, proposal.range_max),
  );
  if (validProposals.length === 0) return 0;

  const proposalIds = validProposals.map((proposal) => proposal.id);
  const { data: existingApprovals, error: approvalReadError } = await admin
    .from("adjudication_category_approvals")
    .select("proposal_id,response")
    .eq("adjudicator_user_id", advisoryUserId)
    .in("proposal_id", proposalIds);

  if (approvalReadError) throw new Error(approvalReadError.message);

  const approvedProposalIds = new Set(
    (existingApprovals ?? [])
      .filter((approval) => approval.response === "approved")
      .map((approval) => approval.proposal_id),
  );
  const proposalsToApprove = validProposals.filter(
    (proposal) => !approvedProposalIds.has(proposal.id),
  );
  if (proposalsToApprove.length === 0) return 0;

  const respondedAt = new Date().toISOString();
  const { error: approvalSaveError } = await admin
    .from("adjudication_category_approvals")
    .upsert(
      proposalsToApprove.map((proposal) => ({
        proposal_id: proposal.id,
        adjudicator_user_id: advisoryUserId,
        eligibility_approved: true,
        range_approved: true,
        response: "approved",
        comment: null,
        responded_at: respondedAt,
      })),
      { onConflict: "proposal_id,adjudicator_user_id" },
    );

  if (approvalSaveError) throw new Error(approvalSaveError.message);
  return proposalsToApprove.length;
}

async function saveAssignedWorkspaceCategoryProposals({
  applicationId,
  actorId,
  actorRole,
  decisions,
  sendForApproval,
}: {
  applicationId: string;
  actorId: string;
  actorRole: AppRole;
  decisions: CategoryDecision[];
  sendForApproval: boolean;
}) {
  const admin = createAdminClient();
  const { data: application, error: applicationError } = await admin
    .from("applications")
    .select("id,form_version_id,is_archived")
    .eq("id", applicationId)
    .maybeSingle();

  if (applicationError) throw new Error(applicationError.message);
  if (!application || application.is_archived) {
    throw new Error("This application is no longer available for review.");
  }
  if (!application.form_version_id) {
    throw new Error("This application does not have a published form.");
  }

  const { data: formVersion, error: formVersionError } = await admin
    .from("application_form_versions")
    .select("scoring_rubric_id")
    .eq("id", application.form_version_id)
    .maybeSingle();

  if (formVersionError) throw new Error(formVersionError.message);
  if (!formVersion?.scoring_rubric_id) {
    throw new Error("No scoring rubric is assigned to this application.");
  }

  const { data: categoryRows, error: categoryError } = await admin
    .from("scoring_categories")
    .select("id")
    .eq("rubric_id", formVersion.scoring_rubric_id)
    .eq("active", true);

  if (categoryError) throw new Error(categoryError.message);
  const validCategoryIds = new Set(
    (categoryRows ?? []).map((category) => category.id),
  );
  const submittedCategoryIds = new Set(
    decisions.map((decision) => decision.category_id),
  );

  if (
    submittedCategoryIds.size !== decisions.length ||
    decisions.some((decision) => !validCategoryIds.has(decision.category_id))
  ) {
    throw new Error(
      "A submitted category does not belong to this application rubric.",
    );
  }

  const { data: existingRows, error: existingError } = await admin
    .from("adjudication_category_proposals")
    .select(
      "id,category_id,proposed_by,is_eligible,range_min,range_max,status,advisory_note,owner_override_note,approved_at",
    )
    .eq("application_id", applicationId)
    .in("category_id", [...submittedCategoryIds]);

  if (existingError) throw new Error(existingError.message);
  const existingByCategory = new Map(
    ((existingRows ?? []) as ExistingCategoryProposal[]).map((proposal) => [
      proposal.category_id,
      proposal,
    ]),
  );
  const changedCategoryIds = new Set<string>();
  const proposalRows = decisions.flatMap((decision) => {
    const existing = existingByCategory.get(decision.category_id);

    if (
      existing?.status === "overridden" &&
      actorRole !== "owner"
    ) {
      return [];
    }

    const ownerOverride =
      actorRole === "owner" && decision.owner_override;
    const ownerOverrideNote =
      actorRole === "owner" ? decision.owner_override_note : null;
    const contentChanged =
      !existing ||
      existing.is_eligible !== decision.is_eligible ||
      !numbersMatch(existing.range_min, decision.range_min) ||
      !numbersMatch(existing.range_max, decision.range_max) ||
      existing.advisory_note !== decision.advisory_note ||
      (actorRole === "owner" &&
        existing.owner_override_note !== ownerOverrideNote) ||
      (ownerOverride && existing.status !== "overridden") ||
      (!ownerOverride && existing.status === "overridden");
    const nextStatus = !sendForApproval
      ? existing && !contentChanged
        ? existing.status
        : "draft"
      : ownerOverride
      ? "overridden"
      : existing && !contentChanged && existing.status !== "draft"
        ? existing.status
        : "proposed";
    const decisionChanged =
      contentChanged || existing?.status !== nextStatus;

    if (decisionChanged) changedCategoryIds.add(decision.category_id);

    return [
      {
        application_id: applicationId,
        category_id: decision.category_id,
        proposed_by: actorId,
        is_eligible: decision.is_eligible,
        range_min: decision.range_min,
        range_max: decision.range_max,
        status: nextStatus,
        advisory_note: decision.advisory_note,
        owner_override_note: ownerOverrideNote,
        approved_at:
          nextStatus === "approved" ? (existing?.approved_at ?? null) : null,
      },
    ];
  });

  if (proposalRows.length === 0) return 0;

  const { data: savedRows, error: saveError } = await admin
    .from("adjudication_category_proposals")
    .upsert(proposalRows, { onConflict: "application_id,category_id" })
    .select("id,category_id");

  if (saveError) throw new Error(saveError.message);

  const changedProposalIds = (savedRows ?? [])
    .filter((proposal) => changedCategoryIds.has(proposal.category_id))
    .map((proposal) => proposal.id);

  if (changedProposalIds.length > 0) {
    const { error: approvalError } = await admin
      .from("adjudication_category_approvals")
      .delete()
      .in("proposal_id", changedProposalIds);

    if (approvalError) throw new Error(approvalError.message);

    const { data: assignments, error: assignmentError } = await admin
      .from("adjudicator_assignments")
      .select("adjudicator_user_id")
      .eq("application_id", applicationId)
      .eq("can_score", true)
      .is("removed_at", null);

    if (assignmentError) throw new Error(assignmentError.message);
    const recipientIds = [
      ...new Set(
        (assignments ?? []).map(
          (assignment) => assignment.adjudicator_user_id,
        ),
      ),
    ];

    if (sendForApproval && recipientIds.length > 0) {
      const changedCount = changedCategoryIds.size;
      const { error: notificationError } = await admin
        .from("user_notifications")
        .insert(
          recipientIds.map((userId) => ({
            user_id: userId,
            notification_type: "category_approval_required",
            title: "Category decisions ready for review",
            body: `${changedCount} eligibility or two-point range decision${changedCount === 1 ? "" : "s"} updated.`,
            href: `/portal/adjudication/${applicationId}`,
            related_application_id: applicationId,
          })),
        );

      if (notificationError) {
        logEvent("warn", "adjudication.category_proposal_notification_failed", {
          applicationId,
          actorId,
          message: notificationError.message,
        });
      }
    }
  }

  return changedCategoryIds.size;
}

async function savePanelNarrativeAssignments({
  applicationId,
  actorId,
  categoryIds,
  announcementCategoryIds,
  announceChanges,
  formData,
}: {
  applicationId: string;
  actorId: string;
  categoryIds: string[];
  announcementCategoryIds: string[];
  announceChanges: boolean;
  formData: FormData;
}) {
  const assignments = categoryIds.flatMap((categoryId) => {
    const fieldName = `assigned_to_${categoryId}`;
    if (!formData.has(fieldName)) return [];

    return [{
      categoryId,
      assignedTo: text(formData, fieldName) || null,
    }];
  });
  const admin = createAdminClient();
  const { data: application, error: applicationError } = await admin
    .from("applications")
    .select("form_version_id,school_name,production_title")
    .eq("id", applicationId)
    .maybeSingle();

  if (applicationError) throw new Error(applicationError.message);
  if (!application?.form_version_id) {
    throw new Error("This application does not have a published form.");
  }

  const { data: formVersion, error: formVersionError } = await admin
    .from("application_form_versions")
    .select("scoring_rubric_id")
    .eq("id", application.form_version_id)
    .maybeSingle();

  if (formVersionError) throw new Error(formVersionError.message);
  if (!formVersion?.scoring_rubric_id) {
    throw new Error("No scoring rubric is assigned to this application.");
  }

  const [categoryResult, feedbackResult, panelAssignmentResult] =
    await Promise.all([
      admin
        .from("scoring_categories")
        .select("id,title")
        .eq("rubric_id", formVersion.scoring_rubric_id)
        .eq("active", true)
        .in("id", categoryIds),
      admin
        .from("adjudication_panel_feedback")
        .select("id,category_id,assigned_to")
        .eq("application_id", applicationId)
        .in("category_id", categoryIds),
      admin
        .from("adjudicator_assignments")
        .select("adjudicator_user_id")
        .eq("application_id", applicationId)
        .eq("can_comment", true)
        .is("removed_at", null),
    ]);

  const firstError = [
    categoryResult.error,
    feedbackResult.error,
    panelAssignmentResult.error,
  ].find(Boolean);
  if (firstError) throw new Error(firstError.message);

  const categoryById = new Map(
    (categoryResult.data ?? []).map((category) => [category.id, category]),
  );
  if (categoryIds.some((categoryId) => !categoryById.has(categoryId))) {
    throw new Error(
      "A submitted category does not belong to this application rubric.",
    );
  }

  const feedbackByCategory = new Map(
    (feedbackResult.data ?? []).map((feedback) => [
      feedback.category_id,
      feedback,
    ]),
  );
  const changedAssignments = assignments.filter(
    (assignment) =>
      (feedbackByCategory.get(assignment.categoryId)?.assigned_to ?? null) !==
      assignment.assignedTo,
  );
  const selectedReviewerIds = [
    ...new Set(
      changedAssignments.flatMap((assignment) =>
        assignment.assignedTo ? [assignment.assignedTo] : [],
      ),
    ),
  ];
  const panelReviewerIds = new Set(
    (panelAssignmentResult.data ?? []).map(
      (assignment) => assignment.adjudicator_user_id,
    ),
  );
  const { data: reviewerProfiles, error: reviewerProfileError } =
    selectedReviewerIds.length > 0
      ? await admin
          .from("profiles")
          .select("id,email,full_name,active,role")
          .in("id", selectedReviewerIds)
      : { data: [], error: null };

  if (reviewerProfileError) throw new Error(reviewerProfileError.message);
  const validReviewerIds = new Set(
    (reviewerProfiles ?? [])
      .filter(
        (reviewer) =>
          reviewer.active &&
          ["adjudicator", "advisory_member"].includes(reviewer.role) &&
          panelReviewerIds.has(reviewer.id),
      )
      .map((reviewer) => reviewer.id),
  );
  if (
    selectedReviewerIds.some((reviewerId) => !validReviewerIds.has(reviewerId))
  ) {
    throw new Error("Choose an active commenting member of this panel.");
  }

  const assignmentSaveResults = await Promise.all(
    changedAssignments.map((assignment) => {
      const existing = feedbackByCategory.get(assignment.categoryId);
      return existing
        ? admin
            .from("adjudication_panel_feedback")
            .update({ assigned_to: assignment.assignedTo })
            .eq("id", existing.id)
        : assignment.assignedTo
          ? admin.from("adjudication_panel_feedback").insert({
              application_id: applicationId,
              category_id: assignment.categoryId,
              assigned_to: assignment.assignedTo,
              status: "draft",
            })
          : Promise.resolve({ error: null });
    }),
  );
  const assignmentSaveError = assignmentSaveResults.find(
    (result) => result.error,
  )?.error;
  if (assignmentSaveError) throw new Error(assignmentSaveError.message);

  const notifications = changedAssignments.flatMap((assignment) => {
    if (!assignment.assignedTo) return [];
    return [
      {
        user_id: assignment.assignedTo,
        notification_type: "panel_narrative_assigned",
        title: "Final comment assigned to you",
        body: `You are assigned to the final comment for ${categoryById.get(assignment.categoryId)?.title ?? "this category"}.`,
        href: `/portal/adjudication/${applicationId}`,
        related_application_id: applicationId,
      },
    ];
  });

  if (announceChanges && notifications.length > 0) {
    const { error: notificationError } = await admin
      .from("user_notifications")
      .insert(notifications);
    if (notificationError) {
      logEvent("warn", "adjudication.narrative_assignment_notification_failed", {
        applicationId,
        actorId,
        message: notificationError.message,
      });
    }
  }

  if (
    announceChanges &&
    changedAssignments.length > 0 &&
    completedNarrativeAssignmentsNow({
      categoryIds: announcementCategoryIds,
      previousAssignments: categoryIds.map((categoryId) => ({
        categoryId,
        assignedTo:
          feedbackByCategory.get(categoryId)?.assigned_to ?? null,
      })),
      nextAssignments: assignments,
    })
  ) {
    const reviewerById = new Map(
      (reviewerProfiles ?? []).map((reviewer) => [reviewer.id, reviewer]),
    );
    const announcementCategoryIdSet = new Set(announcementCategoryIds);
    const announcementAssignments = assignments
      .filter((assignment) =>
        announcementCategoryIdSet.has(assignment.categoryId),
      )
      .map((assignment) => {
        const reviewer = assignment.assignedTo
          ? reviewerById.get(assignment.assignedTo)
          : null;
        const reviewerName =
          reviewer?.full_name?.trim() || reviewer?.email || "Panel member";
        const categoryTitle =
          categoryById.get(assignment.categoryId)?.title ?? "Category";
        return { categoryTitle, reviewerName };
      });
    const { data: panelChannel, error: panelChannelError } = await admin
      .from("chat_channels")
      .select("id")
      .eq("application_id", applicationId)
      .eq("channel_type", "school")
      .eq("active", true)
      .limit(1)
      .maybeSingle();

    if (panelChannelError) {
      logEvent("warn", "adjudication.assignment_chat_channel_lookup_failed", {
        applicationId,
        actorId,
        message: panelChannelError.message,
      });
    } else if (panelChannel) {
      const { error: announcementError } = await admin.from("chat_posts").insert({
        channel_id: panelChannel.id,
        author_id: actorId,
        subject: PORTAL_NARRATIVE_ASSIGNMENTS_SUBJECT,
        body: narrativeAssignmentAnnouncement({
          schoolName: application.school_name,
          productionTitle: application.production_title,
          assignments: announcementAssignments,
        }),
      });

      if (announcementError) {
        logEvent("warn", "adjudication.assignment_chat_announcement_failed", {
          applicationId,
          actorId,
          message: announcementError.message,
        });
      }
    }
  }

  return changedAssignments.length;
}

export async function savePanelNarrativeAssignment(
  applicationId: string,
  categoryId: string,
  assignedTo: string | null,
): Promise<PanelAssignmentSaveResult> {
  const profile = await requireProfile(["advisory_member", "owner"]);
  const attemptId = new Date().toISOString();
  const supabase = await createClient();
  const { data: canReview, error: accessError } = await supabase.rpc(
    "can_advisory_review_application",
    {
      p_application_id: applicationId,
      p_user_id: profile.id,
    },
  );

  if (accessError || !canReview) {
    logEvent("warn", "adjudication.narrative_assignment_autosave_denied", {
      applicationId,
      actorId: profile.id,
      categoryId,
      message: accessError?.message ?? "Review access is no longer active.",
    });
    return {
      ok: false,
      categoryId,
      assignedTo,
      error: accessError
        ? "We couldn't confirm access to this review. Please try again."
        : "You are no longer assigned to review this application.",
      attemptId,
    };
  }

  const formData = new FormData();
  formData.set(`assigned_to_${categoryId}`, assignedTo ?? "");

  try {
    const changedCount = await savePanelNarrativeAssignments({
      applicationId,
      actorId: profile.id,
      categoryIds: [categoryId],
      announcementCategoryIds: [],
      announceChanges: false,
      formData,
    });
    revalidatePath(`/portal/adjudication/${applicationId}`);
    return {
      ok: true,
      categoryId,
      assignedTo,
      changedCount,
      attemptId,
    };
  } catch (assignmentError) {
    const message =
      assignmentError instanceof Error
        ? assignmentError.message
        : "The final comment assignment could not be saved.";
    logEvent("error", "adjudication.narrative_assignment_autosave_failed", {
      applicationId,
      actorId: profile.id,
      categoryId,
      message,
    });
    return {
      ok: false,
      categoryId,
      assignedTo,
      error: message,
      attemptId,
    };
  }
}

export async function saveAllCategoryProposals(
  applicationId: string,
  _previous: CategoryProposalSaveResult,
  formData: FormData,
): Promise<CategoryProposalSaveResult> {
  const profile = await requireProfile(["advisory_member", "owner"]);
  const attemptId = new Date().toISOString();
  const intent: CategorySaveIntent =
    text(formData, "save_intent") === "approval" ? "approval" : "draft";
  const categoryIds = [
    ...new Set(
      formData
        .getAll("category_id")
        .map(String)
        .filter(Boolean),
    ),
  ];

  if (categoryIds.length === 0) {
    return { ok: false, error: "No categories were submitted.", attemptId };
  }

  const scoreabilityDecisions = categoryIds.map((categoryId) => ({
    category_id: categoryId,
    is_scoreable: formData.get(`scoreable_${categoryId}`) === "on",
    reason: text(formData, `scoreability_reason_${categoryId}`) || null,
  }));
  const scoreabilityByCategory = new Map(
    scoreabilityDecisions.map((decision) => [
      decision.category_id,
      decision.is_scoreable,
    ]),
  );
  const decisions: CategoryDecision[] = categoryIds.map((categoryId) => {
    const eligible = formData.get(`eligible_${categoryId}`) === "on";
    const rangeText = text(formData, `range_${categoryId}`);
    const range = twoPointRangeFromStart(rangeText);

    return {
      category_id: categoryId,
      is_eligible: eligible,
      is_scoreable: scoreabilityByCategory.get(categoryId) ?? true,
      range_min: range?.rangeMinimum ?? Number.NaN,
      range_max: range?.rangeMaximum ?? Number.NaN,
      advisory_note: text(formData, `note_${categoryId}`) || null,
      owner_override: formData.get(`override_${categoryId}`) === "on",
      owner_override_note:
        text(formData, `override_note_${categoryId}`) || null,
    };
  });

  const supabase = await createClient();
  const { data: canReview, error: accessError } = await supabase.rpc(
    "can_advisory_review_application",
    {
      p_application_id: applicationId,
      p_user_id: profile.id,
    },
  );

  if (accessError) {
    logEvent("error", "adjudication.category_proposal_access_check_failed", {
      applicationId,
      actorId: profile.id,
      message: accessError.message,
    });
    return {
      ok: false,
      error: "We couldn't confirm access to this review. Please try again.",
      attemptId,
    };
  }
  if (!canReview) {
    return {
      ok: false,
      error: "You are no longer assigned to review this application.",
      attemptId,
    };
  }

  const [existingProposalResult, existingScoreabilityResult] =
    await Promise.all([
      supabase
        .from("adjudication_category_proposals")
        .select(
          "id,category_id,proposed_by,is_eligible,range_min,range_max,status,advisory_note,owner_override_note,approved_at",
        )
        .eq("application_id", applicationId)
        .in("category_id", categoryIds),
      supabase
        .from("adjudication_category_scoreability")
        .select("category_id,is_scoreable,reason")
        .eq("application_id", applicationId)
        .in("category_id", categoryIds),
    ]);

  if (existingProposalResult.error || existingScoreabilityResult.error) {
    logEvent("error", "adjudication.category_proposal_load_failed", {
      applicationId,
      actorId: profile.id,
      code:
        existingProposalResult.error?.code ??
        existingScoreabilityResult.error?.code,
      message:
        existingProposalResult.error?.message ??
        existingScoreabilityResult.error?.message,
    });
    return {
      ok: false,
      error: "We couldn't load the existing category decisions. Please try again.",
      attemptId,
    };
  }

  const existingByCategory = new Map(
    ((existingProposalResult.data ?? []) as ExistingCategoryProposal[]).map(
      (proposal) => [proposal.category_id, proposal],
    ),
  );
  const existingScoreabilityByCategory = new Map(
    (existingScoreabilityResult.data ?? []).map((row) => [
      row.category_id,
      row,
    ]),
  );
  const savableDecisions = decisions.map((decision) => {
    const hasMissingRange =
      !Number.isFinite(decision.range_min) ||
      !Number.isFinite(decision.range_max);

    return hasMissingRange &&
      (intent === "draft" || decision.is_scoreable === false)
      ? { ...decision, range_min: null, range_max: null }
      : decision;
  });
  const changedDecisions = savableDecisions.filter((decision) =>
    categoryDecisionNeedsSave(
      decision,
      existingByCategory.get(decision.category_id),
      profile.role,
      intent,
    ),
  );
  const changedScoreability = scoreabilityDecisions.filter((decision) => {
    const existing = existingScoreabilityByCategory.get(decision.category_id);
    return existing
      ? existing.is_scoreable !== decision.is_scoreable ||
          existing.reason !== decision.reason
      : !decision.is_scoreable || decision.reason != null;
  });

  if (
    intent === "approval" &&
    decisions.some(
      (decision) =>
        !categoryDecisionRangeIsReady({
          isScoreable: decision.is_scoreable !== false,
          rangeMinimum: decision.range_min,
          rangeMaximum: decision.range_max,
        }),
    )
  ) {
    return {
      ok: false,
      error:
        "Every applicable category needs a valid two-point range.",
      attemptId,
      intent,
    };
  }

  if (
    intent === "approval" &&
    profile.role === "owner" &&
    changedDecisions.some(
      (decision) =>
        decision.owner_override && !decision.owner_override_note,
    )
  ) {
    return {
      ok: false,
      error: "Every Owner override needs an override note.",
      attemptId,
      intent,
    };
  }

  let changedCount = 0;
  if (changedDecisions.length > 0) {
    const { data, error } = await supabase.rpc(
      intent === "draft"
        ? "save_adjudication_category_proposal_drafts"
        : "save_all_adjudication_category_proposals",
      {
        p_application_id: applicationId,
        p_decisions: changedDecisions,
      },
    );

    changedCount = Number(data ?? 0);
    if (error) {
      if (error.message === ACTIVE_APPLICATION_ERROR) {
        try {
          changedCount = await saveAssignedWorkspaceCategoryProposals({
            applicationId,
            actorId: profile.id,
            actorRole: profile.role,
            decisions: changedDecisions,
            sendForApproval: intent === "approval",
          });
        } catch (fallbackError) {
          const message =
            fallbackError instanceof Error
              ? fallbackError.message
              : "Unable to save the category decisions.";
          logEvent("error", "adjudication.category_proposal_fallback_failed", {
            applicationId,
            actorId: profile.id,
            message,
          });
          return {
            ok: false,
            error: message,
            attemptId,
          };
        }
      } else {
        logEvent("error", "adjudication.category_proposal_save_failed", {
          applicationId,
          actorId: profile.id,
          code: error.code,
          message: error.message,
        });
        return {
          ok: false,
          error: error.message,
          attemptId,
        };
      }
    }
  }

  let autoApprovedCount = 0;
  if (intent === "approval" && profile.role === "advisory_member") {
    try {
      autoApprovedCount = await autoApproveAdvisorySubmittedCategories({
        applicationId,
        advisoryUserId: profile.id,
        categoryIds,
      });
    } catch (approvalError) {
      const message =
        approvalError instanceof Error
          ? approvalError.message
          : "Your category approvals could not be recorded.";
      logEvent("error", "adjudication.advisory_auto_approval_failed", {
        applicationId,
        actorId: profile.id,
        message,
      });
      return {
        ok: false,
        error: "The decisions were saved, but your approvals could not be recorded. Please try again.",
        attemptId,
      };
    }
  }

  if (changedScoreability.length > 0) {
    const { error: scoreabilityError } = await supabase
      .from("adjudication_category_scoreability")
      .upsert(
        changedScoreability.map((decision) => ({
          application_id: applicationId,
          category_id: decision.category_id,
          is_scoreable: decision.is_scoreable,
          reason: decision.reason,
          marked_by: profile.id,
        })),
        { onConflict: "application_id,category_id" },
      );

    if (scoreabilityError) {
      logEvent("error", "adjudication.category_scoreability_save_failed", {
        applicationId,
        actorId: profile.id,
        code: scoreabilityError.code,
        message: scoreabilityError.message,
      });
      return {
        ok: false,
        error: "The applicability settings could not be saved.",
        attemptId,
      };
    }

    changedCount += changedScoreability.length;
  }

  if (
    profile.role === "advisory_member" ||
    profile.role === "owner"
  ) {
    try {
      changedCount += await savePanelNarrativeAssignments({
        applicationId,
        actorId: profile.id,
        categoryIds,
        announcementCategoryIds: scoreabilityDecisions
          .filter((decision) => decision.is_scoreable)
          .map((decision) => decision.category_id),
        announceChanges: intent === "approval",
        formData,
      });
    } catch (assignmentError) {
      const message =
        assignmentError instanceof Error
          ? assignmentError.message
          : "The final comment assignments could not be saved.";
      logEvent("error", "adjudication.narrative_assignment_save_failed", {
        applicationId,
        actorId: profile.id,
        message,
      });
      return { ok: false, error: message, attemptId };
    }
  }

  if (profile.role === "advisory_member") {
    try {
      const candidateResult = await syncActingCandidatesFromCategoryReview(
        applicationId,
        intent,
        formData,
      );
      if (candidateResult.changed) changedCount += 1;
    } catch (candidateError) {
      const message =
        candidateError instanceof Error
          ? candidateError.message
          : "The acting candidates could not be saved.";
      logEvent("error", "adjudication.acting_candidates_sync_failed", {
        applicationId,
        actorId: profile.id,
        intent,
        message,
      });
      return {
        ok: false,
        error: `The category decisions were saved, but the acting candidates were not: ${message}`,
        attemptId,
        intent,
      };
    }
  }

  if (intent === "approval") {
    try {
      await queuePanelReviewForOwnersIfReady(applicationId, profile.id);
    } catch (queueError) {
      logEvent("warn", "adjudication.owner_review_queue_check_failed", {
        applicationId,
        actorId: profile.id,
        message:
          queueError instanceof Error
            ? queueError.message
            : "Owner review queue check failed.",
      });
    }
  }

  revalidatePath(`/portal/adjudication/${applicationId}`);
  return {
    ok: true,
    changedCount,
    intent,
    message:
      intent === "draft"
        ? changedCount === 0
          ? "Your draft is already up to date."
          : `${changedCount} draft change${changedCount === 1 ? "" : "s"} saved.`
        : autoApprovedCount > 0
        ? changedCount === 0
          ? `Your approval was recorded automatically for ${autoApprovedCount} categor${autoApprovedCount === 1 ? "y" : "ies"}.`
          : `${changedCount} category decision or assignment change${changedCount === 1 ? "" : "s"} saved. Your approval was recorded automatically for ${autoApprovedCount} categor${autoApprovedCount === 1 ? "y" : "ies"}.`
        : changedCount === 0
          ? "All category decisions and assignments are already up to date."
          : `${changedCount} category decision or assignment change${changedCount === 1 ? "" : "s"} saved.`,
    attemptId,
  };
}

export async function respondCategoryProposal(
  applicationId: string,
  proposalId: string,
  responseValue: string,
  commentFieldName: string,
  formData: FormData,
) {
  const profile = await requireProfile(["adjudicator", "advisory_member"]);
  const response =
    responseValue === "disputed" ? "disputed" : "approved";
  const comment =
    response === "disputed" ? text(formData, commentFieldName) : "";

  if (response === "disputed" && comment.length < 3) {
    throw new Error("Add a comment explaining the dispute.");
  }

  const supabase = await createClient();
  const { data: proposal, error: proposalError } = await supabase
    .from("adjudication_category_proposals")
    .select("application_id,range_min,range_max,status")
    .eq("id", proposalId)
    .eq("application_id", applicationId)
    .maybeSingle();

  if (proposalError) throw new Error(proposalError.message);

  if (proposal?.status === "draft") {
    throw new Error(
      "This category decision has not been sent for approval yet.",
    );
  }

  if (
    !proposal ||
    !isValidTwoPointRange(proposal.range_min, proposal.range_max)
  ) {
    throw new Error(
      "The Advisory Committee must set a valid two-point range before this decision can be approved.",
    );
  }

  if (response === "disputed") {
    const { data: assignment, error: assignmentError } = await supabase
      .from("adjudicator_assignments")
      .select("can_comment")
      .eq("application_id", applicationId)
      .eq("adjudicator_user_id", profile.id)
      .is("removed_at", null)
      .maybeSingle();

    if (assignmentError) throw new Error(assignmentError.message);
    if (!assignment?.can_comment) {
      throw new Error("Commenting is disabled for this assignment.");
    }
  }

  const { error } = await supabase
    .from("adjudication_category_approvals")
    .upsert(
      {
        proposal_id: proposalId,
        adjudicator_user_id: profile.id,
        eligibility_approved: response === "approved",
        range_approved: response === "approved",
        response,
        comment: comment || null,
        responded_at: new Date().toISOString(),
      },
      { onConflict: "proposal_id,adjudicator_user_id" },
    );

  if (error) throw new Error(error.message);

  if (response === "disputed") {
    const { data: reviewers } = await supabase
      .from("profiles")
      .select("id")
      .in("role", ["advisory_member", "owner"])
      .eq("active", true);

    if ((reviewers ?? []).length > 0) {
      await supabase.from("user_notifications").insert(
        (reviewers ?? []).map((user) => ({
          user_id: user.id,
          notification_type: "category_proposal_disputed",
          title: "Category decision disputed",
          body: comment,
          href: `/portal/adjudication/${applicationId}`,
          related_application_id: applicationId,
        })),
      );
    }
  }

  await queuePanelReviewForOwnersIfReady(applicationId, profile.id);

  revalidatePath(`/portal/adjudication/${applicationId}`);
}

export async function submitPanelForOwnerReview(applicationId: string) {
  const profile = await requireProfile(["advisory_member", "owner"]);
  const result = await queuePanelReviewForOwnersIfReady(
    applicationId,
    profile.id,
  );
  if (result === "not_ready") {
    throw new Error(
      "Submit every scorecard and approve every category decision and final comment before sending this review to Owners.",
    );
  }
  revalidatePath(`/portal/adjudication/${applicationId}`);
}

export async function sendPanelNarrativeAssignmentsToChannel(
  applicationId: string,
  _previous: PanelAssignmentAnnouncementResult,
  formData?: FormData,
): Promise<PanelAssignmentAnnouncementResult> {
  void _previous;
  const profile = await requireProfile(["advisory_member", "owner"]);
  const attemptId = new Date().toISOString();
  const supabase = await createClient();
  const { data: canReview, error: accessError } = await supabase.rpc(
    "can_advisory_review_application",
    {
      p_application_id: applicationId,
      p_user_id: profile.id,
    },
  );

  if (accessError || !canReview) {
    logEvent("warn", "adjudication.assignment_chat_access_denied", {
      applicationId,
      actorId: profile.id,
      message: accessError?.message ?? "Review access is no longer active.",
    });
    return {
      ok: false,
      error: "You are no longer assigned to review this application.",
      attemptId,
    };
  }

  let submittedApplicableCategoryIds: Set<string> | null = null;
  if (formData) {
    const submittedCategoryIds = [
      ...new Set(
        formData
          .getAll("category_id")
          .map(String)
          .filter(Boolean),
      ),
    ];
    submittedApplicableCategoryIds = new Set(
      submittedCategoryIds.filter(
        (categoryId) => formData.get(`scoreable_${categoryId}`) === "on",
      ),
    );

    if (submittedCategoryIds.length > 0) {
      try {
        await savePanelNarrativeAssignments({
          applicationId,
          actorId: profile.id,
          categoryIds: submittedCategoryIds,
          announcementCategoryIds: [...submittedApplicableCategoryIds],
          announceChanges: false,
          formData,
        });
      } catch (assignmentError) {
        return {
          ok: false,
          error:
            assignmentError instanceof Error
              ? assignmentError.message
              : "The final comment assignments could not be saved.",
          attemptId,
        };
      }
    }
  }

  const admin = createAdminClient();
  const { data: application, error: applicationError } = await admin
    .from("applications")
    .select("form_version_id,school_name,production_title")
    .eq("id", applicationId)
    .maybeSingle();

  if (applicationError || !application?.form_version_id) {
    return {
      ok: false,
      error: "The application and its scoring rubric could not be loaded.",
      attemptId,
    };
  }

  const { data: formVersion, error: formVersionError } = await admin
    .from("application_form_versions")
    .select("scoring_rubric_id")
    .eq("id", application.form_version_id)
    .maybeSingle();

  if (formVersionError || !formVersion?.scoring_rubric_id) {
    return {
      ok: false,
      error: "The scoring rubric could not be loaded.",
      attemptId,
    };
  }

  const [categoryResult, feedbackResult, scoreabilityResult, channelResult] =
    await Promise.all([
      admin
        .from("scoring_categories")
        .select("id,title,sort_order")
        .eq("rubric_id", formVersion.scoring_rubric_id)
        .eq("active", true)
        .order("sort_order"),
      admin
        .from("adjudication_panel_feedback")
        .select("category_id,assigned_to")
        .eq("application_id", applicationId)
        .not("assigned_to", "is", null),
      admin
        .from("adjudication_category_scoreability")
        .select("category_id,is_scoreable")
        .eq("application_id", applicationId),
      admin
        .from("chat_channels")
        .select("id")
        .eq("application_id", applicationId)
        .eq("channel_type", "school")
        .eq("active", true)
        .limit(1)
        .maybeSingle(),
    ]);

  const firstError = [
    categoryResult.error,
    feedbackResult.error,
    scoreabilityResult.error,
    channelResult.error,
  ].find(Boolean);
  if (firstError) {
    logEvent("error", "adjudication.assignment_chat_load_failed", {
      applicationId,
      actorId: profile.id,
      message: firstError.message,
    });
    return {
      ok: false,
      error: "The comment assignments could not be loaded.",
      attemptId,
    };
  }
  if (!channelResult.data) {
    return {
      ok: false,
      error: "This school does not have an active panel channel.",
      attemptId,
    };
  }

  const assignmentByCategory = new Map(
    (feedbackResult.data ?? []).map((assignment) => [
      assignment.category_id,
      assignment.assigned_to,
    ]),
  );
  const scoreabilityByCategory = new Map(
    (scoreabilityResult.data ?? []).map((decision) => [
      decision.category_id,
      decision.is_scoreable,
    ]),
  );
  const reviewerIds = [
    ...new Set(
      (feedbackResult.data ?? []).flatMap((assignment) =>
        assignment.assigned_to ? [assignment.assigned_to] : [],
      ),
    ),
  ];
  const { data: reviewerProfiles, error: reviewerError } =
    reviewerIds.length > 0
      ? await admin
          .from("profiles")
          .select("id,email,full_name")
          .in("id", reviewerIds)
      : { data: [], error: null };

  if (reviewerError) {
    return {
      ok: false,
      error: "The assigned panel members could not be loaded.",
      attemptId,
    };
  }

  const reviewerById = new Map(
    (reviewerProfiles ?? []).map((reviewer) => [reviewer.id, reviewer]),
  );
  const announcementAssignments = (categoryResult.data ?? []).flatMap(
    (category) => {
      const isApplicable = submittedApplicableCategoryIds
        ? submittedApplicableCategoryIds.has(category.id)
        : scoreabilityByCategory.get(category.id) !== false;
      if (!isApplicable) return [];
      const reviewerId = assignmentByCategory.get(category.id);
      if (!reviewerId) return [];
      const reviewer = reviewerById.get(reviewerId);
      return [
        {
          categoryTitle: category.title,
          reviewerName:
            reviewer?.full_name?.trim() || reviewer?.email || "Panel member",
        },
      ];
    },
  );

  if (announcementAssignments.length === 0) {
    return {
      ok: false,
      error: "Assign at least one final-comment writer before sending the list.",
      attemptId,
    };
  }

  const subject = PORTAL_NARRATIVE_ASSIGNMENTS_SUBJECT;
  const body = narrativeAssignmentAnnouncement({
    schoolName: application.school_name,
    productionTitle: application.production_title,
    assignments: announcementAssignments,
  });
  const duplicateWindowStart = new Date(Date.now() - 5 * 60 * 1_000).toISOString();
  const { data: recentDuplicate, error: duplicateError } = await admin
    .from("chat_posts")
    .select("id")
    .eq("channel_id", channelResult.data.id)
    .eq("subject", subject)
    .eq("body", body)
    .is("deleted_at", null)
    .gte("created_at", duplicateWindowStart)
    .limit(1)
    .maybeSingle();

  if (duplicateError) {
    return {
      ok: false,
      error: "The panel channel could not be checked for a recent post.",
      attemptId,
    };
  }
  if (recentDuplicate) {
    return {
      ok: true,
      message: "These comment assignments were already sent to the panel recently.",
      sentCount: announcementAssignments.length,
      attemptId,
    };
  }

  const { data: sentPost, error: sendError } = await admin
    .from("chat_posts")
    .insert({
      channel_id: channelResult.data.id,
      author_id: profile.id,
      subject,
      body,
    })
    .select("id")
    .single();

  if (sendError || !sentPost) {
    logEvent("error", "adjudication.assignment_chat_send_failed", {
      applicationId,
      actorId: profile.id,
      message: sendError?.message ?? "The created post could not be verified.",
    });
    return {
      ok: false,
      error: "The assignments could not be sent to the panel channel.",
      attemptId,
    };
  }

  revalidatePath(`/portal/adjudication/${applicationId}`);
  revalidatePath("/portal/chat");
  return {
    ok: true,
    message: `${announcementAssignments.length} comment assignment${announcementAssignments.length === 1 ? "" : "s"} sent to the panel channel.`,
    sentCount: announcementAssignments.length,
    attemptId,
  };
}

export async function ownerUpdateAdjudicationReview(
  applicationId: string,
  formData: FormData,
) {
  const owner = await requireProfile(["owner"]);
  const status = text(formData, "status");
  if (!["owner_review", "returned", "released"].includes(status)) {
    throw new Error("Choose a valid review status.");
  }

  const supabase = await createClient();
  const { error } = await supabase.from("adjudication_reviews").upsert(
    {
      application_id: applicationId,
      status,
      owner_reviewed_by: owner.id,
      owner_reviewed_at: new Date().toISOString(),
      owner_note: text(formData, "owner_note") || null,
      returned_at: status === "returned" ? new Date().toISOString() : null,
    },
    { onConflict: "application_id" },
  );

  if (error) throw new Error(error.message);
  revalidatePath(`/portal/adjudication/${applicationId}`);
}

export async function saveSpecialtyAwardRecommendations(
  applicationId: string,
  formData: FormData,
) {
  await requireProfile(["advisory_member"]);

  const awardTypes = formData
    .getAll("award_type")
    .map(String)
    .filter(Boolean);

  const recommendations = awardTypes.map((awardType) => ({
    award_type: awardType,
    recommendation_status:
      text(formData, `recommendation_status_${awardType}`) ||
      "no_recommendation",
    song_title: text(formData, `song_title_${awardType}`) || null,
    explanation: text(formData, `explanation_${awardType}`) || null,
  }));

  const supabase = await createClient();
  const { error } = await supabase.rpc(
    "save_specialty_award_recommendations",
    {
      p_application_id: applicationId,
      p_recommendations: recommendations,
      p_submit: formData.get("submit_recommendations") === "true",
    },
  );

  if (error) throw new Error(error.message);
  revalidatePath(`/portal/adjudication/${applicationId}`);
  revalidatePath("/portal/admin/reports");
}
