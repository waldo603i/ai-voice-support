export const maxDuration = 30;

const VOICE_CALL_URL = (
  process.env.VOICE_CALL_URL || 'https://ai-voice-support.vercel.app'
).replace(/\/+$/, '');
const BOOKING_BASE_URL = (process.env.BOOKING_URL || VOICE_CALL_URL).replace(/\/+$/, '');
const CACHE_TTL_MS = 15 * 60 * 1000;
const FAQ_COLD_TIMEOUT_MS = 7000;
const FAQ_REFRESH_TIMEOUT_MS = 2500;
const HEDGE_DELAY_MS = 2000;
const PRIMARY_TIMEOUT_MS = 7500;
const FALLBACK_TIMEOUT_MS = 5000;
const MODEL_STICKY_MS = 3 * 60 * 1000;
const MODEL_COOLDOWN_MS = 2 * 60 * 1000;
const SHEETS_ACTION_TIMEOUT_MS = 8500;
const CLINIC_TIMEZONE = 'Asia/Manila';
const FALLBACK_REPLY =
  'Sorry, we are experiencing a brief technical issue right now. Please try again in a moment.';

interface FreeTierModel {
  id: string;
  thinkingConfig?: Record<string, unknown>;
}

const FREE_TIER_MODELS: FreeTierModel[] = [
  { id: 'gemini-helium', thinkingConfig: { thinkingLevel: 'MINIMAL' } },
  { id: 'gemini-4-hydrogen', thinkingConfig: { thinkingLevel: 'LOW' } },
  { id: 'gemini-3.8-flash', thinkingConfig: { thinkingLevel: 'LOW' } },
  { id: 'gemini-3.6-flash', thinkingConfig: { thinkingLevel: 'LOW' } },
  { id: 'gemini-3.5-flash-lite' },
  { id: 'gemini-3.1-flash-lite' },
  { id: 'gemini-3-flash-preview', thinkingConfig: { thinkingLevel: 'LOW' } },
  { id: 'gemini-2.5-flash-lite', thinkingConfig: { thinkingBudget: 0 } },
];

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: {
    name: string;
    args?: Record<string, string>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiContent {
  role: string;
  parts: GeminiPart[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: GeminiContent;
  }>;
}

interface QuickReply {
  content_type: 'text';
  title: string;
  payload: string;
}

interface BookingSummary {
  ticket_id?: string;
  customer_name?: string;
  preferred_date?: string;
}

interface OutgoingReply {
  text: string;
  kind: 'text' | 'calendar' | 'call';
  calendarDate?: string;
  quickReplies?: QuickReply[];
}

interface MessengerWebhookBody {
  object?: string;
  entry?: Array<{
    messaging?: Array<{
      timestamp?: number;
      sender?: { id?: string };
      postback?: { payload?: string; title?: string };
      message?: {
        mid?: string;
        text?: string;
        is_echo?: boolean;
        quick_reply?: { payload?: string };
      };
    }>;
  }>;
}

let faqCache = { text: '', fetchedAt: 0 };
let lastWorkingModel = { id: '', updatedAt: 0 };
const failedUntil = new Map<string, number>();
const sessions = new Map<string, GeminiContent[]>();
const processedMids = new Set<string>();

const CLINIC_TOOLS = {
  functionDeclarations: [
    {
      name: 'check_availability',
      description:
        'Check open 30-minute appointment slots for a given date (YYYY-MM-DD in Manila time). Always call this when a patient asks about a date, picks a date, or asks for another day.',
      parameters: {
        type: 'OBJECT',
        properties: {
          date: {
            type: 'STRING',
            description: 'Date in YYYY-MM-DD format (Manila time)',
          },
        },
        required: ['date'],
      },
    },
    {
      name: 'lookup_booking',
      description:
        'Look up active bookings in Google Sheets by ticket_id, customer_name, contact, or date (YYYY-MM-DD). ALWAYS call this before confirming an existing appointment or cancelling one. Never guess from chat history.',
      parameters: {
        type: 'OBJECT',
        properties: {
          ticket_id: { type: 'STRING', description: 'Ticket ID such as SUP-8718' },
          customer_name: { type: 'STRING', description: 'Patient full name or first name' },
          contact: { type: 'STRING', description: 'Patient mobile phone number' },
          date: { type: 'STRING', description: 'Optional appointment date YYYY-MM-DD' },
        },
      },
    },
    {
      name: 'cancel_booking',
      description:
        'Cancel an existing active booking in Google Sheets and reopen its 30-minute slot. Call lookup_booking first and pass the exact ticket_id whenever known.',
      parameters: {
        type: 'OBJECT',
        properties: {
          ticket_id: { type: 'STRING', description: 'Exact Ticket ID such as SUP-8718' },
          customer_name: { type: 'STRING', description: 'Patient full name' },
          contact: { type: 'STRING', description: 'Patient mobile phone number' },
          preferred_date: {
            type: 'STRING',
            description: 'Optional appointment date/time YYYY-MM-DD HH:mm',
          },
        },
      },
    },
    {
      name: 'save_booking',
      description:
        'Save a confirmed dental booking, reschedule, emergency slot, or callback request and return a ticket_id. ONLY call this AFTER checking the slot is open AND after the patient explicitly confirms their double-checked name, phone number, service, date, and 30-minute time slot. Never use this for cancellations.',
      parameters: {
        type: 'OBJECT',
        properties: {
          customer_name: { type: 'STRING', description: 'Full name of the patient' },
          contact: { type: 'STRING', description: 'Patient mobile phone number' },
          request_type: {
            type: 'STRING',
            description: 'Booking, Reschedule, Emergency, or Callback',
          },
          details: {
            type: 'STRING',
            description: 'Dental service requested or symptom/concern',
          },
          preferred_date: {
            type: 'STRING',
            description:
              'Strict 24-hour Manila slot YYYY-MM-DD HH:mm aligned to 30-min intervals (e.g. 2026-12-29 09:30), or N/A only for Callback',
          },
        },
        required: ['customer_name', 'contact', 'request_type', 'details', 'preferred_date'],
      },
    },
  ],
};

function getManilaTodayYMD(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function getManilaNowLabel(): string {
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: CLINIC_TIMEZONE,
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date());
}

function addDaysYMD(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function getNextOpenDateYMD(ymd: string): string {
  let candidate = addDaysYMD(ymd, 1);
  for (let i = 0; i < 7; i++) {
    const [y, m, d] = candidate.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow !== 0) return candidate; // Skip closed Sunday
    candidate = addDaysYMD(candidate, 1);
  }
  return candidate;
}

function formatPrettyDate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(dt);
}

