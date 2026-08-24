/* api.js — เชื่อมต่อกับ Supabase
 * ─────────────────────────────────────────────────────────────────────
 * เขียนด้วย fetch ล้วน ไม่ใช้ SDK เพื่อคงคุณสมบัติ "ไม่มี dependency"
 * และไม่ต้องมี build step
 *
 * สถาปัตยกรรม:
 *   แค็ตตาล็อกความคุ้มครอง  → ตารางใน Postgres (อ่านสาธารณะได้)
 *   น้ำหนักคะแนนและการจัดอันดับ → Edge Function ฝั่งเซิร์ฟเวอร์
 *   ข้อความที่ผู้ใช้พิมพ์     → วิเคราะห์ในเครื่อง ไม่ส่งออกไปไหน
 *   ข้อมูลผู้ใช้             → ซิงก์ขึ้นคลาวด์เมื่อล็อกอินได้ ไม่งั้นเก็บในเครื่อง
 *
 * ทุกฟังก์ชันต้องล้มเหลวแบบไม่ทำให้แอปพัง
 * เพราะแอปต้องใช้งานได้แม้ไม่มีเน็ต (PWA และแอปเนทีฟ)
 * ───────────────────────────────────────────────────────────────────── */

export const SUPABASE = {
  url: 'https://xogeinjumauagkzcevfj.supabase.co',
  /* คีย์สาธารณะ — ออกแบบมาให้อยู่ในโค้ดฝั่ง client ได้อย่างปลอดภัย
     สิทธิ์ที่ทำได้จริงถูกจำกัดด้วย Row Level Security ในฐานข้อมูล
     ใช้คีย์แบบ JWT เพราะ Edge Function ตั้ง verify_jwt ไว้ */
  anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhvZ2Vpbmp1bWF1YWdremNldmZqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc1MjUzNTYsImV4cCI6MjEwMzEwMTM1Nn0.0r5d4D2IH4xRh77l9GpD71v8yVa3VD4cevP0BrAlFNk'
};

const SESSION_KEY = 'insurgo.session';
const BLOCKED_KEY = 'insurgo.authBlockedUntil';
const TIMEOUT = 8000;
const RETRY_AFTER = 24 * 60 * 60 * 1000;   // ลองใหม่วันละครั้ง

let session = null;   // { access_token, refresh_token, user: { id } }

/* ─────────── สถานะการเชื่อมต่อ ─────────── */
export const cloud = {
  reachable: false,     // ติดต่อเซิร์ฟเวอร์ได้หรือไม่
  signedIn: false,      // ล็อกอินสำเร็จหรือไม่ (ต้องเปิด anonymous sign-in ก่อน)
  reason: ''            // เหตุผลเมื่อใช้คลาวด์ไม่ได้ ใช้แสดงให้ผู้ใช้ทราบตรง ๆ
};

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    session = raw ? JSON.parse(raw) : null;
  } catch { session = null; }
}

function saveSession(next) {
  session = next;
  try {
    if (next) localStorage.setItem(SESSION_KEY, JSON.stringify(next));
    else localStorage.removeItem(SESSION_KEY);
  } catch { /* โหมดส่วนตัวอาจเขียนไม่ได้ */ }
}

/** ผู้ใช้ที่ล็อกอินอยู่ (ถ้ามี) */
export const currentUserId = () => session?.user?.id ?? null;

/* ─────────── ตัวช่วยเรียก API ───────────
 * มี timeout เสมอ เพราะเน็ตมือถือค้างได้ และแอปต้องไม่ค้างตาม
 */
