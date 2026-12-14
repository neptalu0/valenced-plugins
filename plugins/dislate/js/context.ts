import { getModule } from '@valenced/modules/finders'
import { byProps } from '@valenced/modules/finders/filters'

export const DEFAULT_CONTEXT_LIMIT = 8
const MAX_REPLY_DEPTH = 15
const MAX_CONTEXT_CHARS = 350

export interface ContextEntry {
	id: string
	author: string
	text: string
}

export interface MessageContext {
	mode: 'reply-chain' | 'channel-history' | 'none'
	entries: ContextEntry[]
}

let cachedMessageStore: any = null
let cachedReferencedMessageStore: any = null
let cachedPendingReplyStore: any = null
let cachedUserStore: any = null

function getMessageStore(): any {
	if (cachedMessageStore?.getMessage && cachedMessageStore?.getMessages) {
		return cachedMessageStore
	}
	const g = globalThis as any
	const fromValenced = g.valenced?.discord?.stores?.MessageStore
	if (fromValenced?.getMessage && fromValenced?.getMessages) {
		cachedMessageStore = fromValenced
		return fromValenced
	}
	try {
		const mod = getModule(byProps('getMessage', 'getMessages'))
		if (mod?.getMessage) {
			cachedMessageStore = mod
			return mod
		}
	} catch {}
	return null
}

function getReferencedMessageStore(): any {
	if (cachedReferencedMessageStore?.getMessageByReference) {
		return cachedReferencedMessageStore
	}
	const g = globalThis as any
	const fromValenced = g.valenced?.discord?.stores?.ReferencedMessageStore
	if (fromValenced?.getMessageByReference) {
		cachedReferencedMessageStore = fromValenced
		return fromValenced
	}
	try {
		const mod = getModule(byProps('getMessageByReference'))
		if (mod?.getMessageByReference) {
			cachedReferencedMessageStore = mod
			return mod
		}
	} catch {}
	return null
}

function getPendingReplyStore(): any {
	if (cachedPendingReplyStore?.getPendingReply) {
		return cachedPendingReplyStore
	}
	const g = globalThis as any
	const fromValenced = g.valenced?.discord?.stores?.PendingReplyStore
	if (fromValenced?.getPendingReply) {
		cachedPendingReplyStore = fromValenced
		return fromValenced
	}
	try {
		const mod = getModule(byProps('getPendingReply'))
		if (mod?.getPendingReply) {
			cachedPendingReplyStore = mod
			return mod
		}
	} catch {}
	return null
}

function getUserStore(): any {
	if (cachedUserStore?.getUser) return cachedUserStore
	const g = globalThis as any
	const fromValenced = g.valenced?.discord?.stores?.UserStore
	if (fromValenced?.getUser) {
		cachedUserStore = fromValenced
		return fromValenced
	}
	try {
		const mod = getModule(byProps('getUser', 'getCurrentUser'))
		if (mod?.getUser) {
			cachedUserStore = mod
			return mod
		}
	} catch {}
	return null
}

/**
 * Compares two Discord snowflake IDs chronologically without relying on BigInt.
 */
function compareSnowflakes(a: string, b: string): number {
	const sa = String(a || '')
	const sb = String(b || '')
	if (sa.length !== sb.length) return sa.length - sb.length
	return sa < sb ? -1 : sa > sb ? 1 : 0
}

function extractChannelMessages(collection: any): any[] {
	if (!collection) return []
	if (Array.isArray(collection)) return collection
	if (typeof collection.toArray === 'function') return collection.toArray()
	if (Array.isArray(collection._array)) return collection._array
	if (collection._map instanceof Map) return Array.from(collection._map.values())
	if (collection._map && typeof collection._map === 'object') {
		return Object.values(collection._map)
	}
	return []
}

function getAuthorName(msg: any): string {
	const author = msg?.author
	if (author?.global_name) return author.global_name
	if (author?.globalName) return author.globalName
	if (author?.username) return author.username
	if (author?.id) {
		const user = getUserStore()?.getUser?.(author.id)
		if (user) {
			return user.globalName || user.global_name || user.username || 'User'
		}
	}
	return 'User'
}

function getRawContextText(
	msg: any,
	originalCache?: Map<string, string>,
	allowFallbackLabel = false,
): string {
	if (!msg) return ''
	const cachedOriginal = msg.id ? originalCache?.get(msg.id) : undefined
	let text = (cachedOriginal ?? msg.content ?? '').trim()

	if (!text && allowFallbackLabel) {
		const embedText = msg.embeds?.[0]?.title || msg.embeds?.[0]?.description
		if (embedText) {
			text = `[embed: ${String(embedText).trim()}]`
		} else if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
			text = '[attachment]'
		}
	}

	if (!text) return ''
	const compact = text.replace(/\s+/g, ' ').trim()
	if (compact.length > MAX_CONTEXT_CHARS) {
		return `${compact.slice(0, MAX_CONTEXT_CHARS - 3)}...`
	}
	return compact
}

function resolveReplyParent(
	cursor: any,
	defaultChannelId: string,
	MessageStore: any,
	ReferencedMessageStore: any,
): any | null {
	const refObj = cursor?.referenced_message
	const refMeta = cursor?.message_reference
	// Type 1 is a forwarded message, not a reply.
	if (refMeta?.type === 1) return null

	const refId = refObj?.id || refMeta?.message_id
	if (!refId) return null

	const refChannelId = refObj?.channel_id || refMeta?.channel_id || defaultChannelId

	// Prefer the full store copy when available so we can keep walking up the reply chain
	// even if Discord only attached a shallow referenced_message snapshot.
	const fromStore =
		MessageStore?.getMessage?.(refChannelId, refId) ||
		MessageStore?.getMessage?.(defaultChannelId, refId)
	if (fromStore) return fromStore

	const fromRefStore = ReferencedMessageStore?.getMessageByReference?.(
		refChannelId,
		refId,
	)?.message
	if (fromRefStore) return fromRefStore

	return refObj || null
}

