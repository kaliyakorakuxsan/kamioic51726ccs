const { cmd } = require("../command");
const baileys = require("@whiskeysockets/baileys");
const {
    downloadMediaMessage,
    prepareWAMessageMedia,
    normalizeMessageContent
} = baileys;

const { execFile } = require("child_process");
const { randomBytes } = require("crypto");
const os = require("os");
const fs = require("fs/promises");
const path = require("path");

const ffmpegPath = require("@ffmpeg-installer/ffmpeg").path;

if (!global.asSessions) global.asSessions = new Map();
const sessions = global.asSessions;

const MAX_SECONDS = 25;
const SESSION_TIME = 60;

function runFFmpeg(args) {
    return new Promise((resolve, reject) => {
        execFile(ffmpegPath, args, {
            timeout: 120000,
            maxBuffer: 10 * 1024 * 1024
        }, (err, stdout, stderr) => {
            if (err) {
                err.stderr = stderr;
                return reject(err);
            }
            resolve({ stdout, stderr });
        });
    });
}

function clearSession(key) {
    const session = sessions.get(key);
    if (session?.timer) clearTimeout(session.timer);
    sessions.delete(key);
}

function detectMedia(message) {
    if (!message) {
        return { kind: null, mime: "", seconds: 0 };
    }

    let current = normalizeMessageContent(message) || message;

    for (let i = 0; i < 6; i++) {
        const next =
            current?.ephemeralMessage?.message ||
            current?.viewOnceMessageV2?.message ||
            current?.viewOnceMessage?.message ||
            current?.documentWithCaptionMessage?.message;

        if (!next) break;
        current = next;
    }

    const type = Object.keys(current).find(k =>
        /imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)
    );

    if (!type) return { kind: null, mime: "", seconds: 0 };

    const obj = current[type] || {};
    const mime = String(obj.mimetype || "").toLowerCase();
    const seconds = Number(obj.seconds || 0);

    if (/video/i.test(mime) || /videoMessage/i.test(type))
        return { kind: "video", mime: mime || "video/mp4", seconds };

    if (/webp/i.test(mime) || /stickerMessage/i.test(type))
        return { kind: "webp", mime: "image/webp", seconds };

    if (/image/i.test(mime) || /imageMessage/i.test(type))
        return { kind: "image", mime: mime || "image/jpeg", seconds: 0 };

    if (/audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime) || /audioMessage/i.test(type))
        return { kind: "audio", mime: mime || "audio/mpeg", seconds };

    return { kind: null, mime: "", seconds: 0 };
}

function getExif(pack, author) {
    const json = {
        "sticker-pack-id": "com.ranumitha.audiosticker",
        "sticker-pack-name": String(pack),
        "sticker-pack-publisher": String(author),
        emojis: ["🔊"]
    };

    const head = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);

    const data = Buffer.from(JSON.stringify(json));
    const exif = Buffer.concat([head, data]);
    exif.writeUIntLE(data.length, 14, 4);
    return exif;
}

function addExif(webp, exif) {
    if (
        !Buffer.isBuffer(webp) ||
        webp.toString("ascii", 0, 4) !== "RIFF" ||
        webp.toString("ascii", 8, 12) !== "WEBP"
    ) return webp;

    const chunks = [];
    let offset = 12;
    let hasVP8X = false;

    while (offset + 8 <= webp.length) {
        const id = webp.toString("ascii", offset, offset + 4);
        const size = webp.readUInt32LE(offset + 4);
        const end = offset + 8 + size + (size % 2);

        if (end > webp.length) break;

        if (id === "VP8X") hasVP8X = true;
        if (id !== "EXIF") chunks.push(webp.subarray(offset, end));

        offset = end;
    }

    if (!hasVP8X) {
        const vp8x = Buffer.alloc(18);
        vp8x.write("VP8X", 0, 4);
        vp8x.writeUInt32LE(10, 4);
        vp8x[8] = 0x08;
        vp8x.writeUIntLE(511, 12, 3);
        vp8x.writeUIntLE(511, 15, 3);
        chunks.unshift(vp8x);
    } else {
        for (const chunk of chunks) {
            if (chunk.toString("ascii", 0, 4) === "VP8X") {
                chunk[8] |= 0x08;
                break;
            }
        }
    }

    const header = Buffer.alloc(8);
    header.write("EXIF", 0, 4);
    header.writeUInt32LE(exif.length, 4);

    const padding = exif.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
    const body = Buffer.concat([
        ...chunks,
        header,
        exif,
        padding
    ]);

    const result = Buffer.alloc(12);
    result.write("RIFF", 0, 4);
    result.writeUInt32LE(body.length + 4, 4);
    result.write("WEBP", 8, 4);

    return Buffer.concat([result, body]);
}