async function request(path, { method = 'GET', body, auth = true, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);

  try {
    const res = await fetch(SUPABASE.url + path, {
      method,
      signal: controller.signal,
      headers: {
        apikey: SUPABASE.anonKey,
        Authorization: 'Bearer ' + (auth && session?.access_token ? session.access_token : SUPABASE.anonKey),
        'Content-Type': 'application/json',
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    const data = text ? JSON.parse(text) : null;

    if (!res.ok) {
      const err = new Error(data?.msg || data?.message || data?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.error_code;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/* ═══════════ เข้าสู่ระบบแบบไม่ระบุตัวตน ═══════════
 * ให้ผู้ใช้มีบัญชีเพื่อแยกข้อมูลของตัวเอง โดยไม่ต้องกรอกอีเมลหรือเบอร์โทร
 * เป็นแนวทางที่เก็บข้อมูลน้อยที่สุดตามหลัก PDPA
 *
 * ต้องเปิด Anonymous sign-ins ใน Supabase ก่อน มิฉะนั้นแอปจะทำงานแบบเก็บในเครื่อง
 */
export async function ensureSession() {
  loadSession();

  if (session?.access_token) {
    try {
      await request('/auth/v1/user');
      cloud.signedIn = true;
      cloud.reachable = true;
      return session;
    } catch (e) {
      if (e.status === 401 || e.status === 403) saveSession(null);   // โทเคนหมดอายุ
    }
  }

  /* ถ้าเคยรู้แล้วว่าเปิด anonymous sign-in ไม่ได้ อย่ายิงซ้ำทุกครั้งที่เปิดแอป
     เปลืองเน็ตของผู้ใช้และทำให้ console เต็มไปด้วย error ที่จัดการแล้ว
     แต่ยังลองใหม่วันละครั้ง เผื่อผู้ดูแลระบบเปิดสวิตช์ให้แล้ว */
  try {
    const until = Number(localStorage.getItem(BLOCKED_KEY) || 0);
    if (until > Date.now()) {
      cloud.signedIn = false;
      cloud.reason = 'ยังไม่ได้เปิด Anonymous sign-ins ใน Supabase';
      return null;
    }
  } catch { /* อ่านไม่ได้ก็ลองต่อ */ }

  try {
    const data = await request('/auth/v1/signup', { method: 'POST', body: {}, auth: false });
    if (data?.access_token) {
      saveSession({ access_token: data.access_token, refresh_token: data.refresh_token, user: data.user });
      cloud.signedIn = true;
      cloud.reachable = true;
      return session;
    }
    cloud.reason = 'เซิร์ฟเวอร์ไม่ได้ส่งโทเคนกลับมา';
  } catch (e) {
    cloud.reachable = e.code !== undefined || e.status !== undefined;
    if (e.code === 'anonymous_provider_disabled') {
      cloud.reason = 'ยังไม่ได้เปิด Anonymous sign-ins ใน Supabase';
      try { localStorage.setItem(BLOCKED_KEY, String(Date.now() + RETRY_AFTER)); } catch { /* ข้าม */ }
    } else {
      cloud.reason = e.name === 'AbortError' ? 'เชื่อมต่อเซิร์ฟเวอร์ไม่ทัน' : e.message;
    }
  }

  cloud.signedIn = false;
  return null;
}

/* ═══════════ แค็ตตาล็อกความคุ้มครอง ═══════════ */
export async function fetchCatalog() {
  const select = 'id,name,type,rate,fit,sort_order,' +
    'partners(id,name,tone),' +
    'plan_benefits(item,amount,sort_order),' +
    'plan_exclusions(item,sort_order)';

  const rows = await request(
    `/rest/v1/plans?select=${encodeURIComponent(select)}&is_active=eq.true&order=sort_order`,
    { auth: false }
  );

  cloud.reachable = true;

  return rows.map(r => ({
    id: r.id,
    partner: r.partners,
    name: r.name,
    type: r.type,
    rate: r.rate,
    fit: r.fit ?? {},
    sums: (r.plan_benefits ?? []).sort((a, b) => a.sort_order - b.sort_order)
      .map(b => ({ item: b.item, amount: b.amount })),
    excludes: (r.plan_exclusions ?? []).sort((a, b) => a.sort_order - b.sort_order)
      .map(e => e.item)
  }));
}

/* ═══════════ จับคู่แผนฝั่งเซิร์ฟเวอร์ ═══════════
 * ส่งเฉพาะข้อเท็จจริงของทริปที่ผ่านการแยกแล้ว
 * ไม่ส่งข้อความดิบที่ผู้ใช้พิมพ์
 */
export async function matchPlansRemote({ people, days, abroad, transport, profile }) {
  const data = await request('/functions/v1/match-plans', {
    method: 'POST',
    body: {
      people, days, abroad, transport,
      profile: {
        tags: profile.tags,
        highCount: profile.highCount,
        isExtreme: profile.isExtreme,
        riskyLabels: profile.riskyLabels
      }
    }
  });
  cloud.reachable = true;
  return data;
}

/* ═══════════ ข้อมูลของผู้ใช้ ═══════════
 * ทำงานเฉพาะเมื่อล็อกอินได้ ไม่งั้นคืน null แล้วให้ตัวเรียกใช้ข้อมูลในเครื่องแทน
 */
export async function saveTrip(trip) {
  if (!cloud.signedIn) return null;
  const [row] = await request('/rest/v1/trips', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: {
      user_id: currentUserId(),
      raw_text: trip.raw,
      people: trip.people,
      days: trip.days,
      place_text: trip.placeText || null,
      place_kind: trip.place?.kind || null,
      abroad: !!trip.abroad,
      transport: trip.transport || null,
      activities: trip.activities,
      custom_acts: trip.custom
    }
  });
  return row;
}

export async function savePolicy(policy, tripId = null) {
  if (!cloud.signedIn) return null;
  const [row] = await request('/rest/v1/policies', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: {
      user_id: currentUserId(),
      trip_id: tripId,
      ref: policy.ref,
      plan_id: policy.planId,
      plan_name: policy.planName,
      partner: policy.partner,
      partner_tone: policy.tone,
      people: policy.people,
      days: policy.days,
      place: policy.place,
      total: policy.total,
      benefits: policy.sums,
      starts_on: policy.from.slice(0, 10),
      ends_on: policy.to.slice(0, 10)
    }
  });
  return row;
}

export async function listPolicies() {
  if (!cloud.signedIn) return null;
  return request('/rest/v1/policies?select=*&order=created_at.desc');
}

export async function logEvent(event) {
  if (!cloud.signedIn) return;
  try {
    await request('/rest/v1/activity_log', {
      method: 'POST',
      body: { user_id: currentUserId(), event }
    });
  } catch { /* บันทึกล้มเหลวไม่ควรกระทบการใช้งาน */ }
}

/** ลบข้อมูลทั้งหมดของผู้ใช้ออกจากคลาวด์ — สิทธิ์ตาม PDPA */
export async function wipeCloudData() {
  if (!cloud.signedIn) return false;
  const uid = currentUserId();
  for (const table of ['policies', 'trips', 'activity_log']) {
    try {
      await request(`/rest/v1/${table}?user_id=eq.${uid}`, { method: 'DELETE' });
    } catch { /* ทำต่อให้ครบทุกตาราง */ }
  }
  return true;
}
