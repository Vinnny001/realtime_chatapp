import { z } from 'zod';
import {
  Conversation,
  EVENTS,
  MAX_TEXT_LENGTH,
  Message,
  UPLOAD_URL_PATTERN,
  canSend,
  createMessage,
  findChatForUser,
  blockStatus,
  pushMessageEdited,
  pushNewMessage,
  pushReaction,
  pushReactionRemoved,
  reactToMessage,
  rooms,
  sameId,
  serializeMessage,
} from '#shared';
import { SocketError, createLimiter, objectId, toMembers } from '../socketUtils.js';

const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DELETE_FOR_EVERYONE_WINDOW_MS = 48 * 60 * 60 * 1000;

const mediaSchema = z.object({
  url: z.string().regex(UPLOAD_URL_PATTERN, 'Invalid media url'),
  name: z.string().max(200).optional(),
  size: z.number().nonnegative().optional(),
  mime: z.string().max(100).optional(),
  duration: z.number().nonnegative().max(24 * 3600).optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
});

const sendSchema = z
  .object({
    conversationId: objectId,
    clientId: z.string().min(8).max(64),
    type: z.enum(['text', 'image', 'video', 'audio', 'voice', 'file', 'poll']).default('text'),
    text: z.string().max(MAX_TEXT_LENGTH).default(''),
    media: mediaSchema.optional(),
    replyTo: objectId.nullish(),
    forwarded: z.boolean().optional(),
    viewOnce: z.boolean().optional(),
    e2ee: z
      .object({ ciphertext: z.string().min(16).max(400_000).regex(/^[A-Za-z0-9+/=]+$/), epoch: z.number().int().min(0) })
      .optional(),
    mentions: z.array(objectId).max(512).optional(), // encrypted messages say whom they mention
    pollMeta: z.object({ count: z.number().int().min(2).max(12), multiple: z.boolean().optional() }).optional(),
    // A photo/video/file taking its place in the chat now; its file follows (message:complete).
    uploading: z.boolean().optional(),
    poll: z
      .object({
        question: z.string().trim().min(1, 'Ask a question').max(300),
        options: z.array(z.string().trim().min(1).max(100)).min(2, 'Add at least 2 options').max(12),
        multiple: z.boolean().optional(),
      })
      .refine((p) => new Set(p.options.map((o) => o.toLowerCase())).size === p.options.length, 'Options must be different')
      .optional(),
  })
  .refine((d) => (d.type === 'text' ? d.text.trim().length > 0 || !!d.e2ee : d.type === 'poll' ? !!d.poll : !!d.media), 'Message is empty')
  // Encrypted messages go as "text" whatever they contain (the content and its kind are in the
  // ciphertext). View-once keeps its file address here: the server hands it out once.
  .refine((d) => !d.e2ee || (d.type === 'text' && !d.text && (!d.media || d.viewOnce)), 'Invalid encrypted message')
  .refine((d) => !d.pollMeta || !!d.e2ee, 'Invalid poll')
  .refine((d) => !d.viewOnce || d.type === 'image' || d.type === 'video' || (d.e2ee && d.media), 'Only photos and videos can be view once')
  .refine((d) => !d.uploading || (!!d.e2ee && !d.viewOnce), 'Invalid message');

const ciphertextSchema = z.object({ ciphertext: z.string().min(16).max(400_000).regex(/^[A-Za-z0-9+/=]+$/), epoch: z.number().int().min(0) });
const completeSchema = z.object({ messageId: objectId, e2ee: ciphertextSchema });
// How long a message may wait for its file (a big video on a slow connection, retried later).
const UPLOAD_WINDOW_MS = 7 * 24 * 3600 * 1000;

const editSchema = z
  .object({
    messageId: objectId,
    text: z.string().trim().max(MAX_TEXT_LENGTH).default(''),
    e2ee: z.object({ ciphertext: z.string().min(16).max(400_000).regex(/^[A-Za-z0-9+/=]+$/), epoch: z.number().int().min(0) }).optional(),
  })
  .refine((d) => !!d.e2ee !== !!d.text, 'Nothing to change');
