/**
 * Gmail API Service
 *
 * Searches the forwarding inbox for related emails by subject
 * Used for the /scan feature to find all recipients with their appointment times
 *
 * Migrated to use core-api instead of direct googleapis
 */

import { config } from '../config/environment.js';
import { gmailCircuit, claudeCircuit } from './circuitBreaker.js';
import { google as coreApiGoogle, claude as coreApiClaude, getCachedConfig } from './coreApi.js';

// ============================================================================
// Gmail API Types (from core-api responses)
// ============================================================================

interface GmailMessageListItem {
  id: string;
  threadId: string;
}

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: {
    size: number;
    data?: string;
  };
  parts?: GmailMessagePart[];
}

interface GmailMessageFull {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailMessagePart & {
    headers?: GmailHeader[];
  };
}

// ============================================================================
// Batch Processing Utilities
// ============================================================================

/**
 * Execute async functions in batches with concurrency control
 * Prevents Gmail rate limiting while maximizing throughput
 *
 * @param items - Array of items to process
 * @param fn - Async function to apply to each item
 * @param concurrency - Max concurrent requests (default: 5)
 * @returns Array of results (or errors) in same order as input
 */
async function batchWithConcurrency<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number = 5
): Promise<Array<{ success: true; value: R } | { success: false; error: Error }>> {
  const results: Array<{ success: true; value: R } | { success: false; error: Error }> = [];

  // Process in chunks of `concurrency` size
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);

    const chunkResults = await Promise.all(
      chunk.map(async (item) => {
        try {
          const value = await fn(item);
          return { success: true as const, value };
        } catch (error) {
          return { success: false as const, error: error instanceof Error ? error : new Error(String(error)) };
        }
      })
    );

    results.push(...chunkResults);
  }

  return results;
}

// Gmail client is now accessed via coreApi.google.gmail
// Claude client is now accessed via coreApi.claude

/**
 * Normalize subject by removing FWD:, Fwd:, RE:, Re:, etc.
 */
