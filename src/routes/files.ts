import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';
import { cleanName, contentTypeFor, matchesName } from '../lib/fileTypes';
import { LINK_SECONDS, type Storage } from '../lib/storage';

// Files (Phase 4). The API never carries file bytes: it checks who is asking,
// then gives the browser a link that works for 5 minutes (plan R10).
//   1. start    POST .../files/upload   name, size -> record + upload link
//   2. browser  PUT the file to that link
//   3. finish   POST .../files/:id/complete -> size and first bytes checked, then Ready
// Every download is logged by the database function that approves it (R11).

const HEAD_BYTES = 512;

function storageOf(c: Ctx): Storage | null {
  return c.get('deps').storage;
}
/** A local copy has no file storage: say so, so the person tests uploads on UAT instead. */
/** Not production: the answer also names (never shows values of) the storage settings that are not set. */
const unavailable = (c: Ctx) => {
  if (c.env.ENVIRONMENT === 'local') return c.json({ error: 'storage_local_only' }, 503);
  const names = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ACCOUNT_ID', 'R2_FILES_BUCKET'] as const;
  const missing = c.env.ENVIRONMENT === 'prod' ? undefined : names.filter((k) => !c.env[k]);
  return c.json({ error: 'storage_unavailable', ...(missing ? { missing } : {}) }, 503);
};

/** Make the record and the upload link. `begin` is the database call that fits the caller. */
async function start(c: Ctx, begin: (extra: Record<string, unknown>) => Promise<{ documentId: string }>) {
  const storage = storageOf(c);
  if (!storage) return unavailable(c);
  const b = await body(c, api.startUploadRequest);
  const name = cleanName(b.name);
  const contentType = contentTypeFor(name);
  if (!name || !contentType) return c.json({ error: 'file_type_not_accepted' }, 400);
  const r2Key = crypto.randomUUID();
  const { documentId } = await begin({
    displayName: name,
    r2Key,
    sizeBytes: b.size,
    contentType,
    itemId: b.itemId ?? null,
    folder: b.folder,
    purpose: b.purpose ?? null,
    now: nowIso(c),
  });
  const uploadUrl = await storage.uploadUrl(r2Key, contentType);
  return send(c, api.startUploadResponse, { documentId, uploadUrl, contentType, expiresInSeconds: LINK_SECONDS }, 201);
}

/** Check what arrived against what was promised, then mark the file Ready or drop it. */
async function complete(c: Ctx, who: Record<string, unknown>) {
  const storage = storageOf(c);
  if (!storage) return unavailable(c);
  const db = c.get('deps').db;
  const documentId = pathId(c);
  const pending = await db.rpc<{ r2Key: string; name: string; size: number }>('pending_upload', { ...who, documentId });
  const got = await storage.inspect(pending.r2Key, HEAD_BYTES);
  if (!got) return c.json({ error: 'upload_missing' }, 409);
  if (got.size !== pending.size || !matchesName(pending.name, got.head)) {
    await storage.remove(pending.r2Key);
    await db.rpc('discard_upload', { ...who, documentId });
    return c.json({ error: 'file_rejected' }, 422);
  }
  await db.rpc('finish_upload', { ...who, documentId, now: nowIso(c) });
  return send(c, api.okResponse, { ok: true });
}

/** Delete the stored object. The record is already marked removed, so a failure here is only logged. */
async function removeStored(c: Ctx, key: string) {
  const storage = storageOf(c);
  if (!storage) return;
  try {
    await storage.remove(key);
  } catch (e) {
    console.error('file removed, but its stored object was not deleted', e instanceof Error ? e.message : 'unknown');
  }
}
const r2Key = (r: { r2Key?: string }) => r.r2Key as string;

async function download(c: Ctx, who: Record<string, unknown>) {
  const storage = storageOf(c);
  if (!storage) return unavailable(c);
  const r = await c.get('deps').db.rpc<{ r2Key: string; name: string }>('authorize_download', {
    ...who,
    documentId: pathId(c),
    now: nowIso(c),
  });
  const url = await storage.downloadUrl(r.r2Key, r.name);
  return send(c, api.downloadResponse, { url, expiresInSeconds: LINK_SECONDS });
}

// ---------------------------------------------------------------- client
const client = new Hono<AppEnv>();
client.use('/files', requireClient);
client.use('/files/*', requireClient);
const personId = (c: Ctx) => c.get('person')!.id;

client.get(
  '/files',
  handle(async (c) => {
    const files = await c.get('deps').db.rpc<unknown[]>('client_list_documents', { personId: personId(c) });
    return send(c, api.filesResponse, { files });
  }),
);
client.post(
  '/files/upload',
  handle((c) => start(c, (extra) => c.get('deps').db.rpc('client_begin_upload', { personId: personId(c), ...extra }))),
);
client.get(
  '/proposal',
  requireClient,
  handle(async (c) => {
    const proposal = await c.get('deps').db.rpc('client_proposal', { personId: personId(c) });
    return send(c, api.proposalResponse, { proposal: proposal ?? null });
  }),
);
client.post('/files/:id/complete', handle((c) => complete(c, { personId: personId(c) })));
client.get('/files/:id/download', handle((c) => download(c, { personId: personId(c) })));
// A client removes a file of their own organization's "From you" folder. The stored object goes too.
client.delete(
  '/files/:id',
  handle(async (c) => {
    const { r2Key } = await c.get('deps').db.rpc<{ r2Key: string }>('client_remove_document', { personId: personId(c), documentId: pathId(c) });
    await removeStored(c, r2Key);
    return send(c, api.okResponse, { ok: true });
  }),
);

// ----------------------------------------------------------------- admin
// The assistant can list, download and read the log; only the owner adds or removes.
const admin = new Hono<AppEnv>();
admin.use('/clients/:id/files', requireAdmin, requireAal2);
admin.use('/clients/:id/files/*', requireAdmin, requireAal2);
admin.use('/files/*', requireAdmin, requireAal2);
admin.use('/clients/:id/downloads', requireAdmin, requireAal2);
const adminId = (c: Ctx) => c.get('admin')!.id;

admin.get(
  '/clients/:id/files',
  handle(async (c) => {
    const files = await c.get('deps').db.rpc<unknown[]>('admin_list_documents', {
      adminId: adminId(c),
      organizationId: pathId(c),
    });
    return send(c, api.filesResponse, { files });
  }),
);
admin.get(
  '/clients/:id/downloads',
  handle(async (c) => {
    const downloads = await c.get('deps').db.rpc<unknown[]>('admin_download_log', {
      adminId: adminId(c),
      organizationId: pathId(c),
    });
    return send(c, api.downloadLogResponse, { downloads });
  }),
);
admin.post(
  '/clients/:id/files/upload',
  requireOwner,
  handle((c) => {
    const organizationId = pathId(c);
    return start(c, (extra) =>
      c.get('deps').db.rpc('admin_begin_upload', { adminId: adminId(c), organizationId, ...extra, folder: extra.folder ?? 'from_owner' }),
    );
  }),
);
admin.post('/files/:id/complete', requireOwner, handle((c) => complete(c, { adminId: adminId(c) })));
admin.get('/files/:id/download', handle((c) => download(c, { adminId: adminId(c) })));
admin.delete(
  '/files/:id',
  requireOwner,
  handle(async (c) => {
    const db = c.get('deps').db;
    const r = await db.rpc<{ r2Key?: string }>('admin_remove_document', { adminId: adminId(c), documentId: pathId(c) });
    if (r?.r2Key) await removeStored(c, r2Key(r));
    return send(c, api.okResponse, { ok: true });
  }),
);

export const fileRoutes = { client, admin };
