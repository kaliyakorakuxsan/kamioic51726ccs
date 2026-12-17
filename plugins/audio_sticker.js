const { cmd } = require("../command");
const { downloadMediaMessage, normalizeMessageContent } = require("@whiskeysockets/baileys");
const Config = require("../config");
const { execFile } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const os = require("node:os");
const fs = require("node:fs/promises");
const path = require("node:path");

if (!globalThis.asSessions) globalThis.asSessions = new Map();
const asSessions = globalThis.asSessions;
const AS_MAX = 25;
const AS_SESS = 60;

function asRun(args) {
  return new Promise((res, rej) => {
    execFile("ffmpeg", args, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return rej(err);
      }
      res({ stdout, stderr });
    });
  });
}

function asClear(key) {
  const ex = asSessions.get(key);
  if (ex && ex.timer) clearTimeout(ex.timer);
  asSessions.delete(key);
}

function asExifData(pack, author) {
  const json = {
    "sticker-pack-id": "com.ranumitha.audiosticker",
    "sticker-pack-name": String(pack || "RANUMITHA-X-MD"),
    "sticker-pack-publisher": String(author || "Mr Hiruka"),
    emojis: ["🔊"]
  };
  const head = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  const jb = Buffer.from(JSON.stringify(json), "utf-8");
  const exif = Buffer.concat([head, jb]);
  exif.writeUIntLE(jb.length, 14, 4);
  return exif;
}

function asAddExif(webp, exif) {
  if (
    !Buffer.isBuffer(webp) ||
    webp.length < 16 ||
    webp.toString("ascii", 0, 4) !== "RIFF" ||
    webp.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return webp;
  }
  const chunks = [];
  let off = 12;
  let hasVp8x = false;
  let anim = false;

  while (off + 8 <= webp.length) {
    const id = webp.toString("ascii", off, off + 4);
    const size = webp.readUInt32LE(off + 4);
    const end = Math.min(webp.length, off + 8 + size + (size % 2));
    if (id === "VP8X") hasVp8x = true;
    if (id === "ANIM" || id === "ANMF") anim = true;
    if (id !== "EXIF") chunks.push(webp.subarray(off, end));
    off = end;
  }

  if (!hasVp8x) {
    const v = Buffer.alloc(18);
    v.write("VP8X", 0, 4, "ascii");
    v.writeUInt32LE(10, 4);
    v[8] = 0x18;
    v.writeUIntLE(511, 12, 3);
    v.writeUIntLE(511, 15, 3);
    chunks.unshift(v);
  } else {
    for (const c of chunks) {
      if (c.toString("ascii", 0, 4) === "VP8X" && c.length >= 18) {
        c[8] |= 0x08;
        if (anim) c[8] |= 0x02;
        break;
      }
    }
  }

  const pad = exif.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  const h = Buffer.alloc(8);
  h.write("EXIF", 0, 4, "ascii");
  h.writeUInt32LE(exif.length, 4);
  const body = Buffer.concat([...chunks, Buffer.concat([h, exif, pad])]);
  const out = Buffer.alloc(12);
  out.write("RIFF", 0, 4, "ascii");
  out.writeUInt32LE(body.length + 4, 4);
  out.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([out, body]);
}

function asIsAnim(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return false;
  if (buf.toString("ascii", 12, 16) === "VP8X" && (buf[20] & 0x02) !== 0) return true;
  return buf.includes(Buffer.from("ANIM"));
}

async function asVideoWebp(buf) {
  const id = randomBytes(6).toString("hex");
  const inp = path.join(os.tmpdir(), "as_vid_" + id + ".mp4");
  const outp = path.join(os.tmpdir(), "as_out_" + id + ".webp");
  const tryOnce = async (fps, qv) => {
    await asRun([
      "-y",
      "-i",
      inp,
      "-t",
      "10",
      "-vf",
      "fps=" +
        fps +
        ",scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,setsar=1",
      "-c:v",
      "libwebp",
      "-lossless",
      "0",
      "-compression_level",
      "6",
      "-q:v",
      String(qv),
      "-loop",
      "0",
      "-preset",
      "picture",
      "-an",
      "-vsync",
      "0",
      outp
    ]);
    return await fs.readFile(outp);
  };
  try {
    await fs.writeFile(inp, buf);
    let webp = null;
    for (const [fps, qv] of [
      [10, 85],
      [10, 75],
      [10, 70],
      [10, 60],
      [8, 50],
      [8, 40]
    ]) {
      webp = await tryOnce(fps, qv);
      if (webp.length <= 500 * 1024) break;
    }
    if (!webp || !webp.length) throw new Error("Failed to convert video to WebP.");
    return webp;
  } finally {
    await fs.unlink(inp).catch(() => {});
    await fs.unlink(outp).catch(() => {});
  }
}

