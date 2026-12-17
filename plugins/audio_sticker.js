
const { cmd } = require("../command");
const {
  downloadMediaMessage,
  normalizeMessageContent
} = require("@whiskeysockets/baileys");

const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

if (!globalThis.asSessions) {
  globalThis.asSessions = new Map();
}

const sessions = globalThis.asSessions;
const SESSION_TIME = 60;

let soundStickerModule;

async function getSoundSticker() {
  if (!soundStickerModule) {
    soundStickerModule = import("wa-sound-sticker");
  }

  const mod = await soundStickerModule;
  const send = mod.sendSoundSticker || mod.default?.sendSoundSticker;

  if (typeof send !== "function") {
    throw new Error("sendSoundSticker function not found.");
  }

  return send;
}

function detectMedia(message) {
  if (!message) return null;

  let msg = normalizeMessageContent(message) || message;

  for (let i = 0; i < 8 && msg; i++) {
    const next =
      msg.ephemeralMessage?.message ||
      msg.viewOnceMessageV2?.message ||
      msg.viewOnceMessageV2Extension?.message ||
      msg.viewOnceMessage?.message ||
      msg.documentWithCaptionMessage?.message;

    if (!next) break;
    msg = next;
  }

  const type = Object.keys(msg).find(k =>
    /imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)
  );

  if (!type) return null;

  const node = msg[type];
  const mime = String(node?.mimetype || "").toLowerCase();

  let kind = null;

  if (/videoMessage/i.test(type) || mime.startsWith("video/")) {
    kind = "video";
  } else if (/stickerMessage/i.test(type) || mime.includes("webp")) {
    kind = "webp";
  } else if (/imageMessage/i.test(type) || mime.startsWith("image/")) {
    kind = "image";
  } else if (
    /audioMessage/i.test(type) ||
    /audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime)
  ) {
    kind = "audio";
  } else if (/documentMessage/i.test(type)) {
    if (mime.startsWith("image/")) kind = "image";
    else if (mime.startsWith("video/")) kind = "video";
    else if (mime.startsWith("audio/")) kind = "audio";
  }

  return kind ? {
    kind,
    node,
    mime,
    seconds: Number(node?.seconds || 0)
  } : null;
}

function getExtension(mime, kind) {
  if (/ogg|opus/i.test(mime)) return "ogg";
  if (/mp4|m4a|aac/i.test(mime)) return "m4a";
  if (/wav/i.test(mime)) return "wav";
  if (/mpeg|mp3/i.test(mime)) return "mp3";
  if (/webp/i.test(mime)) return "webp";
  if (/png/i.test(mime)) return "png";
  if (/gif/i.test(mime)) return "gif";
  if (/video/i.test(mime)) return "mp4";
  if (/jpeg|jpg/i.test(mime)) return "jpg";

  return kind === "video" ? "mp4" :
    kind === "audio" ? "mp3" : "jpg";
}

function parsePack(raw) {
  let packName = "RANUMITHA-X-MD";
  let publisher = "HIRUKA RANUMITHA";

  if (raw.includes("|")) {
    const parts = raw.split("|").map(x => x.trim());

    if (parts[0]) packName = parts[0];
    if (parts[1]) publisher = parts[1];
  }

  return { packName, publisher };
}

function clearSession(key) {
  const session = sessions.get(key);

  if (session?.timer) {
    clearTimeout(session.timer);
  }

  sessions.delete(key);
}

async function downloadMedia(conn, from, info, key) {
  const mediaKey = {
    remoteJid: from,
    id: key.id,
    participant: key.participant,
    fromMe: key.fromMe || false
  };

  const buffer = await downloadMediaMessage(
    {
      key: mediaKey,
      message: info.message
    },
    "buffer",
    {},
    {
      logger: conn.logger
    }
  );

  if (!buffer || !buffer.length) {
    throw new Error("Media download failed.");
  }

  return buffer;
}

