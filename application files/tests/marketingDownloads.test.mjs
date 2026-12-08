import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { crc32 } from 'node:zlib';
import vm from 'node:vm';

const js = file => stripTypeScriptTypes(readFileSync(new URL(file, import.meta.url), 'utf8'), { mode: 'transform' })
  .replace(/^import .*;\s*$/gm, '').replace(/^export /gm, '');
const marketing = vm.runInNewContext(`${js('../src/lib/marketing.ts')}\n({marketingChannelsForPhoto, DEFAULT_MARKETING_CHANNELS})`);
const archives = vm.runInNewContext(`${js('../server/downloadArchive.ts')}\n({zipDateTime, localZipHeader, centralZipHeader, endOfCentralDirectory, writeResponse})`, { Buffer, Date });
const channels = ['Instagram', 'LinkedIn'];
const attendees = [
  { id: 'alice', photoConsentGiven: true, allowedMarketingChannels: channels },
  { id: 'bob', photoConsentGiven: true, allowedMarketingChannels: ['LinkedIn'] }
];
const photo = (id = 'p1', extra = {}) => ({
  eventId: 'event', status: 'processed', fileName: 'photo.heic', matchedAttendees: ['alice'],
  clearedStoragePath: `events/event/photos/cleared/${id}.jpg`,
  storagePath: `photographers/event/${id}.heic`, ...extra
});

test('marketing permission is the intersection for visible matched attendees, never photo-delivery consent alone', () => {
  assert.deepEqual([...marketing.marketingChannelsForPhoto(photo('p1', {matchedAttendees: ['alice', 'bob']}), attendees, channels)], ['LinkedIn']);
  assert.equal(marketing.marketingChannelsForPhoto(photo(), [{...attendees[0], allowedMarketingChannels: []}], channels).length, 0);
  assert.equal(marketing.marketingChannelsForPhoto(photo(), [{...attendees[0], photoConsentGiven: false}], channels).length, 0);
  assert.equal(marketing.marketingChannelsForPhoto(photo(), [], channels).length, 0);
});
test('flagged, pending, missing processed output and malformed consent fail closed', () => {
  for (const extra of [{status:'flagged'}, {status:'pending'}, {clearedStoragePath:undefined}, {matchedAttendees:undefined}, {matchedAttendees:[null]}]) {
    assert.equal(marketing.marketingChannelsForPhoto(photo('p1', extra), attendees, channels).length, 0);
  }
  assert.equal(marketing.marketingChannelsForPhoto(photo(), [{...attendees[0], allowedMarketingChannels:'Instagram'}], channels).length, 0);
});
test('fully redacted bystanders can be exported, but an empty unverified match list is insufficient', () => {
  assert.equal(marketing.marketingChannelsForPhoto(photo('p1', {matchedAttendees:[]}), attendees, channels).length, 0);
  assert.deepEqual([...marketing.marketingChannelsForPhoto(photo('p1', {matchedAttendees:[], hasBlurredFaces:true, blurredFaceCount:2}), attendees, channels)], channels);
});

function setup() {
  const documents = new Map([
    ['events/event', {ownerUid:'manager', name:'Demo', marketingChannels: channels}],
    ...attendees.map(a => [`attendees/${a.id}`, {...a, eventId:'event'}]),
    ['photos/p1', photo()], ['photos/p2', photo('p2')]
  ]);
  const files = new Map([
    ['events/event/photos/cleared/p1.jpg', Buffer.from('redacted-one')],
    ['events/event/photos/cleared/p2.jpg', Buffer.from('redacted-two')],
    ['events/event/photos/ai/p1/7/run/replacement.png', Buffer.from('fictional-faces')]
  ]);
  const reads = [];
  const snapshot = path => ({ id:path.split('/').at(-1), exists: documents.has(path), data:()=>documents.get(path) });
  const collection = (name, field, value) => ({
    doc: id => ({path:`${name}/${id}`, get:async()=>snapshot(`${name}/${id}`)}),
    where: (field, _, value) => collection(name, field, value),
    get: async()=>({docs:[...documents.keys()].filter(path=>path.startsWith(name+'/') && (!field || documents.get(path)[field]===value)).map(snapshot)})
  });
  const db = {collection, getAll:async(...refs)=>refs.map(ref=>snapshot(ref.path))};
  const bucket = {file:path=>({
    getMetadata:async()=>{
      if (!files.has(path)) throw new Error('missing object');
      return [{size:files.get(path).length, generation:'7'}];
    },
    download:async()=>{ reads.push(path); return [files.get(path)]; }
  })};
  const routes = [];
  const {registerMarketingDownloadRoutes} = vm.runInNewContext(`${js('../server/marketingDownloads.ts')}\n({registerMarketingDownloadRoutes})`, {
    ...marketing, ...archives, Buffer, crc32, console: {error(){}},
    authenticate:()=> (req,res,next)=> req.firebaseUser ? next() : res.status(401).json({error:'sign in'}),
    canManageEvent:async(_,user,event)=>user.uid===event.ownerUid,
    getAdminServices:()=>({db,app:{}}), getStorage:()=>({bucket:()=>bucket})
  });
  registerMarketingDownloadRoutes({post:(_, ...handlers)=>routes.push(handlers)}, {storageBucket:'demo'});
  async function request(body, uid='manager') {
    const chunks=[];
    const res = {statusCode:200, headers:{}, headersSent:false, destroyed:false,
      status(code){this.statusCode=code;return this;}, json(value){this.body=value;return this;},
      setHeader(key,value){this.headers[key]=value;}, send(bytes){chunks.push(bytes);return this;},
      write(bytes){this.headersSent=true;chunks.push(bytes);return true;}, end(){}, destroy(){this.destroyed=true;}
    };
    const req={body, firebaseUser:uid?{uid}:undefined};
    await routes[0][0](req,res,()=>routes[0][1](req,res));
    return {...res, bytes:Buffer.concat(chunks)};
  }
  return {request, documents, files, reads};
}
const body = extra => ({eventId:'event',channel:'Instagram',variant:'redacted',photoIds:['p1'],...extra});

