const { isJidGroup,jidNormalizedUser } = require('@whiskeysockets/baileys');
const { loadMessage, getAnti } = require('../data');

const DeletedText = async (conn, mek, jid, deleteInfo) => {
    const messageContent =
        mek.message?.conversation ||
        mek.message?.extendedTextMessage?.text ||
        'Unknown content';

    await conn.sendMessage(jid, {
        text: `${deleteInfo}\n\n⭕ *DELETED MESSAGE:*\n${messageContent}`
    });
};

const DeletedMedia = async (conn, mek, jid, deleteInfo) => {
    const message = mek.message;
    if (!message) return;

    const type = Object.keys(message)[0];

    await conn.sendMessage(jid, {
        text: `${deleteInfo}\n\n📎 *Deleted media type:* ${type}`
    });

    // Original media can only be recovered if its
    // message content and downloadable media are still available.
    const mediaTypes = [
        'imageMessage',
        'videoMessage',
        'audioMessage',
        'documentMessage',
        'stickerMessage'
    ];

    if (!mediaTypes.includes(type)) return;

    try {
        const media = message[type];

        const content = {
            caption: media.caption || '',
            mimetype: media.mimetype
        };

        if (type === 'imageMessage') {
            const buffer = await conn.downloadMediaMessage(mek);
            await conn.sendMessage(jid, {
                image: buffer,
                caption: `${deleteInfo}\n\n${content.caption}`
            });
        } else if (type === 'videoMessage') {
            const buffer = await conn.downloadMediaMessage(mek);
            await conn.sendMessage(jid, {
                video: buffer,
                caption: `${deleteInfo}\n\n${content.caption}`
            });
        } else if (type === 'audioMessage') {
            const buffer = await conn.downloadMediaMessage(mek);
            await conn.sendMessage(jid, {
                audio: buffer,
                mimetype: media.mimetype || 'audio/mpeg',
                ptt: media.ptt || false
            });
        } else if (type === 'documentMessage') {
            const buffer = await conn.downloadMediaMessage(mek);
            await conn.sendMessage(jid, {
                document: buffer,
                mimetype: media.mimetype || 'application/octet-stream',
                fileName: media.fileName || 'deleted-file'
            });
        } else if (type === 'stickerMessage') {
            const buffer = await conn.downloadMediaMessage(mek);
            await conn.sendMessage(jid, { sticker: buffer });
        }
    } catch (error) {
        console.error('[ANTIDELETE MEDIA ERROR]', error);
    }
};

const AntiDelete = async (conn, update) => {
    if (!update?.key?.id || update.update?.message !== null) return;

    try {
        const saved = await loadMessage(update.key.id,update.key.remoteJid);
        if (!saved?.message) {
            console.log('[ANTIDELETE] Original message not found:', update.key.id);
            return;
        }

        if (!(await getAnti())) return;

        const mek = saved.message;
        const originalJid = mek.key?.remoteJid || saved.jid;
        if (!originalJid) return;

        if (mek.key?.fromMe) return;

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

        const groupName = groupMetadata?.subject || 'Unknown Group';

        const deleteInfo = isGroup
            ? `🤖 *RANUMITHA-X-MD ANTIDELETE*\n\n` +
              `👤 *SENDER:* @${senderJid.split('@')[0]}\n` +
              `👥 *GROUP:* ${groupName}\n` +
              `🗑️ *DELETED BY:* @${deleterJid.split('@')[0]}`
            : `🤖 *RANUMITHA-X-MD ANTIDELETE*\n\n` +
              `👤 *SENDER:* @${senderJid.split('@')[0]}`;

        const jid = jidNormalizedUser(conn.user.id);

        if (
            mek.message.conversation ||
            mek.message.extendedTextMessage
        ) {
            await DeletedText(conn, mek, jid, deleteInfo);
        } else {
            await DeletedMedia(conn, mek, jid, deleteInfo);
        }

        console.log('[ANTIDELETE] Recovered:', update.key.id);

    } catch (error) {
        console.error('[ANTIDELETE ERROR]', error);
    }
};

module.exports = {
    DeletedText,
    DeletedMedia,
    AntiDelete
};
