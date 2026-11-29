import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { generateFace, maskedFacePatch, prepareFace, replacementState, validateBoxes } from '../server/faceReplacement';
import { FACE_PROMPT } from '../server/faceReplacementPrompt';

test('regeneration bypasses old results and patches while retries reuse the same run', () => {
  const regions: { box: [number, number, number, number] }[] = [{ box: [10, 10, 30, 40] }];
  const original = { sourceVersion: 'source', regions, url: 'old-image', patches: { 0: true }, busyUntil: 0 };
  assert.equal(replacementState(original, 'source', regions, false, '', 'operation'), original);
  const regenerated = replacementState(original, 'source', regions, true, 'new-request', 'operation');
  assert.equal(regenerated.url, undefined);
  assert.deepEqual(regenerated.patches, {});
  assert.equal(regenerated.runId, 'new-request');
  const partial = { ...regenerated, patches: { 0: true } };
  assert.equal(replacementState(partial, 'source', regions, true, 'new-request', 'retry'), partial);
  const completed = { ...partial, url: 'new-image' };
  assert.equal(replacementState(completed, 'source', regions, true, 'new-request', 'retry'), completed);
  assert.throws(() => replacementState({ ...partial, busyUntil: Date.now() + 60_000 }, 'source', regions, true, 'another-request', 'operation'), /already running/);
});

test('Gemini receives the blurred crop and shared prompt and handles image or text-only responses', async () => {
  const originalFetch = globalThis.fetch;
  let imageResponse = true;
  const generated = Buffer.from('test image bytes');
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(String(options?.body));
    assert.equal(request.contents[0].parts[1].text, FACE_PROMPT);
    assert.equal(request.contents[0].parts[0].inlineData.mimeType, 'image/png');
    assert.deepEqual(request.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
    const part = imageResponse
      ? { inlineData: { mimeType: 'image/png', data: generated.toString('base64') } }
      : { text: 'No image generated.' };
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [part] } }] }), { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    assert.deepEqual(await generateFace(Buffer.from('blurred crop'), 'test-key', 'gemini-2.5-flash-image'), generated);
    imageResponse = false;
    await assert.rejects(generateFace(Buffer.from('blurred crop'), 'test-key', 'gemini-2.5-flash-image'), /Gemini returned no image/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('face regions reject invalid, empty and out-of-image coordinates', () => {
  for (const boxes of [[], [[0, 0, 101, 10]], [[0, 0, NaN, 10]], [[10, 10, 0, 0]], [[0, 0, 2, 2]]]) {
    assert.throws(() => validateBoxes(boxes, 100, 100));
  }
  assert.deepEqual(validateBoxes([[10, 10, 30, 40]], 100, 100), [[10, 10, 30, 40]]);
});

test('masked compositing changes the face and preserves every pixel outside the feather mask', async () => {
  const width = 100, height = 80;
  const source = await sharp({ create: { width, height, channels: 3, background: '#204060' } }).png().toBuffer();
  const face = await prepareFace(source, [0, 0, 30, 40], width, height);
  const input = await sharp(face.image).metadata();
  assert.equal(input.width, 768);
  assert.equal(input.height, 768);
  const maskInfo = await sharp(face.mask).metadata();
  assert.equal(maskInfo.width, 768);
  const generated = await sharp({ create: { width: face.side, height: face.side, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const patch = await maskedFacePatch(generated, face.feather, face.side);
  assert.equal((await sharp(patch).metadata()).channels, 4);
  const result = await sharp(source).composite([{ input: patch, left: face.left, top: face.top }]).removeAlpha().raw().toBuffer();
  const original = await sharp(source).removeAlpha().raw().toBuffer();
  let changed = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const localX = x - face.left, localY = y - face.top;
      const inside = localX >= 0 && localX < face.side && localY >= 0 && localY < face.side && face.feather[localY * face.side + localX] > 0;
      const offset = (y * width + x) * 3;
      if (!inside) assert.deepEqual(result.subarray(offset, offset + 3), original.subarray(offset, offset + 3));
      else if (!result.subarray(offset, offset + 3).equals(original.subarray(offset, offset + 3))) changed++;
    }
  }
  assert.ok(changed > 0);
});
