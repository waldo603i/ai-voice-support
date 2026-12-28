export const maxDuration = 30;

interface BookingRequestBody {
  psid?: string;
  customer_name?: string;
  contact?: string;
  request_type?: string;
  details?: string;
  preferred_date?: string;
}

interface AppsScriptResponse {
  status?: string;
  ticket_id?: string;
  date?: string;
  slot?: string;
  slot_display?: string;
  message?: string;
  [key: string]: unknown;
}

async function sendMessengerConfirmation(psid: string, text: string): Promise<void> {
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!token || !psid) return;

  const base = 'https://graph.facebook.com/v21.0/me/messages';
  const url = `${base}?access_token=${encodeURIComponent(token)}`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: psid },
        messaging_type: 'RESPONSE',
        message: { text },
      }),
    });
  } catch (err) {
    console.error('Failed to send Messenger booking confirmation:', err);
  }
}

export async function GET(request: Request): Promise<Response> {
  const sheetsUrl = process.env.SHEETS_API_URL;
  if (!sheetsUrl) {
    const err = { status: 'error', message: 'Booking API not configured.' };
    return Response.json(err, { status: 500 });
  }

  const { searchParams } = new URL(request.url);
  const date = searchParams.get('date') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return Response.json({ status: 'error', message: 'Invalid date.' }, { status: 400 });
  }

  const sep = sheetsUrl.includes('?') ? '&' : '?';
  const url = `${sheetsUrl}${sep}action=slots&date=${encodeURIComponent(date)}`;

  try {
    const res = await fetch(url, {
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    return Response.json(data, { status: 200 });
  } catch (err) {
    console.error('GET /api/booking failed:', err);
    const msg = { status: 'error', message: 'Failed to load open slots.' };
    return Response.json(msg, { status: 502 });
  }
}

export async function POST(request: Request): Promise<Response> {
  const sheetsUrl = process.env.SHEETS_API_URL;
  if (!sheetsUrl) {
    const err = { status: 'error', message: 'Booking API not configured.' };
    return Response.json(err, { status: 500 });
  }

  let body: BookingRequestBody;
  try {
    body = (await request.json()) as BookingRequestBody;
  } catch {
    return Response.json({ status: 'error', message: 'Invalid JSON.' }, { status: 400 });
  }

  const customerName = String(body.customer_name || '').trim();
  const contact = String(body.contact || '').trim();
  const details = String(body.details || '').trim();
  const requestType = String(body.request_type || 'Booking').trim();
  const preferredDate = String(body.preferred_date || '').trim();
  const psid = String(body.psid || '').trim();

  if (!customerName || !contact || !preferredDate) {
    const msg = { status: 'error', message: 'All booking fields are required.' };
    return Response.json(msg, { status: 400 });
  }

  try {
    const res = await fetch(sheetsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        channel: 'messenger',
        customer_name: customerName,
        contact,
        request_type: requestType,
        details: details || 'Dental appointment',
        preferred_date: preferredDate,
      }),
    });

    const data = (await res.json()) as AppsScriptResponse;

    if (data.status === 'ok' && psid) {
      const ticket = data.ticket_id || 'Pending';
      const slotLabel = data.slot_display || preferredDate;
      const dateLabel = data.date || preferredDate.split(' ')[0];
      const service = details || 'Dental appointment';
      const lines = [
        `Booking confirmed! Ticket: ${ticket}`,
        `${service} on ${dateLabel} at ${slotLabel}.`,
        `Name: ${customerName} (${contact}).`,
        'Message us anytime if you need to reschedule.',
      ];
      await sendMessengerConfirmation(psid, lines.join('\n'));
    }

    return Response.json(data, { status: 200 });
  } catch (err) {
    console.error('POST /api/booking failed:', err);
    const msg = { status: 'error', message: 'Failed to save booking.' };
    return Response.json(msg, { status: 502 });
  }
}