const deleteSchema = z.object({ messageId: objectId, forEveryone: z.boolean().default(false) });
const reactSchema = z.object({ messageId: objectId, emoji: z.string().min(1).max(16).nullable() });

export function registerMessageHandlers({ io, socket, userId, on }) {
  const allowSend = createLimiter(40, 10_000);

  /** Loads a message plus its conversation, ensuring the user is a member. */
  async function loadMessage(messageId) {
    const message = await Message.findById(messageId);
    const conversation = message && (await findChatForUser(message.conversation, userId));
    if (!conversation) throw new SocketError('Message not found');
    return { message, conversation };
  }

  on('message:send', sendSchema, async (data) => {
    if (!allowSend()) throw new SocketError('You are sending messages too fast');
    const conversation = await findChatForUser(data.conversationId, userId);
    if (!conversation) throw new SocketError('Conversation not found');
    if (!canSend(conversation, userId)) throw new SocketError('Only admins can send messages to this group');

    const block = await blockStatus(conversation, userId);
    if (block.iBlocked) throw new SocketError('You blocked this contact. Unblock them to send a message.');
    // Every message is end-to-end encrypted: plaintext is refused (an old or tampered app).
    if (!data.e2ee) throw new SocketError('Messages must be end-to-end encrypted. Update ChatApp to send messages.');
    if (data.e2ee && !socket.data.deviceId) throw new SocketError('Update ChatApp to send encrypted messages.');

    const replyTo =
      data.replyTo && (await Message.exists({ _id: data.replyTo, conversation: conversation._id }))
        ? data.replyTo
        : null;

    const { message, duplicate } = await createMessage({
      conversation,
      senderId: userId,
      type: data.type,
      text: data.text,
      media: data.media,
      replyTo,
      forwarded: data.forwarded,
      viewOnce: data.viewOnce,
      poll: data.poll,
      pollMeta: data.pollMeta,
      ...(data.e2ee && { e2ee: { ...data.e2ee, device: socket.data.deviceId }, mentionIds: data.mentions || [] }),
      clientId: data.clientId,
      // They blocked me: it stays one tick on my side and never reaches them (as on WhatsApp).
      hiddenFrom: block.blockedMe ? [block.peerId] : [],
      uploading: !!data.uploading,
    });

    socket.join(rooms.conv(conversation._id));
    if (!duplicate && block.blockedMe) {
      io.to(rooms.user(userId)).emit(EVENTS.MESSAGE_NEW, serializeMessage(message));
    } else if (!duplicate) {
      toMembers(io, conversation).emit(EVENTS.MESSAGE_NEW, serializeMessage(message));
      pushNewMessage(message, conversation); // phones in the background / app closed
    }
    return { message: serializeMessage(message, userId) };
  });

  /**
   * The file of a message sent with `uploading` has finished uploading: its full encrypted content
   * (now with the file's address and key) replaces the placeholder, in the same place in the
   * chat. Not an edit: nobody is told it changed. Only its sender, only once.
   */
  on('message:complete', completeSchema, async ({ messageId, e2ee }) => {
    const { message, conversation } = await loadMessage(messageId);
    if (!sameId(message.sender, userId)) throw new SocketError('Message not found');
    if (message.deletedForEveryone) throw new SocketError('This message was deleted');
    if (!message.uploading) {
      // Done already (sent again after a reconnect): the same content is fine, anything else isn't.
      if (message.e2ee?.ciphertext === e2ee.ciphertext) return { message: { id: messageId } };
      throw new SocketError('This message was already sent');
    }
    if (Date.now() - message.createdAt > UPLOAD_WINDOW_MS) throw new SocketError('This message waited too long for its file. Send it again.');
    const device = socket.data.deviceId;
    const updated = await Message.findOneAndUpdate(
      { _id: messageId, uploading: true },
      { $set: { e2ee: { ...e2ee, device } }, $unset: { uploading: 1 } },
      { new: true }
    );
    if (!updated) return { message: { id: messageId } }; // (completed in parallel)
    const patch = { id: messageId, conversationId: String(conversation._id), e2ee: { ...e2ee, device }, uploading: false };
    toMembers(io, conversation).emit(EVENTS.MESSAGE_UPDATED, patch);
    return { message: patch };
  });

  on('message:edit', editSchema, async ({ messageId, text, e2ee }) => {
    const { message, conversation } = await loadMessage(messageId);
    if (!sameId(message.sender, userId) || message.deletedForEveryone || message.type === 'system') {
      throw new SocketError('You can only edit your own messages');
    }
    if (Date.now() - message.createdAt > EDIT_WINDOW_MS) {
      throw new SocketError('Messages can only be edited within 24 hours');
    }
    if (message.uploading) throw new SocketError('Wait until it has finished sending, then edit it');
    // An encrypted message is edited with a new ciphertext (and a plain one only with text).
    if (!message.e2ee?.ciphertext) throw new SocketError('Messages sent before encryption can’t be edited');
    if (!e2ee) throw new SocketError('Update ChatApp to edit this message');
    if (e2ee) message.e2ee = { ...e2ee, device: socket.data.deviceId };
    else message.text = text;
    message.editedAt = new Date();
    await message.save();

    const patch = {
      id: messageId,
      conversationId: String(conversation._id),
      editedAt: message.editedAt,
      ...(e2ee ? { e2ee: { ...e2ee, device: socket.data.deviceId } } : { text }),
    };
    toMembers(io, conversation).emit(EVENTS.MESSAGE_UPDATED, patch);
    // Members who had already read it: the chat shows as unread again, so they see the change.
    const readIt = conversation.participants.filter((p) => !sameId(p.user, userId) && p.lastReadAt >= message.createdAt).map((p) => p.user);
    if (readIt.length) {
      await Conversation.updateOne({ _id: conversation._id }, { $set: { 'participants.$[p].markedUnread': true } }, { arrayFilters: [{ 'p.user': { $in: readIt } }] });
      for (const id of readIt) io.to(rooms.user(String(id))).emit(EVENTS.CONVERSATION_MARKED, { conversationId: String(conversation._id) });
    }
    pushMessageEdited(message, conversation); // the phones' notifications follow the edit
    return { message: patch };
  });

  on('message:delete', deleteSchema, async ({ messageId, forEveryone }) => {
    const { message, conversation } = await loadMessage(messageId);
    const conversationId = String(conversation._id);

    if (!forEveryone) {
      await Message.updateOne({ _id: messageId }, { $addToSet: { deletedFor: userId } });
      io.to(rooms.user(userId)).emit(EVENTS.MESSAGE_REMOVED, { id: messageId, conversationId });
      return {};
    }

    const isSender = sameId(message.sender, userId);
    const isAdmin = conversation.type === 'group' && conversation.member(userId)?.role === 'admin';
    if (message.type === 'system' || !(isSender || isAdmin)) {
      throw new SocketError('You can only delete your own messages for everyone');
    }
    if (isSender && !isAdmin && Date.now() - message.createdAt > DELETE_FOR_EVERYONE_WINDOW_MS) {
      throw new SocketError('Messages can only be deleted for everyone within 48 hours');
    }

    await Message.updateOne(
      { _id: messageId },
      { $set: { deletedForEveryone: true, text: '', reactions: [], editedAt: null }, $unset: { media: 1 } }
    );
    const patch = { id: messageId, conversationId, deletedForEveryone: true, text: '', media: null, reactions: [] };
    toMembers(io, conversation).emit(EVENTS.MESSAGE_UPDATED, patch);
    return {};
  });

  on('message:react', reactSchema, async ({ messageId, emoji }) => {
    let result;
    try {
      result = await reactToMessage({ messageId, userId, emoji });
    } catch (err) {
      throw new SocketError(err.message);
    }
    const { message, conversation, patch, added, removed, preview } = result;
    toMembers(io, conversation).emit(EVENTS.MESSAGE_UPDATED, patch);
    if (added) pushReaction({ message, conversation, reactorId: userId, emoji: added, preview });
    if (removed) pushReactionRemoved({ message, conversation, reactorId: userId });
    return { reactions: patch.reactions };
  });
}
