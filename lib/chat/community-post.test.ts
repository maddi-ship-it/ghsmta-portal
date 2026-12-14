import { describe, expect, it } from "vitest";

import {
  communityPostSubject,
  DEFAULT_COMMUNITY_POST_SUBJECT,
  isStaffThreadChannel,
  isThreadedChatChannel,
} from "@/lib/chat/community-post";

describe("communityPostSubject", () => {
  it("keeps an optional title when one is provided", () => {
    expect(communityPostSubject("  Opening night photos  ")).toBe(
      "Opening night photos",
    );
  });

  it("supplies the database fallback when a post has no title", () => {
    expect(communityPostSubject("   ")).toBe(DEFAULT_COMMUNITY_POST_SUBJECT);
  });

  it("supports a channel-specific fallback", () => {
    expect(communityPostSubject("", "Scheduling post")).toBe(
      "Scheduling post",
    );
  });
});

describe("isStaffThreadChannel", () => {
  it.each(["general", "scheduling", "advisory_committee"])(
    "uses the threaded staff-chat layout for %s",
    (channelType) => {
      expect(isStaffThreadChannel(channelType)).toBe(true);
    },
  );

  it("keeps direct and school conversations in the message layout", () => {
    expect(isStaffThreadChannel("school")).toBe(false);
    expect(isStaffThreadChannel("direct_message")).toBe(false);
  });
});

describe("isThreadedChatChannel", () => {
  it("includes community posts and every threaded staff channel", () => {
    expect(isThreadedChatChannel("applicant_community")).toBe(true);
    expect(isThreadedChatChannel("advisory_committee")).toBe(true);
  });

  it("excludes standard message conversations", () => {
    expect(isThreadedChatChannel("school")).toBe(false);
  });
});

