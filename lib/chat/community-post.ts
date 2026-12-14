export const DEFAULT_COMMUNITY_POST_SUBJECT = "Community post";

const STAFF_THREAD_CHANNELS = new Set([
  "general",
  "scheduling",
  "advisory_committee",
]);

export function communityPostSubject(
  value: string,
  fallback = DEFAULT_COMMUNITY_POST_SUBJECT,
) {
  const subject = value.trim();
  return subject || fallback;
}

export function isStaffThreadChannel(channelType: string | undefined) {
  return Boolean(channelType && STAFF_THREAD_CHANNELS.has(channelType));
}

export function isThreadedChatChannel(channelType: string | undefined) {
  return (
    channelType === "applicant_community" ||
    isStaffThreadChannel(channelType)
  );
}

