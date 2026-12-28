/** Keeps the pictures of chat messages out of the profile, in `messageImageStore`. */

import type { Conversation, UserProfile } from '../../../types';
import { deleteMessageImagesForConversations, getConversationImages, putMessageImages } from '../messageImageStore';

type Message = Conversation['messages'][number];
type HasConversations = { conversations?: Conversation[] };

const hasPictures = (message: Message): boolean => Array.isArray(message.images) && message.images.length > 0;

const conversationIds = (profile: HasConversations | null): string[] => (profile?.conversations ?? [])
    .map(conversation => conversation?.id)
    .filter(id => typeof id === 'string' && id.length > 0);

/** A picture that couldn't be stored stays in the message. */
const takeOutOfMessage = async (conversationId: string, message: Message): Promise<Message> => {
    if (!hasPictures(message)) return message;
    if (!await putMessageImages(conversationId, message.id, message.images!)) return message;
    const { images: _stored, ...rest } = message;
    return rest;
};

/** Stores the pictures and returns the profile without them. */
export const takeOutPictures = async <T extends HasConversations>(data: T): Promise<T> => {
    if (!Array.isArray(data.conversations)) return data;
    const conversations = await Promise.all(data.conversations.map(async conversation => {
        if (!Array.isArray(conversation.messages) || !conversation.messages.some(hasPictures)) return conversation;
        const messages = await Promise.all(conversation.messages.map(
            message => takeOutOfMessage(conversation.id, message),
        ));
        return { ...conversation, messages };
    }));
    return { ...data, conversations };
};

/** Puts the pictures back into a loaded profile. Older profiles still have theirs inside. */
export const putBackPictures = async (profile: UserProfile): Promise<void> => {
    if (!Array.isArray(profile.conversations)) return;
    for (const conversation of profile.conversations) {
        if (!Array.isArray(conversation.messages) || conversation.messages.length === 0) continue;
        const stored = await getConversationImages(conversation.id);
        conversation.messages = conversation.messages.map(message => {
            const images = hasPictures(message) ? undefined : stored[message.id];
            return images ? { ...message, images } : message;
        });
    }
};

/**
 * Deletes the pictures of chats that a save removed. Call it only after the save, so that nothing is lost if that fails.
 * Undoing the removal stores them again.
 */
export const deletePicturesOfRemovedChats = async (before: UserProfile | null, after: UserProfile): Promise<void> => {
    const kept = new Set(conversationIds(after));
    const removed = conversationIds(before).filter(id => !kept.has(id));
    if (removed.length === 0) return;
    try {
        await deleteMessageImagesForConversations(removed);
    } catch (err) {
        console.warn('[messagePictures] could not delete the pictures of removed chats:', err);
    }
};

export const deleteAllPictures = (profile: UserProfile | null): Promise<void> =>
    deleteMessageImagesForConversations(conversationIds(profile));