function traceReplyChain(
	startCursor: any,
	defaultChannelId: string,
	initialEntries: ContextEntry[],
	visited: Set<string>,
	originalCache: Map<string, string> | undefined,
	MessageStore: any,
	ReferencedMessageStore: any,
): ContextEntry[] {
	const chain = [...initialEntries]
	let cursor: any = startCursor

	while (chain.length < MAX_REPLY_DEPTH) {
		const parent = resolveReplyParent(
			cursor,
			defaultChannelId,
			MessageStore,
			ReferencedMessageStore,
		)
		if (!parent?.id || visited.has(String(parent.id))) break
		visited.add(String(parent.id))

		const text = getRawContextText(parent, originalCache, true)
		if (text) {
			chain.push({
				id: String(parent.id),
				author: getAuthorName(parent),
				text,
			})
		}
		cursor = parent
	}

	chain.reverse()
	return chain
}

function collectRecentChannelHistory(
	channelId: string,
	originalCache: Map<string, string> | undefined,
	limit: number,
	MessageStore: any,
	beforeMessageId?: string,
): MessageContext {
	const channelMessages = extractChannelMessages(
		MessageStore?.getMessages?.(channelId),
	)
	if (channelMessages.length === 0) {
		return { mode: 'none', entries: [] }
	}

	const candidates = channelMessages
		.filter((m) =>
			beforeMessageId
				? m?.id && compareSnowflakes(m.id, beforeMessageId) < 0
				: Boolean(m?.id),
		)
		.sort((a, b) => compareSnowflakes(a.id, b.id))

	const entries: ContextEntry[] = []
	for (let i = candidates.length - 1; i >= 0 && entries.length < limit; i--) {
		const m = candidates[i]
		const text = getRawContextText(m, originalCache, false)
		if (!text) continue
		entries.push({
			id: String(m.id),
			author: getAuthorName(m),
			text,
		})
	}

	entries.reverse()
	return entries.length > 0
		? { mode: 'channel-history', entries }
		: { mode: 'none', entries: [] }
}

/**
 * Resolves conversation context for a tapped message:
 * - If it's a reply, traces the reply chain all the way back to the root source message.
 * - If it's a lone message (or the reply source cannot be resolved), grabs up to `limit`
 *   preceding messages in the same channel.
 */
export function collectMessageContext(
	message: any,
	originalCache?: Map<string, string>,
	limit: number = DEFAULT_CONTEXT_LIMIT,
): MessageContext {
	const messageId = message?.id
	const channelId = message?.channel_id
	if (!messageId || !channelId) {
		return { mode: 'none', entries: [] }
	}

	const MessageStore = getMessageStore()
	const ReferencedMessageStore = getReferencedMessageStore()
	const fullTarget = MessageStore?.getMessage?.(channelId, messageId) || message

	const isReply = Boolean(
		fullTarget?.referenced_message ||
			(fullTarget?.message_reference?.message_id &&
				fullTarget?.message_reference?.type !== 1),
	)

	if (isReply) {
		const chain = traceReplyChain(
			fullTarget,
			channelId,
			[],
			new Set<string>([String(messageId)]),
			originalCache,
			MessageStore,
			ReferencedMessageStore,
		)
		if (chain.length > 0) {
			return { mode: 'reply-chain', entries: chain }
		}
	}

	return collectRecentChannelHistory(
		channelId,
		originalCache,
		limit,
		MessageStore,
		String(messageId),
	)
}

/**
 * Resolves conversation context for an outgoing message in a channel (e.g. /translate):
 * - If there is an active pending reply in the channel, traces from the pending target
 *   all the way back to its root source message (oldest -> pending target).
 * - Otherwise grabs up to `limit` most recent messages in the channel.
 */
export function collectChannelContext(
	channelId: string,
	originalCache?: Map<string, string>,
	limit: number = DEFAULT_CONTEXT_LIMIT,
): MessageContext {
	if (!channelId) {
		return { mode: 'none', entries: [] }
	}

	const MessageStore = getMessageStore()
	const ReferencedMessageStore = getReferencedMessageStore()
	const pending = getPendingReplyStore()?.getPendingReply?.(channelId)

	if (pending) {
		const pendingMsg = pending.message || null
		const pendingId = pendingMsg?.id || pending.messageId
		const pendingChannelId =
			pendingMsg?.channel_id || pending.channelId || channelId

		const resolvedTarget = pendingId
			? MessageStore?.getMessage?.(pendingChannelId, pendingId) ||
				MessageStore?.getMessage?.(channelId, pendingId) ||
				pendingMsg
			: pendingMsg

		if (resolvedTarget?.id) {
			const targetText = getRawContextText(resolvedTarget, originalCache, true)
			const initialEntries: ContextEntry[] = targetText
				? [
						{
							id: String(resolvedTarget.id),
							author: getAuthorName(resolvedTarget),
							text: targetText,
						},
					]
				: []

			const chain = traceReplyChain(
				resolvedTarget,
				pendingChannelId,
				initialEntries,
				new Set<string>([String(resolvedTarget.id)]),
				originalCache,
				MessageStore,
				ReferencedMessageStore,
			)
			if (chain.length > 0) {
				return { mode: 'reply-chain', entries: chain }
			}
		}
	}

	return collectRecentChannelHistory(
		channelId,
		originalCache,
		limit,
		MessageStore,
	)
}
