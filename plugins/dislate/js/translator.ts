import type { MessageContext } from './context'
import { LANGUAGES } from './languages'
import { getSettings } from './storage'

export interface TranslationOptions {
	engine?: 'google' | 'lingva' | 'ai'
	targetLang?: string
	sourceLang?: string
	context?: MessageContext
}

export interface TranslationResult {
	translatedText: string
	detectedSourceLang?: string
	sourceLang: string
	targetLang: string
	engine: string
}

// In-memory cache: `${engine}:${sourceLang}:${targetLang}:${text}`
const translationCache = new Map<string, TranslationResult>()

/**
 * Translates text using Google's free translation endpoint.
 */
export async function translateGoogle(
	text: string,
	targetLang: string = 'en',
	sourceLang: string = 'auto',
): Promise<TranslationResult> {
	const trimmed = text.trim()
	if (!trimmed) {
		return { translatedText: text, sourceLang, targetLang, engine: 'google' }
	}

	const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(
		sourceLang,
	)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(trimmed)}`

	const response = await fetch(url)
	if (!response.ok) {
		throw new Error(`Google Translate error: HTTP ${response.status}`)
	}

	const data = await response.json()
	const translatedText = Array.isArray(data?.[0])
		? data[0].map((item: any) => item?.[0] ?? '').join('')
		: trimmed
	const detectedSourceLang = data?.[2] || sourceLang

	return {
		translatedText,
		detectedSourceLang,
		sourceLang,
		targetLang,
		engine: 'google',
	}
}

/**
 * Translates text using the open-source Lingva public API endpoint.
 */
export async function translateLingva(
	text: string,
	targetLang: string = 'en',
	sourceLang: string = 'auto',
): Promise<TranslationResult> {
	const trimmed = text.trim()
	if (!trimmed) {
		return { translatedText: text, sourceLang, targetLang, engine: 'lingva' }
	}

	const src = sourceLang === 'auto' ? 'auto' : sourceLang
	const url = `https://lingva.ml/api/v1/${encodeURIComponent(src)}/${encodeURIComponent(
		targetLang,
	)}/${encodeURIComponent(trimmed)}`

	const response = await fetch(url)
	if (!response.ok) {
		throw new Error(`Lingva Translate error: HTTP ${response.status}`)
	}

	const data = await response.json()
	const translatedText = data?.translation || trimmed
	const detectedSourceLang = data?.info?.detectedSource || sourceLang

	return {
		translatedText,
		detectedSourceLang,
		sourceLang,
		targetLang,
		engine: 'lingva',
	}
}

/**
 * Translates text using an OpenAI-compatible chat completions endpoint.
 */
export async function translateAI(
	text: string,
	targetLang: string = 'en',
	sourceLang: string = 'auto',
	context?: MessageContext,
): Promise<TranslationResult> {
	const trimmed = text.trim()
	if (!trimmed) {
		return { translatedText: text, sourceLang, targetLang, engine: 'ai' }
	}

	const settings = getSettings()
	const endpoint = (settings.aiEndpoint || '').trim().replace(/\/+$/, '')
	const apiKey = (settings.aiApiKey || '').trim()
	const model = (settings.aiModel || '').trim()

	if (!endpoint || !apiKey || !model) {
		const missing: string[] = []
		if (!endpoint) missing.push('API Endpoint')
		if (!apiKey) missing.push('API Key')
		if (!model) missing.push('Model')
		throw new Error(`AI engine requires ${missing.join(', ')} to be configured in plugin settings.`)
	}

	let url = endpoint
	if (url.endsWith('/chat/completions')) {
		// full URL
	} else if (url.endsWith('/v1')) {
		url = `${url}/chat/completions`
	} else {
		url = `${url}/v1/chat/completions`
	}
	const targetName = LANGUAGES[targetLang] || targetLang
	const sourceHint =
		sourceLang && sourceLang !== 'auto'
			? ` from ${LANGUAGES[sourceLang] || sourceLang}`
			: ''

	const systemPrompt = `You translate casual Discord chat messages${sourceHint} into ${targetName}.
Discord chat is informal and full of slang, internet memes, shitposts, brainrot, typos, and sarcasm—do NOT make the translation stiff, formal, or overly literal. Match the original message's casual tone, vibe, and energy naturally in ${targetName}.
If conversation context (recent chat messages or a reply chain) is provided, use it ONLY to understand pronouns, references, inside jokes, and tone—NEVER translate or include the context in your output.

