import React, { useRef, useState } from 'react';
import { auth } from '../../lib/firebase';
import type { PhotoRecord } from '../../types';

type Box = [number, number, number, number];

export function FaceReplacement({ photo, onGenerated }: { photo: PhotoRecord; onGenerated?: (url: string) => void }) {
  const [open, setOpen] = useState(false);
  const [boxes, setBoxes] = useState<Box[]>(photo.blurredFaceRegions?.map(region => region.box) || []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [url, setUrl] = useState(photo.aiReplacementUrl || '');
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [start, setStart] = useState<[number, number] | null>(null);
  const image = useRef<HTMLImageElement>(null);
  const regenerationRequest = useRef<string | null>(null);
  const automaticallyMarked = !!photo.blurredFaceRegions?.length;

  function point(event: React.PointerEvent): [number, number] {
    const rect = image.current!.getBoundingClientRect();
    return [Math.max(0, Math.min(size.width, (event.clientX - rect.left) / rect.width * size.width)),
      Math.max(0, Math.min(size.height, (event.clientY - rect.top) / rect.height * size.height))];
  }

  async function generate(regenerate = false) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!auth.currentUser) throw new Error('Sign in to continue.');
      const token = await auth.currentUser.getIdToken();
      if (regenerate && !regenerationRequest.current) regenerationRequest.current = crypto.randomUUID();
      const response = await fetch('/api/face-replacements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ eventId: photo.eventId, photoId: photo.id, boxes, regenerate,
          requestId: regenerate ? regenerationRequest.current : undefined })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Face replacement failed.');
      setUrl(result.url);
      onGenerated?.(result.url);
      regenerationRequest.current = null;
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Face replacement failed.');
    } finally {
      setBusy(false);
    }
  }

  return <div onClick={event => event.stopPropagation()}>
    <button onClick={() => setOpen(true)} className="w-full rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700">
      {url ? 'View AI replacement' : 'AI replace blurred faces'}
    </button>
    {open && <div className="fixed inset-0 z-[70] bg-black/75 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="AI replace blurred faces">
      <div className="bg-white rounded-2xl p-5 max-w-4xl w-full max-h-[95vh] overflow-auto text-slate-800 space-y-4">
        <div className="flex justify-between items-center gap-4">
          <h2 className="text-lg font-semibold">AI replace blurred faces</h2>
          <button onClick={() => setOpen(false)} aria-label="Close replacement dialog" className="px-3 py-2">Close</button>
        </div>
        <p className="text-sm">{automaticallyMarked ? 'The blurred face regions are marked automatically.' : `Draw a box around each blurred face (${boxes.length}/${photo.blurredFaceCount || 0}). Include the whole blurred area.`} Gemini generates a fictional face for each region using our face replacement prompt. Each face uses one image-generation request.</p>
        <div className="relative w-fit mx-auto touch-none select-none" onPointerDown={event => {
          if (automaticallyMarked || busy || url) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setStart(point(event));
        }} onPointerUp={event => {
          if (!start) return;
          const end = point(event);
          const box: Box = [Math.min(start[0], end[0]), Math.min(start[1], end[1]), Math.max(start[0], end[0]), Math.max(start[1], end[1])];
          if (box[2] - box[0] >= 4 && box[3] - box[1] >= 4) setBoxes(current => [...current, box]);
          setStart(null);
        }} onPointerCancel={() => setStart(null)}>
          <img ref={image} src={photo.clearedDownloadUrl} alt="Blurred photograph with marked face regions" draggable={false}
            className="max-h-[55vh] max-w-full" onLoad={() => setSize({ width: image.current!.naturalWidth, height: image.current!.naturalHeight })} />
          {boxes.map(([x1, y1, x2, y2], index) => <div key={index} className="absolute border-2 border-indigo-500 pointer-events-none" style={{ left: `${x1 / size.width * 100}%`, top: `${y1 / size.height * 100}%`, width: `${(x2 - x1) / size.width * 100}%`, height: `${(y2 - y1) / size.height * 100}%` }} />)}
        </div>
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        {busy && <p role="status" className="text-sm">Generating fictional faces. This can take several minutes. Keep this dialog open.</p>}
        {url ? <div className="space-y-3">
          <h3 className="font-semibold">AI replacement</h3>
          <img src={url} alt="Photograph with AI-generated fictional faces" className="max-h-[60vh] mx-auto" />
          <a href={url} target="_blank" rel="noreferrer" className="text-indigo-600 underline">Open generated image</a>
          <div>
            <button disabled={busy} onClick={() => generate(true)}
              className="bg-indigo-600 text-white rounded-lg px-4 py-2 disabled:opacity-50">
              {busy ? 'Regenerating…' : 'Regenerate AI image'}
            </button>
          </div>
          <p className="text-sm">Regenerate runs the current prompt again on the blurred original. Each face uses a new image-generation request.</p>
          <p className="text-sm">Review the generated faces before use. The blurred version remains in the gallery.</p>
        </div> : <div className="flex gap-3">
          {!automaticallyMarked && <button disabled={busy} onClick={() => setBoxes([])} className="border rounded-lg px-4 py-2 disabled:opacity-50">Clear regions</button>}
          <button disabled={busy || boxes.length !== photo.blurredFaceCount} onClick={() => generate()} className="bg-indigo-600 text-white rounded-lg px-4 py-2 disabled:opacity-50">
            {busy ? 'Generating…' : 'Generate AI replacement'}
          </button>
        </div>}
      </div>
    </div>}
  </div>;
}
