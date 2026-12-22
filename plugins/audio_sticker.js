
const { cmd } = require("../command");

const {
    downloadMediaMessage,
    prepareWAMessageMedia,
    normalizeMessageContent
} = require("@whiskeysockets/baileys");

const { execFile } = require("child_process");
const { randomBytes } = require("crypto");
const os = require("os");
const fs = require("fs/promises");
const path = require("path");

const ffmpegPath = require("@ffmpeg-installer/ffmpeg").path;

const AS_MAX = 25;
const AS_SESS = 60;

const PACK = "SILENT TECH";
const AUTHOR = "SILENT MD";

if (!global.asSessions) {
    global.asSessions = new Map();
}

const asSessions = global.asSessions;

// --------------------------------------------------
// FFMPEG
// --------------------------------------------------

function asRun(args) {
    return new Promise((resolve, reject) => {
        execFile(
            ffmpegPath,
            args,
            {
                timeout: 120000,
                maxBuffer: 10 * 1024 * 1024
            },
            (err, stdout, stderr) => {
                if (err) {
                    err.stderr = stderr;
                    return reject(err);
                }

                resolve({ stdout, stderr });
            }
        );
    });
}

// --------------------------------------------------
// PROTO PATCH
// --------------------------------------------------

function asPatch(p) {
    const M = p && p.Message;

    if (!M || M.asPatched) return;

    if (M.StickerMessage) {
        const enc = M.StickerMessage.encode;

        M.StickerMessage.encode = function (msg, w) {
            const audio = msg && msg.audioMessage;

            if (audio && Object.prototype.hasOwnProperty.call(msg, "audioMessage")) {
                delete msg.audioMessage;
            }

            const out = enc.call(this, msg, w);

            if (audio && M.AudioMessage) {
                msg.audioMessage = audio;
                M.AudioMessage.encode(audio, w.uint32(210).fork()).ldelim();
            }

            return out;
        };

        if (typeof M.StickerMessage.fromObject === "function") {
            const fromObj = M.StickerMessage.fromObject;

            M.StickerMessage.fromObject = function (o) {
                const msg = fromObj.call(this, o);

                if (o && o.audioMessage) {
                    msg.audioMessage =
                        M.AudioMessage && M.AudioMessage.fromObject
                            ? M.AudioMessage.fromObject(o.audioMessage)
                            : o.audioMessage;
                }

                return msg;
            };
        }
    }

    const encMsg = M.encode;

    M.encode = function (msg, w) {
        const asm = msg && msg.audioStickerMessage;

        if (asm) {
            delete msg.stickerMessage;
            delete msg.audioStickerMessage;
        }

        const out = encMsg.call(this, msg, w);

        if (asm && M.FutureProofMessage) {
            msg.audioStickerMessage = asm;
            M.FutureProofMessage.encode(
                asm,
                w.uint32(1074).fork()
            ).ldelim();
        }

        return out;
    };

    if (typeof M.fromObject === "function") {
        const fromObj = M.fromObject;

        M.fromObject = function (o) {
            const msg = fromObj.call(this, o);

            if (o && o.audioStickerMessage) {
                const inner =
                    o.audioStickerMessage.message ||
                    o.audioStickerMessage;

                msg.audioStickerMessage = { message: inner };

                delete msg.stickerMessage;

                if (inner) {
                    Object.setPrototypeOf(msg, inner);
                }
            }

            return msg;
        };
    }

    M.asPatched = true;
}

function asPatched() {
    try {
        const protoPkg = require("@whiskeysockets/baileys/WAProto");

        if (protoPkg && protoPkg.proto) {
            asPatch(protoPkg.proto);
        }
    } catch (e) {
        console.error("[AS PROTO PATCH]", e.message);
    }
}

// --------------------------------------------------
// SESSION
// --------------------------------------------------

function asClear(key) {
    const session = asSessions.get(key);

    if (session && session.timer) {
        clearTimeout(session.timer);
    }

    asSessions.delete(key);
}

// --------------------------------------------------
// EXIF
// --------------------------------------------------