export function normalizeSubject(subject: string): string {
  return subject
    .replace(/^(fwd?|re|fw):\s*/gi, '') // Remove FWD:, Fwd:, RE:, Re:, FW:, Fw:
    .replace(/^(fwd?|re|fw):\s*/gi, '') // Do it twice for "RE: FWD:" cases
    .replace(/[|{}()"\\]/g, ' ')         // Remove Gmail search operators that break queries
    .replace(/\s+/g, ' ')               // Collapse whitespace
    .trim();
}

// Keywords that indicate emails may contain appointment times
const APPOINTMENT_KEYWORDS = [
  'presale',
  'pre-sale',
  'relocation',
  'selection',
  'appointment',
  'scheduled',
  'your time',
  'your slot',
];

// Domains to exclude from recipient scanning (automation/internal services)
const EXCLUDED_RECIPIENT_DOMAINS = [
  'make.com',
  'salemseats.com',
  'slack.com',
  'ticketassociates.com',
];

/**
 * Check if an email address should be excluded from recipient list
 * Matches both exact domain (@make.com) and subdomains (@hook.us1.make.com)
 */
function shouldExcludeRecipient(email: string): boolean {
  const lowerEmail = email.toLowerCase();
  const emailDomain = lowerEmail.split('@')[1] || '';
  return EXCLUDED_RECIPIENT_DOMAINS.some(domain =>
    emailDomain === domain || emailDomain.endsWith(`.${domain}`)
  );
}

/**
 * Check if text contains appointment-related keywords
 */
function hasAppointmentKeywords(text: string): boolean {
  const lowerText = text.toLowerCase();
  return APPOINTMENT_KEYWORDS.some(keyword => lowerText.includes(keyword));
}

/**
 * Recipient with their appointment information and optional code/link
 */
export interface RecipientWithAppointment {
  email: string;
  appointmentDate: string | null;  // e.g., "Tue Dec 20" (date only)
  appointmentTime: string | null;  // e.g., "2:00 PM" (time only)
  rawDateTime: string | null;      // ISO format for sorting
  additionalAppointment: string | null;  // e.g., "Also: Tue Dec 21 3:00 PM ET" if email has 2+ appointments
  code: string | null;             // Presale code if found
  link: string | null;             // Presale link if found
  custom: Record<string, string | null> | null;  // Custom extracted fields from instructions
  /** Every forwarding@ message id this recipient was found in. */
  sourceMessageIds?: string[];
}

/** Page size of the single listMessages call findRelatedRecipients makes. */
const STRICT_SEARCH_PAGE = 200;

/**
 * Strict team scope for a scan: a message counts only when it carries the
 * team's Gmail label AND its From mailbox is exactly one of the seed senders.
 * A generic subject ("Playoff tickets") otherwise pulls in other teams' mail.
 */
export interface ScanScope {
  labelIds: string[];
  senders: string[];
}

/** Bare lowercased mailbox of a From header: the address in <...>, else the whole value. Null when not one address. */
export function normalizeMailbox(fromHeader: string | null | undefined): string | null {
  const raw = String(fromHeader ?? '').trim();
  if (!raw) return null;
  const angle = raw.match(/<([^<>\s]+@[^<>\s]+)>\s*$/);
  const addr = (angle ? angle[1] : raw).trim().toLowerCase();
  return /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/.test(addr) ? addr : null;
}

/** True when the message is inside the strict scope (team label and exact seed sender). */
export function messageInScope(msg: { labelIds?: string[]; payload?: { headers?: Array<{ name: string; value: string }> } }, scope: ScanScope): boolean {
  const labels = msg.labelIds ?? [];
  if (!scope.labelIds.some(id => labels.includes(id))) return false;
  const from = (msg.payload?.headers ?? []).find(h => h.name?.toLowerCase() === 'from')?.value;
  const mailbox = normalizeMailbox(from);
  return mailbox !== null && scope.senders.includes(mailbox);
}

// ============================================================================
// Code & Link Extraction (for /scan feature)
// ============================================================================

/**
 * Common presale code patterns (alphanumeric, typically 6-12 chars)
 */
const CODE_PATTERNS = [
  /(?:code|password|passcode|promo|offer\s*code)[\s:]+([A-Z0-9]{4,16})/gi,
  /(?:use|enter|apply)\s+(?:code|password)[\s:]+([A-Z0-9]{4,16})/gi,
  /your\s+(?:code|password|access\s*code)\s+(?:is[\s:]+)?([A-Z0-9]{4,16})/gi,
  /\bCODE[\s:]+([A-Z0-9]{4,16})\b/g,
  /[`'""]([A-Z0-9]{6,12})[`'""]/gi,
];

/**
 * Presale link patterns - ticketmaster, team sites, etc.
 */
const LINK_PATTERNS = [
  /https?:\/\/(?:www\.)?ticketmaster\.com\/[^\s<>"'\]]+(?:presale|offer|unlock|token)[^\s<>"'\]]+/gi,
  /https?:\/\/(?:www\.)?[a-z0-9-]+\.(?:com|net|org)\/[^\s<>"'\]]*presale[^\s<>"'\]]+/gi,
  /https?:\/\/[^\s<>"'\]]+(?:access[_-]?token|unlock|offer[_-]?id|code=)[^\s<>"'\]]+/gi,
  /https?:\/\/[^\s<>"'\]]+[?&][a-z_]+=([a-f0-9]{32,}|[A-Za-z0-9+\/=]{32,})[^\s<>"'\]]*/gi,
];

/**
 * Extract the first presale code from email body text
 */
export function extractCodeFromBody(text: string): string | null {
  for (const pattern of CODE_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    // The patterns are case-insensitive, so "code provided below" used to come
    // back as the code "PROVIDED" (Brewers, 2026-10-13). A real code is written
    // in capitals or contains a digit.
    if (match && match[1] && (match[1] === match[1].toUpperCase() || /\d/.test(match[1]))) {
      const code = match[1].toUpperCase().trim();
      if (code.length >= 4 &&
          !['HTTP', 'HTTPS', 'HTML', 'TEXT', 'CODE', 'NULL', 'TRUE', 'FALSE'].includes(code)) {
        return code;
      }
    }
  }
  return null;
}

/**
 * Extract the first presale link from email body text
 */
export function extractLinkFromBody(text: string, html?: string): string | null {
  const combinedText = html ? `${text} ${html}` : text;

  for (const pattern of LINK_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(combinedText);
    if (match) {
      const link = match[0].trim().replace(/[.,;:!?)\]]+$/, '');
      return link;
    }
  }
  return null;
}

/**
 * Search for emails with the same subject within the last 14 days
 * Returns recipients with appointment times and optional codes/links
 *
 * @param subject - Email subject to search for
 * @param options.extractCodesAndLinks - If true, also extract presale codes and links (default: false)
 * @param options.skipAppointmentExtraction - If true, skip Claude appointment extraction (default: false)
 */
export async function findRelatedRecipients(
  subject: string,
  extractCodesAndLinksOrOptions: boolean | { extractCodesAndLinks?: boolean; skipAppointmentExtraction?: boolean; instructions?: string; includeMessageIds?: string[]; onlyMessageIds?: string[]; scope?: ScanScope } = false
): Promise<RecipientWithAppointment[]> {
  // Strict team scope (optional). When set, a truncated search or any failed
  // message read throws (fail closed) and out-of-scope messages are dropped
  // before any extraction.
  const scope = typeof extractCodesAndLinksOrOptions === 'boolean' ? undefined : extractCodesAndLinksOrOptions.scope;
  // Support both old boolean signature and new options object
  const options = typeof extractCodesAndLinksOrOptions === 'boolean'
    ? { extractCodesAndLinks: extractCodesAndLinksOrOptions, skipAppointmentExtraction: false, instructions: undefined as string | undefined, includeMessageIds: [] as string[] }
    : { extractCodesAndLinks: false, skipAppointmentExtraction: false, instructions: undefined as string | undefined, includeMessageIds: [] as string[], onlyMessageIds: undefined as string[] | undefined, ...extractCodesAndLinksOrOptions };

  const { extractCodesAndLinks, skipAppointmentExtraction, instructions, includeMessageIds } = options;
  // Scan watcher: process exactly these new messages, no subject search.
  const onlyMessageIds = (options as { onlyMessageIds?: string[] }).onlyMessageIds;
  const normalizedSubject = normalizeSubject(subject);

  console.log(`[Gmail] Subject "${normalizedSubject}" - extractCodesAndLinks: ${extractCodesAndLinks}, skipAppointmentExtraction: ${skipAppointmentExtraction}`);

  // Build search query - last 14 days
  const fourteenDaysAgo = new Date();
  fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);
  const afterStr = fourteenDaysAgo.toISOString().split('T')[0].replace(/-/g, '/');

  const query = `subject:"${normalizedSubject}" after:${afterStr}`;
  console.log(`Gmail search query: ${query}`);

  try {
    // Search for messages via core-api (wrapped in circuit breaker TD-05)
    const searchResponse = onlyMessageIds
      ? onlyMessageIds.map(id => ({ id }))
      : await gmailCircuit.execute(() =>
          coreApiGoogle.gmail.listMessages({
            maxResults: 200,
            q: query,
          })
        );

    // core-api's listMessages returns the array directly, not wrapped in { messages: [...] }
    const messages = (Array.isArray(searchResponse) ? searchResponse : []) as GmailMessageFull[];
    console.log(`Found ${messages.length} related emails`);
    // listMessages returns one page only (no page token is exposed). A full
    // page means more matches may exist, so a strict scan cannot call itself complete.
    if (scope && !onlyMessageIds && messages.length >= STRICT_SEARCH_PAGE) {
      throw new Error(`strict scan: subject search hit the ${STRICT_SEARCH_PAGE}-message page limit, results may be truncated, scan stopped before any write`);
    }

    // The subject search is DISCOVERY of related mail, not the source of truth.
    // It only looks back 14 days and takes a single page, so emails the user
    // explicitly selected could be missing from it entirely — 7 of 50
    // recipients silently vanished from a scan sheet that way
    // (Eddie, 2026-09-15). Anything selected is always scanned, whatever its
    // age and whether or not the search happened to return it.
    const searchIds = new Set(messages.map(m => m.id).filter(Boolean) as string[]);
    const forced = (includeMessageIds ?? []).filter(id => id && !searchIds.has(id));
    if (forced.length > 0) {
      console.log(`[Gmail] Adding ${forced.length} explicitly selected message(s) the subject search missed`);
      for (const id of forced) messages.push({ id } as GmailMessageFull);
    }

    if (messages.length === 0) {
      return [];
    }

    // Map to track unique recipients (by email) with their appointment info
    const recipientMap = new Map<string, RecipientWithAppointment>();

    // Filter messages with valid IDs
    const validMessages = messages.filter((m: GmailMessageListItem) => m.id);
    const startTime = Date.now();

    // Batch fetch all messages with concurrency control (5 concurrent requests)
    // Each fetch wrapped in circuit breaker via core-api (TD-05)
    console.log(`[Gmail] Fetching ${validMessages.length} messages with concurrency=5...`);
    const fetchResults = await batchWithConcurrency(
      validMessages,
      async (message: GmailMessageListItem) => {
        const msgResponse = await gmailCircuit.execute(() =>
          coreApiGoogle.gmail.getMessage(message.id!)
        );
        return msgResponse as GmailMessageFull;
      },
      5 // concurrency limit to avoid Gmail rate limits
    );

    const fetchTime = Date.now() - startTime;
    const successCount = fetchResults.filter(r => r.success).length;
    const failCount = fetchResults.filter(r => !r.success).length;
    console.log(`[Gmail] Fetched ${successCount} messages in ${fetchTime}ms (${failCount} failed)`);

    // Log any failures
    fetchResults.forEach((result, idx) => {
      if (!result.success) {
        console.error(`[Gmail] Failed to fetch message ${validMessages[idx].id}:`, result.error.message);
      }
    });
    if (scope && failCount > 0) {
      throw new Error(`strict scan: ${failCount} message(s) could not be read, scan stopped before any write`);
    }

    // Process successful fetches - extract recipients and prepare for appointment extraction
    interface MessageWithBody {
      toEmails: string[];
      fromEmail: string;
      bodyText: string;
      bodyHtml: string | null;
      messageId: string;
    }
    const messagesToProcess: MessageWithBody[] = [];

    for (const [fetchIdx, result] of fetchResults.entries()) {
      if (!result.success) continue;

      const msgData = result.value as GmailMessageFull;
      if (!msgData.id) msgData.id = validMessages[fetchIdx].id;
      if (scope && !messageInScope(msgData, scope)) {
        console.log(`[Gmail] Strict scope: dropped out-of-scope message ${msgData.id}`);
        continue;
      }
      const headers = msgData.payload?.headers ?? [];
      const fromHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'from');
      const fromEmail = fromHeader?.value || '';

      // Always extract body - needed for original recipient extraction
      const bodyText = extractEmailBody(msgData.payload);
      const bodyHtml = extractCodesAndLinks ? extractEmailBodyHtml(msgData.payload) : null;

      // For auto-forwarded emails, check X-Forwarded-For header first (contains original recipient)
      // Then try Delivered-To headers, body extraction, and finally To header
      let recipientEmails: string[] = [];

      // Debug: log relevant headers we rely on for recipient extraction
      const debugHeaders = headers
        .filter((h: GmailHeader) => {
          const n = h.name?.toLowerCase() ?? '';
          return n === 'x-forwarded-for' || n === 'x-x-forwarded-for' || n === 'resent-from' || n === 'delivered-to' || n === 'return-path' || n === 'to';
        })
        .map((h: GmailHeader) => `${h.name}=${h.value}`);
      console.log(`[Gmail] Recipient-extract headers for message ${msgData.id}: ${JSON.stringify(debugHeaders)}`);

      // Try X-Forwarded-For header (Gmail auto-forward includes original recipient here)
      // For multi-hop forwarding (e.g. original → ticketassociates → salemseats),
      // the outermost X-Forwarded-For contains the intermediate forwarder, not the
      // original recipient.  Walk ALL X-Forwarded-For headers (outermost first) and
      // collect every email that isn't our forwarding inbox or an excluded domain.
      const xffHeaders = headers.filter((h: GmailHeader) => h.name?.toLowerCase() === 'x-forwarded-for' || h.name?.toLowerCase() === 'x-x-forwarded-for');
      for (const xff of xffHeaders) {
        if (!xff.value) continue;
        const parts = xff.value.split(/\s+/);
        for (const part of parts) {
          if (!part.includes('@')) continue;
          const email = part.trim().toLowerCase();
          if (email === config.google.forwardingEmail?.toLowerCase()) continue;
          if (shouldExcludeRecipient(email)) continue;
          recipientEmails.push(email);
          console.log(`[Gmail] Found recipient from ${xff.name}: ${email}`);
          break; // take the first valid one from this header
        }
        if (recipientEmails.length > 0) break;
      }

      // Try Resent-From header (Outlook/Exchange auto-forward — the person who resent
      // the message is the original recipient). Standard RFC header for resent mail.
      if (recipientEmails.length === 0) {
        const resentFromHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'resent-from');
        if (resentFromHeader?.value) {
          const resentEmails = extractEmailAddresses(resentFromHeader.value);
          for (const raw of resentEmails) {
            const email = raw.toLowerCase();
            if (email === config.google.forwardingEmail?.toLowerCase()) continue;
            if (shouldExcludeRecipient(email)) continue;
            recipientEmails.push(email);
            console.log(`[Gmail] Found recipient from Resent-From: ${email}`);
            break;
          }
        }
      }

      // Try Delivered-To headers (there can be multiple - find one that's not the forwarding inbox)
      if (recipientEmails.length === 0) {
        const deliveredToHeaders = headers.filter((h: GmailHeader) => h.name?.toLowerCase() === 'delivered-to');
        for (const header of deliveredToHeaders) {
          if (header.value) {
            const email = header.value.trim().toLowerCase();
            // Skip the forwarding inbox itself and excluded domains
            if (email === config.google.forwardingEmail?.toLowerCase()) continue;
            if (shouldExcludeRecipient(email)) continue;
            recipientEmails.push(email);
            console.log(`[Gmail] Found recipient from Delivered-To: ${email}`);
            break; // Take the first valid one
          }
        }
      }

      // Try extracting from body (for manually forwarded emails with "To:" in body)
      if (recipientEmails.length === 0) {
        recipientEmails = extractOriginalToFromBody(bodyText);
        if (recipientEmails.length > 0) {
          console.log(`[Gmail] Found recipient from body: ${recipientEmails.join(', ')}`);
        }
      }

      // Fallback: try the header "To"
      if (recipientEmails.length === 0) {
        const toHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'to');
        if (toHeader?.value) {
          recipientEmails = extractEmailAddresses(toHeader.value);
          if (recipientEmails.length > 0) {
            console.log(`[Gmail] Found recipient from To header: ${recipientEmails.join(', ')}`);
          }
        }
      }

      // Last-resort fallback: parse the Return-Path SRS encoding.
      // Gmail auto-forwards encode the forwarder as: user+caf_=final=domain.com@user_domain.com
      // Outlook Exchange encodes as: user+SRS=xxxx=xxxx=orig_domain=localpart@forwarder_domain.com
      // Stripping everything between "+" and "@" yields the original recipient's base email.
      if (recipientEmails.length === 0) {
        const returnPathHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'return-path');
        const raw = returnPathHeader?.value?.replace(/[<>]/g, '').trim().toLowerCase() ?? '';
        if (raw.includes('+') && raw.includes('@')) {
          const plusIdx = raw.indexOf('+');
          const atIdx = raw.lastIndexOf('@');
          if (plusIdx < atIdx) {
            const base = raw.substring(0, plusIdx) + raw.substring(atIdx);
            if (base !== config.google.forwardingEmail?.toLowerCase() && !shouldExcludeRecipient(base)) {
              recipientEmails.push(base);
              console.log(`[Gmail] Found recipient from Return-Path SRS: ${base}`);
            }
          }
        }
      }

      if (recipientEmails.length === 0) {
        console.log(`[Gmail] No recipients found for message`);
        continue;
      }

      messagesToProcess.push({ toEmails: recipientEmails, fromEmail, bodyText, bodyHtml, messageId: msgData.id ?? '' });
    }

    // Extract appointments with Claude unless skipped (3 concurrent to avoid API limits)
    let appointmentResults: Array<{ success: true; value: { appointmentDate: string | null; appointmentTime: string | null; rawDateTime: string | null; additionalAppointment: string | null; custom: Record<string, string | null> | null; presaleCode: string | null } } | { success: false; error: Error }> = [];

    if (messagesToProcess.length > 0 && !skipAppointmentExtraction) {
      const appointmentStartTime = Date.now();
      console.log(`[Gmail] Extracting appointments from ${messagesToProcess.length} emails with concurrency=3...`);

      appointmentResults = await batchWithConcurrency(
        messagesToProcess,
        async (msg) => extractAppointmentTime(msg.bodyText, normalizedSubject, msg.fromEmail, instructions),
        3 // lower concurrency for Claude API
      );

      const appointmentTime = Date.now() - appointmentStartTime;
      const appointmentSuccess = appointmentResults.filter(r => r.success).length;
      console.log(`[Gmail] Extracted ${appointmentSuccess} appointments in ${appointmentTime}ms`);
    } else if (skipAppointmentExtraction) {
      console.log(`[Gmail] Skipping appointment extraction (skipAppointmentExtraction=true)`);
    }

    // Combine recipients with their appointment info and optional codes/links
    if (messagesToProcess.length > 0) {
      messagesToProcess.forEach((msg, idx) => {
        const appointmentResult = appointmentResults[idx];
        const appointmentInfo = appointmentResult?.success
          ? appointmentResult.value
          : { appointmentDate: null, appointmentTime: null, rawDateTime: null, additionalAppointment: null, custom: null, presaleCode: null };

        // Extract code and link if requested (presale content)
        // The AI read (already done for the time) finds codes in any layout; the
        // fixed patterns only catch "code: ABC123" and missed a code sitting on
        // its own line under "your unique offer code (located directly below)"
        // on every Brewers World Series presale email (Eddie, 2026-10-13).
        const code = extractCodesAndLinks ? (appointmentInfo.presaleCode || extractCodeFromBody(msg.bodyText)) : null;
        const link = extractCodesAndLinks ? extractLinkFromBody(msg.bodyText, msg.bodyHtml ?? undefined) : null;

        for (const email of msg.toEmails) {
          const normalizedEmail = email.toLowerCase();

          // Skip the forwarding inbox itself and excluded domains
          if (normalizedEmail === config.google.forwardingEmail?.toLowerCase()) continue;
          if (shouldExcludeRecipient(normalizedEmail)) continue;

          // Every contributing message id is kept, whichever entry wins below.
          const prior = recipientMap.get(normalizedEmail);
          const sourceMessageIds = Array.from(new Set([...(prior?.sourceMessageIds ?? []), msg.messageId].filter(Boolean)));
          if (prior) prior.sourceMessageIds = sourceMessageIds;

          // Only add if we don't have this recipient yet, or if this one has appointment info
          if (!recipientMap.has(normalizedEmail) || appointmentInfo.appointmentDate) {
            recipientMap.set(normalizedEmail, {
              sourceMessageIds,
              email: normalizedEmail,
              appointmentDate: appointmentInfo.appointmentDate,
              appointmentTime: appointmentInfo.appointmentTime,
              rawDateTime: appointmentInfo.rawDateTime,
              additionalAppointment: appointmentInfo.additionalAppointment,
              code,
              link,
              custom: appointmentInfo.custom || null,
            });
          }
        }
      });
    }

    const totalTime = Date.now() - startTime;
    console.log(`[Gmail] Total findRelatedRecipients: ${totalTime}ms for ${validMessages.length} messages`);

    const results = Array.from(recipientMap.values());

    // Sort by appointment date (nulls last)
    results.sort((a, b) => {
      if (!a.rawDateTime && !b.rawDateTime) return 0;
      if (!a.rawDateTime) return 1;
      if (!b.rawDateTime) return -1;
      return a.rawDateTime.localeCompare(b.rawDateTime);
    });

    console.log(`Found ${results.length} unique recipients with appointments`);
    return results;

  } catch (error) {
    console.error('Gmail search error:', error);
    throw error;
  }
}

