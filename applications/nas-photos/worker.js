const API = "https://api.paperlesspaper.de/v1";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
  });
}
function html(body) {
  return new Response(body, { headers: {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "frame-ancestors https://paperlesspaper.de https://*.paperlesspaper.de capacitor://localhost",
    "x-content-type-options": "nosniff"
  } });
}
function equalSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b || a.length < 32 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function bearer(request) {
  const value = request.headers.get("authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7) : "";
}
async function readJsonLimited(request, maxBytes) {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { error: "Request body exceeds the size limit.", status: 413 };
  }
  if (!request.body) return { error: "A JSON request body is required.", status: 400 };
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      return { error: "Request body exceeds the size limit.", status: 413 };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { error: "JSON request body must be an object.", status: 400 };
    }
    return { value };
  } catch { return { error: "Invalid JSON request body.", status: 400 }; }
}

async function readImageLimited(request, maxBytes) {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { error: "Image must not exceed 8 MiB.", status: 413 };
  }
  if (!request.body) return { error: "Image body is empty.", status: 400 };
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      return { error: "Image must not exceed 8 MiB.", status: 413 };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (!bytes.length) return { error: "Image body is empty.", status: 400 };
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 &&
    bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d &&
    bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const isWebp = bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP";
  if (
    (type === "image/jpeg" && !isJpeg) ||
    (type === "image/png" && !isPng) ||
    (type === "image/webp" && !isWebp) ||
    !["image/jpeg", "image/png", "image/webp"].includes(type)
  ) return { error: "Image content does not match its JPEG, PNG or WebP content type.", status: 415 };
  return { bytes, type };
}