function toDisplayTime(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hr12 = h % 12 === 0 ? 12 : h % 12;
  return `${hr12}:${mStr} ${suffix}`;
}

function hhmmToMins(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function selectWindowSlots(slots: string[], focusSlot?: string): string[] {
  const maxSlots = 11; // Leaves room for Next Day + Pick Date within Messenger's 13-button cap
  if (slots.length <= maxSlots) return slots;
  if (!focusSlot) return slots.slice(0, maxSlots);

  const targetMins = hhmmToMins(focusSlot);
  let closestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < slots.length; i++) {
    const diff = Math.abs(hhmmToMins(slots[i]) - targetMins);
    if (diff < bestDiff) {
      bestDiff = diff;
      closestIdx = i;
    }
  }

  let start = Math.max(0, closestIdx - Math.floor(maxSlots / 2));
  if (start + maxSlots > slots.length) {
    start = slots.length - maxSlots;
  }
  return slots.slice(start, start + maxSlots);
}

function buildSlotQuickReplies(date: string, slots: string[], focusSlot?: string): QuickReply[] {
  const picked = selectWindowSlots(slots, focusSlot);
  const replies: QuickReply[] = picked.map((hhmm) => ({
    content_type: 'text',
    title: toDisplayTime(hhmm).slice(0, 20),
    payload: `SLOT:${date}|${hhmm}`,
  }));

  const nextOpen = getNextOpenDateYMD(date);
  replies.push({
    content_type: 'text',
    title: 'Next Day',
    payload: `NEXT_DAY:${nextOpen}`,
  });
  replies.push({
    content_type: 'text',
    title: 'Pick Date 📅',
    payload: 'OPEN_CALENDAR',
  });
  return replies.slice(0, 13);
}

function buildConfirmQuickReplies(date?: string): QuickReply[] {
  return [
    {
      content_type: 'text',
      title: 'Confirm Booking',
      payload: 'CONFIRM_BOOKING',
    },
    {
      content_type: 'text',
      title: 'Change Time',
      payload: date ? `OPEN_SLOTS:${date}` : 'OPEN_CALENDAR',
    },
    {
      content_type: 'text',
      title: 'Pick Date 📅',
      payload: 'OPEN_CALENDAR',
    },
  ];
}