function isAnimated(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 22) return false;
    if (buf.includes(Buffer.from("ANIM"))) return true;

    return (
        buf.toString("ascii", 12, 16) === "VP8X" &&
        (buf[20] & 0x02) !== 0
    );
}

async function convertSticker(buffer, kind, pack, author) {
    const id = randomBytes(6).toString("hex");
    const input = path.join(os.tmpdir(), `as_${id}.${kind === "video" ? "mp4" : "jpg"}`);
    const output = path.join(os.tmpdir(), `as_${id}.webp`);

    try {
        await fs.writeFile(input, buffer);

        const filters = kind === "video"
            ? "fps=10,scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,setsar=1"
            : "scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,setsar=1";

        await runFFmpeg([
            "-y", "-i", input,
            "-t", "10",
            "-vf", filters,
            "-c:v", "libwebp",
            "-lossless", "0",
            "-q:v", "75",
            "-compression_level", "6",
            "-loop", "0",
            "-an",
            output
        ]);

        let result = await fs.readFile(output);

        if (kind === "video" && !isAnimated(result)) {
            throw new Error("Animated WebP conversion failed.");
        }

        return addExif(result, getExif(pack, author));
    } finally {
        await fs.unlink(input).catch(() => {});
        await fs.unlink(output).catch(() => {});
    }
}

function getDuration(stderr) {
    const matches = [...String(stderr).matchAll(
        /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g
    )];

    if (!matches.length) return 0;

    const last = matches[matches.length - 1];
    return Number(last[1]) * 3600 +
        Number(last[2]) * 60 +
        Number(last[3]);
}

async function makeAudio(buffer, ext, fallback = 5) {
    const id = randomBytes(6).toString("hex");
    const input = path.join(os.tmpdir(), `aud_${id}.${ext}`);
    const output = path.join(os.tmpdir(), `aud_${id}.ogg`);

    try {
        await fs.writeFile(input, buffer);

        const { stderr } = await runFFmpeg([
            "-y", "-i", input,
            "-vn", "-map", "0:a:0",
            "-t", String(MAX_SECONDS),
            "-af", "aresample=48000:async=1:first_pts=0",
            "-c:a", "libopus",
            "-b:a", "48k",
            "-vbr", "on",
            "-ac", "1",
            "-ar", "48000",
            "-application", "audio",
            "-f", "ogg",
            output
        ]);

        const ogg = await fs.readFile(output);

        if (!ogg || ogg.length < 200) {
            throw new Error("Audio output too short.");
        }

        return {
            buffer: ogg,
            seconds: Math.max(
                1,
                Math.min(MAX_SECONDS, Math.round(getDuration(stderr) || fallback))
            )
        };
    } finally {
        await fs.unlink(input).catch(() => {});
        await fs.unlink(output).catch(() => {});
    }
}

async function downloadMedia(sock, message, from, participant) {
    return downloadMediaMessage(
        {
            key: message.key,
            message: message.message
        },
        "buffer",
        {},
        {
            logger: undefined,
            reuploadRequest: sock.updateMediaMessage
        }
    );
}

async function sendAudioSticker(sock, from, sticker, audio, animated) {
    const prepared = await prepareWAMessageMedia(
        {
            sticker,
            isAnimated: animated
        },
        {
            upload: sock.waUploadToServer
        }
    );

    // Standard Baileys does not expose a documented audio-sticker
    // message type. Do not silently send an invalid custom protobuf.
    if (!prepared.stickerMessage) {
        throw new Error("Sticker preparation failed.");
    }

    throw new Error(
        "Your Baileys build needs a compatible audioStickerMessage protobuf implementation."
    );
}

