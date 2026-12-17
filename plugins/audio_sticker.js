const { cmd } = require("../command");
const { downloadMediaMessage, normalizeMessageContent } = require("@whiskeysockets/baileys");
const Config = require("../config");
const { randomBytes } = require("node:crypto");
const os = require("node:os");
const fs = require("node:fs/promises");
const path = require("node:path");

if (!globalThis.asSessions) globalThis.asSessions = new Map();
const asSessions = globalThis.asSessions;
const AS_MAX = 25;
const AS_SESS = 60;

let cachedSendSoundSticker = null;

async function getSoundStickerSend() {
  if (cachedSendSoundSticker) return cachedSendSoundSticker;
  const mod = await import("wa-sound-sticker");
  const fn = mod.sendSoundSticker || mod.default?.sendSoundSticker || mod.default;
  if (typeof fn !== "function") {
    throw new Error("sendSoundSticker function not found in wa-sound-sticker.");
  }
  cachedSendSoundSticker = fn;
  return fn;
}

function asClear(key) {
  const ex = asSessions.get(key);
  if (ex && ex.timer) clearTimeout(ex.timer);
  asSessions.delete(key);
}

function parsePack(raw) {
  let packName = Config.STICKER_NAME || "RANUMITHA-X-MD";
  let publisher = "Mr Hiruka";
  if (raw && raw.includes("|")) {
    const parts = raw.split("|").map((x) => x.trim());
    if (parts[0]) packName = parts[0];
    if (parts[1]) publisher = parts[1];
  } else if (raw) {
    packName = raw;
  }
  return { packName, publisher };
}

function unwrapMessage(msgObj) {
  if (!msgObj) return null;
  let cur = normalizeMessageContent(msgObj) || msgObj;
  for (let i = 0; i < 6 && cur; i++) {
    const next =
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.viewOnceMessage?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message;
    if (!next) break;
    cur = normalizeMessageContent(next) || next;
  }
  return cur;
}

function asDetect(msgObj) {
  const cur = unwrapMessage(msgObj);
  if (!cur) return { kind: null, mime: "", seconds: 0 };

  const type =
    Object.keys(cur).find((k) =>
      /imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)
    ) || "";
  const obj = cur[type] || null;
  const mime = String(obj?.mimetype || "").toLowerCase();
  const seconds = Number(obj?.seconds || 0);

  if (/video/i.test(mime) || /videoMessage/i.test(type)) {
    return { kind: "video", mime: mime || "video/mp4", seconds };
  }
  if (/webp/i.test(mime) || /stickerMessage/i.test(type)) {
    return { kind: "webp", mime: "image/webp", seconds };
  }
  if (/image/i.test(mime) || /imageMessage/i.test(type)) {
    return { kind: "image", mime: mime || "image/jpeg", seconds: 0 };
  }
  if (/audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime) || /audioMessage/i.test(type)) {
    return { kind: "audio", mime: mime || "audio/mpeg", seconds };
  }
  return { kind: null, mime: "", seconds: 0 };
}

function getExt(mime, fallback) {
  if (/ogg|opus/i.test(mime)) return "ogg";
  if (/mp4|m4a|aac/i.test(mime)) return "m4a";
  if (/wav/i.test(mime)) return "wav";
  if (/mpeg|mp3/i.test(mime)) return "mp3";
  if (/webp/i.test(mime)) return "webp";
  if (/png/i.test(mime)) return "png";
  if (/gif/i.test(mime)) return "gif";
  if (/video/i.test(mime)) return "mp4";
  if (/jpeg|jpg/i.test(mime)) return "jpg";
  return fallback;
}