function asExifData(pack, author) {
    const json = {
        "sticker-pack-id": "com.silenttech.audiosticker",
        "sticker-pack-name": String(pack || ""),
        "sticker-pack-publisher": String(author || ""),
        emojis: ["🔊"]
    };

    const head = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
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

        if (off + 8 + size > webp.length) break;

        const end = off + 8 + size + (size % 2);

        if (id === "VP8X") hasVp8x = true;
        if (id === "ANIM" || id === "ANMF") anim = true;

        if (id !== "EXIF") {
            chunks.push(Buffer.from(webp.subarray(off, end)));
        }

        off = end;
    }

    if (!hasVp8x) {
        const v = Buffer.alloc(18);

        v.write("VP8X", 0, 4, "ascii");
        v.writeUInt32LE(10, 4);
        v[8] = 0x08 | (anim ? 0x02 : 0);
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

    const pad = exif.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);

    const h = Buffer.alloc(8);
    h.write("EXIF", 0, 4, "ascii");
    h.writeUInt32LE(exif.length, 4);

    const body = Buffer.concat([
        ...chunks,
        h,
        exif,
        pad
    ]);

    const out = Buffer.alloc(12);

    out.write("RIFF", 0, 4, "ascii");
    out.writeUInt32LE(body.length + 4, 4);
    out.write("WEBP", 8, 4, "ascii");

    return Buffer.concat([out, body]);
}

function asIsAnim(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 22) return false;

    if (
        buf.toString("ascii", 12, 16) === "VP8X" &&
        (buf[20] & 0x02) !== 0
    ) {
        return true;
    }

    return buf.includes(Buffer.from("ANIM"));
}

// --------------------------------------------------
// VIDEO STICKER - COMPRESSED
// --------------------------------------------------

async function asVideoWebp(buf) {
    const id = randomBytes(6).toString("hex");

    const inp = path.join(os.tmpdir(), `as_vid_${id}.mp4`);
    const outp = path.join(os.tmpdir(), `as_out_${id}.webp`);

    try {
        await fs.writeFile(inp, buf);

        let webp = null;

        // Reduce FPS, dimensions and quality step by step.
        const settings = [
            [10, 65, 320],
            [8, 55, 280],
            [7, 45, 256],
            [6, 35, 220],
            [5, 25, 180]
        ];

        for (const [fps, quality, size] of settings) {
            await fs.unlink(outp).catch(() => {});

            await asRun([
                "-y",
                "-i", inp,
                "-t", "6",
                "-vf",
                `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p,setsar=1`,
                "-c:v", "libwebp",
                "-lossless", "0",
                "-compression_level", "6",
                "-q:v", String(quality),
                "-loop", "0",
                "-preset", "picture",
                "-an",
                "-vsync", "0",
                outp
            ]);

            webp = await fs.readFile(outp);

            console.log(
                "[AUDIO STICKER] Video size:",
                Math.round(webp.length / 1024),
                "KB"
            );

            // Keep some room for EXIF metadata.
            if (webp.length <= 480 * 1024) break;
        }

        if (!webp || !asIsAnim(webp)) {
            throw new Error("Video did not animate correctly.");
        }

        if (webp.length > 480 * 1024) {
            throw new Error(
                "Video is still too large. Try a shorter video."
            );
        }

        return webp;

    } finally {
        await fs.unlink(inp).catch(() => {});
        await fs.unlink(outp).catch(() => {});
    }
}

// --------------------------------------------------
// IMAGE STICKER
// --------------------------------------------------

