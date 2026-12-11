import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({}),
}));
vi.mock("@/app/portal/adjudication/[id]/workflow-actions", () => ({
  ownerUpdateAdjudicationReview: vi.fn(),
  respondCategoryProposal: vi.fn(),
  saveAllCategoryProposals: vi.fn(),
  savePanelNarrativeAssignment: vi.fn(),
  sendPanelNarrativeAssignmentsToChannel: vi.fn(),
  submitPanelForOwnerReview: vi.fn(),
}));
vi.mock("@/components/acting-candidate-review-panel", () => ({
  ActingCandidateReviewPanel: () => null,
}));

import { AdjudicationConsensusBar } from "@/components/adjudication-consensus-bar";

describe("AdjudicationConsensusBar", () => {
  it("renders category score sources on the server without browser globals", () => {
    expect(() =>
      renderToString(
        <AdjudicationConsensusBar
          actingCandidateReview={{
            schemaVersion: 1,
            applicationId: "application-id",
            revision: 0,
            status: "approved",
            originalCandidates: [],
            candidates: [],
            changedSlots: [],
            requiredApproverIds: [],
            approvals: [],
            directorName: null,
            coordinatorId: null,
            coordinatorName: null,
            submittedAt: null,
            approvedAt: null,
            schoolMessageId: null,
            sectionOpened: false,
            pronunciationReuploadRequired: false,
          }}
          actingCandidateReviewers={[]}
          applicationId="application-id"
          approvals={[]}
          categories={[]}
          currentUserId="user-id"
          adjudicatorCategoryScores={[
            {
              category_id: "category-id",
              criteria: [{ criterion_id: "criterion-id", score: 8.5 }],
            },
          ]}
          narrativeAssignments={[]}
          narrativesReady={false}
          panelReviewers={[]}
          proposals={[]}
          rangeReviewers={[]}
          review={null}
          role="adjudicator"
          scoreability={[]}
        />,
      ),
    ).not.toThrow();
  });
});
