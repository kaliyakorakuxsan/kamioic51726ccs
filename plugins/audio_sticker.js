const { cmd } = require("../command");
const {
    downloadMediaMessage,
    normalizeMessageContent
} = require("@whiskeysockets/baileys");

const { Jimp } = require("jimp");
const ffmpeg = require("@ffmpeg-installer/ffmpeg");
const ffprobe = require("ffprobe-static");

const fs = require("fs/promises");
const path = require("path");
const os = require("os");

// --------------------------------------------------
// SETTINGS
// --------------------------------------------------

const PACK_NAME = "RANUMITHA-X-MD";
const PUBLISHER = "HIRUKA RANUMITHA";
const STICKER_EMOJI = ["🔊"];

const SESSION_TIME = 60 * 1000;

// Make FFmpeg and FFprobe available through PATH
if (ffmpeg?.path) {
    process.env.PATH =
        path.dirname(ffmpeg.path) + path.delimiter + process.env.PATH;
}

if (ffprobe?.path) {
    process.env.PATH =
        path.dirname(ffprobe.path) + path.delimiter + process.env.PATH;
}

// Store pending image sessions
if (!global.audioStickerSessions) {
    global.audioStickerSessions = new Map();
}

const sessions = global.audioStickerSessions;

// Prevent duplicate event listeners
if (!global.audioStickerListeners) {
    global.audioStickerListeners = new WeakSet();
}

// Load ESM package from CommonJS
let soundStickerModule;

async function getSoundSticker() {
    if (!soundStickerModule) {
        soundStickerModule = await import("wa-sound-sticker");
    }

    return soundStickerModule.sendSoundSticker;
}

// --------------------------------------------------
// TEMP FILE HELPERS
// --------------------------------------------------

async function createTempFolder() {
    return fs.mkdtemp(
        path.join(os.tmpdir(), "ranu-audiosticker-")
    );
}

async function removeFolder(folder) {
    if (!folder) return;

    await fs.rm(folder, {
        recursive: true,
        force: true
    }).catch(() => {});
}

// --------------------------------------------------
// MEDIA HELPERS
// --------------------------------------------------

function getQuotedMedia(quoted) {
    if (!quoted) return null;

    const msg = quoted.msg || quoted.message || {};

    const mime =
        msg.mimetype ||
        quoted.mimetype ||
        "";

    const type =
        quoted.mtype ||
        quoted.type ||
        "";

    return {
        msg,
        mime: mime.toLowerCase(),
        type: String(type).toLowerCase()
    };
}

function getExtension(mime, fallback = "bin") {
    const extensions = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "video/mp4": "mp4",
        "video/quicktime": "mov",
        "video/webm": "webm",
        "audio/mpeg": "mp3",
        "audio/mp3": "mp3",
        "audio/ogg": "ogg",
        "audio/opus": "opus",
        "audio/mp4": "m4a",
        "audio/aac": "aac",
        "audio/wav": "wav"
    };

    return extensions[mime] || fallback;
}

async function downloadQuotedMedia(quoted, conn) {
    if (typeof quoted?.download === "function") {
        const buffer = await quoted.download();

        if (Buffer.isBuffer(buffer)) {
            return buffer;
        }
    }

    const raw = quoted?.fakeObj;

    if (raw?.message) {
        return downloadMediaMessage(
            raw,
            "buffer",
            {},
            {
                logger: conn.logger,
                reuploadRequest: conn.updateMediaMessage
            }
        );
    }

    throw new Error(
        "Media download failed. Please reply directly to the media."
    );
}

// --------------------------------------------------
// DEFAULT AUDIO COVER
// --------------------------------------------------

async function createDefaultCover(folder) {
    const coverPath = path.join(folder, "audio-cover.png");

    const image = new Jimp({
        width: 512,
        height: 512,
        color: 0xff202020
    });

    await image.write(coverPath);

    return coverPath;
}

// --------------------------------------------------
// SEND SOUND STICKER
// --------------------------------------------------

async function sendSticker(
    conn,
    jid,
    filePath,
    options = {}
) {
    const sendSoundSticker = await getSoundSticker();

    const settings = {
        filePath,
        packName: PACK_NAME,
        publisher: PUBLISHER,
        emojis: STICKER_EMOJI,
        fit: "cover",
        ...options
    };

    return sendSoundSticker(conn, jid, settings);
}

// --------------------------------------------------
// IMAGE + AUDIO SESSION LISTENER
// --------------------------------------------------

