import { createHash, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import sharp, { type OverlayOptions } from 'sharp';
import { getStorage } from 'firebase-admin/storage';
import { authenticate, canManageEvent, getAdminServices, type AuthenticatedRequest, type FirebaseAdminConfig } from './firebaseAdmin';

import { GoogleGenAI } from '@google/genai';
import { FACE_PROMPT } from './faceReplacementPrompt';

type Box = [number, number, number, number];
interface Config extends FirebaseAdminConfig { storageBucket: string }
class InputError extends Error {}

export function replacementState(current: FirebaseFirestore.DocumentData | undefined, sourceVersion: string,
  regions: { box: Box }[], regenerate: boolean, requestId: string, operation: string) {
  if (current?.busyUntil > Date.now()) throw new InputError('Replacement is already running. Wait for it to finish.');
  const sameSource = current?.sourceVersion === sourceVersion;
  const reuse = sameSource && (!regenerate || current?.requestId === requestId);
  const next = reuse ? current! : { sourceVersion, regions, patches: {}, runId: requestId || operation, requestId };
  if (JSON.stringify(next.regions) !== JSON.stringify(regions)) throw new InputError('Retry with the same face regions as the previous attempt.');
  return next;
}

export async function generateFace(image: Buffer, apiKey: string, model: string) {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 120_000, retryOptions: { attempts: 1 } } });
  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [
      { inlineData: { mimeType: 'image/png', data: image.toString('base64') } },
      { text: FACE_PROMPT }
    ] }],
    config: { responseModalities: ['TEXT', 'IMAGE'] }
  });
  const result = response.candidates?.[0]?.content?.parts?.find(part =>
    part.inlineData?.mimeType?.startsWith('image/') && part.inlineData.data)?.inlineData;
  if (!result?.data) throw new InputError('Gemini returned no image. Try another photograph or check image-model access.');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(result.mimeType || '')) throw new InputError('Gemini returned an unsupported image format.');
  return Buffer.from(result.data, 'base64');
}

export function validateBoxes(value: unknown, width: number, height: number): Box[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw new InputError('Mark between 1 and 20 blurred faces.');
  }
  return value.map(box => {
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) throw new InputError('Invalid face region.');
    const [x1, y1, x2, y2] = box.map(Math.round);
    if (x1 < 0 || y1 < 0 || x2 > width || y2 > height || x2 - x1 < 4 || y2 - y1 < 4) {
      throw new InputError('Face regions must fit inside the photograph.');
    }
    return [x1, y1, x2, y2];
  });
}

export async function prepareFace(source: Buffer, box: Box, width: number, height: number) {
  const [x1, y1, x2, y2] = box;
  const side = Math.min(width, height, Math.round(Math.max(x2 - x1, y2 - y1) * 2));
  const left = Math.max(0, Math.min(width - side, Math.round((x1 + x2 - side) / 2)));
  const top = Math.max(0, Math.min(height - side, Math.round((y1 + y2 - side) / 2)));
  const mask = Buffer.alloc(side * side);
  const feather = Buffer.alloc(side * side);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const radius = Math.hypot((left + x - (x1 + x2) / 2) / ((x2 - x1) / 2), (top + y - (y1 + y2) / 2) / ((y2 - y1) / 2));
      mask[y * side + x] = radius <= 1 ? 255 : 0;
      feather[y * side + x] = Math.floor(Math.max(0, Math.min(1, (1 - radius) / 0.12)) * 255);
    }
  }
  return {
    left, top, side, feather,
    image: await sharp(source).extract({ left, top, width: side, height: side }).resize(768, 768).png().toBuffer(),
    mask: await sharp(mask, { raw: { width: side, height: side, channels: 1 } }).resize(768, 768, { kernel: 'nearest' }).png().toBuffer()
  };
}

export async function maskedFacePatch(patch: Buffer, feather: Buffer, side: number) {
  // Sharp applies removeAlpha after channel joins in the same pipeline.
  // Decode RGB separately so the newly joined mask remains the output alpha.
  const rgb = await sharp(patch).removeAlpha().raw().toBuffer();
  return sharp(rgb, { raw: { width: side, height: side, channels: 3 } })
    .joinChannel(feather, { raw: { width: side, height: side, channels: 1 } }).png().toBuffer();
}