function buildCancelQuickReplies(bookings: BookingSummary[]): QuickReply[] {
  const replies: QuickReply[] = [];
  for (const b of bookings) {
    const tid = (b.ticket_id || '').trim();
    if (!tid) continue;
    replies.push({
      content_type: 'text',
      title: `Cancel ${tid}`.slice(0, 20),
      payload: `CANCEL_TICKET:${tid}`,
    });
    if (replies.length >= 10) break;
  }
  if (replies.length > 0) {
    replies.push({
      content_type: 'text',
      title: 'Keep Booking',
      payload: 'KEEP_BOOKING',
    });
  }
  return replies.slice(0, 13);
}

function appendSessionTurn(senderId: string, userText: string, modelText: string): void {
  const history = sessions.get(senderId) ?? [];
  const updated: GeminiContent[] = [
    ...history,
    { role: 'user', parts: [{ text: userText }] },
    { role: 'model', parts: [{ text: modelText }] },
  ].slice(-12);
  sessions.set(senderId, updated);
}

async function getLiveFaq(): Promise<string> {
  const now = Date.now();
  if (faqCache.text && now - faqCache.fetchedAt < CACHE_TTL_MS) {
    return faqCache.text;
  }

  const sheetsUrl = process.env.SHEETS_API_URL;
  if (!sheetsUrl) return faqCache.text;

  const timeoutMs = faqCache.text ? FAQ_REFRESH_TIMEOUT_MS : FAQ_COLD_TIMEOUT_MS;
  try {
    const res = await fetch(sheetsUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const data = (await res.json()) as { knowledge_text?: string };
      if (data.knowledge_text) {
        faqCache = { text: String(data.knowledge_text).trim(), fetchedAt: now };
      }
    }
  } catch (err) {
    console.error('Failed to fetch live FAQ:', err);
  }
  return faqCache.text;
}

async function getAvailableSlots(date: string): Promise<Record<string, unknown>> {
  const sheetsUrl = process.env.SHEETS_API_URL;
  if (!sheetsUrl) {
    return { status: 'error', message: 'Booking service is not configured.' };
  }

  const url = new URL(sheetsUrl);
  url.searchParams.set('action', 'slots');
  url.searchParams.set('date', date);

  try {
    const res = await fetch(url.toString(), {
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(SHEETS_ACTION_TIMEOUT_MS),
    });
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    console.error('Failed to check slots:', err);
    return { status: 'error', message: 'Could not check open slots right now.' };
  }
}

async function lookupBooking(args: Record<string, string>): Promise<Record<string, unknown>> {
  const sheetsUrl = process.env.SHEETS_API_URL;
  if (!sheetsUrl) {
    return { status: 'error', message: 'Booking service is not configured.' };
  }

  const url = new URL(sheetsUrl);
  url.searchParams.set('action', 'lookup');
  if (args.ticket_id?.trim()) url.searchParams.set('ticket_id', args.ticket_id.trim());
  if (args.customer_name?.trim()) url.searchParams.set('customer_name', args.customer_name.trim());
  if (args.contact?.trim()) url.searchParams.set('contact', args.contact.trim());
  if (args.date?.trim()) url.searchParams.set('date', args.date.trim());

  try {
    const res = await fetch(url.toString(), {
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(SHEETS_ACTION_TIMEOUT_MS),
    });
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    console.error('Failed to look up booking:', err);
    return { status: 'error', message: 'Could not look up bookings right now.' };
  }
}

async function cancelBooking(args: Record<string, string>): Promise<Record<string, unknown>> {
  const sheetsUrl = process.env.SHEETS_API_URL;
  if (!sheetsUrl) {
    return { status: 'error', message: 'Booking service is not configured.' };
  }

  try {
    const res = await fetch(sheetsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(SHEETS_ACTION_TIMEOUT_MS),
      body: JSON.stringify({
        action: 'cancel',
        ticket_id: args.ticket_id?.trim() || '',
        customer_name: args.customer_name?.trim() || '',
        contact: args.contact?.trim() || '',
        preferred_date: args.preferred_date?.trim() || '',
      }),
    });
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    console.error('Failed to cancel booking:', err);
    return { status: 'error', message: 'Could not cancel right now. Please try again.' };
  }
}