async function asImageWebp(buf) {
    const id = randomBytes(6).toString("hex");

    const inp = path.join(os.tmpdir(), `as_img_${id}.jpg`);
    const outp = path.join(os.tmpdir(), `as_img_out_${id}.webp`);

    try {
        await fs.writeFile(inp, buf);

        await asRun([
            "-y",
            "-i", inp,
            "-vf",
            "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba,setsar=1",
            "-c:v", "libwebp",
            "-lossless", "0",
            "-q:v", "85",
            "-compression_level", "6",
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

    if (kind === "video") {
        webp = await asVideoWebp(buf);
    } else if (kind === "image") {
        webp = await asImageWebp(buf);
    } else {
        throw new Error("Unsupported sticker media.");
    }

    return asAddExif(webp, asExifData(pack, author));
}

// --------------------------------------------------
// AUDIO
// --------------------------------------------------

function asWave(seed, len = 64) {
    const wf = Buffer.alloc(len);

    for (let i = 0; i < len; i++) {
        const b = seed && seed.length
            ? seed[(i * 19 + 7) % seed.length]
            : i * 11;

        wf[i] = 18 + (b % 76);
    }

    return wf;
}

function asDur(stderr) {
    const ms = [
        ...String(stderr || "").matchAll(
            /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g
        )
    ];

    if (!ms.length) return 0;

    const l = ms[ms.length - 1];

    const seconds =
        Number(l[1]) * 3600 +
        Number(l[2]) * 60 +
        Number(l[3]);

    return Number.isFinite(seconds) ? seconds : 0;
}

async function asOgg(buf, ext) {
    const id = randomBytes(6).toString("hex");

    const inp = path.join(os.tmpdir(), `as_au_${id}.${ext || "mp3"}`);
    const outp = path.join(os.tmpdir(), `as_au_out_${id}.ogg`);

    try {
        await fs.writeFile(inp, buf);

        const { stderr } = await asRun([
            "-y",
            "-i", inp,
            "-vn",
            "-map", "0:a:0",
            "-t", String(AS_MAX),
            "-af", "aresample=48000:async=1:first_pts=0",
            "-c:a", "libopus",
            "-b:a", "48k",
            "-vbr", "on",
            "-compression_level", "10",
            "-ac", "1",
            "-ar", "48000",
            "-application", "audio",
            "-avoid_negative_ts", "make_zero",
            "-f", "ogg",
            outp
        ]);

        const ogg = await fs.readFile(outp);

        if (!ogg || ogg.length < 200) {
            throw new Error("Audio conversion failed.");
        }

        return {
            ogg,
            secs: asDur(stderr)
        };

    } finally {
        await fs.unlink(inp).catch(() => {});
        await fs.unlink(outp).catch(() => {});
    }
}

async function asAudio(sock, buf, ext, fallbackSecs) {
    const { ogg, secs } = await asOgg(buf, ext);

    const { audioMessage } = await prepareWAMessageMedia(
        {
            audio: ogg,
            mimetype: "audio/ogg; codecs=opus",
            ptt: true
        },
        {
            upload: sock.waUploadToServer
        }
    );

    const picked = secs > 0
        ? secs
        : (fallbackSecs > 0 ? fallbackSecs : 5);

    audioMessage.seconds = Math.max(
        1,
        Math.min(AS_MAX, Math.round(picked))
    );

    audioMessage.ptt = true;
    audioMessage.mimetype = "audio/ogg; codecs=opus";

    if (!audioMessage.waveform || !audioMessage.waveform.length) {
        audioMessage.waveform = asWave(ogg);
    }

    return audioMessage;
}

// --------------------------------------------------
// SEND AUDIO STICKER
// --------------------------------------------------

async function asSend(sock, chat, stickerBuf, animated, audioMsg) {
    asPatched();

    const prep = await prepareWAMessageMedia(
        {
            sticker: stickerBuf,
            isAnimated: animated
        },
        {
            upload: sock.waUploadToServer
        }
    );

    if (!prep.stickerMessage) {
        throw new Error("Sticker upload failed.");
    }

    prep.stickerMessage.isAnimated = Boolean(animated);
    prep.stickerMessage.audioMessage = audioMsg;

    const payload = {
        __proto__: prep,
        audioStickerMessage: {
            message: prep
        },
        messageContextInfo: {
            messageSecret: randomBytes(32)
        }
    };

    await sock.relayMessage(chat, payload, {});
}

// --------------------------------------------------
// MEDIA DETECT
// --------------------------------------------------

function asDetect(msgObj) {
    if (!msgObj) {
        return { kind: null, mime: "", seconds: 0 };
    }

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

    const type = Object.keys(cur).find((k) =>
        /imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)
    ) || "";

    const obj = cur[type] || {};
    const mime = String(obj.mimetype || "").toLowerCase();
    const seconds = Number(obj.seconds || 0);

    if (/video/i.test(mime) || /videoMessage/i.test(type)) {
        return { kind: "video", mime: mime || "video/mp4", seconds };
    }

    if (/webp/i.test(mime) || /stickerMessage/i.test(type)) {
        return { kind: "webp", mime: "image/webp", seconds };
    }

    if (/image/i.test(mime) || /imageMessage/i.test(type)) {
        return { kind: "image", mime: mime || "image/jpeg", seconds: 0 };
    }

    if (
        /audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime) ||
        /audioMessage/i.test(type)
    ) {
        return { kind: "audio", mime: mime || "audio/mpeg", seconds };
    }

    return { kind: null, mime: "", seconds: 0 };
}

// --------------------------------------------------
// DOWNLOAD
// --------------------------------------------------

async function asDownload(conn, from, node, id, participant) {
    if (!node || !id) {
        throw new Error("Media message information is missing.");
    }

    const message = {
        key: {
            remoteJid: from,
            id,
            participant
        },
        message: node
    };

    return downloadMediaMessage(
        message,
        "buffer",
        {},
        {
            logger: conn.logger,
            reuploadRequest: conn.updateMediaMessage
        }
    );
}

// --------------------------------------------------
// COMMAND
// --------------------------------------------------

cmd(
    {
        pattern: "audiosticker",
        alias: [
            "saudio",
            "tovn",
            "audio2sticker",
            "audiotosticker"
        ],
        desc: "Create WhatsApp Audio Sticker",
        category: "sticker",
        filename: __filename
    },

    async (conn, m, store, { from, q, reply }) => {
        const react = async (emoji) => {
            try {
                await conn.sendMessage(from, {
                    react: {
                        text: emoji,
                        key: m.key
                    }
                });
            } catch {}
        };

        const raw = String(q || "").trim();

        const sender =
            m.sender ||
            m.key?.participant ||
            from;

        const key = from + ":" + sender;

        const sess = asSessions.get(key);

        const content = normalizeMessageContent(m.message) || m.message || {};

        const ctx =
            content.extendedTextMessage?.contextInfo ||
            content.imageMessage?.contextInfo ||
            content.videoMessage?.contextInfo ||
            content.audioMessage?.contextInfo ||
            {};

        const quoted = ctx.quotedMessage;

        const own = asDetect(content);
        const quo = asDetect(quoted);

        const ownVis = ["video", "image", "webp"].includes(own.kind);
        const quoVis = ["video", "image", "webp"].includes(quo.kind);

        const ownAud = own.kind === "audio";
        const quoAud = quo.kind === "audio";

        const prefix = m.prefix || ".";

        // CANCEL
        if (/^(batal|cancel|stop)$/i.test(raw)) {
            if (!sess) {
                return reply("⚠️ There is no active Audio Sticker session.");
            }

            asClear(key);
            await react("✅");

            return reply("✅ Audio Sticker session cancelled.");
        }

        // IMAGE SESSION + AUDIO
        if (
            sess &&
            !sess.processing &&
            (ownAud || quoAud) &&
            !ownVis &&
            !quoVis
        ) {
            const audNode = ownAud ? content : quoted;
            const audInfo = ownAud ? own : quo;

            const audId = ownAud
                ? m.key.id
                : ctx.stanzaId;

            const audPart = ownAud
                ? (m.key.participant || sender)
                : (ctx.participant || sender);

            sess.processing = true;

            await react("⏳");

            try {
                const audBuf = await asDownload(
                    conn,
                    from,
                    audNode,
                    audId,
                    audPart
                );

                if (!audBuf || !audBuf.length) {
                    throw new Error("Failed to download audio.");
                }

                const ext =
                    /ogg|opus/i.test(audInfo.mime)
                        ? "ogg"
                        : /mp4|m4a|aac/i.test(audInfo.mime)
                            ? "m4a"
                            : "mp3";

                const audioMsg = await asAudio(
                    conn,
                    audBuf,
                    ext,
                    audInfo.seconds
                );

                await asSend(
                    conn,
                    from,
                    sess.stickerBuffer,
                    sess.isAnimated,
                    audioMsg
                );

                asClear(key);

                await react("✅");

            } catch (e) {
                sess.processing = false;

                console.error("[AUDIOSTICKER SESSION]", e);

                await react("❌");

                await reply(
                    "❌ Failed to combine audio and sticker:\n" +
                    String(e.message || e).slice(0, 150)
                );
            }

            return;
        }

        // HELP
        if (!ownVis && !quoVis && !ownAud && !quoAud) {
            if (sess) {
                const rem = Math.max(
                    1,
                    Math.ceil((sess.expiresAt - Date.now()) / 1000)
                );

                return reply(
                    "⏳ AUDIO STICKER SESSION ACTIVE\n\n" +
                    "Reply to an audio file with " +
                    prefix + "audiosticker\n\n" +
                    "Time remaining: " + rem + " seconds\n" +
                    "Cancel: " + prefix + "audiosticker cancel"
                );
            }

            return reply(
                "🔊 *AUDIO STICKER GENERATOR*\n\n" +
                "*PHOTO MODE*\n" +
                "1. Reply to a photo with .audiosticker\n" +
                "2. Then reply to an audio file with .audiosticker\n\n" +
                "*VIDEO MODE*\n" +
                "Reply to a video with .audiosticker\n\n" +
                "*CUSTOM PACK*\n" +
                ".audiosticker PackName|Author\n\n" +
                "Maximum audio: 25 seconds\n" +
                "Session: 60 seconds"
            );
        }

        // AUDIO WITHOUT IMAGE
        if (!ownVis && !quoVis && (ownAud || quoAud)) {
            return reply(
                "⚠️ Reply to a photo or video with .audiosticker first."
            );
        }

        await react("⏳");

        try {
            asPatched();

            let pack = PACK;
            let author = AUTHOR;

            if (raw.includes("|")) {
                const parts = raw.split("|").map((x) => x.trim());

                if (parts[0]) pack = parts[0];
                if (parts[1]) author = parts[1];
            }

            const visNode = ownVis ? content : quoted;
            const visInfo = ownVis ? own : quo;

            const visId = ownVis
                ? m.key.id
                : ctx.stanzaId;

            const visPart = ownVis
                ? (m.key.participant || sender)
                : (ctx.participant || sender);

            const isVideo = visInfo.kind === "video";

            if (isVideo && visInfo.seconds > AS_MAX) {
                await react("❌");

                return reply(
                    "⚠️ Maximum video duration is 25 seconds."
                );
            }

            if (visInfo.kind === "webp") {
                return reply(
                    "⚠️ Please use a normal photo or video instead of an existing sticker."
                );
            }

            const visData = await asDownload(
                conn,
                from,
                visNode,
                visId,
                visPart
            );

            if (!visData || !visData.length) {
                throw new Error("Failed to download photo/video.");
            }

            const stickerBuf = await asSticker(
                visData,
                visInfo.kind,
                pack,
                author
            );

            const animated = isVideo || asIsAnim(stickerBuf);

            // VIDEO + ORIGINAL AUDIO
            if (isVideo) {
                const audioMsg = await asAudio(
                    conn,
                    visData,
                    "mp4",
                    visInfo.seconds
                );

                await asSend(
                    conn,
                    from,
                    stickerBuf,
                    true,
                    audioMsg
                );

                asClear(key);
                await react("✅");

                return;
            }

            // IMAGE SESSION
            asClear(key);

            const timer = setTimeout(() => {
                if (asSessions.has(key)) {
                    asClear(key);

                    conn.sendMessage(from, {
                        text:
                            "⏰ Audio Sticker session expired.\n" +
                            "Please send the photo again."
                    }).catch(() => {});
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

            await react("✅");

            return reply(
                "🔊 *AUDIO STICKER SESSION ACTIVATED*\n\n" +
                "Pack: " + pack + "\n" +
                "Author: " + author + "\n" +
                "Type: Static Image\n" +
                "Maximum Audio: 25 seconds\n" +
                "Session: 60 seconds\n\n" +
                "*NEXT STEP*\n" +
                "Reply to an MP3 / Voice Note with .audiosticker\n\n" +
                "Cancel: .audiosticker cancel"
            );

        } catch (e) {
            console.error("[AUDIOSTICKER ERROR]", e);

            await react("❌");

            return reply(
                "❌ Failed to process media:\n\n" +
                String(e.message || e).slice(0, 180)
            );
        }
    }
);