async function createAndSend(
  conn,
  chat,
  stickerBuffer,
  stickerExt,
  audioBuffer,
  audioExt,
  pack
) {
  const sendSoundSticker = await getSoundSticker();

  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "ranu-audiosticker-")
  );

  try {
    const stickerPath = path.join(
      tempDir,
      "sticker." + stickerExt
    );

    const audioPath = path.join(
      tempDir,
      "audio." + audioExt
    );

    await fs.writeFile(stickerPath, stickerBuffer);
    await fs.writeFile(audioPath, audioBuffer);

    await sendSoundSticker(conn, chat, {
      filePath: stickerPath,
      audioPath: audioPath,
      packName: pack.packName,
      publisher: pack.publisher,
      emojis: ["🔊"],
      fit: "cover"
    });
  } finally {
    await fs.rm(tempDir, {
      recursive: true,
      force: true
    });
  }
}

async function createVideoSticker(conn, chat, videoBuffer, ext, pack) {
  const sendSoundSticker = await getSoundSticker();

  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "ranu-video-")
  );

  try {
    const videoPath = path.join(tempDir, "video." + ext);

    await fs.writeFile(videoPath, videoBuffer);

    await sendSoundSticker(conn, chat, {
      filePath: videoPath,
      useVideoAudio: true,
      fit: "cover",
      packName: pack.packName,
      publisher: pack.publisher,
      emojis: ["🔊"]
    });
  } finally {
    await fs.rm(tempDir, {
      recursive: true,
      force: true
    });
  }
}

