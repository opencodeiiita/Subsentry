import stringSimilarity from 'string-similarity';

/**
 * Service to resolve vendor names using regex patterns and fuzzy matching
 */

const SERVICE_REGISTRY = [
    { name: 'Netflix', icon: 'netflix', patterns: [/netflix/i] },
    { name: 'Spotify', icon: 'spotify', patterns: [/spotify/i] },
    { name: 'Amazon Prime', icon: 'amazon_prime', patterns: [/amazon\s*prime/i, /prime\s*membership/i] },
    { name: 'Disney+', icon: 'disney_plus', patterns: [/disney\s*\+|disneyplus/i] },
    { name: 'HBO Max', icon: 'hbo_max', patterns: [/hbo\s*max|hbomax/i] },
    { name: 'YouTube Premium', icon: 'youtube', patterns: [/youtube\s*(premium|music)/i] },
    { name: 'Apple', icon: 'apple', patterns: [/\bapple\b/i, /\bitunes\b/i] },
    { name: 'Google', icon: 'google', patterns: [/google\s*(one|workspace|drive|storage)/i] },
    { name: 'Microsoft 365', icon: 'microsoft', patterns: [/microsoft\s*365|office\s*365/i] },
    { name: 'Adobe', icon: 'adobe', patterns: [/\badobe\b/i, /creative\s*cloud/i] },
    { name: 'Dropbox', icon: 'dropbox', patterns: [/dropbox/i] },
    { name: 'Slack', icon: 'slack', patterns: [/\bslack\b/i] },
    { name: 'Zoom', icon: 'zoom', patterns: [/\bzoom\b/i] },
    { name: 'Canva', icon: 'canva', patterns: [/\bcanva\b/i] },
    { name: 'Notion', icon: 'notion', patterns: [/\bnotion\b/i] },
    { name: 'GitHub', icon: 'github', patterns: [/github/i] },
    { name: 'LinkedIn', icon: 'linkedin', patterns: [/linkedin/i] },
    { name: 'Grammarly', icon: 'grammarly', patterns: [/grammarly/i] },
    { name: 'ChatGPT', icon: 'chatgpt', patterns: [/chatgpt|openai/i] },
    { name: 'Claude', icon: 'claude', patterns: [/\bclaude\b|anthropic/i] },
    { name: 'Midjourney', icon: 'midjourney', patterns: [/midjourney/i] },
    { name: 'Vercel', icon: 'vercel', patterns: [/\bvercel\b/i] },
    { name: 'Heroku', icon: 'heroku', patterns: [/\bheroku\b/i] },
    { name: 'DigitalOcean', icon: 'digital_ocean', patterns: [/digital\s*ocean/i] },
    { name: 'AWS', icon: 'aws', patterns: [/\b(?:amazon\s*web\s*services|aws)\b/i] },
    { name: 'PlayStation', icon: 'playstation', patterns: [/playstation|\bps\s*plus\b/i] },
    { name: 'Xbox', icon: 'xbox', patterns: [/\bxbox\b/i] },
    { name: 'Nintendo', icon: 'nintendo', patterns: [/nintendo/i] },
    { name: 'Hulu', icon: 'hulu', patterns: [/\bhulu\b/i] },
    { name: 'Peacock', icon: 'peacock', patterns: [/\bpeacock\b/i] },
    { name: 'Paramount+', icon: 'paramount_plus', patterns: [/paramount\s*\+/i] },
];

const KNOWN_SERVICE_NAMES_LOWER = SERVICE_REGISTRY.map(s => s.name.toLowerCase());

const GENERIC_EMAIL_DOMAINS = new Set([
    'gmail',
    'googlemail',
    'yahoo',
    'ymail',
    'outlook',
    'hotmail',
    'live',
    'msn',
    'icloud',
    'me',
    'mac',
    'protonmail',
    'proton',
    'aol',
    'zoho',
    'gmx',
    'mail',
]);

const SECOND_LEVEL_TLDS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);
const GENERIC_LOCAL_PARTS = new Set(['noreply', 'no-reply', 'donotreply', 'do-not-reply', 'mailer-daemon']);

const HTML_ENTITIES = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#34;': '"',
    '&#39;': "'",
    '&#x27;': "'",
    '&apos;': "'",
    '&#60;': '<',
    '&#62;': '>',
    '&nbsp;': ' ',
    '&#160;': ' ',
};

const ENCODED_WORD_SOURCE = '=\\?(UTF-8|ISO-8859-1|US-ASCII)\\?([BQ])\\?([^?]+)\\?=';