async function saveBooking(args: Record<string, string>): Promise<Record<string, unknown>> {
  const sheetsUrl = process.env.SHEETS_API_URL;
  if (!sheetsUrl) {
    return { status: 'error', message: 'Booking service is not configured.' };
  }

  try {
    const res = await fetch(sheetsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(SHEETS_ACTION_TIMEOUT_MS),
      body: JSON.stringify({
        channel: 'messenger',
        customer_name: args.customer_name || '',
        contact: args.contact || '',
        request_type: args.request_type || 'Booking',
        details: args.details || '',
        preferred_date: args.preferred_date || 'N/A',
      }),
    });
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    console.error('Failed to save booking:', err);
    return { status: 'error', message: 'Could not save right now. Please try again.' };
  }
}

async function fetchModel(
  model: FreeTierModel,
  apiKey: string,
  systemPrompt: string,
  contents: GeminiContent[],
  timeoutMs: number,
  cancelController: AbortController
): Promise<{ data: GeminiResponse; model: string }> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model.id}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const payload: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents,
    tools: [CLINIC_TOOLS],
  };
  if (model.thinkingConfig) {
    payload.generationConfig = { thinkingConfig: model.thinkingConfig };
  }

  const localController = new AbortController();
  const onParentAbort = () => localController.abort();
  if (cancelController.signal.aborted) {
    throw new Error(`${model.id} (aborted)`);
  }
  cancelController.signal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => localController.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: localController.signal,
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      const data = (await res.json()) as GeminiResponse;
      failedUntil.delete(model.id);
      lastWorkingModel = { id: model.id, updatedAt: Date.now() };
      return { data, model: model.id };
    }

    const errText = await res.text();
    if (res.status === 401) {
      throw new Error(`Gemini API 401: ${errText}`);
    }

    failedUntil.set(model.id, Date.now() + MODEL_COOLDOWN_MS);
    console.warn(`Skipping ${model.id} (${res.status}):`, errText.slice(0, 200));
    throw new Error(`${model.id} (${res.status})`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('Gemini API 401:')) {
      throw err;
    }
    if (!cancelController.signal.aborted) {
      failedUntil.set(model.id, Date.now() + MODEL_COOLDOWN_MS);
      console.warn(`Skipping ${model.id} after error:`, msg);
    }
    throw new Error(`${model.id} (${msg})`);
  } finally {
    clearTimeout(timer);
    cancelController.signal.removeEventListener('abort', onParentAbort);
  }
}

async function raceModels(
  models: FreeTierModel[],
  apiKey: string,
  systemPrompt: string,
  contents: GeminiContent[],
  timeoutMs: number,
  staggerMs: number
): Promise<{ data: GeminiResponse; model: string }> {
  const controller = new AbortController();
  const errors: string[] = [];

  return new Promise((resolve, reject) => {
    let remaining = models.length;
    let settled = false;
    let launchedSecond = false;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finishSuccess = (result: { data: GeminiResponse; model: string }) => {
      if (settled) return;
      settled = true;
      timers.forEach((t) => clearTimeout(t));
      controller.abort();
      resolve(result);
    };

    const finishError = (msg: string) => {
      errors.push(msg);
      remaining -= 1;
      if (!settled && remaining <= 0) {
        settled = true;
        timers.forEach((t) => clearTimeout(t));
        reject(new Error(errors.join(', ')));
      }
    };

    const launchIndex = (index: number) => {
      if (settled) return;
      if (index === 1) {
        if (launchedSecond) return;
        launchedSecond = true;
      }
      const model = models[index];
      fetchModel(model, apiKey, systemPrompt, contents, timeoutMs, controller).then(
        finishSuccess,
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.startsWith('Gemini API 401:')) {
            if (!settled) {
              settled = true;
              timers.forEach((t) => clearTimeout(t));
              controller.abort();
              reject(err);
            }
            return;
          }
          if (index === 0 && models.length > 1) {
            launchIndex(1);
          }
          finishError(msg);
        }
      );
    };

    launchIndex(0);
    if (models.length > 1) {
      if (staggerMs > 0) {
        timers.push(setTimeout(() => launchIndex(1), staggerMs));
      } else {
        launchIndex(1);
      }
    }
  });
}

