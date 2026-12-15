/**
 * Passerelle WhatsApp (Baileys) pour Bamboo Connect.
 *
 * - Une session Baileys par compte WhatsApp, identifiée par l'id du compte dans l'application.
 * - QR code renvoyé en data URL pour affichage dans l'interface.
 * - Messages entrants, accusés et statuts de session poussés vers l'application via webhook signé.
 * - Pièces jointes téléchargées puis envoyées à l'application (stockage applicatif).
 *
 * Voir README.md pour le déploiement et les variables d'environnement.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  DisconnectReason,
} from "@whiskeysockets/baileys";

// Charge le fichier .env s'il existe (démarrage local sur un ordinateur).
try {
  const envFile = path.join(process.cwd(), ".env");
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!match) continue;
      const value = match[2].trim().replace(/^["']|["']$/g, "");
      if (process.env[match[1]] === undefined) process.env[match[1]] = value;
    }
  }
} catch {
  // Pas de fichier .env : les variables viennent de l'hébergeur.
}

const PORT = Number(process.env.PORT || 3000);
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
const APP_BASE_URL = (process.env.APP_BASE_URL || "").replace(/\/+$/, "");
const SESSION_DIR = process.env.SESSION_DIR || "./sessions";
const VERSION = "1.0.0";

if (!BRIDGE_SECRET || !WEBHOOK_SECRET) {
  console.error("[bamboo] BRIDGE_SECRET et WEBHOOK_SECRET sont obligatoires. Voir .env.example.");
  process.exit(1);
}

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });
const sessions = new Map();
const hmac = (secret, payload) => crypto.createHmac("sha256", secret).update(payload).digest("hex");

function sameSignature(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

const app = express();
app.use(
  express.json({
    limit: "2mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  }),
);

// --- Authentification des appels de l'application -------------------------
app.use((req, res, next) => {
  if (req.method === "GET" && req.path === "/health") return next();
  const timestamp = req.get("x-bamboo-timestamp");
  const signature = req.get("x-bamboo-signature");
  if (!timestamp || !signature) return res.status(401).json({ error: "missing_signature" });
  if (Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) return res.status(401).json({ error: "expired" });
  const expected = hmac(BRIDGE_SECRET, `${timestamp}.${req.rawBody || ""}`);
  if (!sameSignature(expected, signature)) return res.status(401).json({ error: "invalid_signature" });
  return next();
});

// --- Notifications vers l'application -------------------------------------
async function notify(event, sessionId, data) {
  if (!APP_BASE_URL) return;
  const body = JSON.stringify({ event, sessionId, data });
  try {
    const res = await fetch(`${APP_BASE_URL}/api/public-routes/whatsapp-webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bamboo-signature": hmac(WEBHOOK_SECRET, body) },
      body,
    });
    if (!res.ok) console.warn(`[bamboo] webhook ${event} -> HTTP ${res.status}`);
  } catch (err) {
    console.warn(`[bamboo] webhook ${event} injoignable: ${err?.message}`);
  }
}

async function uploadMedia(sessionId, buffer, filename, mime) {
  if (!APP_BASE_URL) return null;
  const form = new FormData();
  form.append("sessionId", sessionId);
  form.append("file", new Blob([buffer], { type: mime || "application/octet-stream" }), filename);
  try {
    const res = await fetch(`${APP_BASE_URL}/api/public-routes/whatsapp-media`, {
      method: "POST",
      headers: { "x-bamboo-signature": hmac(WEBHOOK_SECRET, buffer) },
      body: form,
    });
    if (!res.ok) {
      console.warn(`[bamboo] upload media -> HTTP ${res.status}`);
      return null;
    }
    const json = await res.json();
    return json.file_url || null;
  } catch (err) {
    console.warn(`[bamboo] upload media impossible: ${err?.message}`);
    return null;
  }
}

// --- Sessions Baileys ------------------------------------------------------
function mediaKind(content) {
  if (content.imageMessage) return { kind: "image", mime: content.imageMessage.mimetype, name: "image.jpg" };
  if (content.videoMessage) return { kind: "video", mime: content.videoMessage.mimetype, name: "video.mp4" };
  if (content.audioMessage) return { kind: "audio", mime: content.audioMessage.mimetype, name: "audio.ogg" };
  if (content.documentMessage) {
    return {
      kind: "document",
      mime: content.documentMessage.mimetype,
      name: content.documentMessage.fileName || "document",
    };
  }
  if (content.stickerMessage) return { kind: "image", mime: content.stickerMessage.mimetype, name: "sticker.webp" };
  if (content.locationMessage) return { kind: "location", mime: null, name: null };
  return null;
}

function textOf(content) {
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ""
  );
}

async function handleMessages(entry, upsert) {
  if (upsert.type !== "notify") return;
  for (const msg of upsert.messages || []) {
    if (!msg.message || msg.key.fromMe) continue;
    const jid = msg.key.remoteJid || "";
    if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast") continue;

    const phone = jid.replace(/@.*$/, "");
    const content = msg.message;
    const media = mediaKind(content);
    let mediaUrl = null;
    let mediaName = null;

    if (media && media.kind !== "location") {
      try {
        const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger, reuploadRequest: entry.sock.updateMediaMessage });
        mediaUrl = await uploadMedia(entry.sessionId, buffer, media.name, media.mime);
        mediaName = mediaUrl ? media.name : null;
      } catch (err) {
        console.warn(`[bamboo] média non récupéré: ${err?.message}`);
      }
    }

    await notify("message.received", entry.sessionId, {
      id: msg.key.id,
      phone,
      chatId: jid,
      pushName: msg.pushName || null,
      text: textOf(content),
      type: media ? media.kind : "chat",
      timestamp: Number(msg.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000,
      mediaUrl,
      mediaName,
    });
  }
}

async function handleStatuses(entry, updates) {
  const map = { 2: "sent", 3: "delivered", 4: "read", 0: "failed" };
  for (const update of updates || []) {
    const id = update.key?.id;
    const code = update.update?.status;
    if (!id || code === undefined) continue;
    await notify("message.status", entry.sessionId, { id, status: map[code] || "sent" });
  }
}

async function startSession(entry) {
  const dir = path.join(SESSION_DIR, entry.sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    browser: ["Bamboo Connect", "Chrome", "1.0"],
  });
  entry.sock = sock;

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", (upsert) => handleMessages(entry, upsert).catch(() => {}));
  sock.ev.on("messages.update", (updates) => handleStatuses(entry, updates).catch(() => {}));

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      entry.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      entry.status = "qr_pending";
      entry.statusDetail = "En attente du scan du QR code";
      await notify("session.status", entry.sessionId, { status: entry.status, statusDetail: entry.statusDetail });
    }

    if (connection === "open") {
      entry.qr = null;
      entry.status = "connected";
      entry.statusDetail = "Session active";
      entry.phoneNumber = (sock.user?.id || "").replace(/@.*$/, "").split(":")[0] || null;
      entry.displayName = sock.user?.name || null;
      try {
        entry.profilePictureUrl = (await sock.profilePictureUrl(sock.user.id, "image")) || null;
      } catch {
        entry.profilePictureUrl = null;
      }
      console.log(`[bamboo] session ${entry.sessionId} connectée (${entry.phoneNumber})`);
      await notify("session.status", entry.sessionId, {
        status: entry.status,
        statusDetail: entry.statusDetail,
        phoneNumber: entry.phoneNumber,
        displayName: entry.displayName,
        profilePictureUrl: entry.profilePictureUrl,
      });
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      entry.qr = null;
      entry.status = loggedOut ? "disconnected" : "reconnecting";
      entry.statusDetail = loggedOut
        ? "Appareil déconnecté depuis le téléphone"
        : "Connexion interrompue, reconnexion automatique";
      await notify("session.status", entry.sessionId, { status: entry.status, statusDetail: entry.statusDetail });
      if (loggedOut) {
        sessions.delete(entry.sessionId);
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      }
      setTimeout(() => {
        startSession(entry).catch((err) => console.error("[bamboo] reconnexion:", err?.message));
      }, 3000);
    }
  });

  return entry;
}

async function createSession({ reference, label }) {
  const sessionId = String(reference || crypto.randomUUID());
  const existing = sessions.get(sessionId);
  if (existing) {
    if (existing.status === "connected" || existing.qr) return existing;
    sessions.delete(sessionId);
  }
  const entry = {
    sessionId,
    label: label || null,
    sock: null,
    qr: null,
    status: "connecting",
    statusDetail: "Initialisation de la session",
    phoneNumber: null,
    displayName: null,
    profilePictureUrl: null,
  };
  sessions.set(sessionId, entry);
  await startSession(entry);

  // Attend le QR code (max 12 s : l'application abandonne au-delà de 15 s).
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (entry.qr || entry.status === "connected" || entry.status === "error") break;
    await new Promise((r) => setTimeout(r, 400));
  }
  return entry;
}

// --- Routes ---------------------------------------------------------------
app.get("/health", (_req, res) => {
  res.json({ ok: true, version: VERSION, sessions: sessions.size, uptime: Math.round(process.uptime()) });
});

app.post("/sessions", async (req, res) => {
  try {
    const entry = await createSession(req.body || {});
    res.json({
      sessionId: entry.sessionId,
      qr: entry.qr,
      status: entry.status,
      statusDetail: entry.statusDetail,
    });
  } catch (err) {
    console.error("[bamboo] création de session:", err);
    res.status(500).json({ error: err?.message || "session_error" });
  }
});

app.get("/sessions/:id", (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry) return res.status(404).json({ error: "session_not_found" });
  res.json({
    sessionId: entry.sessionId,
    status: entry.status,
    statusDetail: entry.statusDetail,
    phoneNumber: entry.phoneNumber,
    displayName: entry.displayName,
    profilePictureUrl: entry.profilePictureUrl,
    qr: entry.qr,
  });
});

app.delete("/sessions/:id", async (req, res) => {
  const entry = sessions.get(req.params.id);
  try {
    if (entry?.sock) await entry.sock.logout().catch(() => {});
  } finally {
    sessions.delete(req.params.id);
    fs.rmSync(path.join(SESSION_DIR, req.params.id), { recursive: true, force: true });
    res.json({ ok: true });
  }
});

app.post("/sessions/:id/messages", async (req, res) => {
  const entry = sessions.get(req.params.id);
  if (!entry?.sock || entry.status !== "connected") {
    return res.status(409).json({ error: "session_not_connected" });
  }
  const { to, text, mediaUrl, mediaName } = req.body || {};
  if (!to) return res.status(400).json({ error: "missing_recipient" });
  const jid = `${String(to).replace(/\D/g, "")}@s.whatsapp.net`;
  try {
    const payload = mediaUrl
      ? { caption: text || undefined, mimetype: undefined, fileName: mediaName || undefined }
      : { text: text || "" };
    const content = mediaUrl
      ? mediaName && /\.(pdf|docx?|xlsx?|pptx?|zip|csv|txt)$/i.test(mediaName)
        ? { document: { url: mediaUrl }, ...payload }
        : { image: { url: mediaUrl }, ...payload }
      : payload;
    const sent = await entry.sock.sendMessage(jid, content);
    res.json({ messageId: sent?.key?.id || null });
  } catch (err) {
    console.error("[bamboo] envoi:", err?.message);
    res.status(500).json({ error: err?.message || "send_failed" });
  }
});

// Reprise des sessions déjà authentifiées au démarrage.
function restoreSessions() {
  if (!fs.existsSync(SESSION_DIR)) return;
  for (const name of fs.readdirSync(SESSION_DIR)) {
    if (!fs.statSync(path.join(SESSION_DIR, name)).isDirectory()) continue;
    if (!fs.existsSync(path.join(SESSION_DIR, name, "creds.json"))) continue;
    const entry = {
      sessionId: name,
      label: null,
      sock: null,
      qr: null,
      status: "connecting",
      statusDetail: "Reprise de la session",
      phoneNumber: null,
      displayName: null,
      profilePictureUrl: null,
    };
    sessions.set(name, entry);
    startSession(entry).catch((err) => console.error("[bamboo] reprise:", err?.message));
  }
}

app.listen(PORT, () => {
  console.log(`[bamboo] passerelle WhatsApp à l'écoute sur :${PORT}`);
  restoreSessions();
});