CRITICAL FORMATTING RULES:
1. Preserve ALL Discord Markdown syntax exactly:
   - Bold: **text**
   - Italics: *text* or _text_
   - Underline: __text__
   - Strikethrough: ~~text~~
   - Spoilers: ||text||
   - Blockquotes: lines starting with > or >>>
   - Subtext: lines starting with -#
   - Headers: lines starting with #, ##, ###
   - Lists: bullet points (-, *, •) and numbered lists (1., 2.)
   - Inline code: \`code\`
2. NEVER convert plain text or URLs into markdown links [text](url).
3. Output ONLY the translated target message, without commentary, labels, notes, or surrounding quotes.
4. Keep all placeholders like __DISLATE_0__, __DISLATE_1__, etc. completely untouched.`

	let userContent = trimmed
	if (context && context.entries.length > 0) {
		const header =
			context.mode === 'reply-chain'
				? 'Reply chain context (oldest to immediate parent, for reference only — DO NOT translate or repeat):'
				: 'Recent chat context (oldest to newest, for reference only — DO NOT translate or repeat):'
		const contextLines = context.entries
			.map((entry) => `- ${entry.author}: ${entry.text}`)
			.join('\n')
		userContent = `${header}\n${contextLines}\n\nTarget message to translate into ${targetName}:\n${trimmed}`
	}

	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({
			model,
			messages: [
				{
					role: 'system',
					content: systemPrompt,
				},
				{
					role: 'user',
					content: userContent,
				},
			],
			temperature: 0.2,
		}),
	})

	if (!response.ok) {
		const errBody = await response.text().catch(() => '')
		throw new Error(`AI Translation error: HTTP ${response.status} - ${errBody}`)
	}

	const data = await response.json()
	let translatedText = data?.choices?.[0]?.message?.content?.trim() || trimmed

	// Strip surrounding double quotes if added by model
	if (translatedText.startsWith('"') && translatedText.endsWith('"')) {
		translatedText = translatedText.slice(1, -1).trim()
	}

	// Strip wrapping markdown code blocks if erroneously added
	if (translatedText.startsWith('```') && translatedText.endsWith('```')) {
		const lines = translatedText.split('\n')
		if (lines.length > 2) {
			translatedText = lines.slice(1, -1).join('\n').trim()
		}
	}

	return {
		translatedText,
		detectedSourceLang: sourceLang,
		sourceLang,
		targetLang,
		engine: 'ai',
	}
}

/**
 * Unified translation dispatch with in-memory caching and engine fallbacks.
 */
export async function translate(
	text: string,
	options: TranslationOptions = {},
): Promise<TranslationResult> {
	const engine = options.engine || getSettings().engine || 'google'
	const targetLang = options.targetLang || getSettings().targetLanguage || 'en'
	const sourceLang = options.sourceLang || getSettings().sourceLanguage || 'auto'

	const contextKey =
		engine === 'ai' && options.context?.entries?.length
			? `:${options.context.mode}:${options.context.entries.map((e) => `${e.id}:${e.text}`).join('|')}`
			: ''
	const cacheKey = `${engine}:${sourceLang}:${targetLang}${contextKey}:${text}`
	if (translationCache.has(cacheKey)) {
		const cached = translationCache.get(cacheKey)
		if (cached && cached.translatedText) {
			return cached
		}
	}

	let result: TranslationResult | null = null

	if (engine === 'ai') {
		result = await translateAI(text, targetLang, sourceLang, options.context)
	} else if (engine === 'lingva') {
		try {
			result = await translateLingva(text, targetLang, sourceLang)
		} catch (lingvaErr) {
			console.warn('[Dislate] Lingva failed, trying Google Translate fallback:', lingvaErr)
			result = await translateGoogle(text, targetLang, sourceLang)
		}
	} else {
		try {
			result = await translateGoogle(text, targetLang, sourceLang)
		} catch (googleErr) {
			console.warn('[Dislate] Google Translate failed, trying Lingva fallback:', googleErr)
			result = await translateLingva(text, targetLang, sourceLang)
		}
	}

	if (!result || !result.translatedText) {
		throw new Error(`Translation engine ${engine} produced no result`)
	}

	translationCache.set(cacheKey, result)
	return result
}

export function clearTranslationCache(): void {
	translationCache.clear()
}