async function callGemini(
  systemPrompt: string,
  contents: GeminiContent[],
  preferredModel?: string
): Promise<{ data: GeminiResponse; model: string }> {
  const apiKey = process.env.GOOGLE_API_KEY ?? '';
  const now = Date.now();
  const ordered = [...FREE_TIER_MODELS];

  const isStickyFresh = now - lastWorkingModel.updatedAt < MODEL_STICKY_MS;
  const stickyId = preferredModel || (isStickyFresh ? lastWorkingModel.id : '');
  if (stickyId) {
    const idx = ordered.findIndex((m) => m.id === stickyId);
    if (idx > 0) {
      const [picked] = ordered.splice(idx, 1);
      ordered.unshift(picked);
    }
  }

  const healthy = ordered.filter((m) => (failedUntil.get(m.id) ?? 0) <= now);
  const cooling = ordered.filter((m) => (failedUntil.get(m.id) ?? 0) > now);
  const queue = [...healthy, ...cooling];

  const primary = queue.shift();
  if (!primary) {
    throw new Error('No Gemini models configured');
  }

  const fastIdx = queue.findIndex((m) => m.id === 'gemini-3.5-flash-lite');
  const fastBackup = fastIdx >= 0 ? queue.splice(fastIdx, 1)[0] : queue.shift();
  const firstPair = fastBackup ? [primary, fastBackup] : [primary];
  const allErrors: string[] = [];

  try {
    return await raceModels(
      firstPair,
      apiKey,
      systemPrompt,
      contents,
      PRIMARY_TIMEOUT_MS,
      HEDGE_DELAY_MS
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('Gemini API 401:')) throw err;
    allErrors.push(msg);
  }

  for (let i = 0; i < queue.length; i += 2) {
    const pair = queue.slice(i, i + 2);
    try {
      return await raceModels(pair, apiKey, systemPrompt, contents, FALLBACK_TIMEOUT_MS, 0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('Gemini API 401:')) throw err;
      allErrors.push(msg);
    }
  }

  throw new Error(`All free-tier Gemini models failed: ${allErrors.join(', ')}`);
}

