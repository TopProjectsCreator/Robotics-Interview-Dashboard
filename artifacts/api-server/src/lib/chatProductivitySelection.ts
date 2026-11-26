export type ProductivityConversationDefinition = {
  scope: "shared" | "channel";
  key: string;
  name: string;
  channelId: string | null;
};

export function parseProductivityChannelIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  if (!raw.every((entry): entry is string => typeof entry === "string")) return null;
  if (raw.length === 1 && raw[0] === "") return [];
  const ids = raw.flatMap((entry) => entry.split(","));
  if (ids.length > 100 || ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length) return null;
  return ids;
}

type ResolvedChannel = { channelId: string; name: string };
type ChannelResolution = ResolvedChannel | { error: string; status: number };

/**
 * Builds only the requested shared/channel set and fails the whole request if
 * any channel resolver denies access. The resolver must enforce team and
 * membership boundaries before returning a channel name.
 */
export async function resolveProductivitySelection(
  includeShared: boolean,
  channelIds: string[],
  resolveChannel: (channelId: string) => Promise<ChannelResolution>,
): Promise<ProductivityConversationDefinition[] | { error: string; status: number }> {
  const selected: ProductivityConversationDefinition[] = includeShared
    ? [{ scope: "shared", key: "team", name: "Team conversation", channelId: null }]
    : [];
  for (const channelId of channelIds) {
    const channel = await resolveChannel(channelId);
    if ("error" in channel) return channel;
    if (!channel.channelId || channel.channelId !== channelId || !channel.name.trim()) {
      return { error: "Only accessible invite-only channels can be selected.", status: 400 };
    }
    selected.push({
      scope: "channel",
      key: channel.channelId,
      name: channel.name,
      channelId: channel.channelId,
    });
  }
  return selected;
}