/**
 * Enrich recipients with appointment times using Claude
 * Call this AFTER posting the initial email list to get appointment times asynchronously
 *
 * @param subject - Email subject to search for (used for Claude context)
 * @param recipients - Recipients to enrich (from findRelatedRecipients with skipAppointmentExtraction)
 * @returns Recipients with appointment times filled in
 */
/** Body text that carries login details (username / password lines). */
const LOGIN_HINT = /(user\s*name|password)\s*(\([^)]*\))?\s*:/i;

export async function enrichRecipientsWithAppointments(
  subject: string,
  recipients: RecipientWithAppointment[],
  instructions?: string,
  onlyMessageIds?: string[]
): Promise<RecipientWithAppointment[]> {
  if (recipients.length === 0) {
    return recipients;
  }

  const normalizedSubject = normalizeSubject(subject);
  console.log(`[Gmail] Enriching ${recipients.length} recipients with appointment times...`);

  // Re-fetch messages to get body text for appointment extraction
  // Build search query - last 14 days
  const fourteenDaysAgo = new Date();
  fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);
  const afterDate = fourteenDaysAgo.toISOString().split('T')[0].replace(/-/g, '/');

  const query = `subject:"${normalizedSubject}" after:${afterDate}`;

  try {
    const searchResponse = onlyMessageIds
      ? onlyMessageIds.map(id => ({ id }))
      : await gmailCircuit.execute(() =>
          coreApiGoogle.gmail.listMessages({
            maxResults: 200,
            q: query,
          })
        );

    const messages = (Array.isArray(searchResponse) ? searchResponse : []) as GmailMessageFull[];
    if (messages.length === 0) {
      return recipients;
    }

    // Fetch message details
    const validMessages = messages.filter((m: GmailMessageListItem) => m.id);
    const fetchResults = await batchWithConcurrency(
      validMessages,
      async (message: GmailMessageListItem) => {
        const msgResponse = await gmailCircuit.execute(() =>
          coreApiGoogle.gmail.getMessage(message.id!)
        );
        return msgResponse as GmailMessageFull;
      },
      5
    );

    const wantsLogin = /user\s*name|password|account number|code/i.test(instructions ?? '');
    // Build email -> body text mapping
    // IMPORTANT: Use same recipient extraction logic as findRelatedRecipients
    // to properly handle X-Forwarded-For headers from Gmail auto-forwarding
    const emailToBody = new Map<string, { bodyText: string; fromEmail: string }>();
    for (const result of fetchResults) {
      if (!result.success) continue;

      const msgData = result.value as GmailMessageFull;
      const headers = msgData.payload?.headers ?? [];
      const fromHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'from');
      const fromEmail = fromHeader?.value || '';
      const bodyText = extractEmailBody(msgData.payload);

      // Use same recipient extraction logic as findRelatedRecipients
      let recipientEmails: string[] = [];

      // Try X-Forwarded-For header (Gmail auto-forward includes original recipient here)
      const xForwardedFor = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'x-forwarded-for');
      if (xForwardedFor?.value) {
        // Format: "original@email.com forwarding@inbox.com" - we want the first one
        const parts = xForwardedFor.value.split(/\s+/);
        if (parts.length > 0 && parts[0].includes('@')) {
          recipientEmails.push(parts[0]);
        }
      }

      // Try Delivered-To headers (there can be multiple - find one that's not the forwarding inbox)
      if (recipientEmails.length === 0) {
        const deliveredToHeaders = headers.filter((h: GmailHeader) => h.name?.toLowerCase() === 'delivered-to');
        for (const header of deliveredToHeaders) {
          if (header.value) {
            const email = header.value.trim().toLowerCase();
            // Skip the forwarding inbox itself and excluded domains
            if (email === config.google.forwardingEmail?.toLowerCase()) continue;
            if (shouldExcludeRecipient(email)) continue;
            recipientEmails.push(email);
            break; // Take the first valid one
          }
        }
      }

      // Try extracting from body (for manually forwarded emails with "To:" in body)
      if (recipientEmails.length === 0) {
        recipientEmails = extractOriginalToFromBody(bodyText);
      }

      // Fallback: try the header "To"
      if (recipientEmails.length === 0) {
        const toHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'to');
        if (toHeader?.value) {
          recipientEmails.push(...extractEmailAddresses(toHeader.value));
        }
      }

      for (const email of recipientEmails) {
        const normalizedEmail = email.toLowerCase();
        const existing = emailToBody.get(normalizedEmail);
        // One body per recipient. Newest wins, except that when the scan asks
        // for a login or code, an email that has one beats one that doesn't:
        // teams send the time first and the login later under the same
        // subject (Cubs relocation 2026-10-23: 18 rows read the notice).
        if (!existing || (wantsLogin && !LOGIN_HINT.test(existing.bodyText) && LOGIN_HINT.test(bodyText))) {
          emailToBody.set(normalizedEmail, { bodyText, fromEmail });
        }
      }
    }

    // Debug: Log what we found in emailToBody map
    console.log(`[Gmail] Built emailToBody map with ${emailToBody.size} unique recipients`);
    if (emailToBody.size > 0 && emailToBody.size <= 10) {
      console.log(`[Gmail] Mapped emails: ${Array.from(emailToBody.keys()).join(', ')}`);
    }

    // Extract appointments for each recipient
    const recipientsToEnrich = recipients.filter(r => emailToBody.has(r.email));
    const unmatchedRecipients = recipients.filter(r => !emailToBody.has(r.email));

    console.log(`[Gmail] Extracting appointments from ${recipientsToEnrich.length} emails with concurrency=3...`);
    if (unmatchedRecipients.length > 0) {
      console.log(`[Gmail] WARNING: ${unmatchedRecipients.length} recipients not found in emailToBody map`);
      if (unmatchedRecipients.length <= 5) {
        console.log(`[Gmail] Unmatched: ${unmatchedRecipients.map(r => r.email).join(', ')}`);
      }
    }

    const appointmentResults = await batchWithConcurrency(
      recipientsToEnrich,
      async (recipient) => {
        const emailData = emailToBody.get(recipient.email);
        if (!emailData) {
          return { appointmentDate: null, appointmentTime: null, rawDateTime: null, additionalAppointment: null, custom: null, presaleCode: null };
        }
        return extractAppointmentTime(emailData.bodyText, normalizedSubject, emailData.fromEmail, instructions);
      },
      3
    );

    console.log(`[Gmail] Appointment extraction complete`);

    // Update recipients with appointment info
    const enrichedRecipients = recipients.map(recipient => {
      const idx = recipientsToEnrich.findIndex(r => r.email === recipient.email);
      if (idx === -1) return recipient;

      const result = appointmentResults[idx];
      if (!result.success) return recipient;

      return {
        ...recipient,
        appointmentDate: result.value.appointmentDate,
        appointmentTime: result.value.appointmentTime,
        rawDateTime: result.value.rawDateTime,
        additionalAppointment: result.value.additionalAppointment,
        custom: result.value.custom || null,
      };
    });

    // Sort by appointment date (nulls last)
    enrichedRecipients.sort((a, b) => {
      if (!a.rawDateTime && !b.rawDateTime) return 0;
      if (!a.rawDateTime) return 1;
      if (!b.rawDateTime) return -1;
      return a.rawDateTime.localeCompare(b.rawDateTime);
    });

    const withAppointments = enrichedRecipients.filter(r => r.appointmentDate || r.appointmentTime);
    console.log(`[Gmail] Found ${withAppointments.length} recipients with appointment times`);

    return enrichedRecipients;
  } catch (error) {
    console.error('[Gmail] Error enriching with appointments:', error);
    return recipients; // Return original recipients on error
  }
}

