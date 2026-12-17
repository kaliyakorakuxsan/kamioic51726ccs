const { cmd } = require("../command");
const { downloadMediaMessage, normalizeMessageContent } = require("@whiskeysockets/baileys");
const { Sticker, StickerTypes } = require("wa-sticker-formatter");
const Config = require("../config");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

if (!globalThis.asSessions) {
  globalThis.asSessions = new Map();
}

const sessions = globalThis.asSessions;
const SESSION_TIME = 60; // seconds

const fakevCard = {
  key: {
    fromMe: false,
    participant: "0@s.whatsapp.net",
    remoteJid: "status@broadcast"
  },
  message: {
    contactMessage: {
      displayName: "© Mr Hiruka",
      vcard: `BEGIN:VCARD
VERSION:3.0
FN:Meta
ORG:META AI;
TEL;type=CELL;type=VOICE;waid=94762095304:+94762095304
END:VCARD`
    }
  }
};

let cachedSoundStickerFn = null;

async function getSoundStickerFn() {
  if (cachedSoundStickerFn) return cachedSoundStickerFn;
  try {
    const mod = await import("wa-sound-sticker");
    const fn = mod.sendSoundSticker || mod.default?.sendSoundSticker || mod.default;
    if (typeof fn === "function") {
      cachedSoundStickerFn = fn;
      return fn;
    }
  } catch {
    // wa-sound-sticker not installed or incompatible
  }
  return null;
}

function unwrapMessage(message) {
  let msg = normalizeMessageContent(message) || message;
  for (let i = 0; i < 8 && msg; i++) {
    const next =
      msg.ephemeralMessage?.message ||
      msg.viewOnceMessageV2?.message ||
      msg.viewOnceMessageV2Extension?.message ||
      msg.viewOnceMessage?.message ||
      msg.documentWithCaptionMessage?.message;
    if (!next) break;
    msg = normalizeMessageContent(next) || next;
  }
  return msg;
}

function detectMedia(message) {
  if (!message) return null;
  const msg = unwrapMessage(message);
  if (!msg) return null;

  const type = Object.keys(msg).find((k) =>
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
  } else if (/audioMessage/i.test(type) || /audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime)) {
    kind = "audio";
  } else if (/documentMessage/i.test(type)) {
    if (mime.startsWith("image/")) kind = "image";
    else if (mime.startsWith("video/")) kind = "video";
    else if (mime.startsWith("audio/")) kind = "audio";
  }

  return kind ? { kind, node, mime, unwrappedMsg: msg } : null;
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
  return kind === "video" ? "mp4" : kind === "audio" ? "mp3" : "jpg";
}