async function sendSoundStickerMedia(conn, chat, mediaBuf, mediaExt, audioBuf, audioExt, pack, isVideo) {
  const sendSoundSticker = await getSoundStickerSend();
  const id = randomBytes(6).toString("hex");
  const tempDir = path.join(os.tmpdir(), "ranu_soundsticker_" + id);
  await fs.mkdir(tempDir, { recursive: true });

  try {
    const mediaPath = path.join(tempDir, "media." + mediaExt);
    await fs.writeFile(mediaPath, mediaBuf);

    if (isVideo && !audioBuf) {
      await sendSoundSticker(conn, chat, {
        filePath: mediaPath,
        useVideoAudio: true,
        fit: "cover",
        packName: pack.packName,
        publisher: pack.publisher,
        emojis: ["🔊"]
      });
      return;
    }

    const audioPath = path.join(tempDir, "audio." + (audioExt || "mp3"));
    await fs.writeFile(audioPath, audioBuf);

    await sendSoundSticker(conn, chat, {
      filePath: mediaPath,
      audioPath,
      fit: "cover",
      packName: pack.packName,
      publisher: pack.publisher,
      emojis: ["🔊"]
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

cmd(
  {
    pattern: "audiosticker",
    alias: ["saudio", "tovn", "audio2sticker", "audiotosticker"],
    desc: "Create a WhatsApp sound sticker from photo + audio or from a video.",
    category: "tools",
    use: "audiosticker [pack|author]",
    filename: __filename
  },
  async (conn, mek, m, extra = {}) => {
    const { from, q, args, reply, sender, prefix } = extra;
    const msgRoot = (m && m.message) || (mek && mek.message) || {};
    const msgKey = (m && m.key) || (mek && mek.key) || {};
    const chat = from || mek?.chat || m?.chat || msgKey.remoteJid;
    const userId = sender || msgKey.participant || chat;
    const cmdPrefix = prefix || ".";
    const raw = String(q || (Array.isArray(args) ? args.join(" ") : "") || "").trim();
    const quoteTarget = m || mek;

    if (!chat) return;

    const sendText = async (txt) => {
      if (typeof reply === "function") return reply(txt);
      return conn.sendMessage(chat, { text: txt }, { quoted: quoteTarget });
    };

    const react = async (e) => {
      try {
        if (msgKey?.id) {
          await conn.sendMessage(chat, { react: { text: e, key: msgKey } });
        }
      } catch {}
    };

    const dl = async (msgObj, keyId, part) => {
      return await downloadMediaMessage(
        { key: { remoteJid: chat, id: keyId, participant: part }, message: unwrapMessage(msgObj) },
        "buffer",
        {},
        { logger: conn.logger }
      );
    };

    const key = chat + ":" + userId;
    const sess = asSessions.get(key);

    const ctx =
      msgRoot.extendedTextMessage?.contextInfo ||
      msgRoot.imageMessage?.contextInfo ||
      msgRoot.videoMessage?.contextInfo ||
      msgRoot.documentMessage?.contextInfo ||
      {};
    const qm = ctx.quotedMessage;

    const own = asDetect(msgRoot);
    const quo = asDetect(qm);
    const ownVis = own.kind === "video" || own.kind === "image" || own.kind === "webp";
    const quoVis = quo.kind === "video" || quo.kind === "image" || quo.kind === "webp";
    const ownAud = own.kind === "audio";
    const quoAud = quo.kind === "audio";

    if (/^(batal|cancel|stop)$/i.test(raw)) {
      if (!sess) return sendText("⚠️ No active Audio Sticker session.");
      asClear(key);
      await react("✅");
      return sendText("✅ Audio Sticker session cancelled.");
    }

    if (sess && !sess.processing && (ownAud || quoAud) && !ownVis && !quoVis) {
      const audNode = ownAud ? msgRoot : qm;
      const audInfo = ownAud ? own : quo;
      const audId = ownAud ? msgKey.id : ctx.stanzaId;
      const audPart = ownAud ? msgKey.participant || userId : ctx.participant || userId;

      if (audInfo.seconds > AS_MAX) {
        await react("❌");
        return sendText("⚠️ Maximum audio duration is *" + AS_MAX + " seconds*.");
      }

      sess.processing = true;
      await react("⏳");

      try {
        const audBuf = await dl(audNode, audId, audPart);
        if (!audBuf || !audBuf.length) throw new Error("Failed to download audio.");
        const audioExt = getExt(audInfo.mime, "mp3");

        await sendSoundStickerMedia(
          conn,
          chat,
          sess.mediaBuffer,
          sess.mediaExt,
          audBuf,
          audioExt,
          sess.pack,
          false
        );

        asClear(key);
        await react("✅");
      } catch (e) {
        sess.processing = false;
        console.error("[AUDIOSTICKER SESSION ERROR]", e);
        await react("❌");
        await sendText("❌ Failed: " + String((e && e.message) || e).slice(0, 180));
      }
      return;
    }

    if (!ownVis && !quoVis && !ownAud && !quoAud) {
      if (sess) {
        const rem = Math.max(1, Math.ceil((sess.expiresAt - Date.now()) / 1000));
        return sendText(
          "⏳ *SESSION ACTIVE (" +
            rem +
            "s)*\nReply to an *MP3 / Voice Note* with *" +
            cmdPrefix +
            "audiosticker*."
        );
      }
      return sendText(
        "✦ *AUDIO STICKER GENERATOR* ✦\n\n" +
          "1. Reply to a *Photo* with *" +
          cmdPrefix +
          "audiosticker*\n" +
          "2. Reply to an *Audio / Voice Note* with *" +
          cmdPrefix +
          "audiosticker*\n\n" +
          "Or reply to a *Video* with *" +
          cmdPrefix +
          "audiosticker*"
      );
    }

    if (!ownVis && !quoVis && (ownAud || quoAud)) {
      return sendText(
        "⚠️ Reply to a *Photo* with *" + cmdPrefix + "audiosticker* first."
      );
    }

    await react("⏳");
    try {
      const pack = parsePack(raw);
      const visNode = ownVis ? msgRoot : qm;
      const visInfo = ownVis ? own : quo;
      const visId = ownVis ? msgKey.id : ctx.stanzaId;
      const visPart = ownVis ? msgKey.participant || userId : ctx.participant || userId;
      const isVideo = visInfo.kind === "video";

      if (isVideo && visInfo.seconds > AS_MAX) {
        await react("❌");
        return sendText("⚠️ Maximum video duration is *" + AS_MAX + " seconds*.");
      }

      const mediaBuffer = await dl(visNode, visId, visPart);
      if (!mediaBuffer || !mediaBuffer.length) throw new Error("Failed to download media.");
      const mediaExt = getExt(visInfo.mime, isVideo ? "mp4" : "jpg");

      if (isVideo) {
        await sendSoundStickerMedia(
          conn,
          chat,
          mediaBuffer,
          mediaExt,
          null,
          null,
          pack,
          true
        );
        await react("✅");
        return;
      }

      asClear(key);
      const timer = setTimeout(() => {
        if (asSessions.has(key)) {
          asSessions.delete(key);
          conn
            .sendMessage(chat, { text: "⏰ *AUDIO STICKER SESSION EXPIRED*" }, { quoted: quoteTarget })
            .catch(() => {});
        }
      }, AS_SESS * 1000);

      asSessions.set(key, {
        mediaBuffer,
        mediaExt,
        pack,
        processing: false,
        expiresAt: Date.now() + AS_SESS * 1000,
        timer
      });

      return sendText(
        "✦ *AUDIO STICKER SESSION ACTIVATED* ✦\n\n" +
          "◦ *Pack* : *" +
          pack.packName +
          "*\n" +
          "◦ *Author* : *" +
          pack.publisher +
          "*\n" +
          "◦ *Timeout* : *" +
          AS_SESS +
          "s*\n\n" +
          "Reply to an *MP3 / Voice Note* with *" +
          cmdPrefix +
          "audiosticker*"
      );
    } catch (e) {
      console.error("[AUDIOSTICKER ERROR]", e);
      await react("❌");
      await sendText("❌ Failed: " + String((e && e.message) || e).slice(0, 180));
    }
  }
);