/**
 * Extract plain text body from Gmail message payload.
 *
 * Marketing emails often include a minimal text/plain alternative that's just
 * tracking URLs ("click here: https://..."), while the actual content lives in
 * text/html. We walk the whole tree, collect both, and pick whichever has more
 * non-URL textual content.
 */
function extractEmailBody(payload: any): string {
  if (!payload) return '';

  const plain: string[] = [];
  const html: string[] = [];
  collectBodies(payload, plain, html);

  const plainText = plain.join('\n').trim();
  const htmlText = html.length > 0 ? stripHtml(html.join('\n')) : '';

  // If only one part has content, use it
  if (!htmlText) return plainText;
  if (!plainText) return htmlText;

  // Score each by non-URL content. Marketing text/plain is mostly tracking
  // links; the HTML body has the real content.
  const plainScore = nonUrlCharCount(plainText);
  const htmlScore = nonUrlCharCount(htmlText);
  return htmlScore > plainScore ? htmlText : plainText;
}

function collectBodies(payload: any, plain: string[], html: string[]): void {
  if (!payload) return;
  const data = payload.body?.data;
  if (data) {
    if (payload.mimeType === 'text/plain') {
      plain.push(Buffer.from(data, 'base64').toString('utf-8'));
    } else if (payload.mimeType === 'text/html') {
      html.push(Buffer.from(data, 'base64').toString('utf-8'));
    }
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) collectBodies(part, plain, html);
  }
}