cmd({
    pattern: "audiosticker",
    alias: ["as", "tovn", "audio2sticker", "audiotosticker"],
    desc: "Create audio sticker from media",
    category: "tools",
    filename: __filename
}, async (conn, m, store, { from, q, reply }) => {

    const react = async emoji => {
        try {
            await conn.sendMessage(from, {
                react: { text: emoji, key: m.key }
            });
        } catch {}
    };

    const raw = String(q || "").trim();
    const sender = m.key.participant || m.key.remoteJid;
    const sessionKey = `${from}:${sender}`;

    if (/^(cancel|stop|batal)$/i.test(raw)) {
        if (!sessions.has(sessionKey)) {
            return reply("⚠️ No active Audio Sticker session.");
        }

        clearSession(sessionKey);
        await react("✅");
        return reply("✅ Session cancelled.");
    }

    const context =
        m.message?.extendedTextMessage?.contextInfo ||
        m.message?.imageMessage?.contextInfo ||
        m.message?.videoMessage?.contextInfo ||
        {};

    const quotedMessage = context.quotedMessage;
    const own = detectMedia(m.message);
    const quoted = detectMedia(quotedMessage);

    const ownVisual = ["image", "video", "webp"].includes(own.kind);
    const quotedVisual = ["image", "video", "webp"].includes(quoted.kind);
    const ownAudio = own.kind === "audio";
    const quotedAudio = quoted.kind === "audio";

    const session = sessions.get(sessionKey);

    if (
        session &&
        !session.processing &&
        (ownAudio || quotedAudio)
    ) {
        const audioNode = ownAudio ? m.message : quotedMessage;
        const info = ownAudio ? own : quoted;

        try {
            session.processing = true;
            await react("⏳");

            const buffer = await downloadMediaMessage(
                {
                    key: ownAudio ? m.key : {
                        remoteJid: from,
                        id: context.stanzaId,
                        participant: context.participant
                    },
                    message: audioNode
                },
                "buffer",
                {}
            );

            const ext = /ogg|opus/i.test(info.mime)
                ? "ogg"
                : /m4a|aac|mp4/i.test(info.mime)
                    ? "m4a"
                    : "mp3";

            const audio = await makeAudio(buffer, ext, info.seconds);

            await sendAudioSticker(
                conn,
                from,
                session.sticker,
                audio,
                session.animated
            );

            clearSession(sessionKey);
            await react("✅");

        } catch (error) {
            session.processing = false;
            console.error("[AUDIOSTICKER]", error);
            await react("❌");
            await reply("❌ " + String(error.message).slice(0, 150));
        }

        return;
    }

    if (!ownVisual && !quotedVisual) {
        return reply(
            "✦ *AUDIO STICKER GENERATOR* ✦\n\n" +
            "Reply to a photo with .audiosticker\n" +
            "Then reply to an MP3 / Voice Note within 60 seconds.\n\n" +
            "Video: Reply to a video with .audiosticker\n" +
            "Cancel: .audiosticker cancel\n\n" +
            "Custom pack: .audiosticker PackName|Author"
        );
    }

    let pack = "SILENT TECH";
    let author = "SILENT MD";

    if (raw.includes("|")) {
        const parts = raw.split("|").map(x => x.trim());
        if (parts[0]) pack = parts[0];
        if (parts[1]) author = parts[1];
    }

    const visualNode = ownVisual ? m.message : quotedMessage;
    const visualInfo = ownVisual ? own : quoted;

    try {
        await react("⏳");

        if (visualInfo.kind === "video" && visualInfo.seconds > MAX_SECONDS) {
            await react("❌");
            return reply("⚠️ Maximum video duration is 25 seconds.");
        }

        const buffer = await downloadMediaMessage(
            {
                key: ownVisual ? m.key : {
                    remoteJid: from,
                    id: context.stanzaId,
                    participant: context.participant
                },
                message: visualNode
            },
            "buffer",
            {}
        );

        if (!buffer?.length) {
            throw new Error("Media download failed.");
        }

        const sticker = await convertSticker(
            buffer,
            visualInfo.kind,
            pack,
            author
        );

        const animated =
            visualInfo.kind === "video" || isAnimated(sticker);

        if (visualInfo.kind === "video") {
            return reply(
                "⚠️ Video sticker conversion completed, but automatic audio-sticker sending requires the matching custom Baileys protobuf implementation."
            );
        }

        const timer = setTimeout(() => {
            clearSession(sessionKey);
            conn.sendMessage(from, {
                text: "⏰ Audio Sticker session expired. Send the photo again."
            }).catch(() => {});
        }, SESSION_TIME * 1000);

        sessions.set(sessionKey, {
            sticker,
            animated,
            pack,
            author,
            processing: false,
            timer
        });

        await react("✅");

        return reply(
            "✦ *AUDIO STICKER SESSION ACTIVATED* ✦\n\n" +
            `◦ Pack: ${pack}\n` +
            `◦ Author: ${author}\n` +
            `◦ Type: ${animated ? "Animated" : "Static Image"}\n` +
            "◦ Max audio: 25 seconds\n" +
            "◦ Session: 60 seconds\n\n" +
            "Reply to an MP3 / Voice Note with .audiosticker"
        );

    } catch (error) {
        console.error("[AUDIOSTICKER ERROR]", error);
        await react("❌");
        return reply(
            "❌ Failed: " + String(error.message).slice(0, 150)
        );
    }
});