function installAudioListener(conn) {
    if (global.audioStickerListeners.has(conn)) {
        return;
    }

    global.audioStickerListeners.add(conn);

    conn.ev.on("messages.upsert", async ({ messages }) => {
        for (const message of messages || []) {
            try {
                if (!message?.message || message.key?.fromMe) {
                    continue;
                }

                const jid = message.key?.remoteJid;

                if (!jid) continue;

                const session = sessions.get(jid);

                if (!session) continue;

                const content = normalizeMessageContent(
                    message.message
                ) || {};

                const media =
                    content.audioMessage ||
                    content.documentMessage;

                if (!media) continue;

                const mime = String(
                    media.mimetype || ""
                ).toLowerCase();

                const isAudio =
                    content.audioMessage ||
                    mime.startsWith("audio/");

                if (!isAudio) continue;

                sessions.delete(jid);

                clearTimeout(session.timeout);

                const audioBuffer = await downloadMediaMessage(
                    message,
                    "buffer",
                    {},
                    {
                        logger: conn.logger,
                        reuploadRequest: conn.updateMediaMessage
                    }
                );

                const audioPath = path.join(
                    session.folder,
                    "sound-audio"
                );

                await fs.writeFile(audioPath, audioBuffer);

                await sendSticker(
                    conn,
                    jid,
                    session.imagePath,
                    {
                        audioPath
                    }
                );

                await conn.sendMessage(jid, {
                    text: "✅ Sound Sticker sent successfully!"
                });

            } catch (error) {
                console.error(
                    "AUDIO STICKER ERROR:",
                    error
                );

                const jid = message.key?.remoteJid;

                if (jid) {
                    await conn.sendMessage(jid, {
                        text:
                            "❌ Sound Sticker send failed.\n\n" +
                            (error.message || "Unknown error")
                    }).catch(() => {});
                }

            } finally {
                const jid = message.key?.remoteJid;
                const session = jid && sessions.get(jid);

                // Remove expired or completed session files
                if (session && session.folder) {
                    await removeFolder(session.folder);
                }
            }
        }
    });
}

// --------------------------------------------------
// MAIN COMMAND
// --------------------------------------------------

cmd(
    {
        pattern: "audiosticker",
        alias: [
            "as",
            "tovn",
            "audio2sticker",
            "audiotosticker"
        ],
        desc: "Create WhatsApp Sound Stickers",
        category: "sticker",
        filename: __filename
    },

    async (conn, m, store, { from, reply }) => {
        let folder;

        try {
            const quoted = m.quoted;

            if (!quoted) {
                return reply(
                    "❌ Please reply to an image, video or audio file.\n\n" +
                    "Image + Audio:\n" +
                    "1. Reply to an image with .audiosticker\n" +
                    "2. Send an audio file\n\n" +
                    "Video:\n" +
                    "Reply to a video with .audiosticker\n\n" +
                    "Audio:\n" +
                    "Reply to an audio file with .audiosticker"
                );
            }

            const mediaInfo = getQuotedMedia(quoted);
            const mime = mediaInfo?.mime || "";

            if (!mime) {
                return reply(
                    "❌ Could not detect media type. Please reply directly to the media."
                );
            }

            folder = await createTempFolder();

            // ------------------------------------------
            // VIDEO -> SOUND STICKER
            // ------------------------------------------

            if (mime.startsWith("video/")) {
                await reply(
                    "⏳ Creating Sound Sticker from video..."
                );

                const buffer = await downloadQuotedMedia(
                    quoted,
                    conn
                );

                const videoPath = path.join(
                    folder,
                    "video." + getExtension(mime, "mp4")
                );

                await fs.writeFile(videoPath, buffer);

                await sendSticker(
                    conn,
                    from,
                    videoPath,
                    {
                        useVideoAudio: true
                    }
                );

                await reply(
                    "✅ Video Sound Sticker sent successfully!"
                );

                return;
            }

            // ------------------------------------------
            // IMAGE -> WAIT FOR AUDIO
            // ------------------------------------------

            if (mime.startsWith("image/")) {
                const buffer = await downloadQuotedMedia(
                    quoted,
                    conn
                );

                const imagePath = path.join(
                    folder,
                    "image." + getExtension(mime, "jpg")
                );

                await fs.writeFile(imagePath, buffer);

                // Remove previous session
                const oldSession = sessions.get(from);

                if (oldSession) {
                    clearTimeout(oldSession.timeout);
                    await removeFolder(oldSession.folder);
                }

                const timeout = setTimeout(async () => {
                    const current = sessions.get(from);

                    if (current?.folder === folder) {
                        sessions.delete(from);
                        await removeFolder(folder);
                        await conn.sendMessage(from, {
                            text: "⌛ Audio Sticker session expired. Try again."
                        }).catch(() => {});
                    }
                }, SESSION_TIME);

                sessions.set(from, {
                    imagePath,
                    folder,
                    timeout
                });

                installAudioListener(conn);

                await reply(
                    "✅ Image received!\n\n" +
                    "🎵 Now send or reply with an audio file within 60 seconds.\n\n" +
                    "Your Sound Sticker will be created automatically."
                );

                return;
            }

            // ------------------------------------------
            // AUDIO -> DEFAULT COVER + AUDIO
            // ------------------------------------------

            if (
                mime.startsWith("audio/") ||
                mediaInfo.type.includes("audio")
            ) {
                await reply(
                    "⏳ Creating Sound Sticker from audio..."
                );

                const buffer = await downloadQuotedMedia(
                    quoted,
                    conn
                );

                const audioPath = path.join(
                    folder,
                    "audio." + getExtension(mime, "mp3")
                );

                await fs.writeFile(audioPath, buffer);

                const coverPath = await createDefaultCover(
                    folder
                );

                await sendSticker(
                    conn,
                    from,
                    coverPath,
                    {
                        audioPath
                    }
                );

                await reply(
                    "✅ Audio Sound Sticker sent successfully!"
                );

                return;
            }

            await reply(
                "❌ Unsupported media type. Please use an image, video or audio file."
            );

        } catch (error) {
            console.error(
                "AUDIO STICKER COMMAND ERROR:",
                error
            );

            await reply(
                "❌ Sound Sticker failed!\n\n" +
                (error.message || "Unknown error")
            );

        } finally {
            // Image sessions keep their folder until audio arrives
            if (folder && !sessions.has(from)) {
                await removeFolder(folder);
            }
        }
    }
);