cmd({
  pattern: "audiosticker",
  alias: [
    "saudio",
    "tovn",
    "audio2sticker",
    "audiotosticker"
  ],
  desc: "Create WhatsApp sound stickers.",
  category: "tools",
  filename: __filename
}, async (conn, m, store, options) => {

  const { from, q, reply } = options;

  const sender =
    options.sender ||
    m.key.participant ||
    m.key.remoteJid;

  const prefix = options.prefix || ".";

  const key = from + ":" + sender;
  const raw = String(q || "").trim();

  const react = async emoji => {
    try {
      await conn.sendMessage(from, {
        react: {
          text: emoji,
          key: m.key
        }
      });
    } catch {}
  };

  const content = normalizeMessageContent(m.message) || {};

  const context =
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    {};

  const quoted = context.quotedMessage;

  const ownInfo = detectMedia(m.message);
  const quotedInfo = detectMedia(quoted);

  const ownVisual =
    ownInfo &&
    ["image", "video", "webp"].includes(ownInfo.kind);

  const quotedVisual =
    quotedInfo &&
    ["image", "video", "webp"].includes(quotedInfo.kind);

  const ownAudio = ownInfo?.kind === "audio";
  const quotedAudio = quotedInfo?.kind === "audio";

  const session = sessions.get(key);

  // CANCEL SESSION
  if (/^(cancel|stop|batal)$/i.test(raw)) {
    if (!session) {
      return reply("⚠️ No active Audio Sticker session.");
    }

    clearSession(key);
    await react("✅");

    return reply("✅ Audio Sticker session cancelled.");
  }

  // AUDIO SESSION
  if (session && (ownAudio || quotedAudio)) {
    if (session.processing) {
      return reply("⏳ Audio Sticker is already processing.");
    }

    session.processing = true;

    await react("⏳");

    try {
      const info = ownAudio ? ownInfo : quotedInfo;
      const audioNode = ownAudio ? m.message : quoted;

      const audioKey = ownAudio
        ? m.key
        : {
            id: context.stanzaId,
            participant: context.participant,
            fromMe: false
          };

      const audioBuffer = await downloadMedia(
        conn,
        from,
        {
          message: audioNode
        },
        audioKey
      );

      const audioExt = getExtension(info.mime, "audio");

      await createAndSend(
        conn,
        from,
        session.stickerBuffer,
        session.stickerExt,
        audioBuffer,
        audioExt,
        session.pack
      );

      clearSession(key);
      await react("✅");

      return reply("✅ *AUDIO STICKER CREATED SUCCESSFULLY!*");

    } catch (err) {
      session.processing = false;

      console.error("[AUDIOSTICKER SESSION ERROR]", err);

      await react("❌");

      return reply(
        "❌ Failed to create Audio Sticker:\n" +
        String(err.message || err).slice(0, 250)
      );
    }
  }

  // WAITING SESSION MESSAGE
  if (session) {
    const remaining = Math.max(
      1,
      Math.ceil((session.expiresAt - Date.now()) / 1000)
    );

    return reply(
      "⏳ *AUDIO STICKER SESSION ACTIVE*\n\n" +
      "Reply to an MP3 / Voice Note with:\n" +
      prefix + "audiosticker\n\n" +
      "Time remaining: " + remaining + " seconds\n\n" +
      "Cancel: " + prefix + "audiosticker cancel"
    );
  }

  // VIDEO MODE
  if (
    (ownVisual && ownInfo.kind === "video") ||
    (quotedVisual && quotedInfo.kind === "video")
  ) {
    await react("⏳");

    try {
      const info = ownVisual ? ownInfo : quotedInfo;
      const node = ownVisual ? m.message : quoted;

      const mediaKey = ownVisual
        ? m.key
        : {
            id: context.stanzaId,
            participant: context.participant,
            fromMe: false
          };

      const videoBuffer = await downloadMedia(
        conn,
        from,
        { message: node },
        mediaKey
      );

      const pack = parsePack(raw);
      const ext = getExtension(info.mime, "video");

      await createVideoSticker(
        conn,
        from,
        videoBuffer,
        ext,
        pack
      );

      await react("✅");

      return reply(
        "✅ *VIDEO AUDIO STICKER CREATED SUCCESSFULLY!*"
      );

    } catch (err) {
      console.error("[AUDIOSTICKER VIDEO ERROR]", err);

      await react("❌");

      return reply(
        "❌ Video Sticker Error:\n" +
        String(err.message || err).slice(0, 250)
      );
    }
  }

  // IMAGE / STATIC STICKER MODE
  if (
    (ownVisual && ["image", "webp"].includes(ownInfo.kind)) ||
    (quotedVisual && ["image", "webp"].includes(quotedInfo.kind))
  ) {
    await react("⏳");

    try {
      const info = ownVisual ? ownInfo : quotedInfo;
      const node = ownVisual ? m.message : quoted;

      const mediaKey = ownVisual
        ? m.key
        : {
            id: context.stanzaId,
            participant: context.participant,
            fromMe: false
          };

      const stickerBuffer = await downloadMedia(
        conn,
        from,
        { message: node },
        mediaKey
      );

      const stickerExt = getExtension(
        info.mime,
        info.kind
      );

      const pack = parsePack(raw);

      const timer = setTimeout(() => {
        if (sessions.has(key)) {
          sessions.delete(key);

          conn.sendMessage(
            from,
            {
              text:
                "⏰ *AUDIO STICKER SESSION EXPIRED*\n\n" +
                "Please send the photo again."
            }
          ).catch(() => {});
        }
      }, SESSION_TIME * 1000);

      sessions.set(key, {
        stickerBuffer,
        stickerExt,
        pack,
        processing: false,
        expiresAt: Date.now() + SESSION_TIME * 1000,
        timer
      });

      await react("✅");

      return reply(
        "✦ *AUDIO STICKER SESSION ACTIVATED* ✦\n\n" +
        "◦ Pack: " + pack.packName + "\n" +
        "◦ Author: " + pack.publisher + "\n" +
        "◦ Session: 60 Seconds\n\n" +
        "*NEXT STEP*\n\n" +
        "Reply to an MP3 / Voice Note with:\n" +
        prefix + "audiosticker\n\n" +
        "Cancel: " + prefix + "audiosticker cancel"
      );

    } catch (err) {
      console.error("[AUDIOSTICKER IMAGE ERROR]", err);

      await react("❌");

      return reply(
        "❌ Image download failed:\n" +
        String(err.message || err).slice(0, 250)
      );
    }
  }

  // AUDIO WITHOUT IMAGE
  if (ownAudio || quotedAudio) {
    return reply(
      "⚠️ *NO PHOTO SELECTED*\n\n" +
      "First reply to a Photo with:\n" +
      prefix + "audiosticker\n\n" +
      "Then reply to an Audio message with the same command."
    );
  }

  // HELP
  return reply(
    "✦ *RANUMITHA AUDIO STICKER GENERATOR* ✦\n\n" +

    "*PHOTO MODE*\n" +
    "1. Reply to a Photo with .audiosticker\n" +
    "2. Reply to an MP3 / Voice Note with .audiosticker\n\n" +

    "*VIDEO MODE*\n" +
    "Reply to a Video with .audiosticker\n" +
    "Video audio will be used.\n\n" +

    "*CUSTOM PACK*\n" +
    ".audiosticker PackName|Author\n\n" +

    "*CANCEL*\n" +
    ".audiosticker cancel\n\n" +

    "Session timeout: 60 seconds."
  );

});