function stripHtml(html: string): string {
  return html
    // Drop <script>/<style> blocks entirely (their contents are noise)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    // Drop HTML comments
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Strip remaining tags
    .replace(/<[^>]*>/g, ' ')
    // Decode common entities
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Length of text after stripping http(s) URLs. Used to detect URL-only bodies. */
function nonUrlCharCount(text: string): number {
  return text.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().length;
}

/**
 * Extract the original "To" recipient from a forwarded email body
 * Looks for patterns like:
 * - "To: customer@example.com"
 * - "To: John Doe <customer@example.com>"
 *
 * Returns the extracted email addresses, or empty array if not found
 */
function extractOriginalToFromBody(bodyText: string): string[] {
  if (!bodyText) return [];

  // Common patterns for forwarded email "To:" lines
  // Match "To:" at start of line, followed by email(s)
  const toPatterns = [
    // "To: email@example.com" or "To: Name <email@example.com>"
    /^To:\s*(.+?)$/gim,
    // Gmail forward format: "To: email@example.com"
    /(?:---------- Forwarded message ---------[\s\S]*?)To:\s*(.+?)$/m,
  ];

  const foundEmails: string[] = [];

  for (const pattern of toPatterns) {
    pattern.lastIndex = 0;
    const match = pattern.exec(bodyText);
    if (match && match[1]) {
      // Extract email addresses from the matched To: line
      const emails = extractEmailAddresses(match[1]);
      foundEmails.push(...emails);
      if (foundEmails.length > 0) break; // Found some, stop searching
    }
  }

  // Deduplicate
  return [...new Set(foundEmails)];
}

/**
 * Map timezone abbreviations to IANA timezone names for programmatic conversion.
 * Covers all US sports team timezones.
 */
// Arizona teams — don't observe DST, always MST (America/Phoenix)
const ARIZONA_TEAMS = new Set([
  'arizona cardinals', 'cardinals',
  'arizona diamondbacks', 'diamondbacks', 'dbacks', 'd-backs',
  'phoenix suns', 'suns',
  'phoenix mercury', 'mercury',
  'arizona coyotes', 'coyotes',
]);

const TZ_ABBREV_TO_IANA: Record<string, string> = {
  'CT': 'America/Chicago',
  'CST': 'America/Chicago',
  'CDT': 'America/Chicago',
  'MT': 'America/Denver',
  'MST': 'America/Phoenix',   // MST = no DST (Arizona); Denver teams say MDT in summer
  'MDT': 'America/Denver',
  'PT': 'America/Los_Angeles',
  'PST': 'America/Los_Angeles',
  'PDT': 'America/Los_Angeles',
  'ET': 'America/New_York',
  'EST': 'America/New_York',
  'EDT': 'America/New_York',
};

/**
 * Convert a naive ISO datetime from a source timezone to Eastern Time.
 * Uses Intl.DateTimeFormat for correct DST handling.
 *
 * @param isoDateTime - ISO 8601 without timezone offset, e.g. "2026-03-15T14:00:00"
 * @param sourceTzAbbrev - Timezone abbreviation, e.g. "CT", "PT", "MT"
 * @returns Converted date/time fields, or null if conversion fails
 */
function convertToET(
  isoDateTime: string,
  sourceTzAbbrev: string
): { rawDateTime: string; appointmentDate: string; appointmentTime: string } | null {
  const sourceIana = TZ_ABBREV_TO_IANA[sourceTzAbbrev];
  if (!sourceIana) return null;

  try {
    // Parse the naive ISO string as a date in the source timezone.
    // We do this by formatting the date parts in the source timezone to find the UTC offset,
    // then constructing the correct UTC instant.
    const [datePart, timePart] = isoDateTime.split('T');
    if (!datePart || !timePart) return null;

    const [year, month, day] = datePart.split('-').map(Number);
    const [hour, minute, secondStr] = timePart.split(':');
    const second = parseInt(secondStr || '0', 10);

    // Create a rough UTC date to start with, then find the actual UTC offset for the source tz
    const roughDate = new Date(Date.UTC(year, month - 1, day, parseInt(hour), parseInt(minute), second));

    // Get what the source timezone shows for this UTC instant
    const sourceFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: sourceIana,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    const sourceParts = Object.fromEntries(
      sourceFormatter.formatToParts(roughDate).map(p => [p.type, p.value])
    );
    const sourceHour = parseInt(sourceParts.hour || '0', 10);

    // The difference between what we wanted (hour) and what the source tz shows (sourceHour)
    // tells us how to adjust to get the correct UTC instant
    let hourDiff = parseInt(hour) - sourceHour;
    // Handle day boundary wrapping
    if (hourDiff > 12) hourDiff -= 24;
    if (hourDiff < -12) hourDiff += 24;

    const correctUtc = new Date(roughDate.getTime() + hourDiff * 3600000);

    // Now format in ET
    const etFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    const etParts = Object.fromEntries(
      etFormatter.formatToParts(correctUtc).map(p => [p.type, p.value])
    );

    const etYear = etParts.year;
    const etMonth = etParts.month;
    const etDay = etParts.day;
    const etHour = etParts.hour === '24' ? '00' : etParts.hour;
    const etMinute = etParts.minute;

    const rawDateTime = `${etYear}-${etMonth}-${etDay}T${etHour}:${etMinute}:00`;

    // Human-readable date
    const dateFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short', month: 'short', day: 'numeric',
    });
    const appointmentDate = dateFormatter.format(correctUtc);

    // Human-readable time
    const timeFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric', minute: '2-digit', hour12: true,
    });
    const appointmentTime = `${timeFormatter.format(correctUtc)} ET`;

    return { rawDateTime, appointmentDate, appointmentTime };
  } catch (error) {
    console.error(`[Gmail] Timezone conversion error:`, error);
    return null;
  }
}