test('unauthenticated and non-owner requests cannot export', async () => {
  const {request, reads}=setup();
  assert.equal((await request(body(),null)).statusCode,401);
  assert.equal((await request(body(),'photographer')).statusCode,403);
  assert.equal(reads.length,0);
});
test('individual download uses cleared bytes with actual JPEG extension, never original HEIC', async () => {
  const {request, reads}=setup();
  const result=await request(body());
  assert.equal(result.statusCode,200);
  assert.equal(result.bytes.toString(),'redacted-one');
  assert.match(result.headers['Content-Disposition'],/photo_p1_redacted.jpg/);
  assert.deepEqual(reads,['events/event/photos/cleared/p1.jpg']);
});
test('server rechecks current consent and does not trust stale photo channel tags', async () => {
  const {request,documents,reads}=setup();
  documents.get('attendees/alice').allowedMarketingChannels=[];
  documents.get('photos/p1').allowedMarketingChannels=['Instagram'];
  assert.equal((await request(body())).statusCode,400);
  assert.equal(reads.length,0);
});
test('foreign-event, flagged and raw-only photos cannot be exported', async () => {
  for (const extra of [{eventId:'other'}, {status:'flagged'}, {clearedStoragePath:undefined}, {clearedStoragePath:'photographers/event/p1.heic'}]) {
    const {request,documents,reads}=setup();
    Object.assign(documents.get('photos/p1'),extra);
    assert.equal((await request(body())).statusCode,400);
    assert.equal(reads.length,0);
  }
});
test('bulk ZIP contains the selected processed bytes and valid CRC and directory entries', async () => {
  const {request,reads}=setup();
  const result=await request(body({photoIds:['p1','p2']}));
  assert.equal(result.statusCode,200);
  assert.equal(result.headers['Content-Type'],'application/zip');
  assert.equal(result.bytes.readUInt32LE(0),0x04034b50);
  const nameLength=result.bytes.readUInt16LE(26);
  const size=result.bytes.readUInt32LE(18);
  const bytes=result.bytes.subarray(30+nameLength,30+nameLength+size);
  assert.equal(bytes.toString(),'redacted-one');
  assert.equal(result.bytes.readUInt32LE(14),crc32(bytes)>>>0);
  assert.equal(result.bytes.readUInt32LE(result.bytes.length-22),0x06054b50);
  assert.equal(result.bytes.readUInt16LE(result.bytes.length-14),2);
  assert.equal(reads.length,2);
});
test('AI mode fails on missing or stale replacements and uses AI bytes when current', async () => {
  const {request,documents}=setup();
  assert.equal((await request(body({variant:'ai'}))).statusCode,400);
  const p=documents.get('photos/p1');
  p.aiReplacementStoragePath='events/event/photos/ai/p1/7/run/replacement.png';
  p.aiReplacementSourceVersion='gemini:model:events/event/photos/cleared/p1.jpg:6';
  assert.equal((await request(body({variant:'ai'}))).statusCode,400);
  p.aiReplacementSourceVersion='gemini:model:events/event/photos/cleared/p1.jpg:7';
  assert.equal((await request(body({variant:'ai'}))).bytes.toString(),'fictional-faces');
});
test('mixed eligible/ineligible selections fail entirely rather than leaking or silently omitting photos', async () => {
  const {request,documents,reads}=setup();
  documents.get('photos/p2').matchedAttendees=['bob'];
  assert.equal((await request(body({photoIds:['p1','p2']}))).statusCode,400);
  assert.equal(reads.length,0);
});