async function asImageWebp(buf) {
  const id = randomBytes(6).toString("hex");
  const inp = path.join(os.tmpdir(), "as_img_" + id + ".jpg");
  const outp = path.join(os.tmpdir(), "as_img_out_" + id + ".webp");
  try {
    await fs.writeFile(inp, buf);
    await asRun([
      "-y",
      "-i",
      inp,
      "-vf",
      "scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,setsar=1",
      "-c:v",
      "libwebp",
      "-lossless",
      "0",
      "-q:v",
      "85",
      "-compression_level",
      "6",
      "-an",
      outp
    ]);
    return await fs.readFile(outp);
  } finally {
    await fs.unlink(inp).catch(() => {});
    await fs.unlink(outp).catch(() => {});
  }
}

async function asSticker(buf, kind, pack, author) {
  let webp = buf;
  if (kind === "video") webp = await asVideoWebp(buf);
  else if (kind === "image") webp = await asImageWebp(buf);
  return asAddExif(webp, asExifData(pack, author));
}

async function asOgg(buf, ext) {
  const id = randomBytes(6).toString("hex");
  const inp = path.join(os.tmpdir(), "as_au_" + id + "." + (ext || "mp3"));
  const outp = path.join(os.tmpdir(), "as_au_out_" + id + ".ogg");
  try {
    await fs.writeFile(inp, buf);
    await asRun([
      "-y",
      "-i",
      inp,
      "-vn",
      "-map",
      "0:a:0",
      "-t",
      String(AS_MAX),
      "-af",
      "aresample=48000:async=1:first_pts=0",
      "-c:a",
      "libopus",
      "-b:a",
      "48k",
      "-vbr",
      "on",
      "-compression_level",
      "10",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-application",
      "audio",
      "-avoid_negative_ts",
      "make_zero",
      "-f",
      "ogg",
      outp
    ]);
    const ogg = await fs.readFile(outp);
    if (!ogg || ogg.length < 200) throw new Error("Audio output too short.");
    return ogg;
  } finally {
    await fs.unlink(inp).catch(() => {});
    await fs.unlink(outp).catch(() => {});
  }
}

async function asDeliver(conn, chat, stickerBuf, animated, audBuf, audExt, quoteMsg) {
  await conn.sendMessage(
    chat,
    { sticker: stickerBuf, isAnimated: Boolean(animated) },
    { quoted: quoteMsg }
  );

  if (audBuf && audBuf.length) {
    let audioPayload = audBuf;
    let mime = "audio/mpeg";
    let ptt = false;

    try {
      audioPayload = await asOgg(audBuf, audExt);
      mime = "audio/ogg; codecs=opus";
      ptt = true;
    } catch {
      if (/ogg|opus/i.test(audExt)) {
        mime = "audio/ogg; codecs=opus";
        ptt = true;
      } else if (/mp4|m4a|aac/i.test(audExt)) {
        mime = "audio/mp4";
      }
    }

    await conn.sendMessage(
      chat,
      { audio: audioPayload, mimetype: mime, ptt },
      { quoted: quoteMsg }
    );
  }
}

function asDetect(msgObj) {
  if (!msgObj) return { kind: null, mime: "", seconds: 0 };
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
    cur = next;
  }
  const type =
    Object.keys(cur).find((k) =>
      /imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)
    ) || "";
  const obj =
    cur[type] ||
    cur.videoMessage ||
    cur.imageMessage ||
    cur.stickerMessage ||
    cur.audioMessage ||
    cur.documentMessage ||
    null;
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

