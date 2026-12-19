const {
    isJidGroup,
    jidNormalizedUser,
    downloadContentFromMessage
} = require('@whiskeysockets/baileys');

const { loadMessage, getAnti } = require('../data');

const MEDIA_LIMIT = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT = 60000;

function withTimeout(promise, ms, label) {
    let timer;

    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(
                () => reject(new Error(label + ' timeout')),
                ms
            );
        })
    ]).finally(() => clearTimeout(timer));
}

function unwrapMessage(message) {
    let msg = message;

    while (msg) {
        if (msg.ephemeralMessage?.message) {
            msg = msg.ephemeralMessage.message;
        } else if (msg.viewOnceMessage?.message) {
            msg = msg.viewOnceMessage.message;
        } else if (msg.viewOnceMessageV2?.message) {
            msg = msg.viewOnceMessageV2.message;
        } else if (msg.viewOnceMessageV2Extension?.message) {
            msg = msg.viewOnceMessageV2Extension.message;
        } else if (msg.documentWithCaptionMessage?.message) {
            msg = msg.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }

    return msg;
}

async function downloadDeletedMedia(media, type) {
    const stream = await downloadContentFromMessage(media, type);
    const iterator = stream[Symbol.asyncIterator]();

    const chunks = [];
    let totalSize = 0;
    const startTime = Date.now();

    while (true) {
        const remaining = DOWNLOAD_TIMEOUT - (Date.now() - startTime);

        if (remaining <= 0) {
            throw new Error('Media download timeout');
        }

        const result = await withTimeout(
            iterator.next(),
            remaining,
            'Media download'
        );

        if (result.done) break;

        const chunk = Buffer.from(result.value);
        totalSize += chunk.length;

        if (totalSize > MEDIA_LIMIT) {
            throw new Error('Media exceeds 100MB limit');
        }

        chunks.push(chunk);
    }

    return Buffer.concat(chunks, totalSize);
}

const AntiDelete = async (conn, update) => {
    try {
        if (!update?.key?.id) return;
        if (update.update?.message !== null) return;
        if (!(await getAnti())) return;

        const saved = await loadMessage(
            update.key.id,
            update.key.remoteJid
        );

        if (!saved?.message) {
            console.log('[ANTIDELETE] Message not found:', update.key.id);
            return;
        }

        const mek = saved.message;

        // Do not skip fromMe messages.
        // This allows your own group messages to be recovered.

        const originalJid = mek.key?.remoteJid || saved.jid;
        if (!originalJid) return;

        const isGroup = isJidGroup(originalJid);

        const senderJid =
            mek.key?.participant ||
            (mek.key?.fromMe ? conn.user.id : originalJid) ||
            '';

        const deleterJid =
            update.key?.participant ||
            update.key?.remoteJid ||
            '';

        let groupName = 'Unknown Group';

        if (isGroup) {
            try {
                const metadata = await withTimeout(
                    conn.groupMetadata(originalJid),
                    8000,
                    'Group metadata'
                );

                groupName = metadata?.subject || groupName;
            } catch (error) {
                console.log('[ANTIDELETE] Group metadata unavailable');
            }
        }

        const deleteInfo = isGroup
            ? `🤖 *RANUMITHA-X-MD ANTIDELETE*\n\n` +
              `👤 *SENDER:* @${senderJid.split('@')[0]}\n` +
              `👥 *GROUP:* ${groupName}\n` +
              `🗑️ *DELETED BY:* @${deleterJid.split('@')[0]}`
            : `🤖 *RANUMITHA-X-MD ANTIDELETE*\n\n` +
              `👤 *SENDER:* @${senderJid.split('@')[0]}`;

        const target = jidNormalizedUser(conn.user.id);
        const content = unwrapMessage(mek.message);

        if (!content) return;

        const supportedTypes = [
            'conversation',
            'extendedTextMessage',
            'imageMessage',
            'videoMessage',
            'ptvMessage',
            'audioMessage',
            'documentMessage',
            'stickerMessage'
        ];

        const type = supportedTypes.find(key =>
            Object.prototype.hasOwnProperty.call(content, key)
        );

        if (!type) {
            console.log(
                '[ANTIDELETE] Unsupported type:',
                Object.keys(content)
            );
            return;
        }

        const mentions = [
            senderJid,
            deleterJid
        ].filter(jid =>
            jid && jid.includes('@')
        );

        let sendContent;

        // TEXT
        if (type === 'conversation') {
            sendContent = {
                text: `${deleteInfo}\n\n⭕ *DELETED MESSAGE:*\n${content.conversation}`,
                mentions
            };
        }

        else if (type === 'extendedTextMessage') {
            sendContent = {
                text: `${deleteInfo}\n\n⭕ *DELETED MESSAGE:*\n${content.extendedTextMessage.text || 'No text'}`,
                mentions
            };
        }

        // MEDIA
        else {
            const media = content[type];

            const mediaTypes = {
                imageMessage: 'image',
                videoMessage: 'video',
                ptvMessage: 'video',
                audioMessage: 'audio',
                documentMessage: 'document',
                stickerMessage: 'sticker'
            };

            const mediaType = mediaTypes[type];

            const buffer = await downloadDeletedMedia(
                media,
                mediaType
            );

            if (!buffer?.length) {
                throw new Error('Downloaded media is empty');
            }

            const caption =
                `${deleteInfo}\n\n${media.caption || ''}`;

            if (type === 'imageMessage') {
                sendContent = {
                    image: buffer,
                    caption,
                    mentions
                };
            }

            else if (
                type === 'videoMessage' ||
                type === 'ptvMessage'
            ) {
                sendContent = {
                    video: buffer,
                    mimetype: media.mimetype || 'video/mp4',
                    caption: type === 'ptvMessage'
                        ? `${deleteInfo}\n\n🎥 *DELETED VIDEO NOTE*`
                        : caption,
                    mentions
                };
            }

            else if (type === 'audioMessage') {
                sendContent = {
                    audio: buffer,
                    mimetype: media.mimetype || 'audio/ogg; codecs=opus',
                    ptt: media.ptt || false
                };
            }

            else if (type === 'documentMessage') {
                sendContent = {
                    document: buffer,
                    mimetype: media.mimetype || 'application/octet-stream',
                    fileName: media.fileName || 'deleted-file',
                    caption,
                    mentions
                };
            }

            else if (type === 'stickerMessage') {
                sendContent = {
                    sticker: buffer
                };
            }
        }

        await withTimeout(
            conn.sendMessage(target, sendContent),
            20000,
            'Sending recovered message'
        );

        console.log('[ANTIDELETE] Recovered:', update.key.id);

    } catch (error) {
        console.error(
            '[ANTIDELETE ERROR]',
            update?.key?.id,
            error.message || error
        );
    }
};

module.exports = {
    AntiDelete
};
