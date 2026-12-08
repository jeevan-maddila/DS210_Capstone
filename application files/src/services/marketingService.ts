import { auth } from '../lib/firebase';
import type { MarketingVariant } from '../lib/marketing';

export async function downloadMarketingPhotos(eventId: string, channel: string, variant: MarketingVariant, photoIds: string[]) {
  if (!auth.currentUser) throw new Error('Sign in to download marketing photos.');
  const token = await auth.currentUser.getIdToken();
  const response = await fetch('/api/marketing-downloads', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId, channel, variant, photoIds })
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || 'The download failed. Please try again.');
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'marketing-photos.zip';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
