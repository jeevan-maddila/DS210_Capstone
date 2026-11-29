import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { isAssignedUploader, registerPhotoUploadRoutes } from '../server/photoUploads';

test('upload assignment requires the accepted user UID, not a pending email invitation', () => {
  assert.equal(isAssignedUploader({ photographerUids: ['accepted-user'] }, 'accepted-user'), true);
  assert.equal(isAssignedUploader({ photographerUids: ['another-user'] }, 'unassigned-user'), false);
  assert.equal(isAssignedUploader({ photographerEmails: ['invite@example.com'], assignedPhotographers: [{ email: 'invite@example.com', inviteStatus: 'pending' }] }, 'unassigned-user'), false);
  assert.equal(isAssignedUploader({}, 'unassigned-user'), false);
});

test('anonymous uploads are rejected before any database or Storage calls', async () => {
  const app = express();
  registerPhotoUploadRoutes(app, { projectId: 'test-project', databaseId: 'test-db', storageBucket: 'test-bucket' });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/photo-uploads`, { method: 'POST', body: 'invalid' });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'Authentication is required.');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