const decodeEncodedWords = (text) => {
    // RFC 2047 ignores folding whitespace between adjacent encoded words.
    const unfolded = text.replace(
        new RegExp(`(${ENCODED_WORD_SOURCE})[ \\t\\r\\n]+(?=${ENCODED_WORD_SOURCE})`, 'gi'),
        '$1',
    );
    return unfolded.replace(new RegExp(ENCODED_WORD_SOURCE, 'gi'), (full, charset, encoding, payload) => {
        try {
            let buffer;
            if (encoding.toUpperCase() === 'B') {
                buffer = Buffer.from(payload, 'base64');
            } else {
                const withSpaces = payload.replace(/_/g, ' ');
                const bytes = [];
                for (let i = 0; i < withSpaces.length; i++) {
                    if (withSpaces[i] === '=' && /^[0-9A-F]{2}$/i.test(withSpaces.slice(i + 1, i + 3))) {
                        bytes.push(parseInt(withSpaces.slice(i + 1, i + 3), 16));
                        i += 2;
                    } else {
                        bytes.push(withSpaces.charCodeAt(i));
                    }
                }
                buffer = Buffer.from(bytes);
            }
            const normalizedCharset = charset.toUpperCase();
            if (normalizedCharset === 'ISO-8859-1') {
                return buffer.toString('latin1');
            }
            if (normalizedCharset === 'US-ASCII') {
                return buffer.toString('ascii');
            }
            return buffer.toString('utf8');
        } catch {
            return full;
        }
    });
};

const normalizeText = (value) => {
    if (typeof value !== 'string') return '';
    const decoded = decodeEncodedWords(value)
        .replace(/&(amp|lt|gt|quot|apos|nbsp|#34|#39|#x27|#60|#62|#160);/gi, (entity) => HTML_ENTITIES[entity.toLowerCase()] || entity);
    return decoded
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
};

const extractEmailAddress = (text) => {
    if (!text) return '';
    const bracketMatch = text.match(/<([^<>@\s]+@[^<>@\s]+\.[a-z]{2,})>/i);
    if (bracketMatch) return bracketMatch[1].toLowerCase();

    const plainMatch = text.match(/([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);
    return plainMatch ? plainMatch[1].toLowerCase() : '';
};

const extractDomainLabel = (text) => {
    const email = extractEmailAddress(text);
    if (!email) return '';

    const host = email.split('@')[1]?.replace(/\.+$/, '');
    if (!host) return '';

    const parts = host.split('.').filter(Boolean);
    if (parts.length < 2) return '';

    const tld = parts[parts.length - 1];
    const sld = parts[parts.length - 2];
    const labelIndex =
        parts.length >= 3 && tld.length === 2 && SECOND_LEVEL_TLDS.has(sld)
            ? parts.length - 3
            : parts.length - 2;

    const domainPart = parts[labelIndex];
    if (!domainPart || GENERIC_EMAIL_DOMAINS.has(domainPart)) {
        return '';
    }
    return domainPart;
};

/**
 * Resolve vendor from text inputs
 * @param {string} senderName - Sender name (e.g., "Netflix, Inc.")
 * @param {string} senderEmail - Sender email (e.g., "info@mailer.netflix.com")
 * @param {string} subject - Email subject
 * @returns {Object|null} - { name, icon, method, confidence }
 */
export const resolveVendor = (senderName = '', senderEmail = '', subject = '') => {
    const cleanName = normalizeText(senderName);
    const cleanEmail = normalizeText(senderEmail);
    const cleanSubject = normalizeText(subject);

    const combinedText = [cleanName, cleanEmail, cleanSubject].filter(Boolean).join(' ');
    if (!combinedText) return null;

    // 1. Precise Regex Matching
    for (const service of SERVICE_REGISTRY) {
        for (const pattern of service.patterns) {
            if (pattern.test(combinedText)) {
                return {
                    name: service.name,
                    icon: service.icon,
                    method: 'REGEX_MATCH',
                    confidence: 1.0,
                };
            }
        }
    }

    // 2. Domain Extraction & Clean up
    let potentialName = extractDomainLabel(cleanEmail) || extractDomainLabel(cleanName);

    // Fallback to sender display name when domain is missing or generic
    if (!potentialName && cleanName) {
        const isBareEmail = /^[^\s<>@]+@[^\s<>@]+\.[a-z]{2,}\.?$/i.test(cleanName.replace(/['"]/g, '').trim());
        if (!isBareEmail) {
            const displayName = cleanName.split(/[<@(]/)[0].replace(/['"]/g, '').trim();
            if (displayName && !GENERIC_LOCAL_PARTS.has(displayName.toLowerCase())) {
                potentialName = displayName;
            }
        }
    }

    if (!potentialName || !/[a-z0-9]/i.test(potentialName)) {
        return null;
    }

    // 3. Case-insensitive Fuzzy Matching against known services
    const matches = stringSimilarity.findBestMatch(potentialName.toLowerCase(), KNOWN_SERVICE_NAMES_LOWER);
    const bestMatch = matches.bestMatch;

    if (bestMatch.rating > 0.4) {
        const matchedService = SERVICE_REGISTRY[matches.bestMatchIndex];
        return {
            name: matchedService.name,
            icon: matchedService.icon,
            method: 'FUZZY_MATCH',
            confidence: bestMatch.rating,
        };
    }

    // 4. Return cleaned fallback extraction
    const formattedName = potentialName.charAt(0).toUpperCase() + potentialName.slice(1);

    return {
        name: formattedName,
        icon: 'default',
        method: 'EXTRACTION',
        confidence: 0.3,
    };
};
