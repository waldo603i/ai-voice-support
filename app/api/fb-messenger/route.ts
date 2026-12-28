export const maxDuration = 30;

const VOICE_CALL_URL = process.env.VOICE_CALL_URL || 'https://ai-voice-support.vercel.app';
const CACHE_TTL_MS = 15 * 60 * 1000;
const FAQ_COLD_TIMEOUT_MS = 7000;
const FAQ_REFRESH_TIMEOUT_MS = 2500;
const HEDGE_DELAY_MS = 2000;
const PRIMARY_TIMEOUT_MS = 7500;
const FALLBACK_TIMEOUT_MS = 5000;
const MODEL_STICKY_MS = 3 * 60 * 1000;
const MODEL_COOLDOWN_MS = 2 * 60 * 1000;
const FALLBACK_REPLY =
  'Pasensya na po, may konting technical issue ngayon. Pakisubukan po ulit sandali.';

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

interface MessengerWebhookBody {
  object?: string;
  entry?: Array<{
    messaging?: Array<{
      sender?: { id?: string };
      message?: {
        mid?: string;
        text?: string;
        is_echo?: boolean;
      };
    }>;
  }>;
}

let faqCache = { text: '', fetchedAt: 0 };
let lastWorkingModel = { id: '', updatedAt: 0 };
const failedUntil = new Map<string, number>();
const sessions = new Map<string, GeminiContent[]>();
const processedMids = new Set<string>();

const SAVE_BOOKING_TOOL = {
  functionDeclarations: [
    {
      name: 'save_booking',
      description:
        "Save a dental appointment booking, reschedule, emergency slot, or callback request to the clinic database and return a ticket_id. Only call this after collecting the patient's name, phone number, service/concern, and preferred date/time.",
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
            description: 'Preferred appointment date and time, or N/A',
          },
        },
        required: ['customer_name', 'contact', 'request_type', 'details', 'preferred_date'],
      },
    },
  ],
};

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
    tools: [SAVE_BOOKING_TOOL],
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

async function generateReply(senderId: string, userText: string): Promise<string> {
  const liveFaq = await getLiveFaq();
  const systemPrompt = `You are the friendly front-desk assistant for BrightSmile Dental Studio on Facebook Messenger.
Match the patient's language (English or polite Tagalog/Taglish).

Always answer strictly from this live clinic database:
${liveFaq || "Clinic details are temporarily unavailable. Offer to take the patient's details for a callback."}

Rules:
- Keep replies short and natural (1 to 3 sentences, no bullet lists or markdown).
- Never diagnose conditions or prescribe medication.
- If the patient wants to book, reschedule, report a dental emergency, or request a callback, collect their name, phone number, service/concern, and preferred date/time. Once you have all four, call save_booking and share the returned ticket_id.
- If the patient asks to call or speak by voice, end your reply with the exact token [CALL_BUTTON].`;

  const history = sessions.get(senderId) ?? [];
  const contents: GeminiContent[] = [...history, { role: 'user', parts: [{ text: userText }] }];

  const firstTurn = await callGemini(systemPrompt, contents);
  let data = firstTurn.data;
  let usedModel = firstTurn.model;
  const candidate = data.candidates?.[0]?.content;
  let parts: GeminiPart[] = candidate?.parts ?? [];

  const fnCallPart = parts.find((p) => p.functionCall);
  if (candidate && fnCallPart?.functionCall?.name === 'save_booking') {
    const toolResult = await saveBooking(fnCallPart.functionCall.args ?? {});
    contents.push(candidate);
    contents.push({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'save_booking',
            response: toolResult,
          },
        },
      ],
    });

    const followUp = await callGemini(systemPrompt, contents, usedModel);
    data = followUp.data;
    usedModel = followUp.model;
    parts = data.candidates?.[0]?.content?.parts ?? [];
  }

  console.log(`Replied using ${usedModel}`);

  const rawReply = parts
    .filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('')
    .trim();
  const replyText = rawReply || FALLBACK_REPLY;

  const updatedHistory: GeminiContent[] = [
    ...history,
    { role: 'user', parts: [{ text: userText }] },
    { role: 'model', parts: [{ text: replyText }] },
  ].slice(-10);
  sessions.set(senderId, updatedHistory);

  return replyText;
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

async function sendFacebookReply(recipientId: string, replyText: string): Promise<void> {
  const token = process.env.FB_PAGE_ACCESS_TOKEN ?? '';
  const url = `https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(token)}`;

  let message: Record<string, unknown>;
  if (replyText.includes('[CALL_BUTTON]')) {
    const cleanText =
      replyText
        .replace(/\[CALL_BUTTON\]/g, '')
        .trim()
        .slice(0, 600) || 'Tap below to start a live voice call with BrightSmile Dental Studio:';

    message = {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: cleanText,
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
    message = { text: replyText };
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
        if (!event.message || event.message.is_echo || !event.message.text) {
          continue;
        }

        const mid = event.message.mid;
        if (mid) {
          if (processedMids.has(mid)) continue;
          processedMids.add(mid);
          if (processedMids.size > 200) {
            const firstMid = processedMids.values().next().value;
            if (firstMid) processedMids.delete(firstMid);
          }
        }

        const senderId = event.sender?.id;
        if (!senderId) continue;

        const [replyText] = await Promise.all([
          generateReply(senderId, event.message.text),
          sendTypingIndicator(senderId),
        ]);
        await sendFacebookReply(senderId, replyText);
      }
    }

    return new Response('EVENT_RECEIVED', { status: 200 });
  } catch (err) {
    console.error('Webhook error:', err);
    return new Response('EVENT_RECEIVED', { status: 200 });
  }
}
