import { privateIdentities } from "./_shared/private-identities.mjs";
import { getStore } from "@netlify/blobs";
import { getDatabase } from "@netlify/database";
import { mediaUsageImpact } from "./_shared/wiki-media-usage.mjs";
import { canReadWikiMedia, canEditWikiMediaMetadata } from "./_shared/wiki-media-policy.mjs";
import {
  createViewer,
  insertAuditEntry,
  json,
  loadAccessState,
  verifyGoogleRequest,
  verifyMutationOrigin,
} from "./_shared/wiki-security.mjs";

const db = getDatabase();
const mediaStore = getStore({ name: "carbon-frontier-wiki-media", consistency: "strong" });
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
const IMAGE_EXTENSIONS = new Map([
  ["image/gif", ".gif"],
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
]);
const SORT_SQL = new Map([
  ["newest", "uploaded_at DESC, id DESC"],
  ["oldest", "uploaded_at ASC, id ASC"],
  ["name", "LOWER(original_name) ASC, uploaded_at DESC"],
]);

export const config = { path: ["/api/wiki/media", "/api/wiki/media/:id"] };

function requestedMediaId(request) {
  const url = new URL(request.url);
  const prefix = "/api/wiki/media/";
  const raw = url.pathname.startsWith(prefix)
    ? url.pathname.slice(prefix.length)
    : url.searchParams.get("id") || "";
  try { return decodeURIComponent(raw).trim(); } catch { return ""; }
}