/**
 * Use Claude via core-api to extract appointment date/time from email body
 * Times are extracted as-is, then converted to ET programmatically
 */
async function extractAppointmentTime(emailBody: string, subject?: string, fromEmail?: string, instructions?: string): Promise<{
  appointmentDate: string | null;
  appointmentTime: string | null;
  rawDateTime: string | null;
  additionalAppointment: string | null;
  custom: Record<string, string | null> | null;
  presaleCode: string | null;
}> {
  if (!emailBody || emailBody.length < 20) {
    console.log(`[Gmail] Skipping appointment extraction: body too short (${emailBody?.length || 0} chars)`);
    return { appointmentDate: null, appointmentTime: null, rawDateTime: null, additionalAppointment: null, custom: null, presaleCode: null };
  }

  // Debug: Log what we're about to analyze
  console.log(`[Gmail] Extracting appointment from email (${emailBody.length} chars), from: ${fromEmail || 'unknown'}, subject: ${subject || 'none'}`);

  try {
    // Use current year for date examples to avoid Claude defaulting to old years
    const currentYear = new Date().getFullYear();

    // Build email content with from address (most reliable for team detection via domain)
    const emailParts: string[] = [];
    if (fromEmail) {
      emailParts.push(`From: ${fromEmail}`);
    }
    if (subject) {
      emailParts.push(`Subject: ${subject}`);
    }
    emailParts.push('', emailBody);
    const emailContent = emailParts.join('\n');

    const systemPrompt = `Extract appointment/event date and time from emails. Look for:
- Presale appointments
- Relocation meetings
- Selection appointments
- Scheduled times for ticket-related events

IMPORTANT - TEAM DETECTION (in priority order):
1. FIRST: Look for the team name explicitly mentioned in the email BODY (most reliable)
2. SECOND: Check the From email domain (e.g., @astros.com = Astros, @buccaneers.com = Buccaneers)
3. THIRD: Fall back to the subject line if needed

IMPORTANT: Return the appointment time EXACTLY as stated in the email. Do NOT convert timezones.
If the email says "2:00 PM CT", return "2:00 PM CT". If it says "3:00 PM" with no timezone, return "3:00 PM".

Today's date is ${new Date().toISOString().split('T')[0]}. When dates don't specify a year, use ${currentYear} (or ${currentYear + 1} if the date has clearly passed this year).

If the email contains MULTIPLE appointments, return the EARLIEST one as the primary appointment and list any others in additionalAppointments.

Return ONLY a JSON object with:
- appointmentDate: Human readable DATE only like "Tue Dec 20" or "December 20, ${currentYear}" or null if not found
- appointmentTime: The time EXACTLY as stated in the email like "2:00 PM" or "2:00 PM CT" or null if not found
- rawDateTime: ISO 8601 format with the ORIGINAL time (no timezone conversion) like "${currentYear}-12-20T14:00:00" or null if not found
- detectedTeam: The team name detected, or null if none found
- originalTimezone: The timezone stated in the email (e.g., "PT", "CT", "MT", "ET"), or if not stated, infer from the detected team's home city. Return null if unknown.
- additionalAppointments: Array of other appointments if the email has more than one, each as a string like "Tue Dec 21 3:00 PM CT". Null if only one or no appointment.
- presaleCode: The presale, offer, access or unlock code (or password) this email gives the recipient to enter, copied EXACTLY as written, including when it sits on its own line under a sentence like "enter your unique offer code (located directly below)". Null if the email gives no such code. Never a discount code for food or merchandise, and never invent one.
${instructions ? `\nAdditionally, extract ONLY what is described here: "${instructions}"\n\nReturn these in a "custom" object. Rules:\n- ONLY include keys for what was explicitly requested. Nothing else.\n- If the request says "password", return {"custom": {"password": "..."}}. Do NOT also return email, loginUrl, loginLink, or any other field.\n- One key per requested field. No duplicates. No related fields. No extras.\n- If a requested field is not found in the email, set its value to null.\n` : ''}
If no appointment is mentioned, return null for all fields.`;

    // Use core-api Claude analyze endpoint wrapped in circuit breaker (TD-05)
    const response = await claudeCircuit.execute(() =>
      coreApiClaude.analyze({
        content: `Extract the appointment date/time from this email:\n\n${emailContent}`,
        systemPrompt,
        // Haiku 5.5 (Eddie, 2026-10-07). On 40 real relocation emails it read the
        // same date, time and time zone as Sonnet 4.6 on 39, at a fraction of the
        // cost. The 5.5 models think before answering, so the old 256-token
        // allowance came back blank: give them room.
        model: getCachedConfig().claude.models.fast,
        maxTokens: instructions ? 2560 : 2048,
      })
    );

    // core-api returns { text: "..." } — read .text (with .content fallback for safety)
    const claudeResponse = response as { ok?: boolean; text?: string; content?: string; error?: string; model?: string; usage?: unknown };
    const text = claudeResponse.text || claudeResponse.content || '';

    // Debug: Log full response if content is empty or ok=false
    if (!text || claudeResponse.ok === false) {
      console.log(`[Gmail] WARNING: Claude issue. ok=${claudeResponse.ok}, error=${claudeResponse.error}, model=${claudeResponse.model}, usage=${JSON.stringify(claudeResponse.usage)}`);
      console.log(`[Gmail] Full response:`, JSON.stringify(response).slice(0, 800));
    }

    // Strip markdown code fences if present (Claude sometimes wraps JSON in ```json ... ```)
    let cleanText = text.trim();
    if (cleanText.startsWith('```')) {
      cleanText = cleanText.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    }

    // Parse JSON from response
    const jsonMatch = cleanText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);

        // Log what was extracted
        if (parsed.appointmentDate || parsed.appointmentTime) {
          console.log(`[Gmail] Extracted: date="${parsed.appointmentDate}", time="${parsed.appointmentTime}", raw="${parsed.rawDateTime}", team="${parsed.detectedTeam}", tz="${parsed.originalTimezone}"`);
        } else {
          console.log(`[Gmail] No appointment found in email body (first 100 chars): ${emailBody.slice(0, 100).replace(/\n/g, ' ')}`);
        }

        // Convert from source timezone to ET programmatically
        let rawDateTime = parsed.rawDateTime || null;
        let appointmentTime = parsed.appointmentTime || null;
        let appointmentDate = parsed.appointmentDate || null;
        let sourceTz = parsed.originalTimezone?.toUpperCase()?.replace(/[^A-Z]/g, '') || null;

        // Arizona teams don't observe DST — force MST (America/Phoenix) even if email says "MT"
        const detectedTeamLower = (parsed.detectedTeam || '').toLowerCase();
        if (ARIZONA_TEAMS.has(detectedTeamLower) && (sourceTz === 'MT' || sourceTz === 'MDT')) {
          console.log(`[Gmail] Arizona team "${parsed.detectedTeam}" detected — overriding ${sourceTz} → MST (no DST)`);
          sourceTz = 'MST';
        }

        if (rawDateTime && sourceTz && sourceTz !== 'ET' && sourceTz !== 'EST' && sourceTz !== 'EDT') {
          const converted = convertToET(rawDateTime, sourceTz);
          if (converted) {
            console.log(`[Gmail] Timezone conversion: ${rawDateTime} (${sourceTz}) → ${converted.rawDateTime} (ET)`);
            rawDateTime = converted.rawDateTime;
            appointmentTime = converted.appointmentTime;
            appointmentDate = converted.appointmentDate;
          } else {
            console.log(`[Gmail] WARNING: Could not convert timezone ${sourceTz} → ET, using original time`);
          }
        }

        // Build additional appointment note if multiple appointments found
        let additionalAppointment: string | null = null;
        if (parsed.additionalAppointments && Array.isArray(parsed.additionalAppointments) && parsed.additionalAppointments.length > 0) {
          additionalAppointment = 'Also: ' + parsed.additionalAppointments.join(', ');
          console.log(`[Gmail] Additional appointments: ${additionalAppointment}`);
        }

        // Codes have no spaces; anything else is the model describing, not copying.
        const presaleCode = typeof parsed.presaleCode === 'string' && /^\S{3,40}$/.test(parsed.presaleCode.trim())
          ? parsed.presaleCode.trim()
          : null;

        return {
          appointmentDate,
          appointmentTime,
          rawDateTime,
          additionalAppointment,
          custom: parsed.custom || null,
          presaleCode,
        };
      } catch (parseError) {
        console.warn('[Gmail] Failed to parse Claude response as JSON:', parseError);
        return { appointmentDate: null, appointmentTime: null, rawDateTime: null, additionalAppointment: null, custom: null, presaleCode: null };
      }
    }

    console.warn('[Gmail] No JSON found in Claude response. Raw response:', text.slice(0, 200));
    return { appointmentDate: null, appointmentTime: null, rawDateTime: null, additionalAppointment: null, custom: null, presaleCode: null };
  } catch (error) {
    console.error('Error extracting appointment time:', error);
    return { appointmentDate: null, appointmentTime: null, rawDateTime: null, additionalAppointment: null, custom: null, presaleCode: null };
  }
}