async function generateReply(senderId: string, userText: string): Promise<OutgoingReply> {
  const liveFaq = await getLiveFaq();
  const nowLabel = getManilaNowLabel();
  const todayYMD = getManilaTodayYMD();

  const systemPrompt = `You are the friendly front-desk assistant for BrightSmile Dental Studio on Facebook Messenger.
Current date and time in Manila (Asia/Manila): ${nowLabel} (today is ${todayYMD}).
Reply in natural, warm, polite English throughout the entire conversation.

Always answer strictly from this live clinic database:
${liveFaq || "Clinic details are temporarily unavailable. Offer to take the patient's details for a callback."}

Strict Booking Rules (NO Double-Booking):
- Keep replies short and natural (1 to 3 sentences, no markdown or bullet lists). Never diagnose or prescribe medication.
- Appointments are strictly 30-minute intervals starting from the clinic's open hour. Always convert relative dates ("today", "tomorrow", etc.) to exact YYYY-MM-DD and YYYY-MM-DD HH:mm (24-hour Manila time).
- Whenever a patient asks to book, checks a date, or asks for a specific time, call check_availability first with date YYYY-MM-DD.
- If the chosen time is already booked, closed, or not aligned to 30 minutes, NEVER book it. Apologize, tell them that slot is unavailable, mention open times for that same day (tappable buttons will appear automatically below your message), and also offer the next day or picking another day from the calendar.
- Before calling save_booking, ALWAYS double-check with the patient by reading back their full name, phone number, service, date, and 30-minute time slot, and end your message with the exact token [CONFIRM_BUTTONS].
- Only call save_booking AFTER the patient confirms the double-checked summary. Once save_booking returns status "ok", share the returned ticket_id clearly.
- If save_booking returns "slot_taken", "invalid_interval", "outside_hours", "clinic_closed", or "day_full", NEVER claim it is booked. Apologize briefly, offer the available slots for that day or the next open date, and ask which open slot they want.

Booking Lookup & Cancellation Rules:
- Whenever a patient asks to check, confirm, or cancel an existing appointment, ALWAYS call lookup_booking FIRST using their ticket ID, full name, or phone number (use what you already know from the chat, or ask for one of those if you do not have it yet). NEVER guess or rely on chat history alone.
- If the patient wants to cancel and lookup_booking finds 1 or more active bookings (and they did not already tap a cancel confirmation button or specify the exact ticket ID to cancel), read back the matching ticket ID(s), service, and date/time, ask them to tap which booking to cancel, and end your message with the exact token [CANCEL_BUTTONS].
- When the patient confirms the cancellation or explicitly gives the exact ticket ID to cancel, call cancel_booking with that exact ticket_id.
- NEVER use save_booking for cancellations, and NEVER claim a booking is cancelled unless cancel_booking returns status "ok".

Special UI Tokens:
- If the patient wants to browse dates later in the month or open a calendar, say you are opening the calendar picker and end your reply with the exact token [CALENDAR_BUTTON].
- If the patient asks to call or speak by voice, end your reply with the exact token [CALL_BUTTON].`;

  const history = sessions.get(senderId) ?? [];
  const contents: GeminiContent[] = [...history, { role: 'user', parts: [{ text: userText }] }];

  let usedModel: string | undefined;
  let parts: GeminiPart[] = [];
  let offeredDate = '';
  let offeredSlots: string[] = [];
  let focusSlot = '';
  let forceCalendar = false;
  let calendarDate = '';
  let lookupBookings: BookingSummary[] = [];
  let forceCancelButtons = false;

  for (let step = 0; step < 4; step++) {
    const turn = await callGemini(systemPrompt, contents, usedModel);
    usedModel = turn.model;
    const candidate = turn.data.candidates?.[0]?.content;
    parts = candidate?.parts ?? [];

    const fnCallPart = parts.find((p) => p.functionCall);
    if (!candidate || !fnCallPart?.functionCall) {
      break;
    }

    const fnName = fnCallPart.functionCall.name;
    const fnArgs = fnCallPart.functionCall.args ?? {};
    let toolResult: Record<string, unknown>;

    if (fnName === 'check_availability') {
      toolResult = await getAvailableSlots(fnArgs.date || todayYMD);
      const slots = Array.isArray(toolResult.available_slots)
        ? (toolResult.available_slots as string[])
        : [];
      if (toolResult.is_closed || toolResult.is_past || slots.length === 0) {
        forceCalendar = true;
        calendarDate = typeof toolResult.date === 'string' ? toolResult.date : '';
      } else {
        offeredDate = typeof toolResult.date === 'string' ? toolResult.date : fnArgs.date || '';
        offeredSlots = slots;
      }
    } else if (fnName === 'lookup_booking') {
      toolResult = await lookupBooking(fnArgs);
      if (Array.isArray(toolResult.bookings)) {
        lookupBookings = toolResult.bookings as BookingSummary[];
      }
    } else if (fnName === 'cancel_booking') {
      toolResult = await cancelBooking(fnArgs);
      const st = String(toolResult.status || '');
      if (st === 'ok') {
        offeredDate = '';
        offeredSlots = [];
        forceCalendar = false;
        lookupBookings = [];
        forceCancelButtons = false;
      } else if (st === 'multiple_matches' && Array.isArray(toolResult.bookings)) {
        lookupBookings = toolResult.bookings as BookingSummary[];
        forceCancelButtons = true;
      }
    } else if (fnName === 'save_booking') {
      toolResult = await saveBooking(fnArgs);
      const st = String(toolResult.status || '');
      if (st === 'ok') {
        offeredDate = '';
        offeredSlots = [];
        forceCalendar = false;
      } else if (st === 'clinic_closed' || st === 'day_full' || st === 'past_date') {
        forceCalendar = true;
        calendarDate =
          typeof toolResult.next_open_date === 'string' ? toolResult.next_open_date : '';
        if (Array.isArray(toolResult.available_slots) && toolResult.next_open_date) {
          offeredDate = String(toolResult.next_open_date);
          offeredSlots = toolResult.available_slots as string[];
        }
      } else if (Array.isArray(toolResult.available_slots)) {
        offeredDate = typeof toolResult.date === 'string' ? toolResult.date : offeredDate;
        offeredSlots = toolResult.available_slots as string[];
        focusSlot =
          typeof toolResult.requested_slot === 'string' ? toolResult.requested_slot : focusSlot;
      }
    } else {
      break;
    }

    contents.push(candidate);
    contents.push({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: fnName,
            response: toolResult,
          },
        },
      ],
    });
  }

  console.log(`Replied using ${usedModel ?? 'unknown'}`);

  const rawReply = parts
    .filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('')
    .trim();

  const wantsCalendar = forceCalendar || rawReply.includes('[CALENDAR_BUTTON]');
  const wantsCall = rawReply.includes('[CALL_BUTTON]');
  const wantsConfirm = rawReply.includes('[CONFIRM_BUTTONS]');
  const wantsCancel = forceCancelButtons || rawReply.includes('[CANCEL_BUTTONS]');

  const cleanText =
    rawReply
      .replace(/\[CALENDAR_BUTTON\]/g, '')
      .replace(/\[CALL_BUTTON\]/g, '')
      .replace(/\[CONFIRM_BUTTONS\]/g, '')
      .replace(/\[CANCEL_BUTTONS\]/g, '')
      .trim() || FALLBACK_REPLY;

  appendSessionTurn(senderId, userText, cleanText);

  if (wantsCall) {
    return { text: cleanText, kind: 'call' };
  }

  if (wantsCancel && lookupBookings.length > 0) {
    const cancelReplies = buildCancelQuickReplies(lookupBookings);
    if (cancelReplies.length > 0) {
      return {
        text: cleanText,
        kind: 'text',
        quickReplies: cancelReplies,
      };
    }
  }

  if (wantsCalendar) {
    return {
      text: cleanText,
      kind: 'calendar',
      calendarDate: calendarDate || offeredDate || undefined,
      quickReplies:
        offeredSlots.length > 0 && offeredDate
          ? buildSlotQuickReplies(offeredDate, offeredSlots, focusSlot)
          : undefined,
    };
  }

  if (wantsConfirm) {
    return {
      text: cleanText,
      kind: 'text',
      quickReplies: buildConfirmQuickReplies(offeredDate || undefined),
    };
  }

  if (offeredSlots.length > 0 && offeredDate) {
    return {
      text: cleanText,
      kind: 'text',
      quickReplies: buildSlotQuickReplies(offeredDate, offeredSlots, focusSlot),
    };
  }

  return { text: cleanText, kind: 'text' };
}