function base64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
async function queueRequest(env, action, payload = {}) {
  const id = env.PHOTO_QUEUE.idFromName("nas-photos-global");
  const stub = env.PHOTO_QUEUE.get(id);
  const response = await stub.fetch("https://photo-queue.internal/" + action, {
    method: action === "read" || action === "claim" ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: action === "read" || action === "claim" ? undefined : JSON.stringify(payload)
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || "Queue operation failed");
    error.status = response.status;
    throw error;
  }
  return data;
}
async function queueRead(env) {
  const result = await queueRequest(env, "read");
  return result.queue;
}
async function cleanupOrphanedPhotos(env) {
  const queue = await queueRead(env);
  const referenced = new Set(queue.map(item => item && item.key).filter(Boolean));
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let cursor;
  let deleted = 0;
  do {
    const page = await env.NAS_PHOTOS_R2.list({ prefix: "queue/", cursor, limit: 1000 });
    for (const object of page.objects) {
      if (referenced.has(object.key)) continue;
      const uploadedAt = object.uploaded ? new Date(object.uploaded).getTime() : 0;
      if (uploadedAt && uploadedAt > cutoff) continue;
      await env.NAS_PHOTOS_R2.delete(object.key);
      deleted++;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { deleted };
}

async function deliverNextPhoto(env) {
  const connection = await getConnection(env);
  if (!connection) throw new Error("NAS Photos is not connected to a Paper");
  const now = new Date();
  const berlinParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const part = key => berlinParts.find(item => item.type === key)?.value;
  const berlinDate = part("year") + "-" + part("month") + "-" + part("day");
  const berlinHour = Number(part("hour"));
  if (berlinHour !== 5) return { skipped: true, reason: "Outside delivery hour in Europe/Berlin" };
  const deliveredDate = await env.NAS_PHOTOS_KV.get("deliveredDate");
  if (deliveredDate === berlinDate) return { skipped: true, reason: "Already delivered today" };

  const claim = await queueRequest(env, "claim");
  const item = claim.item;
  if (!item) return { skipped: true, reason: claim.reason || "Photo cache is empty" };

  try {
    const object = await env.NAS_PHOTOS_R2.get(item.key);
    if (!object) {
      await queueRequest(env, "complete", { id: item.id });
      throw new Error("Cached photo object was missing; removed stale queue entry");
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    const response = await fetch(API + "/integration-papers/connections/" + encodeURIComponent(connection.connectionId) + "/content", {
      method: "POST",
      headers: { "authorization": "Bearer " + connection.token, "content-type": "application/json" },
      body: JSON.stringify({ messageId: "nas-photos-" + item.id, imageBase64: base64(bytes) })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || result.message || "Content push failed (" + response.status + ")");
    // Record acceptance before queue/R2 cleanup so another cron tick cannot resend today.
    await env.NAS_PHOTOS_KV.put("deliveredDate", berlinDate);
    const completed = await queueRequest(env, "complete", { id: item.id });
    await env.NAS_PHOTOS_R2.delete(item.key);
    await env.NAS_PHOTOS_KV.put("lastDelivery", JSON.stringify({
      deliveredAt: new Date().toISOString(), filename: item.filename || null,
      requestId: result.requestId || null, paperId: connection.paperId
    }));
    await env.NAS_PHOTOS_KV.delete("lastDeliveryError");
    return { delivered: true, filename: item.filename || null, requestId: result.requestId || null, remaining: completed.queue.length };
  } catch (error) {
    await queueRequest(env, "release", { id: item.id }).catch(() => {});
    throw error;
  }
}

async function getConnection(env) {
  const id = await env.NAS_PHOTOS_KV.get("activeConnectionId");
  if (!id) return null;
  const value = await env.NAS_PHOTOS_KV.get("connection:" + id, "json");
  return value || null;
}

async function getConnectionStatus(env, paperId) {
  const connection = await getConnection(env);
  return {
    connected: Boolean(connection && connection.paperId === paperId)
  };
}
async function exchangeGrant(grant, env) {
  const response = await fetch(API + "/integration-papers/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || data.message || "PaperlessPaper rejected the connection grant (" + response.status + ")");
  return data;
}

const CONFIG = {
  name: "NAS Photos",
  version: "0.1.0",
  description: "Displays the latest photo pushed from a private NAS.",
  renderPage: "./render.html",
  settingsPage: "./settings.html",
  requiredPermissions: ["paper:content:write", "paper:delivery:read"],
  capabilities: { contentPush: { callbackPath: "/api/paper-status" } },
  language: ["en", "de"]
};

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(cleanupOrphanedPhotos(env).catch(async error => {
      await env.NAS_PHOTOS_KV.put("lastCleanupError", JSON.stringify({
        at: new Date().toISOString(),
        message: error.message || String(error)
      }));
    }));
    const berlin = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date());
    const hour = Number(berlin.find(part => part.type === "hour").value);
    const minute = Number(berlin.find(part => part.type === "minute").value);
    if (hour !== 5 || minute > 45) return;
    ctx.waitUntil(deliverNextPhoto(env).catch(async error => {
      await env.NAS_PHOTOS_KV.put("lastDeliveryError", JSON.stringify({
        at: new Date().toISOString(),
        message: error.message || String(error)
      }));
    }));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/health") return json({ ok: true, service: "NAS Photos" });
    if (request.method === "GET" && path === "/config.json") return json(CONFIG);
    if (request.method === "GET" && path === "/render.html") return html(RENDER_HTML);
    if (request.method === "GET" && path === "/settings.html") return html(SETTINGS_HTML);

    if (request.method === "GET" && path === "/api/connection-status") {
      const paperId = url.searchParams.get("paperId");
      if (!paperId) return json({ error: "Missing paperId" }, 400);
      try { return json(await getConnectionStatus(env, paperId)); }
      catch {
        return json({ error: "Status check failed" }, 502);
      }
    }

    if (request.method === "POST" && path === "/api/connect") {
      const parsed = await readJsonLimited(request, 8 * 1024);
      if (parsed.error) return json({ error: parsed.error }, parsed.status);
      const body = parsed.value;
      if (typeof body.grant !== "string" || body.grant.length < 1 || body.grant.length > 4096) return json({ error: "Invalid connection grant" }, 400);
      try {
        const existingConnection = await getConnection(env);
        if (!existingConnection) {
          return json({ error: "The existing NAS Photos owner connection is missing. Reconnect through the service owner before changing this connection." }, 503);
        }
        const connection = await exchangeGrant(body.grant, env);
        if (!connection.connectionId || !connection.paperId || !connection.token || !connection.callbackToken) {
          return json({ error: "PaperlessPaper returned an incomplete connection response" }, 502);
        }
        if (connection.paperId !== existingConnection.paperId) {
          return json({ error: "This NAS Photos service is reserved for its existing Paper." }, 403);
        }
        const stored = {
          connectionId: connection.connectionId,
          paperId: connection.paperId,
          name: connection.name || "NAS Photos",
          token: connection.token,
          callbackToken: connection.callbackToken,
          connectedAt: new Date().toISOString()
        };
        await env.NAS_PHOTOS_KV.put("connection:" + stored.connectionId, JSON.stringify(stored));
        await env.NAS_PHOTOS_KV.put("activeConnectionId", stored.connectionId);

        // Revoke the previously active callback token directly, then clean up orphaned records.
        if (existingConnection.connectionId && existingConnection.connectionId !== stored.connectionId) {
          await env.NAS_PHOTOS_KV.delete("connection:" + existingConnection.connectionId);
        }
        let cursor;
        do {
          const page = await env.NAS_PHOTOS_KV.list({ prefix: "connection:", cursor });
          for (const key of page.keys) {
            if (key.name !== "connection:" + stored.connectionId) {
              await env.NAS_PHOTOS_KV.delete(key.name);
            }
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);

        return json({ connected: true, name: stored.name });
      } catch (error) {
        return json({ error: error.message || "Connection exchange failed" }, 502);
      }
    }

    if (request.method === "GET" && path === "/api/delivery-status") {
      if (!equalSecret(bearer(request), env.UPLOAD_SECRET)) return json({ error: "Unauthorized" }, 401);
      const connection = await getConnection(env);
      if (!connection) return json({ error: "NAS Photos is not connected." }, 503);

      try {
        const response = await fetch(
          API + "/integration-papers/connections/" + encodeURIComponent(connection.connectionId) + "/status",
          {
            headers: {
              "authorization": "Bearer " + connection.token,
              "accept": "application/json"
            },
            signal: AbortSignal.timeout(10000)
          }
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          return json({
            error: "PaperlessPaper delivery status could not be retrieved.",
            upstreamStatus: response.status
          }, 502);
        }

        const deliveries = Array.isArray(data.deliveries) ? data.deliveries.slice(0, 20).map(item => ({
          frameName: typeof item.frameName === "string" ? item.frameName.slice(0, 128) : null,
          state: typeof item.state === "string" ? item.state.slice(0, 64) : "unknown",
          error: typeof item.error === "string" ? item.error.slice(0, 240) : null
        })) : [];

        return json({
          paperState: typeof data.state === "string" ? data.state : "unknown",
          messageId: typeof data.messageId === "string" ? data.messageId.slice(0, 128) : null,
          deliveries
        });
      } catch (error) {
        return json({ error: "PaperlessPaper delivery status request failed." }, 502);
      }
    }

    if (request.method === "GET" && path === "/api/cache-status") {
      if (!equalSecret(bearer(request), env.UPLOAD_SECRET)) return json({ error: "Unauthorized" }, 401);
      const queue = await queueRead(env);
      const lastDelivery = await env.NAS_PHOTOS_KV.get("lastDelivery", "json");
      return json({
        count: queue.length,
        capacity: 4,
        queued: queue.map(item => ({
          id: item.id,
          filename: item.filename,
          queuedAt: item.queuedAt,
          sourceId: item.sourceId || null
        })),
        lastDelivery
      });
    }

    if (request.method === "GET" && path === "/api/cache-preview") {
      if (!equalSecret(bearer(request), env.UPLOAD_SECRET)) return json({ error: "Unauthorized" }, 401);
      const id = url.searchParams.get("id") || "";
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Invalid photo ID" }, 400);

      const queue = await queueRead(env);
      const item = queue.find(entry => entry && entry.id === id && typeof entry.key === "string");
      if (!item) return json({ error: "Photo is no longer in the active queue" }, 404);

      const object = await env.NAS_PHOTOS_R2.get(item.key);
      if (!object) return json({ error: "Queued photo object was not found" }, 404);

      const filename = String(item.filename || "photo.jpg")
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 120);
      const extension = filename.toLowerCase().split(".").pop();
      const fallbackType = extension === "png" ? "image/png"
        : extension === "webp" ? "image/webp" : "image/jpeg";
      return new Response(object.body, {
        headers: {
          "content-type": object.httpMetadata?.contentType || fallbackType,
          "content-length": String(object.size),
          "content-disposition": "inline; filename=\"" + filename + "\"",
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff"
        }
      });
    }

    if (request.method === "POST" && path === "/api/cache-upload") {
      if (!equalSecret(bearer(request), env.UPLOAD_SECRET)) return json({ error: "Unauthorized" }, 401);
      const sourceId = request.headers.get("x-photo-source-id") || "";
      if (sourceId && !/^[0-9a-f]{64}$/i.test(sourceId)) return json({ error: "Invalid photo source identifier" }, 400);
      const currentQueue = await queueRead(env);
      if (currentQueue.length >= 4) return json({ error: "Photo cache is full", count: currentQueue.length }, 409);
      const image = await readImageLimited(request, 8 * 1024 * 1024);
      if (image.error) return json({ error: image.error }, image.status);
      const id = crypto.randomUUID();
      const filename = (request.headers.get("x-photo-filename") || "photo.jpg").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
      const extension = image.type === "image/png" ? ".png" : image.type === "image/webp" ? ".webp" : ".jpg";
      const key = "queue/" + id + extension;
      await env.NAS_PHOTOS_R2.put(key, image.bytes, { httpMetadata: { contentType: image.type } });
      const item = { id, key, filename, sourceId: sourceId || null, queuedAt: new Date().toISOString() };
      try {
        const result = await queueRequest(env, "enqueue", { item });
        return json({ queued: true, count: result.queue.length, capacity: 4, id, filename }, 201);
      } catch (error) {
        // A 4xx response means the Durable Object rejected the enqueue.
        // Network errors and 5xx responses are ambiguous: enqueue may have succeeded.
        if (error.status >= 400 && error.status < 500) {
          await env.NAS_PHOTOS_R2.delete(key).catch(() => {});
        }
        if (error.status === 409) return json({ error: "Photo cache is full", count: 4 }, 409);
        throw error;
      }
    }

    if (request.method === "POST" && path === "/api/cache-skip") {
      if (!equalSecret(bearer(request), env.UPLOAD_SECRET)) return json({ error: "Unauthorized" }, 401);
      const parsed = await readJsonLimited(request, 4 * 1024);
      if (parsed.error) return json({ error: parsed.error }, parsed.status);
      const id = parsed.value.id;
      if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "Invalid photo ID" }, 400);
      try {
        const result = await queueRequest(env, "remove", { id });
        if (result.removed && result.item?.key) await env.NAS_PHOTOS_R2.delete(result.item.key);
        return json({ removed: Boolean(result.removed), filename: result.item?.filename || null, count: result.queue.length, capacity: 4 });
      } catch (error) {
        return json({ error: error.message || "Could not remove queued photo" }, error.status || 500);
      }
    }

    if (request.method === "POST" && path === "/api/paper-status") {
      const parsed = await readJsonLimited(request, 16 * 1024);
      if (parsed.error) return json({ error: parsed.error }, parsed.status);
      const event = parsed.value;
      if (
        typeof event.eventId !== "string" || event.eventId.length < 1 || event.eventId.length > 128 ||
        typeof event.connectionId !== "string" || event.connectionId.length > 128 ||
        typeof event.paperId !== "string" || event.paperId.length > 128
      ) return json({ error: "Invalid callback event" }, 400);
      const activeConnectionId = await env.NAS_PHOTOS_KV.get("activeConnectionId");
      if (event.connectionId !== activeConnectionId) return json({ error: "Unauthorized callback" }, 401);
      const connection = await env.NAS_PHOTOS_KV.get("connection:" + event.connectionId, "json");
      if (!connection || connection.paperId !== event.paperId || !equalSecret(bearer(request), connection.callbackToken)) {
        return json({ error: "Unauthorized callback" }, 401);
      }
      const key = "event:" + event.eventId;
      if (!(await env.NAS_PHOTOS_KV.get(key))) {
        await env.NAS_PHOTOS_KV.put(key, JSON.stringify({
          eventId: event.eventId,
          connectionId: event.connectionId,
          paperId: event.paperId,
          requestId: typeof event.requestId === "string" ? event.requestId.slice(0, 128) : null,
          state: typeof event.state === "string" ? event.state.slice(0, 64) : "unknown",
          deviceId: typeof event.deviceId === "string" ? event.deviceId.slice(0, 128) : null,
          frameName: typeof event.frameName === "string" ? event.frameName.slice(0, 128) : null,
          error: typeof (event.error || event.message) === "string" ? (event.error || event.message).slice(0, 500) : null,
          occurredAt: typeof event.occurredAt === "string" ? event.occurredAt.slice(0, 64) : new Date().toISOString()
        }), { expirationTtl: 604800 });
      }
      return new Response(null, { status: 204, headers: { "x-content-type-options": "nosniff" } });
    }

    return new Response("Not found", { status: 404, headers: { "x-content-type-options": "nosniff" } });
  }
};