/**
 * Extract email addresses from a header value
 * Handles formats like: "John Doe <john@example.com>, jane@example.com"
 */
function extractEmailAddresses(headerValue: string): string[] {
  const emails: string[] = [];

  // Match email addresses in angle brackets or standalone
  const emailRegex = /(?:<([^>]+)>|([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}))/g;

  let match;
  while ((match = emailRegex.exec(headerValue)) !== null) {
    const email = match[1] || match[2];
    if (email) {
      emails.push(email.trim());
    }
  }

  return emails;
}

/**
 * Check if /scan command is in the email body
 * Now matches both /scan and /scantimes (merged behavior - always extracts times)
 */
export function shouldScanForRecipients(emailBody: string): boolean {
  return /\/scan(?:times)?\b/i.test(emailBody);
}

/**
 * Format recipient with appointment for subtask name
 */
export function formatRecipientSubtaskName(recipient: RecipientWithAppointment): string {
  if (recipient.appointmentDate && recipient.appointmentTime) {
    return `${recipient.email} - ${recipient.appointmentDate}, ${recipient.appointmentTime}`;
  }
  if (recipient.appointmentDate) {
    return `${recipient.email} - ${recipient.appointmentDate}`;
  }
  if (recipient.appointmentTime) {
    return `${recipient.email} - ${recipient.appointmentTime}`;
  }
  return recipient.email;
}