function parsePack(raw) {
  let packName = Config.STICKER_NAME || "RANUMITHA-X-MD";
  let publisher = "HIRUKA RANUMITHA";

  if (raw && raw.includes("|")) {
    const parts = raw.split("|").map((x) => x.trim());
    if (parts[0]) packName = parts[0];
    if (parts[1]) publisher = parts[1];
  } else if (raw && raw.trim()) {
    packName = raw.trim();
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

async function downloadFromMessage(conn, chat, keyObj, rawMessage, info) {
  const targetMsg = info?.unwrappedMsg || unwrapMessage(rawMessage);
  const buffer = await downloadMediaMessage(
    {
      key: keyObj,
      message: targetMsg
    },
    "buffer",
    {},
    { logger: conn.logger }
  );

  if (!buffer || !buffer.length) {
    throw new Error("Downloaded buffer is empty.");
  }
  return buffer;
}

async function convertVideoToWebp(videoBuffer, ext) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ranu-vid2webp-"));
  const inputPath = path.join(tempDir, `input.${ext || "mp4"}`);
  const outputPath = path.join(tempDir, "output.webp");

  try {
    await fs.writeFile(inputPath, videoBuffer);

    await execFileAsync("ffmpeg", [
      "-y",
      "-i", inputPath,
      "-t", "6",
      "-vf", "scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:-1:-1:color=0x00000000",
      "-loop", "0",
      "-an",
      "-vsync", "0",
      outputPath
    ]);

    const webpBuffer = await fs.readFile(outputPath);
    if (!webpBuffer || !webpBuffer.length) {
      throw new Error("FFmpeg produced an empty WebP file.");
    }
    return webpBuffer;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function sendStickerBuffer(conn, chat, mediaBuffer, pack, isAnimated = false) {
  const sticker = new Sticker(mediaBuffer, {
    pack: pack.packName,
    author: pack.publisher,
    type: isAnimated ? StickerTypes.CROPPED : StickerTypes.FULL,
    categories: ["🔊", "🎉"],
    id: "12345",
    quality: isAnimated ? 50 : 75,
    background: "transparent"
  });
  const webpBuffer = await sticker.toBuffer();
  await conn.sendMessage(chat, { sticker: webpBuffer }, { quoted: fakevCard });
}

async function sendPhotoWithAudio(conn, chat, stickerBuffer, stickerExt, audioBuffer, audioExt, pack) {
  const sendSoundFn = await getSoundStickerFn();

  if (sendSoundFn) {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ranu-as-"));
    try {
      const stickerPath = path.join(tempDir, `sticker.${stickerExt}`);
      const audioPath = path.join(tempDir, `audio.${audioExt}`);
      await fs.writeFile(stickerPath, stickerBuffer);
      await fs.writeFile(audioPath, audioBuffer);

      await sendSoundFn(conn, chat, {
        filePath: stickerPath,
        audioPath,
        packName: pack.packName,
        publisher: pack.publisher,
        emojis: ["🔊"],
        fit: "cover"
      });
      return;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  const isWebp = stickerExt === "webp";
  const finalStickerBuf = isWebp
    ? stickerBuffer
    : await new Sticker(stickerBuffer, {
        pack: pack.packName,
        author: pack.publisher,
        type: StickerTypes.FULL,
        categories: ["🔊", "🎉"],
        id: "12345",
        quality: 75,
        background: "transparent"
      }).toBuffer();

  await conn.sendMessage(chat, { sticker: finalStickerBuf }, { quoted: fakevCard });
  await conn.sendMessage(
    chat,
    {
      audio: audioBuffer,
      mimetype: audioExt === "ogg" ? "audio/ogg; codecs=opus" : "audio/mpeg",
      ptt: audioExt === "ogg"
    },
    { quoted: fakevCard }
  );
}

async function sendVideoSticker(conn, chat, videoBuffer, ext, pack) {
  const sendSoundFn = await getSoundStickerFn();

  if (sendSoundFn) {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ranu-as-vid-"));
    try {
      const videoPath = path.join(tempDir, `video.${ext}`);
      await fs.writeFile(videoPath, videoBuffer);

      await sendSoundFn(conn, chat, {
        filePath: videoPath,
        useVideoAudio: true,
        fit: "cover",
        packName: pack.packName,
        publisher: pack.publisher,
        emojis: ["🔊"]
      });
      return;
    } catch (err) {
      console.warn("[SOUND STICKER VIDEO FALLBACK]", err?.message || err);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  const webpBuffer = await convertVideoToWebp(videoBuffer, ext);
  await sendStickerBuffer(conn, chat, webpBuffer, pack, true);
}

cmd(
  {
    pattern: "audiosticker",
    alias: ["saudio", "tovn", "audio2sticker", "audiotosticker"],
    desc: "Create WhatsApp stickers with audio or from video.",
    category: "tools",
    filename: __filename
  },
  async (conn, mek, m, { from, q, reply, sender, prefix }) => {
    const chat = from || mek?.chat || m?.key?.remoteJid;
    const userId = sender || m?.key?.participant || chat;
    const cmdPrefix = prefix || ".";
    const sessionKey = `${chat}:${userId}`;
    const raw = String(q || "").trim();

    const react = async (emoji) => {
      try {
        await conn.sendMessage(chat, { react: { text: emoji, key: m.key } });
      } catch {}
    };

    const content = unwrapMessage(m.message) || {};
    const contextInfo =
      content.extendedTextMessage?.contextInfo ||
      content.imageMessage?.contextInfo ||
      content.videoMessage?.contextInfo ||
      content.documentMessage?.contextInfo ||
      {};

    const quotedMsg = contextInfo.quotedMessage;
    const ownInfo = detectMedia(m.message);
    const quotedInfo = detectMedia(quotedMsg);

    const hasQuotedKey = Boolean(contextInfo.stanzaId);
    const quotedKeyObj = hasQuotedKey
      ? {
          remoteJid: chat,
          id: contextInfo.stanzaId,
          participant: contextInfo.participant || undefined,
          fromMe: false
        }
      : null;

    const activeSession = sessions.get(sessionKey);

    // 1. Cancel session
    if (/^(cancel|stop|batal)$/i.test(raw)) {
      if (!activeSession) {
        return reply("⚠️ No active Audio Sticker session.");
      }
      clearSession(sessionKey);
      await react("✅");
      return reply("✅ Audio Sticker session cancelled.");
    }

    // 2. Complete session with audio / voice note
    const isOwnAudio = ownInfo?.kind === "audio";
    const isQuotedAudio = quotedInfo?.kind === "audio" && quotedKeyObj;

    if (activeSession && (isOwnAudio || isQuotedAudio)) {
      if (activeSession.processing) {
        return reply("⏳ Audio Sticker is already processing.");
      }
      activeSession.processing = true;
      await react("⏳");

      try {
        const audioBuffer = isOwnAudio
          ? await downloadFromMessage(conn, chat, m.key, m.message, ownInfo)
          : await downloadFromMessage(conn, chat, quotedKeyObj, quotedMsg, quotedInfo);

        const audioExt = getExtension(
          isOwnAudio ? ownInfo.mime : quotedInfo.mime,
          "audio"
        );

        await sendPhotoWithAudio(
          conn,
          chat,
          activeSession.stickerBuffer,
          activeSession.stickerExt,
          audioBuffer,
          audioExt,
          activeSession.pack
        );

        clearSession(sessionKey);
        await react("✅");
        return reply("✅ *AUDIO STICKER CREATED SUCCESSFULLY!*");
      } catch (err) {
        activeSession.processing = false;
        console.error("[AUDIOSTICKER SESSION ERROR]", err);
        await react("❌");
        return reply(
          "❌ Failed to create Audio Sticker:\n" +
            String(err?.message || err).slice(0, 250)
        );
      }
    }

    // 3. Session already waiting for audio
    if (activeSession) {
      const remaining = Math.max(1, Math.ceil((activeSession.expiresAt - Date.now()) / 1000));
      return reply(
        `⏳ *AUDIO STICKER SESSION ACTIVE*\n\n` +
          `Reply to an MP3 / Voice Note with:\n${cmdPrefix}audiosticker\n\n` +
          `Time remaining: ${remaining} seconds\n\n` +
          `Cancel: ${cmdPrefix}audiosticker cancel`
      );
    }

    // 4. Video mode
    const isOwnVideo = ownInfo?.kind === "video";
    const isQuotedVideo = quotedInfo?.kind === "video" && quotedKeyObj;

    if (isOwnVideo || isQuotedVideo) {
      await react("⏳");
      try {
        const videoBuffer = isOwnVideo
          ? await downloadFromMessage(conn, chat, m.key, m.message, ownInfo)
          : await downloadFromMessage(conn, chat, quotedKeyObj, quotedMsg, quotedInfo);

        const vidExt = getExtension(
          isOwnVideo ? ownInfo.mime : quotedInfo.mime,
          "video"
        );
        const pack = parsePack(raw);

        await sendVideoSticker(conn, chat, videoBuffer, vidExt, pack);
        await react("✅");
        return reply("✅ *VIDEO STICKER CREATED SUCCESSFULLY!*");
      } catch (err) {
        console.error("[AUDIOSTICKER VIDEO ERROR]", err);
        await react("❌");
        return reply(
          "❌ Video Sticker Error:\n" +
            String(err?.message || err).slice(0, 250)
        );
      }
    }

    // 5. Image / Sticker mode -> start session for audio
    const isOwnVisual = ownInfo && ["image", "webp"].includes(ownInfo.kind);
    const isQuotedVisual = quotedInfo && ["image", "webp"].includes(quotedInfo.kind) && quotedKeyObj;

    if (isOwnVisual || isQuotedVisual) {
      await react("⏳");
      try {
        const stickerBuffer = isOwnVisual
          ? await downloadFromMessage(conn, chat, m.key, m.message, ownInfo)
          : await downloadFromMessage(conn, chat, quotedKeyObj, quotedMsg, quotedInfo);

        const stickerExt = getExtension(
          isOwnVisual ? ownInfo.mime : quotedInfo.mime,
          isOwnVisual ? ownInfo.kind : quotedInfo.kind
        );
        const pack = parsePack(raw);

        const timer = setTimeout(() => {
          if (sessions.has(sessionKey)) {
            sessions.delete(sessionKey);
            conn
              .sendMessage(chat, {
                text: "⏰ *AUDIO STICKER SESSION EXPIRED*\n\nPlease send the photo again."
              })
              .catch(() => {});
          }
        }, SESSION_TIME * 1000);

        sessions.set(sessionKey, {
          stickerBuffer,
          stickerExt,
          pack,
          processing: false,
          expiresAt: Date.now() + SESSION_TIME * 1000,
          timer
        });

        await react("✅");
        return reply(
          `✦ *AUDIO STICKER SESSION ACTIVATED* ✦\n\n` +
            `◦ Pack: ${pack.packName}\n` +
            `◦ Author: ${pack.publisher}\n` +
            `◦ Session: ${SESSION_TIME} Seconds\n\n` +
            `*NEXT STEP*\nReply to an MP3 / Voice Note with:\n${cmdPrefix}audiosticker\n\n` +
            `Cancel: ${cmdPrefix}audiosticker cancel`
        );
      } catch (err) {
        console.error("[AUDIOSTICKER IMAGE ERROR]", err);
        await react("❌");
        return reply(
          "❌ Image download failed:\n" +
            String(err?.message || err).slice(0, 250)
        );
      }
    }

    // 6. Audio sent without a photo first
    if (isOwnAudio || isQuotedAudio) {
      return reply(
        `⚠️ *NO PHOTO SELECTED*\n\n` +
          `First reply to a Photo with:\n${cmdPrefix}audiosticker\n\n` +
          `Then reply to an Audio message with the same command.`
      );
    }

    // 7. Help menu
    return reply(
      `✦ *RANUMITHA AUDIO STICKER GENERATOR* ✦\n\n` +
        `*PHOTO + AUDIO MODE*\n` +
        `1. Reply to a Photo with ${cmdPrefix}audiosticker\n` +
        `2. Reply to an MP3 / Voice Note with ${cmdPrefix}audiosticker\n\n` +
        `*VIDEO MODE*\n` +
        `Reply to a Video with ${cmdPrefix}audiosticker\n\n` +
        `*CUSTOM PACK*\n` +
        `${cmdPrefix}audiosticker PackName|Author\n\n` +
        `*CANCEL*\n` +
        `${cmdPrefix}audiosticker cancel\n\n` +
        `Session timeout: ${SESSION_TIME} seconds.`
    );
  }
);