export function safeFileName(value) {
  return String(value || "wiki-image")
    .replace(/[\r\n"\\/]+/g, "-")
    .replace(/[^\x20-\x7E]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180) || "wiki-image";
}

function cleanText(value, maximum) {
  return String(value || "").trim().replace(/\s+/g, " ").slice(0, maximum);
}

function cleanTags(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(raw.map((tag) => cleanText(tag, 40).toLowerCase()).filter(Boolean))].slice(0, 10);
}

function cleanSourceUrl(value) {
  const source = cleanText(value, 500);
  if (!source) return "";
  try {
    const url = new URL(source);
    return url.protocol === "https:" ? url.href.slice(0, 500) : "";
  } catch { return ""; }
}

function readMetadata(raw) {
  return {
    title: safeFileName(raw?.title || raw?.originalName),
    description: cleanText(raw?.description, 1000),
    altText: cleanText(raw?.altText, 240),
    defaultCaption: cleanText(raw?.defaultCaption, 300),
    tags: cleanTags(raw?.tags),
    credit: cleanText(raw?.credit, 200),
    sourceUrl: cleanSourceUrl(raw?.sourceUrl),
  };
}

function titleWithImageExtension(value, contentType) {
  const title = safeFileName(value);
  return /\.(?:gif|jpe?g|png|webp)$/i.test(title)
    ? title
    : `${title}${IMAGE_EXTENSIONS.get(contentType) || ""}`.slice(0, 180);
}

function mediaItem(row, viewer, account) {
  return {
    id: row.id,
    originalName: row.original_name,
    title: row.original_name,
    description: row.description || "",
    altText: row.alt_text || "",
    defaultCaption: row.default_caption || "",
    tags: Array.isArray(row.tags) ? row.tags : [],
    credit: row.credit || "",
    sourceUrl: row.source_url || "",
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    uploadedAt: new Date(row.uploaded_at).toISOString(),
    updatedAt: new Date(row.updated_at || row.uploaded_at).toISOString(),
    uploadedByLabel: account?.email === row.uploaded_by_email ? "You" : "Wiki contributor",
    canEditMetadata: canEditWikiMediaMetadata(viewer, account, row.uploaded_by_email),
    canDelete: canDeleteMedia(row, viewer, account),
    canMerge: Boolean(viewer.canModerate && viewer.canEdit),
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    url: `/api/wiki/media/${encodeURIComponent(row.id)}`,
  };
}

function canDeleteMedia(media, viewer, account) {
  // Owners/admins can delete shared files; uploaders can delete their own.
  return Boolean(viewer.canEdit && (
    viewer.canModerate || (account?.email && account.email === media.uploaded_by_email)
  ));
}

async function currentMediaReferences(client, media) {
  // Only current published references can be counted confidently.
  const [pageRows, templateRows] = await Promise.all([
    client.query("SELECT p.slug, p.title, r.content_json FROM wiki_pages p JOIN wiki_revisions r ON r.id = p.current_revision_id WHERE p.is_deleted = FALSE"),
    client.query("SELECT t.id, t.slug, t.name, r.definition_json FROM wiki_templates t JOIN wiki_template_revisions r ON r.id = t.current_revision_id WHERE t.is_deleted = FALSE"),
  ]);
  return mediaUsageImpact(media, pageRows.rows, templateRows.rows);
}

async function loadViewer(client, account) {
  const state = await loadAccessState(client);
  const viewer = createViewer(state, account);
  viewer.isBlocked = false;
  if (viewer.authenticated && !viewer.isAssignedStaff) {
    const blocked = await client.query(
      `SELECT 1 FROM wiki_blocked_users WHERE email = $1`,
      [account.email]
    );
    if (blocked.rowCount) {
      viewer.canEdit = false;
      viewer.isBlocked = true;
    }
  }
  return { state, viewer };
}

async function handleGet(request, account) {
  const client = await db.pool.connect();
  try {
    const { viewer } = await loadViewer(client, account);
    if (!canReadWikiMedia(viewer)) return json({ error: "Wiki not available." }, 403);

    const id = requestedMediaId(request);
    if (!id) {
      // Template galleries resolve File:... by name. Public viewers need
      // read-only catalog metadata, even without editing privileges.
      // Uploads, metadata edits, usage checks, merges and deletes remain gated.
      const url = new URL(request.url);
      const query = cleanText(url.searchParams.get("q"), 100);
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 60));
      const offset = Math.min(10000, Math.max(0, Number(url.searchParams.get("offset")) || 0));
      const sort = SORT_SQL.has(url.searchParams.get("sort")) ? url.searchParams.get("sort") : "newest";
      const pattern = `%${query}%`;
      const where = query
        ? `WHERE original_name ILIKE $1 OR description ILIKE $1 OR alt_text ILIKE $1
                 OR default_caption ILIKE $1 OR credit ILIKE $1
                 OR array_to_string(tags, ' ') ILIKE $1
                 OR EXISTS (SELECT 1 FROM wiki_media_redirects r
                   WHERE r.target_id = wiki_media.id AND r.source_name ILIKE $1)`
        : "";
      const parameters = query ? [pattern, limit, offset] : [limit, offset];
      const limitPosition = query ? 2 : 1;
      const [items, count] = await Promise.all([
        client.query(
          `SELECT id, original_name, description, alt_text, default_caption, tags, credit,
                  source_url, content_type, size_bytes, uploaded_by_email, uploaded_at, updated_at,
                  COALESCE((SELECT json_agg(json_build_object('id', r.source_id, 'title', r.source_name))
                    FROM wiki_media_redirects r WHERE r.target_id = wiki_media.id), '[]'::json) AS aliases
           FROM wiki_media ${where}
           ORDER BY ${SORT_SQL.get(sort)}
           LIMIT $${limitPosition} OFFSET $${limitPosition + 1}`,
          parameters
        ),
        client.query(
          `SELECT COUNT(*)::INTEGER AS count FROM wiki_media ${where}`,
          query ? [pattern] : []
        ),
      ]);
      const total = Number(count.rows[0]?.count || 0);
      return json({
        ok: true,
        media: items.rows.map((row) => mediaItem(row, viewer, account)),
        pagination: { offset, limit, total, hasMore: offset + items.rowCount < total },
        permissions: { canUpload: viewer.canEdit },
      });
    }

    if (new URL(request.url).searchParams.get("usage") === "1") {
      if (!viewer.canEdit) return json({ error: "You cannot inspect image deletion impact." }, 403);
      const entry = await client.query(
        "SELECT id, original_name, uploaded_by_email FROM wiki_media WHERE id = $1", [id]
      );
      const media = entry.rows[0];
      if (!media) return json({ error: "Wiki image not found." }, 404);
      if (!canDeleteMedia(media, viewer, account)) {
        return json({ error: "Only a wiki Owner/Admin or this image's uploader can delete it." }, 403);
      }
      return json({ ok: true, usage: await currentMediaReferences(client, media) });
    }

    const result = await client.query(
      `SELECT id, blob_key, original_name, content_type, size_bytes
       FROM wiki_media WHERE id = $1`,
      [id]
    );
    let media = result.rows[0];
    if (!media) {
      // Merged legacy media IDs continue to serve the surviving image, so
      // existing pages and past revisions remain readable.
      const redirected = await client.query(
        "SELECT m.id, m.blob_key, m.original_name, m.content_type, m.size_bytes " +
        "FROM wiki_media_redirects r JOIN wiki_media m ON m.id = r.target_id " +
        "WHERE r.source_id = $1 LIMIT 1",
        [id]
      );
      media = redirected.rows[0];
    }
    if (!media) return json({ error: "Wiki image not found." }, 404);
    const data = await mediaStore.get(media.blob_key, { type: "arrayBuffer" });
    if (!data) return json({ error: "Wiki image data is unavailable." }, 404);
    return new Response(data, {
      status: 200,
      headers: {
        "cache-control": "private, max-age=300",
        "content-disposition": `inline; filename="${safeFileName(media.original_name)}"`,
        "content-length": String(media.size_bytes),
        "content-type": media.content_type,
        "x-content-type-options": "nosniff",
      },
    });
  } finally { client.release(); }
}

