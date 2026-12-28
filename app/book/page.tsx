'use client';

import type { CSSProperties, FormEvent } from 'react';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';

const CLINIC_TIMEZONE = 'Asia/Manila';
const DEFAULT_OPEN_HOUR = 9;
const DEFAULT_CLOSE_HOUR = 18;
const SLOT_MINUTES = 30;
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

interface SlotsApiResponse {
  date?: string;
  is_closed?: boolean;
  is_past?: boolean;
  booked_slots?: string[];
  available_slots?: string[];
  message?: string;
}

interface BookingResult {
  status?: string;
  ticket_id?: string;
  date?: string;
  slot_display?: string;
  message?: string;
}

const styles: Record<string, CSSProperties> = {
  page: {
    minHeight: '100vh',
    backgroundColor: '#f1f5f9',
    padding: '20px 12px',
    color: '#0f172a',
    fontFamily: 'system-ui, -apple-system, sans-serif',
  },
  card: {
    maxWidth: 440,
    margin: '0 auto',
    backgroundColor: '#ffffff',
    borderRadius: 16,
    overflow: 'hidden',
    boxShadow: '0 10px 25px rgba(15, 23, 42, 0.08)',
  },
  header: {
    backgroundColor: '#0F4C81',
    color: '#ffffff',
    padding: '18px 20px',
  },
  kicker: {
    margin: 0,
    fontSize: 11,
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    color: '#bae6fd',
    fontWeight: 600,
  },
  title: {
    margin: '4px 0 0',
    fontSize: 20,
    fontWeight: 700,
  },
  pills: {
    display: 'flex',
    gap: 8,
    marginTop: 12,
    fontSize: 12,
  },
  pillActive: {
    backgroundColor: '#ffffff',
    color: '#0F4C81',
    borderRadius: 999,
    padding: '4px 10px',
    fontWeight: 700,
  },
  pillIdle: {
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    color: '#e0f2fe',
    borderRadius: 999,
    padding: '4px 10px',
    fontWeight: 600,
  },
  body: {
    padding: 20,
  },
  notice: {
    marginBottom: 14,
    padding: '10px 12px',
    borderRadius: 10,
    border: '1px solid #fcd34d',
    backgroundColor: '#fffbeb',
    color: '#92400e',
    fontSize: 13,
  },
  monthBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  monthTitle: {
    margin: 0,
    fontSize: 16,
    fontWeight: 700,
    color: '#0F4C81',
  },
  navBtn: {
    border: '1px solid #cbd5e1',
    backgroundColor: '#ffffff',
    color: '#0f172a',
    borderRadius: 8,
    padding: '6px 12px',
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
  },
  weekGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(7, 1fr)',
    gap: 6,
    textAlign: 'center',
  },
  dayLabel: {
    fontSize: 11,
    fontWeight: 700,
    color: '#64748b',
    paddingBottom: 4,
  },
  hint: {
    marginTop: 14,
    textAlign: 'center',
    fontSize: 12,
    color: '#64748b',
  },
  linkBtn: {
    border: 'none',
    background: 'none',
    padding: 0,
    color: '#1A73E8',
    fontSize: 13,
    fontWeight: 700,
    cursor: 'pointer',
  },
  subTitle: {
    margin: '10px 0 4px',
    fontSize: 16,
    fontWeight: 700,
  },
  subHint: {
    margin: '0 0 14px',
    fontSize: 12,
    color: '#64748b',
  },
  slotGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, 1fr)',
    gap: 8,
  },
  summaryBox: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '10px 14px',
    borderRadius: 12,
    border: '1px solid #bae6fd',
    backgroundColor: '#f0f9ff',
    marginBottom: 14,
  },
  label: {
    display: 'block',
    marginBottom: 4,
    fontSize: 12,
    fontWeight: 600,
    color: '#334155',
  },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    borderRadius: 10,
    border: '1px solid #cbd5e1',
    padding: '9px 12px',
    fontSize: 14,
    color: '#0f172a',
    backgroundColor: '#ffffff',
  },
  field: {
    marginBottom: 12,
  },
  twoCol: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: 10,
    marginBottom: 14,
  },
  submitBtn: {
    width: '100%',
    border: 'none',
    borderRadius: 12,
    backgroundColor: '#0F4C81',
    color: '#ffffff',
    padding: '12px 16px',
    fontSize: 14,
    fontWeight: 700,
    cursor: 'pointer',
  },
  doneWrap: {
    textAlign: 'center',
    padding: '12px 0',
  },
  checkCircle: {
    width: 48,
    height: 48,
    borderRadius: '50%',
    backgroundColor: '#d1fae5',
    color: '#047857',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 24,
    fontWeight: 700,
    margin: '0 auto 12px',
  },
  doneCard: {
    marginTop: 14,
    padding: '12px 16px',
    borderRadius: 12,
    backgroundColor: '#f8fafc',
    textAlign: 'left',
    fontSize: 13,
    lineHeight: 1.6,
  },
  loading: {
    minHeight: '100vh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#f1f5f9',
    color: '#475569',
    fontSize: 14,
  },
};