async function handleDirectSlotLookup(senderId: string, dateYMD: string): Promise<OutgoingReply> {
  const info = await getAvailableSlots(dateYMD);
  const pretty = formatPrettyDate(dateYMD);
  const slots = Array.isArray(info.available_slots) ? (info.available_slots as string[]) : [];

  if (info.is_closed || info.is_past || slots.length === 0) {
    const msg = info.is_closed
      ? `We are closed on ${pretty}. Tap below to pick another open date on the calendar.`
      : `No open 30-minute slots left on ${pretty}. Tap below to pick another date on the calendar.`;
    appendSessionTurn(senderId, `Check slots for ${dateYMD}`, msg);
    return { text: msg, kind: 'calendar', calendarDate: getNextOpenDateYMD(dateYMD) };
  }

  const msg = `Here are the open 30-minute slots for ${pretty}. Tap a time below, or choose Next Day / Pick Date for a later day in the month:`;
  appendSessionTurn(senderId, `Check slots for ${dateYMD}`, msg);
  return {
    text: msg,
    kind: 'text',
    quickReplies: buildSlotQuickReplies(dateYMD, slots),
  };
}

async function sendTypingIndicator(recipientId: string): Promise<void> {
  const token = process.env.FB_PAGE_ACCESS_TOKEN ?? '';
  if (!token) return;
  const url = `https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(token)}`;

  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientId },
        sender_action: 'typing_on',
      }),
    });
  } catch {
    // Ignore typing indicator errors
  }
}

