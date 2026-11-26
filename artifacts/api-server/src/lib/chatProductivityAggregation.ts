import type { ProductivityAssessment } from "./chatProductivityAnalysis";

export type ProductivitySnapshotForAggregation = {
  score: number;
  summary: string;
  activities: ProductivityAssessment["activities"];
  breakdown: ProductivityAssessment["breakdown"];
  periodStart: Date | string | null;
  periodEnd: Date | string | null;
  createdAt: Date | string;
};

export type ProductivityConversationAssessment = {
  conversationName: string;
  channelId: string | null;
  latest: ProductivitySnapshotForAggregation | null;
};

/**
 * The combined score is the rounded mean of selected conversations with valid
 * scored periods. Missing reviews and no-message conversations do not count.
 */
export function combineProductivitySnapshots(
  conversations: ProductivityConversationAssessment[],
) {
  const available = conversations.filter((item) => {
    if (!item.latest?.periodStart || !item.latest.periodEnd) return false;
    const start = new Date(item.latest.periodStart).getTime();
    const end = new Date(item.latest.periodEnd).getTime();
    return Number.isFinite(start) && Number.isFinite(end) && start < end;
  });
  if (!available.length) return null;

  const mean = (values: number[]) =>
    Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
  const latestItems = available.map((item) => item.latest!);
  const starts = latestItems.map((item) => new Date(item.periodStart!).getTime());
  const ends = latestItems.map((item) => new Date(item.periodEnd!).getTime());
  const createdAt = latestItems.reduce((latest, item) =>
    new Date(item.createdAt).getTime() > new Date(latest).getTime() ? item.createdAt : latest,
    latestItems[0]!.createdAt,
  );
  return {
    conversationName: "Selected conversations",
    score: mean(latestItems.map((item) => item.score)),
    summary: `Mean score across ${available.length} conversation${available.length === 1 ? "" : "s"} with an available assessment. Conversations without a scored review are excluded.`,
    activities: available.flatMap((item, index) =>
      item.latest!.activities.map((activity) => ({
        ...activity,
        activity: `${available[index]!.conversationName}: ${activity.activity}`,
      })),
    ),
    breakdown: {
      projectProgress: mean(latestItems.map((item) => item.breakdown.projectProgress)),
      planningCoordination: mean(latestItems.map((item) => item.breakdown.planningCoordination)),
      focusDiscipline: mean(latestItems.map((item) => item.breakdown.focusDiscipline)),
    },
    periodStart: new Date(Math.min(...starts)),
    periodEnd: new Date(Math.max(...ends)),
    createdAt: createdAt instanceof Date ? createdAt : new Date(createdAt),
  };
}