function getTodayManila(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function buildDefaultSlots(): string[] {
  const out: string[] = [];
  const startMins = DEFAULT_OPEN_HOUR * 60;
  const endMins = DEFAULT_CLOSE_HOUR * 60;
  for (let m = startMins; m + SLOT_MINUTES <= endMins; m += SLOT_MINUTES) {
    const h = String(Math.floor(m / 60)).padStart(2, '0');
    const mn = String(m % 60).padStart(2, '0');
    out.push(`${h}:${mn}`);
  }
  return out;
}

function toDisplayTime(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hr12 = h % 12 === 0 ? 12 : h % 12;
  return `${hr12}:${mStr} ${suffix}`;
}

function formatPrettyDate(ymd: string): string {
  if (!ymd) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(dt);
}

function getDayStyle(disabled: boolean, selected: boolean, isToday: boolean): CSSProperties {
  const base: CSSProperties = {
    height: 40,
    borderRadius: 8,
    fontSize: 14,
    fontWeight: 700,
    border: '1px solid transparent',
  };
  if (disabled) {
    return {
      ...base,
      backgroundColor: '#f1f5f9',
      color: '#94a3b8',
      textDecoration: 'line-through',
      cursor: 'not-allowed',
    };
  }
  if (selected) {
    return { ...base, backgroundColor: '#0F4C81', color: '#ffffff', cursor: 'pointer' };
  }
  if (isToday) {
    return {
      ...base,
      backgroundColor: '#e0f2fe',
      color: '#0F4C81',
      border: '2px solid #1A73E8',
      cursor: 'pointer',
    };
  }
  return { ...base, backgroundColor: '#ecfdf5', color: '#065f46', cursor: 'pointer' };
}

function getSlotStyle(isOpen: boolean): CSSProperties {
  const base: CSSProperties = {
    borderRadius: 10,
    padding: '10px 6px',
    textAlign: 'center',
    fontSize: 12,
    fontWeight: 700,
  };
  if (isOpen) {
    return {
      ...base,
      border: '1px solid #6ee7b7',
      backgroundColor: '#ecfdf5',
      color: '#065f46',
      cursor: 'pointer',
    };
  }
  return {
    ...base,
    border: '1px solid #e2e8f0',
    backgroundColor: '#f1f5f9',
    color: '#94a3b8',
    textDecoration: 'line-through',
    cursor: 'not-allowed',
  };
}

function BookingCalendarInner() {
  const searchParams = useSearchParams();
  const psid = searchParams.get('psid') || '';
  const preselectDate = searchParams.get('date') || '';
  const todayYMD = useMemo(() => getTodayManila(), []);

  const [viewYear, setViewYear] = useState<number>(() => {
    const base = /^\d{4}-\d{2}-\d{2}$/.test(preselectDate) ? preselectDate : todayYMD;
    return Number(base.split('-')[0]);
  });
  const [viewMonth, setViewMonth] = useState<number>(() => {
    const base = /^\d{4}-\d{2}-\d{2}$/.test(preselectDate) ? preselectDate : todayYMD;
    return Number(base.split('-')[1]) - 1;
  });

  const [step, setStep] = useState<'date' | 'time' | 'confirm' | 'done'>('date');
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [selectedSlot, setSelectedSlot] = useState<string>('');
  const [loadingSlots, setLoadingSlots] = useState<boolean>(false);
  const [availableSlots, setAvailableSlots] = useState<string[]>([]);
  const [bookedSlots, setBookedSlots] = useState<string[]>([]);
  const [slotNotice, setSlotNotice] = useState<string>('');

  const [customerName, setCustomerName] = useState<string>('');
  const [contact, setContact] = useState<string>('');
  const [requestType, setRequestType] = useState<string>('Booking');
  const [details, setDetails] = useState<string>('Teeth Cleaning');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [confirmation, setConfirmation] = useState<BookingResult | null>(null);

  const loadSlots = useCallback(async (ymd: string) => {
    setLoadingSlots(true);
    setSlotNotice('');
    try {
      const url = `/api/booking?date=${encodeURIComponent(ymd)}`;
      const res = await fetch(url, { cache: 'no-store' });
      const data = (await res.json()) as SlotsApiResponse;
      if (data.is_closed) {
        setAvailableSlots([]);
        setBookedSlots([]);
        setSlotNotice('Clinic is closed on this date. Please choose another day.');
      } else if (data.is_past) {
        setAvailableSlots([]);
        setBookedSlots([]);
        setSlotNotice('This date has passed. Please choose today or a future date.');
      } else {
        const open = Array.isArray(data.available_slots) ? data.available_slots : [];
        const taken = Array.isArray(data.booked_slots) ? data.booked_slots : [];
        setAvailableSlots(open);
        setBookedSlots(taken);
        if (open.length === 0) {
          setSlotNotice('All 30-minute slots are booked for this day. Pick another date.');
        }
      }
    } catch {
      setSlotNotice('Could not load open slots. Please try again.');
      setAvailableSlots([]);
      setBookedSlots([]);
    } finally {
      setLoadingSlots(false);
    }
  }, []);

  useEffect(() => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(preselectDate) && preselectDate >= todayYMD) {
      const [y, m, d] = preselectDate.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (dow !== 0) {
        setSelectedDate(preselectDate);
        setStep('time');
        void loadSlots(preselectDate);
      }
    }
  }, [preselectDate, todayYMD, loadSlots]);

  const calendarDays = useMemo(() => {
    const firstDow = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(viewYear, viewMonth + 1, 0)).getUTCDate();
    const cells: Array<{
      ymd: string;
      day: number;
      disabled: boolean;
      isToday: boolean;
    } | null> = [];

    for (let i = 0; i < firstDow; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) {
      const mm = String(viewMonth + 1).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      const ymd = `${viewYear}-${mm}-${dd}`;
      const dow = new Date(Date.UTC(viewYear, viewMonth, d)).getUTCDay();
      const disabled = ymd < todayYMD || dow === 0;
      cells.push({ ymd, day: d, disabled, isToday: ymd === todayYMD });
    }
    return cells;
  }, [viewYear, viewMonth, todayYMD]);

  const allDisplaySlots = useMemo(() => {
    const merged = new Set<string>([...buildDefaultSlots(), ...availableSlots, ...bookedSlots]);
    return Array.from(merged).sort();
  }, [availableSlots, bookedSlots]);

  const handleSelectDate = (ymd: string) => {
    setSelectedDate(ymd);
    setSelectedSlot('');
    setStep('time');
    void loadSlots(ymd);
  };

  const handlePrevMonth = () => {
    if (viewMonth === 0) {
      setViewMonth(11);
      setViewYear((y) => y - 1);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (viewMonth === 11) {
      setViewMonth(0);
      setViewYear((y) => y + 1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const goToDateStep = () => {
    setStep('date');
    setSlotNotice('');
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setSlotNotice('');

    try {
      const res = await fetch('/api/booking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          psid,
          customer_name: customerName,
          contact,
          request_type: requestType,
          details,
          preferred_date: `${selectedDate} ${selectedSlot}`,
        }),
      });
      const data = (await res.json()) as BookingResult;

      if (data.status === 'ok') {
        setConfirmation(data);
        setStep('done');
      } else {
        setSlotNotice(data.message || 'That slot was just taken. Please pick another time.');
        setStep('time');
        void loadSlots(selectedDate);
      }
    } catch {
      setSlotNotice('Network error while saving booking. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const stepLabels = ['1. Date', '2. Time', '3. Confirm'];
  const submitStyle: CSSProperties = { ...styles.submitBtn, opacity: submitting ? 0.6 : 1 };

  return (
    <main style={styles.page}>
      <div style={styles.card}>
        <header style={styles.header}>
          <p style={styles.kicker}>BrightSmile Dental Studio</p>
          <h1 style={styles.title}>Book an Appointment</h1>
          <div style={styles.pills}>
            {stepLabels.map((label, idx) => {
              const active =
                (idx === 0 && step === 'date') ||
                (idx === 1 && step === 'time') ||
                (idx === 2 && (step === 'confirm' || step === 'done'));
              return (
                <span key={label} style={active ? styles.pillActive : styles.pillIdle}>
                  {label}
                </span>
              );
            })}
          </div>
        </header>

        <div style={styles.body}>
          {slotNotice ? <div style={styles.notice}>{slotNotice}</div> : null}

          {step === 'date' ? (
            <section>
              <div style={styles.monthBar}>
                <button type="button" onClick={handlePrevMonth} style={styles.navBtn}>
                  &lsaquo; Prev
                </button>
                <h2 style={styles.monthTitle}>
                  {MONTH_NAMES[viewMonth]} {viewYear}
                </h2>
                <button type="button" onClick={handleNextMonth} style={styles.navBtn}>
                  Next &rsaquo;
                </button>
              </div>

              <div style={styles.weekGrid}>
                {DAY_LABELS.map((d) => (
                  <div key={d} style={styles.dayLabel}>
                    {d}
                  </div>
                ))}
                {calendarDays.map((cell, i) => {
                  if (!cell) return <div key={`empty-${i}`} />;
                  const btnStyle = getDayStyle(
                    cell.disabled,
                    cell.ymd === selectedDate,
                    cell.isToday
                  );
                  return (
                    <button
                      key={cell.ymd}
                      type="button"
                      disabled={cell.disabled}
                      onClick={() => handleSelectDate(cell.ymd)}
                      style={btnStyle}
                    >
                      {cell.day}
                    </button>
                  );
                })}
              </div>

              <p style={styles.hint}>
                Green dates are open (Sundays closed). Tap a date to view 30-min slots.
              </p>
            </section>
          ) : null}

          {step === 'time' ? (
            <section>
              <button type="button" onClick={goToDateStep} style={styles.linkBtn}>
                &lsaquo; Change date
              </button>
              <h2 style={styles.subTitle}>{formatPrettyDate(selectedDate)}</h2>
              <p style={styles.subHint}>
                Strict 30-minute intervals. Booked slots are disabled automatically.
              </p>

              {loadingSlots ? (
                <div style={styles.hint}>Loading live open slots...</div>
              ) : (
                <div style={styles.slotGrid}>
                  {allDisplaySlots.map((slot) => {
                    const isOpen = availableSlots.includes(slot);
                    return (
                      <button
                        key={slot}
                        type="button"
                        disabled={!isOpen}
                        onClick={() => {
                          setSelectedSlot(slot);
                          setStep('confirm');
                          setSlotNotice('');
                        }}
                        style={getSlotStyle(isOpen)}
                      >
                        <div>{toDisplayTime(slot)}</div>
                        <div style={{ fontSize: 10, fontWeight: 500, marginTop: 2 }}>
                          {isOpen ? 'Open' : 'Taken'}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}

          {step === 'confirm' ? (
            <form onSubmit={handleSubmit}>
              <div style={styles.summaryBox}>
                <div>
                  <div style={{ fontSize: 11, color: '#0369a1', fontWeight: 600 }}>
                    Selected Slot
                  </div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: '#0F4C81' }}>
                    {formatPrettyDate(selectedDate)} at {toDisplayTime(selectedSlot)}
                  </div>
                </div>
                <button type="button" onClick={() => setStep('time')} style={styles.linkBtn}>
                  Change
                </button>
              </div>

              <div style={styles.field}>
                <label style={styles.label}>Full Name</label>
                <input
                  type="text"
                  required
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Juan Cruz"
                  style={styles.input}
                />
              </div>

              <div style={styles.field}>
                <label style={styles.label}>Mobile Number</label>
                <input
                  type="tel"
                  required
                  value={contact}
                  onChange={(e) => setContact(e.target.value)}
                  placeholder="0917-123-4567"
                  style={styles.input}
                />
              </div>

              <div style={styles.twoCol}>
                <div>
                  <label style={styles.label}>Type</label>
                  <select
                    value={requestType}
                    onChange={(e) => setRequestType(e.target.value)}
                    style={styles.input}
                  >
                    <option value="Booking">Booking</option>
                    <option value="Reschedule">Reschedule</option>
                    <option value="Emergency">Emergency</option>
                  </select>
                </div>
                <div>
                  <label style={styles.label}>Service</label>
                  <input
                    type="text"
                    required
                    value={details}
                    onChange={(e) => setDetails(e.target.value)}
                    placeholder="Teeth Cleaning"
                    style={styles.input}
                  />
                </div>
              </div>

              <button type="submit" disabled={submitting} style={submitStyle}>
                {submitting ? 'Confirming slot...' : 'Confirm Appointment'}
              </button>
            </form>
          ) : null}

          {step === 'done' && confirmation ? (
            <section style={styles.doneWrap}>
              <div style={styles.checkCircle}>&#10003;</div>
              <h2 style={{ margin: 0, fontSize: 18, color: '#065f46' }}>
                Appointment Confirmed!
              </h2>
              <p style={{ margin: '6px 0 0', fontSize: 14, color: '#475569' }}>
                Ticket ID: <strong>{confirmation.ticket_id}</strong>
              </p>
              <div style={styles.doneCard}>
                <div>
                  Date: <strong>{formatPrettyDate(confirmation.date || selectedDate)}</strong>
                </div>
                <div>
                  Time: <strong>{confirmation.slot_display || toDisplayTime(selectedSlot)}</strong>
                </div>
                <div>
                  Service: <strong>{details}</strong>
                </div>
              </div>
              <p style={styles.hint}>
                {psid
                  ? 'Confirmation sent to your Messenger chat. You can close this window.'
                  : 'Please save your Ticket ID. You can close this window now.'}
              </p>
            </section>
          ) : null}
        </div>
      </div>
    </main>
  );
}

export default function BookPage() {
  const loading = <div style={styles.loading}>Loading booking calendar...</div>;
  return (
    <Suspense fallback={loading}>
      <BookingCalendarInner />
    </Suspense>
  );
}