cmd(
  {
    pattern: "audiosticker",
    alias: ["saudio", "tovn", "audio2sticker", "audiotosticker"],
    desc: "Create a sticker and audio/voice note from photo, video, or audio.",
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
        { key: { remoteJid: chat, id: keyId, participant: part }, message: msgObj },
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
      if (!sess) return sendText("⚠️ There is no active Audio Sticker session.");
      asClear(key);
      await react("✅");
      return sendText("✅ Audio Sticker session cancelled.");
    }

    if (sess && !sess.processing && (ownAud || quoAud) && !ownVis && !quoVis) {
      const audNode = ownAud ? msgRoot : qm;
      const audInfo = ownAud ? own : quo;
      const audId = ownAud ? msgKey.id : ctx.stanzaId;
      const audPart = ownAud ? msgKey.participant || userId : ctx.participant || userId;
      sess.processing = true;
      await react("⏳");
      try {
        const audBuf = await dl(audNode, audId, audPart);
        if (!audBuf || !audBuf.length) throw new Error("Failed to download the audio file.");
        const ext = /ogg|opus/i.test(audInfo.mime)
          ? "ogg"
          : /mp4|m4a|aac/i.test(audInfo.mime)
            ? "m4a"
            : "mp3";
        await asDeliver(conn, chat, sess.stickerBuffer, sess.isAnimated, audBuf, ext, quoteTarget);
        asClear(key);
        await react("✅");
      } catch (e) {
        sess.processing = false;
        console.error("[AUDIOSTICKER SESSION ERROR]", e);
        await react("❌");
        await sendText(
          "❌ Failed to send audio sticker: " + String((e && e.message) || e).slice(0, 150)
        );
      }
      return;
    }

    if (!ownVis && !quoVis && !ownAud && !quoAud) {
      if (sess) {
        const rem = Math.max(1, Math.ceil((sess.expiresAt - Date.now()) / 1000));
        return sendText(
          "⏳ *SESSION ACTIVE (" +
            rem +
            " SECONDS REMAINING)*\n\nPlease reply to an *MP3 / Voice Note* with *" +
            cmdPrefix +
            "audiosticker*.\nType *" +
            cmdPrefix +
            "audiosticker cancel* to cancel."
        );
      }
      return sendText(
        "✦ *AUDIO STICKER GENERATOR* ✦\n\n*PHOTO MODE*\n1. Reply to a *Photo* with *" +
          cmdPrefix +
          "audiosticker*\n2. Then reply to an *MP3 / Voice Note* (max 25s) with *" +
          cmdPrefix +
          "audiosticker*\n\n*VIDEO MODE*\nReply to a *Video (max 25s)* with *" +
          cmdPrefix +
          "audiosticker*\n\nCustom pack: *" +
          cmdPrefix +
          "audiosticker PackName|Author*"
      );
    }

    if (!ownVis && !quoVis && (ownAud || quoAud)) {
      return sendText(
        "⚠️ *NO PHOTO / STICKER SELECTED*\n\nReply to a *Photo / Sticker* with *" +
          cmdPrefix +
          "audiosticker* first. The bot will then give you *" +
          AS_SESS +
          " seconds* to attach the audio."
      );
    }

    await react("⏳");
    try {
      let pack = Config.STICKER_NAME || "RANUMITHA-X-MD";
      let author = "Mr Hiruka";
      if (raw.includes("|")) {
        const parts = raw.split("|").map((s) => s.trim());
        if (parts[0]) pack = parts[0];
        if (parts[1]) author = parts[1];
      } else if (raw) {
        pack = raw;
      }

      const visNode = ownVis ? msgRoot : qm;
      const visInfo = ownVis ? own : quo;
      const visId = ownVis ? msgKey.id : ctx.stanzaId;
      const visPart = ownVis ? msgKey.participant || userId : ctx.participant || userId;
      const isVideo = visInfo.kind === "video";
      const vidSecs = visInfo.seconds || 0;

      if (isVideo && vidSecs > AS_MAX) {
        await react("❌");
        return sendText("⚠️ Maximum video duration is *" + AS_MAX + " seconds*.");
      }

      const visData = await dl(visNode, visId, visPart);
      if (!visData || !visData.length) throw new Error("Failed to download the photo/video media.");

      const stickerBuf = await asSticker(visData, visInfo.kind, pack, author);
      const animated = isVideo || asIsAnim(stickerBuf);

      if (ownVis && quoAud) {
        const audBuf = await dl(qm, ctx.stanzaId, ctx.participant || userId);
        if (!audBuf || !audBuf.length) throw new Error("Failed to download the replied audio.");
        const ext = /ogg|opus/i.test(quo.mime)
          ? "ogg"
          : /mp4|m4a|aac/i.test(quo.mime)
            ? "m4a"
            : "mp3";
        await asDeliver(conn, chat, stickerBuf, animated, audBuf, ext, quoteTarget);
        asClear(key);
        await react("✅");
        return;
      }

      if (isVideo) {
        await asDeliver(conn, chat, stickerBuf, true, visData, "mp4", quoteTarget);
        asClear(key);
        await react("✅");
        return;
      }

      asClear(key);
      const timer = setTimeout(() => {
        if (asSessions.has(key)) {
          asSessions.delete(key);
          conn
            .sendMessage(
              chat,
              {
                text: "⏰ *AUDIO STICKER SESSION EXPIRED*\n> _The 60-second waiting period has expired. Please send the photo again._"
              },
              { quoted: quoteTarget }
            )
            .catch(() => {});
        }
      }, AS_SESS * 1000);

      asSessions.set(key, {
        stickerBuffer: stickerBuf,
        isAnimated: animated,
        packname: pack,
        author,
        expiresAt: Date.now() + AS_SESS * 1000,
        processing: false,
        timer
      });

      return sendText(
        "✦ *AUDIO STICKER SESSION ACTIVATED* ✦\n\n◦ *Pack* : *" +
          pack +
          "*\n◦ *Author* : *" +
          author +
          "*\n◦ *Type* : `" +
          (animated ? "Animated" : "Static Image") +
          "`\n◦ *Session Timeout* : `" +
          AS_SESS +
          " Seconds`\n\nReply to an *MP3 / Voice Note* with *" +
          cmdPrefix +
          "audiosticker*.\nCancel: *" +
          cmdPrefix +
          "audiosticker cancel*"
      );
    } catch (e) {
      console.error("[AUDIOSTICKER ERROR]", e);
      await react("❌");
      await sendText(
        "❌ Failed to process media: " + String((e && e.message) || e).slice(0, 150)
      );
    }
  }
);
