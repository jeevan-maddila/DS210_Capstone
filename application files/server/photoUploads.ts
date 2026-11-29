import express, { type Express } from 'express';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { getStorage } from 'firebase-admin/storage';
import { authenticate, canManageEvent, getAdminServices, type AuthenticatedRequest, type FirebaseAdminConfig } from './firebaseAdmin';

export function isAssignedUploader(event: FirebaseFirestore.DocumentData, uid: string) {
  return Array.isArray(event.photographerUids) && event.photographerUids.includes(uid);
}

export function registerPhotoUploadRoutes(app: Express, config: FirebaseAdminConfig & { storageBucket: string }) {
  app.post('/api/photo-uploads', authenticate(config), express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '30mb' }),
    async (req: AuthenticatedRequest, res) => {
      const { eventId, fileName, originalFileName, sourceHash } = req.query;
      if (typeof eventId !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(eventId) ||
          typeof fileName !== 'string' || !fileName || fileName.length > 255 ||
          typeof originalFileName !== 'string' || originalFileName.length > 255 ||
          typeof sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(sourceHash)) {
        return res.status(400).json({ error: 'Invalid upload details.' });
      }
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Upload a JPEG, PNG, or WebP photograph.' });
      const user = req.firebaseUser!;
      let cleanup: (() => Promise<unknown>) | undefined;
      try {
        const { db, app: firebaseApp } = getAdminServices(config);
        const eventRef = db.collection('events').doc(eventId);
        const event = await eventRef.get();
        if (!event.exists) return res.status(404).json({ error: 'Event not found.' });
        if (!isAssignedUploader(event.data()!, user.uid) && !await canManageEvent(db, user, event.data()!)) {
          return res.status(403).json({ error: 'Accept your photographer invitation before uploading to this event.' });
        }
        let info;
        try { info = await sharp(req.body, { limitInputPixels: 100_000_000 }).metadata(); }
        catch { return res.status(400).json({ error: 'This file could not be read as a photograph.' }); }
        const mimeTypes: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
        const mime = mimeTypes[info.format || ''];
        if (!mime || mime !== req.header('content-type')) return res.status(400).json({ error: 'The photograph format does not match its content type.' });
        const photoId = `ph_${randomUUID().replaceAll('-', '')}`;
        const storagePath = `photographers/${eventId}/${photoId}`;
        const bucket = getStorage(firebaseApp).bucket(config.storageBucket);
        const file = bucket.file(storagePath);
        const token = randomUUID();
        await file.save(req.body, { resumable: false, contentType: mime, metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
        cleanup = () => file.delete({ ignoreNotFound: true });
        const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(config.storageBucket)}/o/${encodeURIComponent(storagePath)}?alt=media&token=${token}`;
        const photo = {
          id: photoId, eventId, event_id: eventId, uploadedBy: user.uid, uploadedByEmail: user.email || '',
          uploadedAt: new Date().toISOString(), storagePath, rawStoragePath: storagePath, downloadUrl,
          fileName, originalFileName, sourceHash, fileSize: req.body.length, status: 'pending',
          matchedAttendees: [], hasBlurredFaces: false, blurredFaceCount: 0
        };
        const batch = db.batch();
        batch.create(db.collection('photos').doc(photoId), photo);
        batch.create(eventRef.collection('photos').doc(photoId), photo);
        await batch.commit();
        cleanup = undefined;
        return res.status(201).json({ photo });
      } catch (error) {
        if (cleanup) await cleanup().catch(() => console.warn('Could not remove incomplete upload.'));
        console.warn('Photo upload failed:', (error as { code?: unknown })?.code);
        return res.status(500).json({ error: 'Photo upload failed. Check server Firebase and Storage access, then retry.' });
      }
    });
}