export function registerFaceReplacementRoutes(app: Express, config: Config) {
  app.post('/api/face-replacements', authenticate(config), async (req: AuthenticatedRequest, res) => {
    const { eventId, photoId } = req.body;
    const regenerate = req.body.regenerate === true;
    const requestId = typeof req.body.requestId === 'string' ? req.body.requestId : '';
    if (regenerate && !/^[a-f0-9-]{36}$/.test(requestId)) return res.status(400).json({ error: 'A valid regeneration request ID is required.' });
    if (![eventId, photoId].every(id => typeof id === 'string' && /^[^/]{1,200}$/.test(id))) {
      return res.status(400).json({ error: 'A valid event and photo are required.' });
    }
    if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Set GEMINI_API_KEY in .env.local and restart the server to enable Gemini face replacement.' });
    const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
    const operation = randomUUID();
    let claimed = false;
    const { db, app: firebaseApp } = getAdminServices(config);
    // Server-only state prevents overlapping requests and reuses completed face patches.
    const work = db.collection('faceReplacementOperations').doc(createHash('sha256').update(JSON.stringify([eventId, photoId])).digest('hex'));
    const photoRef = db.collection('photos').doc(photoId);
    const legacyRef = db.collection('events').doc(eventId).collection('photos').doc(photoId);
    try {
      const event = await db.collection('events').doc(eventId).get();
      if (!event.exists || !await canManageEvent(db, req.firebaseUser!, event.data()!)) return res.status(403).json({ error: 'Only an event manager can replace faces.' });
      const root = await photoRef.get();
      const legacy = await legacyRef.get();
      const photo = (root.exists ? root : legacy).data();
      if (!photo || photo.eventId !== eventId || photo.status !== 'processed' || !photo.hasBlurredFaces) {
        return res.status(400).json({ error: 'Choose a processed photograph with blurred faces.' });
      }
      const sourcePath = photo.clearedStoragePath;
      if (typeof sourcePath !== 'string' || !sourcePath.startsWith(`events/${eventId}/photos/cleared/`)) throw new InputError('This photograph has no stored blurred image. Reprocess it first.');
      const bucket = getStorage(firebaseApp).bucket(config.storageBucket);
      const sourceFile = bucket.file(sourcePath);
      const [metadata] = await sourceFile.getMetadata();
      if (Number(metadata.size) > 15 * 1024 * 1024) throw new InputError('Use a photograph smaller than 15 MiB.');
      const sourceVersion = `gemini:${model}:${sourcePath}:${metadata.generation}`;
      const [source] = await sourceFile.download();
      const info = await sharp(source, { limitInputPixels: 40_000_000 }).metadata();
      const width = info.width!, height = info.height!;
      const storedState = (await work.get()).data();
      const storedBoxes = storedState?.sourceVersion === sourceVersion ? storedState.regions?.map((region: { box: Box }) => region.box) : undefined;
      const boxes = validateBoxes(photo.blurredFaceRegions?.length
        ? photo.blurredFaceRegions.map((region: { box: Box }) => region.box)
        : storedBoxes?.length ? storedBoxes : req.body.boxes, width, height);
      if (boxes.length !== photo.blurredFaceCount) throw new InputError(`Mark all ${photo.blurredFaceCount} blurred faces before generating.`);
      const state = await db.runTransaction(async tx => {
        const current = (await tx.get(work)).data();
        const regions = boxes.map(box => ({ box }));
        const next = replacementState(current, sourceVersion, regions, regenerate, requestId, operation);
        if (next.url) return next;
        tx.set(work, { ...next, operation, busyUntil: Date.now() + 3 * 60 * 60_000 });
        return next;
      });
      if (state.url) return res.json({ url: state.url });
      claimed = true;
      // Each regeneration has its own files. Retries resume that same run.
      const runDirectory = state.runId ? `gemini/${state.runId}` : 'gemini';
      const overlays: OverlayOptions[] = [];
      for (const [index, box] of boxes.entries()) {
        const face = await prepareFace(source, box, width, height);
        const patchPath = `events/${eventId}/photos/ai/${photoId}/${metadata.generation}/${runDirectory}/face-${index}.png`;
        let patch: Buffer;
        if (state.patches?.[index]) {
          [patch] = await bucket.file(patchPath).download();
        } else {
          const generated = await generateFace(face.image, process.env.GEMINI_API_KEY!, model);
          patch = await sharp(generated).resize(face.side, face.side).removeAlpha().png().toBuffer();
          await bucket.file(patchPath).save(patch, { contentType: 'image/png' });
          await work.update({ [`patches.${index}`]: true });
        }
        const rgba = await maskedFacePatch(patch, face.feather, face.side);
        overlays.push({ input: rgba, left: face.left, top: face.top });
      }
      const output = await sharp(source).composite(overlays).png().toBuffer();
      const token = randomUUID();
      const outputPath = `events/${eventId}/photos/ai/${photoId}/${metadata.generation}/${runDirectory}/replacement.png`;
      const file = bucket.file(outputPath);
      await file.save(output, { contentType: 'image/png', metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
      const url = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(config.storageBucket)}/o/${encodeURIComponent(outputPath)}?alt=media&token=${token}`;
      const currentMetadata = (await sourceFile.getMetadata())[0];
      if (currentMetadata.generation !== metadata.generation) throw new InputError('The blurred photograph changed during generation. Refresh and try again.');
      const batch = db.batch();
      const update = { aiReplacementUrl: url, aiReplacementStoragePath: outputPath, aiReplacementSourceVersion: sourceVersion };
      if (root.exists) batch.update(photoRef, update);
      if (legacy.exists) batch.update(legacyRef, update);
      batch.update(work, { url, busyUntil: 0 });
      await batch.commit();
      return res.json({ url });
    } catch (error) {
      console.warn('Face replacement failed:', error instanceof Error ? error.name : 'Unknown error');
      return res.status(error instanceof InputError ? 400 : 500).json({ error: error instanceof InputError ? error.message : 'Face replacement failed. Check server credentials, Gemini API key, image-model access and quota, then retry.' });
    } finally {
      if (claimed) await db.runTransaction(async tx => {
        const current = await tx.get(work);
        if (current.data()?.operation === operation) tx.update(work, { busyUntil: 0 });
      }).catch(() => console.warn('Could not release face replacement operation.'));
    }
  });
}