// ============================================================================
// /emailtask - Gmail Search for Task Creation
// ============================================================================

/**
 * Email found via Gmail search for /emailtask
 */
export interface GmailEmailResult {
  messageId: string;
  subject: string;
  from: string | null;
  to: string | null;
  date: Date;
  bodyText: string;
  bodyHtml: string | null;
}

export type EmailMatchMode = 'equals' | 'contains';

/**
 * Get today's date in Eastern Time as YYYY/MM/DD for Gmail query
 */
function getTodayEastern(): string {
  const now = new Date();
  // Format in Eastern time
  const eastern = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  // Convert from YYYY-MM-DD to YYYY/MM/DD
  return eastern.replace(/-/g, '/');
}

/**
 * Search Gmail for emails by subject via core-api
 *
 * @param subject - The subject to search for
 * @param matchMode - 'equals' for exact match, 'contains' for partial match
 * @param daysBack - Number of days to search (0 = today only, default)
 * @returns Array of matching emails sorted by date (most recent first)
 */
export async function searchEmailsBySubject(
  subject: string,
  matchMode: EmailMatchMode = 'equals',
  daysBack: number = 0
): Promise<GmailEmailResult[]> {
  const normalizedSubject = normalizeSubject(subject);

  // Build date range for Gmail query
  let afterDate: string;
  if (daysBack === 0) {
    afterDate = getTodayEastern();
  } else {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - daysBack);
    afterDate = startDate.toISOString().split('T')[0].replace(/-/g, '/');
  }

  // Gmail API uses "subject:" for partial match
  // We'll do exact matching client-side for 'equals' mode
  const query = `subject:"${normalizedSubject}" after:${afterDate}`;
  console.log(`Gmail search query: ${query} (matchMode: ${matchMode})`);

  try {
    // Wrapped in circuit breaker via core-api (TD-05)
    const searchResponse = await gmailCircuit.execute(() =>
      coreApiGoogle.gmail.listMessages({
        maxResults: 200,
        q: query,
      })
    );

    // core-api's listMessages returns the array directly, not wrapped in { messages: [...] }
    const messages = (Array.isArray(searchResponse) ? searchResponse : []) as GmailMessageFull[];
    console.log(`Gmail returned ${messages.length} messages`);

    if (messages.length === 0) {
      return [];
    }

    // Filter messages with valid IDs
    const validMessages = messages.filter((m: GmailMessageListItem) => m.id);
    const startTime = Date.now();

    // Batch fetch all messages with concurrency control (5 concurrent requests)
    // Each fetch wrapped in circuit breaker via core-api (TD-05)
    console.log(`[Gmail] Fetching ${validMessages.length} messages with concurrency=5...`);
    const fetchResults = await batchWithConcurrency(
      validMessages,
      async (message: GmailMessageListItem) => {
        const msgResponse = await gmailCircuit.execute(() =>
          coreApiGoogle.gmail.getMessage(message.id!)
        );
        return { id: message.id!, data: msgResponse as GmailMessageFull };
      },
      5 // concurrency limit to avoid Gmail rate limits
    );

    const fetchTime = Date.now() - startTime;
    const successCount = fetchResults.filter(r => r.success).length;
    const failCount = fetchResults.filter(r => !r.success).length;
    console.log(`[Gmail] Fetched ${successCount} messages in ${fetchTime}ms (${failCount} failed)`);

    // Log any failures
    fetchResults.forEach((result, idx) => {
      if (!result.success) {
        console.error(`[Gmail] Failed to fetch message ${validMessages[idx].id}:`, result.error.message);
      }
    });

    // Process successful fetches
    const results: GmailEmailResult[] = [];

    for (const result of fetchResults) {
      if (!result.success) continue;

      const { id: messageId, data: msgData } = result.value as { id: string; data: GmailMessageFull };
      const headers = msgData.payload?.headers ?? [];
      const subjectHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'subject');
      const fromHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'from');
      const toHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'to');
      const dateHeader = headers.find((h: GmailHeader) => h.name?.toLowerCase() === 'date');

      const emailSubject = subjectHeader?.value || '';
      const normalizedEmailSubject = normalizeSubject(emailSubject);

      // Apply client-side matching
      if (matchMode === 'equals') {
        // Exact match (case-insensitive)
        if (normalizedEmailSubject.toLowerCase() !== normalizedSubject.toLowerCase()) {
          continue; // Skip non-matching (log removed to reduce noise in batch mode)
        }
      }
      // 'contains' mode - Gmail already filtered, but double-check
      else if (!normalizedEmailSubject.toLowerCase().includes(normalizedSubject.toLowerCase())) {
        continue;
      }

      // Extract body
      const bodyText = extractEmailBody(msgData.payload);
      const bodyHtml = extractEmailBodyHtml(msgData.payload);

      // Parse date
      let date = new Date();
      if (dateHeader?.value) {
        const parsed = new Date(dateHeader.value);
        if (!isNaN(parsed.getTime())) {
          date = parsed;
        }
      }

      results.push({
        messageId,
        subject: emailSubject,
        from: fromHeader?.value || null,
        to: toHeader?.value || null,
        date,
        bodyText,
        bodyHtml,
      });
    }

    // Sort by date, most recent first
    results.sort((a, b) => b.date.getTime() - a.date.getTime());

    const totalTime = Date.now() - startTime;
    console.log(`[Gmail] Found ${results.length} emails matching "${normalizedSubject}" (${matchMode}) in ${totalTime}ms`);
    return results;

  } catch (error) {
    console.error('Gmail search error:', error);
    throw error;
  }
}

/**
 * Extract HTML body from Gmail message payload
 */
function extractEmailBodyHtml(payload: any): string | null {
  if (!payload) return null;

  // Check for HTML part
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return Buffer.from(payload.body.data, 'base64').toString('utf-8');
  }

  // Recursively check parts
  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/html' && part.body?.data) {
        return Buffer.from(part.body.data, 'base64').toString('utf-8');
      }
      const nested = extractEmailBodyHtml(part);
      if (nested) return nested;
    }
  }

  return null;
}