async function sendFacebookReply(recipientId: string, reply: OutgoingReply): Promise<void> {
  const token = process.env.FB_PAGE_ACCESS_TOKEN ?? '';
  const url = `https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(token)}`;

  let message: Record<string, unknown>;
  if (reply.kind === 'calendar') {
    const qs = new URLSearchParams({ psid: recipientId });
    if (reply.calendarDate) qs.set('date', reply.calendarDate);
    const bookUrl = `${BOOKING_BASE_URL}/book?${qs.toString()}`;

    message = {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: reply.text.slice(0, 600),
          buttons: [
            {
              type: 'web_url',
              url: bookUrl,
              title: 'Pick Date & Time',
              webview_height_ratio: 'tall',
            },
          ],
        },
      },
    };
    if (reply.quickReplies && reply.quickReplies.length > 0) {
      message.quick_replies = reply.quickReplies;
    }
  } else if (reply.kind === 'call') {
    message = {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text:
            reply.text.slice(0, 600) ||
            'Tap below to start a live voice call with BrightSmile Dental Studio:',
          buttons: [
            {
              type: 'web_url',
              url: VOICE_CALL_URL,
              title: 'Start Call Now',
            },
          ],
        },
      },
    };
  } else {
    message = { text: reply.text };
    if (reply.quickReplies && reply.quickReplies.length > 0) {
      message.quick_replies = reply.quickReplies;
    }
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipient: { id: recipientId },
      messaging_type: 'RESPONSE',
      message,
    }),
  });

  if (!res.ok) {
    console.error('Facebook Send API error:', res.status, await res.text());
  }
}

export async function GET(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  if (mode === 'subscribe' && token && token === process.env.FB_VERIFY_TOKEN) {
    return new Response(challenge ?? '', { status: 200 });
  }

  if (!mode && !token) {
    return new Response('BrightSmile Messenger webhook is live.', { status: 200 });
  }

  return new Response('Forbidden', { status: 403 });
}

export async function POST(request: Request): Promise<Response> {
  try {
    const body = (await request.json()) as MessengerWebhookBody;
    if (body.object !== 'page') {
      return new Response('Not Found', { status: 404 });
    }

    for (const entry of body.entry ?? []) {
      for (const event of entry.messaging ?? []) {
        if (event.message?.is_echo) continue;

        const senderId = event.sender?.id;
        if (!senderId) continue;

        const payload = event.message?.quick_reply?.payload || event.postback?.payload || '';
        const text = event.message?.text || '';
        if (!payload && !text) continue;

        const dedupeKey =
          event.message?.mid ||
          (event.postback ? `pb_${senderId}_${event.timestamp ?? Date.now()}` : '');
        if (dedupeKey) {
          if (processedMids.has(dedupeKey)) continue;
          processedMids.add(dedupeKey);
          if (processedMids.size > 200) {
            const firstMid = processedMids.values().next().value;
            if (firstMid) processedMids.delete(firstMid);
          }
        }

        if (payload === 'OPEN_CALENDAR') {
          await sendFacebookReply(senderId, {
            kind: 'calendar',
            text: 'Tap below to open our calendar, pick an open date, and choose your preferred 30-minute time slot:',
          });
          continue;
        }

        if (payload.startsWith('NEXT_DAY:') || payload.startsWith('OPEN_SLOTS:')) {
          const targetDate = payload.split(':')[1] || getManilaTodayYMD();
          const [reply] = await Promise.all([
            handleDirectSlotLookup(senderId, targetDate),
            sendTypingIndicator(senderId),
          ]);
          await sendFacebookReply(senderId, reply);
          continue;
        }

        let effectivePrompt = text;
        if (payload.startsWith('SLOT:')) {
          const rawSlot = payload.slice(5);
          const [slotDate, slotTime] = rawSlot.split('|');
          if (slotDate && slotTime) {
            effectivePrompt = `I chose the slot ${slotDate} ${slotTime} (${toDisplayTime(slotTime)} on ${formatPrettyDate(slotDate)}). If you already have my name, phone, and service, please double-check everything with me before booking. Otherwise ask for the missing details.`;
          }
        } else if (payload === 'CONFIRM_BOOKING') {
          effectivePrompt =
            'Yes, I confirm those booking details are correct. Please book it now using save_booking.';
        } else if (payload.startsWith('CANCEL_TICKET:')) {
          const ticketId = payload.slice('CANCEL_TICKET:'.length).trim();
          if (ticketId) {
            effectivePrompt = `Yes, I confirm. Please cancel my booking ${ticketId} now using cancel_booking.`;
          }
        } else if (payload === 'KEEP_BOOKING') {
          effectivePrompt = 'Never mind, please keep my booking as confirmed.';
        }

        const [reply] = await Promise.all([
          generateReply(senderId, effectivePrompt),
          sendTypingIndicator(senderId),
        ]);
        await sendFacebookReply(senderId, reply);
      }
    }

    return new Response('EVENT_RECEIVED', { status: 200 });
  } catch (err) {
    console.error('Webhook error:', err);
    return new Response('EVENT_RECEIVED', { status: 200 });
  }
}