const RENDER_HTML = "<!doctype html>\n<html lang=\"en\">\n<head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"paperless:epd-optimize\" content='{\"intent\":\"natural\"}'><title>NAS Photos</title>\n<style>\n*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden}\nmain{width:100vw;height:100vh;background:#111;display:grid;place-items:center;color:#fff}\nimg{width:100%;height:100%;object-fit:cover;object-position:center;display:block}\n#empty{font:600 clamp(1.2rem,3vw,2rem)/1.3 system-ui,sans-serif;text-align:center;padding:2rem;overflow-wrap:anywhere}\n#filename{position:fixed;left:0;right:0;bottom:0;padding:8px 12px;background:rgba(0,0,0,.62);color:#fff;font:12px/1.3 system-ui,sans-serif;text-align:center;overflow-wrap:anywhere}\n</style></head>\n<body><div id=\"website-has-loading-element\"></div><main id=\"screen\"><div id=\"empty\">Waiting for the first photo from your Mac…</div></main><div id=\"filename\" hidden></div>\n<script>\n(() => {\n const screen=document.getElementById(\"screen\"),empty=document.getElementById(\"empty\");\n let context=null,initialized=false,renderVersion=0;\n try{if(window.parent!==window&&window.name.startsWith(\"paperless-slot:\"))context=JSON.parse(window.name.slice(\"paperless-slot:\".length));}catch{}\n const embedded=!!(context&&typeof context.renderId===\"string\"&&typeof context.regionId===\"string\"&&typeof context.parentOrigin===\"string\");\n\n function beginRender(){\n  document.getElementById(\"website-has-loaded\")?.remove();\n  let loading=document.getElementById(\"website-has-loading-element\");\n  if(!loading){\n   loading=document.createElement(\"div\");\n   loading.id=\"website-has-loading-element\";\n   document.body.prepend(loading);\n  }\n  document.documentElement.dataset.paperlessRenderStatus=\"loading\";\n }\n\n function finish(status=\"ready\",error,version=renderVersion){\n  if(version!==renderVersion)return;\n  document.getElementById(\"website-has-loading-element\")?.remove();\n  let marker=document.getElementById(\"website-has-loaded\");\n  if(!marker){\n   marker=document.createElement(\"div\");\n   marker.id=\"website-has-loaded\";\n   marker.hidden=true;\n   document.body.append(marker);\n  }\n  document.documentElement.dataset.paperlessRenderStatus=status;\n  if(embedded)window.parent.postMessage({\n   type:\"PAPERLESS_RENDER_STATUS\",\n   renderId:context.renderId,\n   regionId:context.regionId,\n   parentOrigin:context.parentOrigin,\n   status,\n   error,\n   processing:document.querySelector('meta[name=\"paperless:epd-optimize\"]')?.content\n  },context.parentOrigin);\n }\n\n function payloadFromMessage(message){\n  if(message?.type===\"INIT\"&&message.data&&typeof message.data===\"object\")return message.data;\n  if(message?.type===\"INIT\"&&message.payload&&typeof message.payload===\"object\")return message.payload;\n  if(message?.cmd===\"message\"&&message.data&&typeof message.data===\"object\")return message.data;\n  return message;\n }\n\n function render(payload){\n  const version=++renderVersion;\n  beginRender();\n  const content=payload?.integrationContent;\n  const filename=document.getElementById(\"filename\");\n  const suppliedFilename=typeof content?.filename===\"string\"?content.filename.trim():\"\";\n  filename.textContent=suppliedFilename;\n  filename.hidden=!suppliedFilename;\n  if(!content||!content.imageUrl){\n   const keys=content&&typeof content===\"object\"?Object.keys(content).join(\", \"):\"none\";\n   empty.textContent=\"OpenPaper initialized NAS Photos, but no image URL was included in integrationContent. Available content fields: \"+keys;\n   screen.replaceChildren(empty);\n   finish(\"ready\",undefined,version);\n   return;\n  }\n  const image=new Image();\n  image.alt=\"Photo from NAS\";\n  image.onload=async()=>{\n   if(version!==renderVersion)return;\n   try{\n    if(typeof image.decode===\"function\")await image.decode();\n   }catch(error){\n    if(version!==renderVersion)return;\n    empty.textContent=\"The photo loaded but could not be decoded.\";\n    screen.replaceChildren(empty);\n    finish(\"error\",\"Image decode failed\",version);\n    return;\n   }\n   if(version!==renderVersion)return;\n   screen.replaceChildren(image);\n   finish(\"ready\",undefined,version);\n  };\n  image.onerror=()=>{\n   if(version!==renderVersion)return;\n   empty.textContent=\"The latest photo could not be loaded. The previous frame image may remain until a successful update.\";\n   screen.replaceChildren(empty);\n   finish(\"error\",\"Image load failed\",version);\n  };\n  image.src=content.imageUrl;\n }\n\n function accept(event){\n  if(event.source!==window.parent)return;\n  if(embedded&&(event.origin!==context.parentOrigin||event.data?.type!==\"INIT\"||event.data.renderId!==context.renderId||event.data.regionId!==context.regionId))return;\n  if(!embedded&&event.data?.type!==\"INIT\"&&event.data?.cmd!==\"message\")return;\n  initialized=true;\n  render(payloadFromMessage(event.data));\n }\n\n window.addEventListener(\"message\",accept);\n if(embedded)window.parent.postMessage({\n  type:\"PAPERLESS_RENDER_HELLO\",\n  renderId:context.renderId,\n  regionId:context.regionId,\n  parentOrigin:context.parentOrigin\n },context.parentOrigin);\n setTimeout(()=>{\n  if(!initialized){\n   empty.textContent=\"No OpenPaper render initialization message was received.\";\n   screen.replaceChildren(empty);\n   finish(\"error\",\"INIT message timeout\",renderVersion);\n  }\n },10000);\n})();\n</script></body></html>";

