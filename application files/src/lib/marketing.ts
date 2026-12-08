/** Shared by the manager UI and server; photo-delivery consent alone is not marketing permission. */
export const DEFAULT_MARKETING_CHANNELS = ['Instagram', 'Facebook', 'LinkedIn', 'X (Twitter)', 'Event Website & Press Releases'];
export type MarketingVariant = 'redacted' | 'ai';
interface MarketingAttendee {
  id: string;
  photoConsentGiven?: boolean;
  allowedMarketingChannels?: string[];
}
interface MarketingPhoto {
  status?: string;
  matchedAttendees?: string[];
  clearedStoragePath?: string;
  hasBlurredFaces?: boolean;
  blurredFaceCount?: number;
}

export function marketingChannelsForPhoto(photo: MarketingPhoto, attendees: MarketingAttendee[], channels: string[]): string[] {
  if (photo.status !== 'processed' || !photo.clearedStoragePath || !Array.isArray(photo.matchedAttendees)) return [];
  const ids = [...new Set(photo.matchedAttendees)];
  if (ids.some(id => typeof id !== 'string' || !id)) return [];
  if (!ids.length) return photo.hasBlurredFaces && (photo.blurredFaceCount || 0) > 0 ? [...channels] : [];
  const byId = new Map(attendees.map(attendee => [attendee.id, attendee]));
  return channels.filter(channel => ids.every(id => {
    const attendee = byId.get(id);
    return attendee?.photoConsentGiven === true && Array.isArray(attendee.allowedMarketingChannels) && attendee.allowedMarketingChannels.includes(channel);
  }));
}