async function handleUpload(request, account) {
  let form;
  try { form = await request.formData(); }
  catch { return json({ error: "The image upload form could not be read." }, 400); }
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function") {
    return json({ error: "Choose an image to upload." }, 400);
  }
  const contentType = String(file.type || "").toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
    return json({ error: "Upload a PNG, JPG, WebP, or GIF image." }, 400);
  }
  if (!Number.isFinite(file.size) || file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
    return json({ error: "Wiki images must be between 1 byte and 4 MB." }, 400);
  }
  const metadata = readMetadata({
    title: form.get("title") || file.name,
    description: form.get("description"),
    altText: form.get("altText"),
    defaultCaption: form.get("defaultCaption"),
    tags: form.get("tags"),
    credit: form.get("credit"),
    sourceUrl: form.get("sourceUrl"),
  });
  metadata.title = titleWithImageExtension(metadata.title, contentType);

  const client = await db.pool.connect();
  let blobKey = "";
  let committed = false;
  try {
    await client.query("BEGIN");
    const { state, viewer } = await loadViewer(client, account);
    if (!viewer.canEdit) {
      return json({
        error: viewer.isBlocked
          ? "This account is blocked from contributing to the wiki."
          : "This account cannot upload wiki images.",
      }, 403);
    }
    const id = crypto.randomUUID();
    blobKey = `images/${id}`;
    const bytes = await file.arrayBuffer();
    await mediaStore.set(blobKey, bytes, {
      metadata: { contentType, originalName: metadata.title, uploadedBy: account.email },
    });
    await client.query(
      `INSERT INTO wiki_media (
         id, blob_key, original_name, description, alt_text, default_caption, tags,
         credit, source_url, content_type, size_bytes, is_private,
         uploaded_by_email, updated_by_email
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`,
      [
        id, blobKey, metadata.title, metadata.description, metadata.altText,
        metadata.defaultCaption, metadata.tags, metadata.credit, metadata.sourceUrl,
        contentType, file.size, state.visibility !== "public", account.email,
      ]
    );
    await insertAuditEntry(client, {
      action: "wiki_media_uploaded",
      actorEmail: account.email,
      details: { mediaId: id, title: metadata.title, contentType, sizeBytes: file.size },
    });
    await client.query("COMMIT");
    committed = true;
    const now = new Date();
    const row = {
      id,
      original_name: metadata.title,
      description: metadata.description,
      alt_text: metadata.altText,
      default_caption: metadata.defaultCaption,
      tags: metadata.tags,
      credit: metadata.credit,
      source_url: metadata.sourceUrl,
      content_type: contentType,
      size_bytes: file.size,
      uploaded_by_email: account.email,
      uploaded_at: now,
      updated_at: now,
    };
    return json({ ok: true, media: mediaItem(row, viewer, account) }, 201);
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => {});
      if (blobKey) await mediaStore.delete(blobKey).catch(() => {});
    }
    client.release();
  }
}