const SETTINGS_HTML = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>NAS Photos</title>\n<style>\n*{box-sizing:border-box}\nbody{margin:0;padding:12px;font:15px/1.4 system-ui,-apple-system,sans-serif;color:#202124;background:#fff}\nmain{width:100%;max-width:560px;margin:0 auto}\nh1{font-size:19px;line-height:1.2;margin:0 0 12px;font-weight:650}\n.panel{border:1px solid #dedede;border-radius:12px;padding:13px}\n.connection{display:flex;align-items:center;gap:8px;font-weight:600;margin-bottom:12px}\n.dot{width:9px;height:9px;border-radius:50%;background:#888;flex:none}\n.dot.good{background:#21864a}\n.dot.bad{background:#b42318}\n.queue{display:flex;align-items:center;justify-content:space-between;padding:11px 0;border-top:1px solid #e8e8e8;border-bottom:1px solid #e8e8e8}\n.queue-label{font-size:14px;color:#555}\n.queue-count{font-size:25px;font-weight:700;letter-spacing:-.5px}\n.row{display:flex;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid #eee}\n.row:last-of-type{border-bottom:0}\n.label{color:#626262}\n.value{text-align:right;font-weight:550}\n.error{margin:10px 0 0;padding:9px 10px;border-radius:8px;background:#fff1f0;color:#9f1c16;font-size:13px;overflow-wrap:anywhere}\n.actions{display:flex;gap:8px;margin-top:12px}\nbutton{appearance:none;border:0;border-radius:8px;padding:10px 14px;background:#202124;color:#fff;font:600 14px system-ui;cursor:pointer}\nbutton.secondary{background:#ededed;color:#202124}\nbutton:disabled{opacity:.5;cursor:default}\n.note{font-size:12px;color:#666;margin:10px 1px 0}\n[hidden]{display:none!important}\n</style>\n</head>\n<body>\n<main>\n<h1>NAS Photos</h1>\n<section class=\"panel\" aria-live=\"polite\">\n  <div class=\"connection\"><span id=\"connectionDot\" class=\"dot\"></span><span id=\"connectionText\">Waiting for PaperlessPaper…</span></div>\n  <div id=\"connectedDetails\" hidden>\n    <div class=\"queue\">\n      <span class=\"queue-label\">Photos waiting</span>\n      <strong id=\"queueCount\" class=\"queue-count\">— / 4</strong>\n    </div>\n    <div class=\"row\"><span class=\"label\">Last delivery</span><strong id=\"lastDelivery\" class=\"value\">Not yet recorded</strong></div>\n    <div class=\"row\"><span class=\"label\">Last photo</span><strong id=\"lastFilename\" class=\"value\">Not yet recorded</strong></div>\n    <div class=\"row\"><span class=\"label\">Delivery schedule</span><strong class=\"value\">Daily, 05:00–05:45</strong></div>\n    <div id=\"deliveryError\" class=\"error\" role=\"alert\" hidden></div>\n  </div>\n  <div class=\"actions\">\n    <button id=\"connect\" hidden disabled>Connect to PaperlessPaper</button>\n    <button id=\"refresh\" class=\"secondary\" disabled>Refresh</button>\n  </div>\n</section>\n<p class=\"note\">Times are shown in Berlin time. Photos are delivered automatically.</p>\n</main>\n<script>\n(() => {\n const connectButton=document.getElementById(\"connect\");\n const refreshButton=document.getElementById(\"refresh\");\n const connectionDot=document.getElementById(\"connectionDot\");\n const connectionText=document.getElementById(\"connectionText\");\n const connectedDetails=document.getElementById(\"connectedDetails\");\n const queueCount=document.getElementById(\"queueCount\");\n const lastDelivery=document.getElementById(\"lastDelivery\");\n const lastFilename=document.getElementById(\"lastFilename\");\n const deliveryError=document.getElementById(\"deliveryError\");\n let hostOrigin=null,paperId=null,pendingId=null,initialized=false,refreshing=false;\n\n function trusted(origin){\n  try{\n   const u=new URL(origin);\n   return (u.protocol===\"https:\"&&(u.hostname===\"paperlesspaper.de\"||u.hostname.endsWith(\".paperlesspaper.de\")))||\n     (u.protocol===\"capacitor:\"&&u.hostname===\"localhost\");\n  }catch{return false;}\n }\n function height(){\n  if(hostOrigin)window.parent.postMessage({\n   source:\"paperlesspaper-plugin\",type:\"SET_HEIGHT\",\n   payload:{height:Math.min(document.documentElement.scrollHeight,520)}\n  },hostOrigin);\n }\n function formatDate(value){\n  if(!value)return \"Not yet recorded\";\n  const date=new Date(value);\n  if(Number.isNaN(date.getTime()))return \"Not available\";\n  return new Intl.DateTimeFormat(\"en-GB\",{\n   timeZone:\"Europe/Berlin\",day:\"2-digit\",month:\"short\",year:\"numeric\",\n   hour:\"2-digit\",minute:\"2-digit\",hour12:false\n  }).format(date);\n }\n function showConnected(){\n  connectionDot.className=\"dot good\";\n  connectionText.textContent=\"Connected\";\n  connectedDetails.hidden=true;\n  connectButton.hidden=true;\n }\n async function refreshStatus(){\n  if(!paperId||refreshing)return;\n  refreshing=true;\n  refreshButton.disabled=true;\n  refreshButton.textContent=\"Checking…\";\n  try{\n   const response=await fetch(\"/api/connection-status?paperId=\"+encodeURIComponent(paperId),{cache:\"no-store\"});\n   const data=await response.json();\n   if(!response.ok)throw new Error(data.error||\"Status check failed\");\n   if(data.connected){\n    showConnected(data);\n   }else{\n    connectedDetails.hidden=true;\n    connectionDot.className=\"dot\";\n    connectionText.textContent=\"Not connected\";\n    connectButton.hidden=false;\n    connectButton.disabled=false;\n    connectButton.textContent=\"Connect to PaperlessPaper\";\n   }\n  }catch(error){\n   connectionDot.className=\"dot bad\";\n   connectionText.textContent=\"Status unavailable\";\n   connectedDetails.hidden=true;\n   connectButton.hidden=true;\n   deliveryError.textContent=error.message||\"Could not check the connection.\";\n   deliveryError.hidden=false;\n  }finally{\n   refreshing=false;\n   refreshButton.disabled=false;\n   refreshButton.textContent=\"Refresh\";\n   height();\n  }\n }\n function init(payload,origin){\n  if(!trusted(origin)){connectionText.textContent=\"Unrecognized host\";return;}\n  hostOrigin=origin;\n  initialized=true;\n  paperId=payload?.paper?.id||payload?.paperId||payload?.id||null;\n  refreshButton.disabled=!paperId;\n  if(paperId){\n   connectionText.textContent=\"Checking connection…\";\n   refreshStatus();\n  }else{\n   connectionDot.className=\"dot bad\";\n   connectionText.textContent=\"Save this Paper first\";\n   connectButton.hidden=true;\n   refreshButton.disabled=true;\n   connectedDetails.hidden=true;\n  }\n  height();\n }\n window.addEventListener(\"message\",event=>{\n  if(event.source!==window.parent)return;\n  const message=event.data;\n  if(!message||typeof message!==\"object\")return;\n  if(message.source===\"paperlesspaper-app\"&&message.type===\"INIT\"){\n   init(message.payload||message.data||{},event.origin);return;\n  }\n  if(message.cmd===\"message\"&&message.data&&typeof message.data===\"object\"){\n   init(message.data,event.origin);return;\n  }\n  if(message.type===\"INIT\"&&message.data&&typeof message.data===\"object\"){\n   init(message.data,event.origin);return;\n  }\n  if(message.source===\"paperlesspaper-app\"&&message.type===\"CONNECTION_GRANT\"){\n   if(!initialized||event.origin!==hostOrigin||!pendingId||message.payload?.requestId!==pendingId)return;\n   pendingId=null;\n   if(!message.payload.grant){\n    connectButton.disabled=false;\n    connectButton.textContent=\"Retry connection\";\n    return;\n   }\n   connectButton.disabled=true;\n   connectButton.textContent=\"Connecting…\";\n   fetch(\"/api/connect\",{\n    method:\"POST\",headers:{\"Content-Type\":\"application/json\"},\n    body:JSON.stringify({grant:message.payload.grant})\n   }).then(async response=>{\n    const data=await response.json().catch(()=>({}));\n    if(!response.ok)throw new Error(data.error||\"Connection failed, HTTP \"+response.status);\n    await refreshStatus();\n   }).catch(error=>{\n    connectionDot.className=\"dot bad\";\n    connectionText.textContent=error.message||\"Connection failed\";\n    connectButton.disabled=false;\n    connectButton.textContent=\"Retry connection\";\n    connectButton.hidden=false;\n    height();\n   });\n  }\n });\n connectButton.addEventListener(\"click\",()=>{\n  if(!hostOrigin||!paperId||pendingId)return;\n  pendingId=crypto.randomUUID();\n  connectButton.disabled=true;\n  connectButton.textContent=\"Requesting secure connection…\";\n  window.parent.postMessage({\n   source:\"paperlesspaper-plugin\",type:\"REQUEST_CONNECTION\",\n   payload:{requestId:pendingId}\n  },hostOrigin);\n });\n refreshButton.addEventListener(\"click\",refreshStatus);\n window.addEventListener(\"load\",height);\n setTimeout(()=>{\n  if(!initialized){\n   connectionText.textContent=\"Waiting for PaperlessPaper\";\n   height();\n  }\n },5000);\n})();\n</script>\n</body>\n</html>";


// All queue reads and mutations are serialized through this singleton Durable Object.
// It imports the existing KV queue once, then becomes the only queue authority.
export class PhotoQueue {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.ready = state.blockConcurrencyWhile(async () => {
      const initialized = await state.storage.get("initialized");
      if (!initialized) {
        const legacy = (await env.NAS_PHOTOS_KV.get("photoQueue", "json")) || [];
        await state.storage.put("queue", Array.isArray(legacy) ? legacy : []);
        await state.storage.put("claim", null);
        await state.storage.put("initialized", true);
      }
    });
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const action = url.pathname.slice(1);
    try {
      if (action === "read") {
        const queue = await this.state.storage.get("queue") || [];
        return json({ queue });
      }
      const body = request.method === "POST" ? await request.json() : {};
      return await this.state.blockConcurrencyWhile(async () => {
        let queue = await this.state.storage.get("queue") || [];
        let claim = await this.state.storage.get("claim");
        if (claim && Date.now() - claim.at > 10 * 60 * 1000) {
          claim = null;
          await this.state.storage.put("claim", null);
        }
        if (action === "enqueue") {
          if (!body.item || typeof body.item.id !== "string") return json({ error: "Invalid queue item" }, 400);
          if (queue.length >= 4) return json({ error: "Photo cache is full" }, 409);
          if (queue.some(item => item.id === body.item.id)) return json({ error: "Duplicate queue item" }, 409);
          queue = [...queue, body.item];
          await this.state.storage.put("queue", queue);
          return json({ queue });
        }
        if (action === "remove") {
          const index = queue.findIndex(item => item && item.id === body.id);
          if (index < 0) return json({ error: "Photo is no longer in the active queue" }, 404);
          if (claim && claim.id === body.id) return json({ error: "This photo is being delivered now. Try again after delivery finishes." }, 409);
          const item = queue[index];
          queue = queue.filter((_, i) => i !== index);
          await this.state.storage.put("queue", queue);
          return json({ removed: true, item, queue });
        }
        if (action === "claim") {
          if (claim) return json({ item: null, reason: "A photo delivery is already in progress" });
          const item = queue[0];
          if (!item) return json({ item: null, reason: "Photo cache is empty" });
          await this.state.storage.put("claim", { id: item.id, at: Date.now() });
          return json({ item });
        }
        if (action === "complete") {
          if (!claim || claim.id !== body.id) return json({ error: "Delivery claim no longer matches" }, 409);
          if (!queue.length || queue[0].id !== body.id) return json({ error: "Queue head changed during delivery" }, 409);
          queue = queue.slice(1);
          await this.state.storage.put("queue", queue);
          await this.state.storage.put("claim", null);
          return json({ queue });
        }
        if (action === "release") {
          if (claim && claim.id === body.id) await this.state.storage.put("claim", null);
          return json({ released: true });
        }
        return json({ error: "Unknown queue operation" }, 404);
      });
    } catch (error) {
      return json({ error: error.message || "Queue operation failed" }, 500);
    }
  }
}
