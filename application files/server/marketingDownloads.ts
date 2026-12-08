import type { Express, Response } from 'express';
import { crc32 } from 'node:zlib';
import { getStorage } from 'firebase-admin/storage';
import { authenticate, canManageEvent, getAdminServices, type AuthenticatedRequest, type FirebaseAdminConfig } from './firebaseAdmin';
import { DEFAULT_MARKETING_CHANNELS, marketingChannelsForPhoto, type MarketingVariant } from '../src/lib/marketing';
import { zipDateTime, localZipHeader, centralZipHeader, endOfCentralDirectory, writeResponse } from './downloadArchive';

interface Config extends FirebaseAdminConfig { storageBucket: string }
class ExportError extends Error {}
const MAX_FILES = 200;
const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MAX_ZIP_BYTES = 300 * 1024 * 1024;
const safeName = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'photos';

export function marketingExportPath(photo: any, eventId: string, photoId: string, variant: MarketingVariant): string {
  const cleared = `events/${eventId}/photos/cleared/${photoId}.jpg`;
  if (photo.eventId !== eventId || photo.status !== 'processed' || photo.clearedStoragePath !== cleared) {
    throw new ExportError('This photo has no current processed image. Refresh the gallery.');
  }
  if (variant === 'redacted') return cleared;
  const path = photo.aiReplacementStoragePath;
  if (typeof path !== 'string' || path.includes('..') || !path.startsWith(`events/${eventId}/photos/ai/${photoId}/`) || !path.endsWith('/replacement.png')) {
    throw new ExportError('Generate an AI replacement for every selected photo, or choose blurred images.');
  }
  return path;
}

export function registerMarketingDownloadRoutes(app: Express, config: Config) {
  app.post('/api/marketing-downloads', authenticate(config), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { eventId, channel, variant, photoIds } = req.body;
      if (typeof eventId !== 'string' || !/^[^/]{1,200}$/.test(eventId) || typeof channel !== 'string' || !channel.trim() || !['redacted', 'ai'].includes(variant)) {
        return res.status(400).json({ error: 'Choose an event, a marketing channel, and an image version.' });
      }
      if (photoIds !== undefined && (!Array.isArray(photoIds) || !photoIds.length || photoIds.length > MAX_FILES || photoIds.some(id => typeof id !== 'string' || !/^[^/]{1,200}$/.test(id)))) {
        return res.status(400).json({ error: `Select between 1 and ${MAX_FILES} photos.` });
      }
      const { db, app: firebaseApp } = getAdminServices(config);
      const event = await db.collection('events').doc(eventId).get();
      if (!event.exists || !await canManageEvent(db, req.firebaseUser!, event.data()!)) {
        return res.status(403).json({ error: 'Only an event manager can download marketing photos.' });
      }
      const channels = event.data()!.marketingChannels ?? DEFAULT_MARKETING_CHANNELS;
      if (!Array.isArray(channels) || !channels.includes(channel)) throw new ExportError('Choose a channel configured for this event.');
      const roster = await db.collection('attendees').where('eventId', '==', eventId).get();
      const attendees = roster.docs.map(doc => ({ ...doc.data(), id: doc.id }));
      const requestedIds: string[] | undefined = photoIds ? [...new Set<string>(photoIds)] : undefined;
      const snapshots = requestedIds
        ? await db.getAll(...requestedIds.map(id => db.collection('photos').doc(id)))
        : (await db.collection('photos').where('eventId', '==', eventId).get()).docs;
      const eligible = snapshots.filter(doc => doc.exists && doc.data()!.eventId === eventId && marketingChannelsForPhoto(doc.data()!, attendees, channels).includes(channel));
      if (requestedIds && eligible.length !== requestedIds.length) throw new ExportError('A selected photo is no longer cleared for this channel. Refresh the gallery.');
      if (!eligible.length || eligible.length > MAX_FILES) throw new ExportError(`Choose between 1 and ${MAX_FILES} eligible photos per download.`);
      const bucket = getStorage(firebaseApp).bucket(config.storageBucket);
      const files = await Promise.all(eligible.map(async doc => {
        const path = marketingExportPath(doc.data(), eventId, doc.id, variant);
        if (variant === 'ai') {
          const clearedPath = doc.data()!.clearedStoragePath;
          const [sourceMetadata] = await bucket.file(clearedPath).getMetadata();
          const version = doc.data()!.aiReplacementSourceVersion;
          if (typeof version !== 'string' || !version.endsWith(`:${clearedPath}:${sourceMetadata.generation}`)) {
            throw new ExportError('An AI replacement is out of date. Regenerate it or download the blurred version.');
          }
        }
        const file = bucket.file(path);
        const [metadata] = await file.getMetadata();
        const size = Number(metadata.size);
        if (!Number.isSafeInteger(size) || size < 1 || size > MAX_FILE_BYTES) throw new ExportError('A processed image is too large to export.');
        const extension = variant === 'ai' ? 'png' : 'jpg';
        const stem = String(doc.data()!.fileName || doc.id).replace(/\.[^.]*$/, '');
        return { file, size, name: `${safeName(stem)}_${safeName(doc.id)}_${variant}.${extension}` };
      }));
      const total = files.reduce((sum, file) => sum + file.size, 0);
      if (total > MAX_ZIP_BYTES) throw new ExportError('Select fewer photos: downloads are limited to 300 MB.');
      res.setHeader('Cache-Control', 'private, no-store');
      if (files.length === 1) {
        const [bytes] = await files[0].file.download();
        res.setHeader('Content-Type', variant === 'ai' ? 'image/png' : 'image/jpeg');
        res.setHeader('Content-Disposition', `attachment; filename="${files[0].name}"`);
        return res.send(bytes);
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName(event.data()!.name || eventId)}_${safeName(channel)}_${variant}.zip"`);
      const central: Buffer[] = [];
      const { date, time } = zipDateTime();
      let offset = 0;
      for (const file of files) {
        if (res.destroyed) return;
        const [bytes] = await file.file.download();
        if (bytes.length !== file.size) throw new Error('Processed image changed during download.');
        const name = Buffer.from(file.name);
        const checksum = crc32(bytes) >>> 0;
        const header = localZipHeader(name, bytes.length, checksum, date, time);
        central.push(centralZipHeader(name, bytes.length, checksum, offset, date, time));
        await writeResponse(res, header);
        await writeResponse(res, bytes);
        offset += header.length + bytes.length;
      }
      const centralOffset = offset;
      for (const header of central) { await writeResponse(res, header); offset += header.length; }
      await writeResponse(res, endOfCentralDirectory(files.length, offset - centralOffset, centralOffset));
      res.end();
    } catch (error) {
      if (res.headersSent) return res.destroy(error instanceof Error ? error : undefined);
      if (!(error instanceof ExportError)) console.error('Marketing download failed.');
      return res.status(error instanceof ExportError ? 400 : 500).json({ error: error instanceof ExportError ? error.message : 'The processed images could not be downloaded. Refresh and try again.' });
    }
  });
}