async function handleUpdate(request, account) {
  const id = requestedMediaId(request);
  if (!id) return json({ error: "Choose an image to update." }, 400);
  let body;
  try { body = await request.json(); }
  catch { return json({ error: "The image details could not be read." }, 400); }
  const metadata = readMetadata(body);
  const client = await db.pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const { viewer } = await loadViewer(client, account);
    if (!viewer.canEdit) return json({ error: "This account cannot edit image details." }, 403);
    const current = await client.query(
      `SELECT uploaded_by_email, content_type FROM wiki_media WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (!current.rowCount) return json({ error: "Wiki image not found." }, 404);
    if (!viewer.isAssignedStaff && current.rows[0].uploaded_by_email !== account.email) {
      return json({ error: "Only assigned wiki staff or the uploader can edit these details." }, 403);
    }
    metadata.title = titleWithImageExtension(metadata.title, current.rows[0].content_type);
    const updated = await client.query(
      `UPDATE wiki_media
       SET original_name=$2, description=$3, alt_text=$4, default_caption=$5, tags=$6,
           credit=$7, source_url=$8, updated_by_email=$9, updated_at=NOW()
       WHERE id=$1
       RETURNING id, original_name, description, alt_text, default_caption, tags,
                 credit, source_url, content_type, size_bytes, uploaded_by_email,
                 uploaded_at, updated_at`,
      [
        id, metadata.title, metadata.description, metadata.altText,
        metadata.defaultCaption, metadata.tags, metadata.credit,
        metadata.sourceUrl, account.email,
      ]
    );
    await insertAuditEntry(client, {
      action: "wiki_media_metadata_updated",
      actorEmail: account.email,
      details: { mediaId: id, title: metadata.title },
    });
    await client.query("COMMIT");
    committed = true;
    return json({ ok: true, media: mediaItem(updated.rows[0], viewer, account) });
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

async function handleDelete(request, account) {
  const id = requestedMediaId(request);
  if (!id) return json({ error: "Choose an image to delete." }, 400);
  let body;
  try { body = await request.json(); }
  catch { return json({ error: "Deletion confirmation could not be read." }, 400); }
  if (body?.confirmation !== "DELETE" ||
      typeof body?.confirmedTitle !== "string" ||
      !/^[a-f0-9]{64}$/.test(String(body?.usageVersion || ""))) {
    return json({ error: "Review the image usage and explicitly confirm deletion first." }, 400);
  }
  const client = await db.pool.connect();
  let committed = false;
  let media;
  let usage;
  try {
    await client.query("BEGIN");
    const { viewer } = await loadViewer(client, account);
    if (!viewer.canEdit) return json({ error: "This account cannot delete wiki images." }, 403);
    const selected = await client.query(
      "SELECT id, blob_key, original_name, uploaded_by_email FROM wiki_media WHERE id = $1 FOR UPDATE",
      [id]
    );
    media = selected.rows[0];
    if (!media) return json({ error: "Wiki image not found." }, 404);
    if (!canDeleteMedia(media, viewer, account)) {
      return json({ error: "Only a wiki Owner/Admin or this image's uploader can delete it." }, 403);
    }
    if (body.confirmedTitle !== media.original_name) {
      return json({ error: "The image was renamed. Reopen its details before deleting." }, 409);
    }
    usage = await currentMediaReferences(client, media);
    if (usage.version !== body.usageVersion) {
      return json({
        error: "The image's references changed. Review the new impact before deleting.", usage,
      }, 409);
    }
    const dependents = await client.query(
      "SELECT COUNT(*)::int AS count FROM wiki_media_redirects WHERE target_id = $1", [id]
    );
    if (Number(dependents.rows[0]?.count) > 0) {
      return json({ error: "This image is the target of existing merges. Merge it into a different image instead of deleting it, so older pages keep working." }, 409);
    }
    await client.query("DELETE FROM wiki_media WHERE id = $1", [id]);
    await insertAuditEntry(client, {
      action: "wiki_media_deleted", actorEmail: account.email,
      details: {
        mediaId: id, title: media.original_name,
        pageCount: usage.pageCount, pagePlacements: usage.pagePlacements,
        templateCount: usage.templateCount, templateReferences: usage.templateReferences,
      },
    });
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
  // Catalog metadata and audit commit before the binary object is cleaned up.
  let storageWarning = "";
  try { await mediaStore.delete(media.blob_key); }
  catch (error) {
    console.error("wiki-media blob cleanup failed", { mediaId: media.id, error });
    storageWarning = "The catalog entry was removed; stored file cleanup needs attention.";
  }
  return json({
    ok: true, deleted: { id: media.id, title: media.original_name }, usage,
    ...(storageWarning ? { warning: storageWarning } : {}),
  });
}


async function handleMerge(request, account) {
  const id = requestedMediaId(request);
  if (!id) return json({ error: "Select the image to merge." }, 400);
  let body;
  try { body = await request.json(); }
  catch { return json({ error: "Unable to read image merge details." }, 400); }
  const targetId = String(body?.targetId || "").trim();
  if (!targetId || targetId === id || body?.confirmation !== "MERGE" ||
      typeof body?.confirmedSourceTitle !== "string") {
    return json({ error: "Choose a different destination and confirm the merge." }, 400);
  }

  const client = await db.pool.connect();
  let committed = false;
  let source;
  let target;
  try {
    await client.query("BEGIN");
    const { viewer } = await loadViewer(client, account);
    // A merge redirects every old page reference, so only senior wiki staff
    // can perform it (regular uploaders cannot redirect global media).
    if (!viewer.canEdit || !viewer.canModerate) {
      return json({ error: "Only wiki Owners and Admins may merge shared images." }, 403);
    }
    const selected = await client.query(
      "SELECT id, original_name, blob_key FROM wiki_media WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE",
      [[id, targetId]]
    );
    source = selected.rows.find((row) => row.id === id);
    target = selected.rows.find((row) => row.id === targetId);
    if (!source || !target) return json({ error: "One of these images no longer exists. Refresh the catalog." }, 409);
    if (source.original_name !== body.confirmedSourceTitle) {
      return json({ error: "Source image details changed. Review the merge again." }, 409);
    }

    const usage = await currentMediaReferences(client, {
      id: source.id, original_name: source.original_name
    });
    // Redirect any earlier merges that pointed at the source as well.
    await client.query(
      "UPDATE wiki_media_redirects SET target_id = $1 WHERE target_id = $2",
      [target.id, source.id]
    );
    await client.query(
      "INSERT INTO wiki_media_redirects (source_id, source_name, target_id, created_by_email) VALUES ($1, $2, $3, $4)",
      [source.id, source.original_name, target.id, account.email]
    );
    await client.query("DELETE FROM wiki_media WHERE id = $1", [source.id]);
    await insertAuditEntry(client, {
      action: "wiki_media_merged",
      actorEmail: account.email,
      details: {
        sourceId: source.id, sourceName: source.original_name,
        targetId: target.id, targetName: target.original_name,
        pageCount: usage.pageCount, pagePlacements: usage.pagePlacements,
        templateReferences: usage.templateReferences,
      },
    });
    await client.query("COMMIT");
    committed = true;

    // Clean up only the discarded binary, not the surviving image.
    let warning = "";
    try { await mediaStore.delete(source.blob_key); }
    catch (error) {
      console.error("Merged media blob cleanup failed", { sourceId: source.id, error });
      warning = "The merge succeeded, but discarded file storage cleanup needs attention.";
    }
    return json({
      ok: true,
      merge: {
        sourceId: source.id, sourceName: source.original_name,
        targetId: target.id, targetName: target.original_name,
      },
      usage,
      ...(warning ? { warning } : {}),
    });
  } finally {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

async function handler(request) {
  try {
    if (request.method === "GET") {
      const auth = await verifyGoogleRequest(request, { optional: true });
      if (!auth.ok) return json({ error: auth.message }, auth.status);
      return handleGet(request, auth.account);
    }
    if (!["POST", "PATCH", "DELETE", "PUT"].includes(request.method)) {
      return json({ error: "Method not allowed." }, 405);
    }
    if (!verifyMutationOrigin(request)) {
      return json({ error: "Cross-site wiki media request blocked." }, 403);
    }
    const auth = await verifyGoogleRequest(request);
    if (!auth.ok) return json({ error: auth.message }, auth.status);
    if (request.method === "POST") return handleUpload(request, auth.account);
    if (request.method === "PATCH") return handleUpdate(request, auth.account);
    if (request.method === "PUT") return handleMerge(request, auth.account);
    return handleDelete(request, auth.account);
  } catch (error) {
    console.error("wiki-media failed", error);
    return json({ error: "The wiki image service could not complete this request." }, 500);
  }
}

export default privateIdentities(handler);
