const {
    isJidGroup,
    jidNormalizedUser,
    downloadContentFromMessage
} = require('@whiskeysockets/baileys');

const { loadMessage, getAnti } = require('../data');

async function unwrapMessage(message) {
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
        } else {
            break;
        }
    }

    return msg;
}

async function downloadDeletedMedia(media, type) {
    const stream = await downloadContentFromMessage(
        media,
        type
    );

    const chunks = [];

    for await (const chunk of stream) {
        chunks.push(chunk);
    }

    return Buffer.concat(chunks);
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
            console.log('[ANTIDELETE] Original message not found:', update.key.id);
            return;
        }

        const mek = saved.message;

        if (mek.key?.fromMe) return;

        const originalJid = mek.key?.remoteJid || saved.jid;
        if (!originalJid) return;

        const isGroup = isJidGroup(originalJid);

        const senderJid =
            mek.key?.participant ||
            mek.key?.remoteJid ||
            '';

        const deleterJid =
            update.key?.participant ||
            update.key?.remoteJid ||
            '';

        const groupMetadata = isGroup
            ? await conn.groupMetadata(originalJid).catch(() => null)
            : null;

        const deleteInfo = isGroup
            ? `🤖 *RANUMITHA-X-MD ANTIDELETE*\n\n` +
              `👤 *SENDER:* @${senderJid.split('@')[0]}\n` +
              `👥 *GROUP:* ${groupMetadata?.subject || 'Unknown Group'}\n` +
              `🗑️ *DELETED BY:* @${deleterJid.split('@')[0]}`
            : `🤖 *RANUMITHA-X-MD ANTIDELETE*\n\n` +
              `👤 *SENDER:* @${senderJid.split('@')[0]}`;

        const target = jidNormalizedUser(conn.user.id);
        const content = await unwrapMessage(mek.message);

        if (!content) return;

        const type = Object.keys(content).find(key =>
            [
                'conversation',
                'extendedTextMessage',
                'imageMessage',
                'videoMessage',
                'audioMessage',
                'documentMessage',
                'stickerMessage'
            ].includes(key)
        );

        if (!type) {
            console.log('[ANTIDELETE] Unsupported message type:', Object.keys(content));
            return;
        }

        const mentions = [senderJid, deleterJid].filter(jid =>
            jid && jid.includes('@')
        );

        if (type === 'conversation') {
            await conn.sendMessage(target, {
                text: `${deleteInfo}\n\n⭕ *DELETED MESSAGE:*\n${content.conversation}`,
                mentions
            });
        }

        else if (type === 'extendedTextMessage') {
            await conn.sendMessage(target, {
                text: `${deleteInfo}\n\n⭕ *DELETED MESSAGE:*\n${content.extendedTextMessage.text || 'No text'}`,
                mentions
            });
        }

        else {
            const media = content[type];

            const mediaTypes = {
                imageMessage: 'image',
                videoMessage: 'video',
                audioMessage: 'audio',
                documentMessage: 'document',
                stickerMessage: 'sticker'
            };

            const mediaType = mediaTypes[type];

            const buffer = await downloadDeletedMedia(
                media,
                mediaType
            );

            if (!buffer || buffer.length === 0) {
                throw new Error('Downloaded media is empty');
            }

            if (type === 'imageMessage') {
                await conn.sendMessage(target, {
                    image: buffer,
                    caption: `${deleteInfo}\n\n${media.caption || ''}`,
                    mentions
                });
            }

            else if (type === 'videoMessage') {
                await conn.sendMessage(target, {
                    video: buffer,
                    caption: `${deleteInfo}\n\n${media.caption || ''}`,
                    mimetype: media.mimetype || 'video/mp4',
                    mentions
                });
            }

            else if (type === 'audioMessage') {
                await conn.sendMessage(target, {
                    audio: buffer,
                    mimetype: media.mimetype || 'audio/ogg; codecs=opus',
                    ptt: media.ptt || false
                });
            }

            else if (type === 'documentMessage') {
                await conn.sendMessage(target, {
                    document: buffer,
                    mimetype: media.mimetype || 'application/octet-stream',
                    fileName: media.fileName || 'deleted-file'
                });
            }

            else if (type === 'stickerMessage') {
                await conn.sendMessage(target, {
                    sticker: buffer
                });
            }
        }

        console.log('[ANTIDELETE] Recovered:', update.key.id);

    } catch (error) {
        console.error('[ANTIDELETE ERROR]', error);
    }
};

module.exports = {
    AntiDelete
};
