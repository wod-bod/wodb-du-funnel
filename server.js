const path   = require('path');
const crypto = require('crypto');
const dns    = require('dns').promises;
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const stripe  = require('stripe')(process.env.STRIPE_SECRET_KEY);

// ── MAILCHIMP CONFIG ─────────────────────────────────
const MC_API_KEY = process.env.MAILCHIMP_API_KEY;
const MC_LIST_ID = process.env.MAILCHIMP_LIST_ID;
const MC_SERVER  = (MC_API_KEY || '').split('-').pop(); // 'us14'

async function mailchimpTag(email, tags, mergeFields = {}) {
  if (!MC_API_KEY || !MC_LIST_ID || !email) return;
  const norm = String(email).trim().toLowerCase();
  const hash = crypto.createHash('md5').update(norm).digest('hex');
  const base = `https://${MC_SERVER}.api.mailchimp.com/3.0/lists/${MC_LIST_ID}/members`;
  const auth = 'Basic ' + Buffer.from(`anystring:${MC_API_KEY}`).toString('base64');

  // Upsert member + set merge fields in one call
  const upsertRes = await fetch(`${base}/${hash}`, {
    method: 'PUT',
    headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email_address: norm,
      status_if_new: 'subscribed',
      merge_fields:  mergeFields,
    }),
  });
  if (!upsertRes.ok) {
    const body = await upsertRes.text();
    console.error(`  Mailchimp upsert error ${upsertRes.status}: ${body}`);
  }

  // Apply tags
  if (tags.length) {
    const tagRes = await fetch(`${base}/${hash}/tags`, {
      method: 'POST',
      headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tags: tags.map(name => ({ name, status: 'active' })) }),
    });
    if (!tagRes.ok) {
      const body = await tagRes.text();
      console.error(`  Mailchimp tags error ${tagRes.status}: ${body}`);
    }
  }

  console.log(`  Mailchimp OK: ${norm} → tags [${tags.join(', ')}] merge ${JSON.stringify(mergeFields)}`);
}

// ── META CONVERSIONS API ─────────────────────────────
// Reports every paid sale to Meta from the server the moment Stripe confirms
// it, so buyers whose browsers block the pixel (ad blockers, private modes)
// still count. event_id is the same one the pixel sends (purchase_<payment>,
// upsell_<charge>), so Meta merges the browser and server copies of one sale.
// Without META_CAPI_TOKEN set on the host this does nothing.
const META_PIXEL_ID        = '843330325090694';
const META_CAPI_TOKEN      = process.env.META_CAPI_TOKEN;
const META_TEST_EVENT_CODE = process.env.META_TEST_EVENT_CODE; // only while checking in Events Manager > Test events
const sha256 = v => crypto.createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');

// What the buyer's browser tells us, so Meta can match the sale to the ad click
function metaContext(req) {
  const cookies = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return {
    ip:        forwarded || (req.socket && req.socket.remoteAddress) || undefined,
    userAgent: req.headers['user-agent'],
    fbp:       cookies._fbp,
    fbc:       cookies._fbc,
    url:       req.headers.referer,
  };
}

async function sendMetaEvent({ name, eventId, valueCents, email, fullName, contentName, ctx = {} }) {
  if (!META_CAPI_TOKEN || !eventId) return;
  const userData = {};
  if (email) userData.em = [sha256(email)];
  const firstName = String(fullName || '').trim().split(/\s+/)[0];
  if (firstName) userData.fn = [sha256(firstName)];
  if (ctx.ip)        userData.client_ip_address = ctx.ip;
  if (ctx.userAgent) userData.client_user_agent = ctx.userAgent;
  if (ctx.fbp)       userData.fbp = ctx.fbp;
  if (ctx.fbc)       userData.fbc = ctx.fbc;
  const body = {
    data: [{
      event_name:       name,
      event_time:       Math.floor(Date.now() / 1000),
      event_id:         eventId,
      action_source:    'website',
      event_source_url: ctx.url || 'https://dufix.wodbodmethod.com/',
      user_data:        userData,
      custom_data:      { currency: 'USD', value: valueCents / 100, content_name: contentName, order_id: eventId },
    }],
  };
  if (META_TEST_EVENT_CODE) body.test_event_code = META_TEST_EVENT_CODE;
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(META_CAPI_TOKEN)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!r.ok) console.error(`  Meta CAPI ${name} ${eventId} error ${r.status}: ${await r.text()}`);
    else       console.log(`  Meta CAPI: ${name} ${eventId} $${(valueCents / 100).toFixed(2)}`);
  } catch (err) {
    console.error(`  Meta CAPI ${name} ${eventId} failed: ${err.message}`);
  }
}

// ── CIRCLE CONFIG ────────────────────────────────────
const CIRCLE_API_TOKEN    = process.env.CIRCLE_API_TOKEN;
const CIRCLE_COMMUNITY_ID = 248627; // WOD BOD COLLECTIVE

// All spaces inside the "RX Method" space group (subscription)
const RX_METHOD_SPACE_IDS = [
  2004118, // Getting Started
  2273591, // Questions
  2585932, // MBD Protocol
  2009786, // Athlete Headquarters
  1980384, // Gymnastics Mastery
  2417369, // DU Challenge Chat
  1980543, // 6 Wk DU Fix
  2002061, // Olympic Lifting Mastery
  2177840, // Performance Stack
  2182485, // Pain Fix
];

// Spaces unlocked by the 6-Week Double Under Fix (one-time, main product)
const DU_FIX_SPACE_IDS = [
  1980543, // 6 Wk DU Fix
];

// Spaces unlocked by the RX Starter Kit (one-time downsell)
const RX_STARTER_KIT_SPACE_IDS = [
  1982686, // Mobility Lab
  1563581, // Gymnastics Kickstarter
  2002272, // Oly Overhaul
  1980533, // Community Chat
];

async function circleRequest(method, endpoint, body) {
  const res = await fetch(`https://app.circle.so/api/v1/${endpoint}`, {
    method,
    headers: {
      'Authorization': `Token ${CIRCLE_API_TOKEN}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    res.errorText = text;
    console.warn(`  Circle ${method} /${endpoint} → ${res.status}: ${text}`);
  }
  return res;
}

async function circleGrantAccess(email) {
  console.log(`  Granting Circle access → ${email}`);
  // Add to community (creates account + sends invite if new member)
  await circleRequest('POST', 'community_members', {
    community_id: CIRCLE_COMMUNITY_ID,
    email,
    suppress_notifications: false,
  });
  // Add to each RX Method space
  for (const space_id of RX_METHOD_SPACE_IDS) {
    await circleRequest('POST', 'space_members', {
      community_id: CIRCLE_COMMUNITY_ID,
      space_id,
      email,
    });
  }
}

// Add a member to the community + a specific set of spaces (for one-time purchases)
async function circleAddToSpaces(email, spaceIds) {
  console.log(`  Circle: adding ${email} to community + ${spaceIds.length} space(s)`);
  await circleRequest('POST', 'community_members', {
    community_id: CIRCLE_COMMUNITY_ID,
    email,
    suppress_notifications: false,
  });
  for (const space_id of spaceIds) {
    await circleRequest('POST', 'space_members', {
      community_id: CIRCLE_COMMUNITY_ID,
      space_id,
      email,
    });
  }
}

async function circleSendWelcomeDM(email, firstName) {
  const name = firstName || 'there';

  // Build message paragraphs in ProseMirror format
  const lines = [
    `Hey ${name}! Super excited to have you in the DU Fix.`,
    `Here's a couple things that have helped our most successful members:`,
    `1. Finding your rope length (even if you've got double unders) can change things REAL FAST. Here's the link for that one.`,
    `2. Always schedule what lessons you are going to watch before the week starts. It sets the intention that you'll actually watch them and do the drills.`,
    `3. HAVE FUN! Our members that enjoy the process and ask questions always see great results. But the more you let yourself get frustrated, the worse things go, especially with high skill movements like double unders.`,
    `If you have any questions for me right now feel free to message me 😊`,
    `I'm here for you ${name},`,
    `Spencer`,
  ];

  const content = lines.map(text => ({
    type: 'paragraph',
    content: [{ type: 'text', text }],
  }));

  const res = await fetch('https://app.circle.so/api/v1/messages', {
    method: 'POST',
    headers: {
      'Authorization': `Token ${CIRCLE_API_TOKEN}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      community_id:   CIRCLE_COMMUNITY_ID,
      user_email:     process.env.CIRCLE_ADMIN_EMAIL,
      user_emails:    [email],
      rich_text_body: {
        body: { type: 'doc', content },
        circle_ios_fallback_text: `Hey ${name}! Super excited to have you in the DU Fix.`,
      },
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    console.warn(`  Circle DM error ${res.status}: ${text}`);
  } else {
    console.log(`  Circle DM sent → ${email}`);
  }
}

async function circleAddTag(email, tagId) {
  const res = await fetch('https://app.circle.so/api/v1/tagged_members', {
    method: 'POST',
    headers: {
      'Authorization': `Token ${CIRCLE_API_TOKEN}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      community_id:  CIRCLE_COMMUNITY_ID,
      member_tag_id: tagId,
      user_email:    email,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    console.warn(`  Circle tag error ${res.status}: ${text}`);
    return { ok: false, error: `tag ${res.status}: ${text}`.slice(0, 200) };
  }
  console.log(`  Circle tag ${tagId} applied → ${email}`);
  return { ok: true };
}

// ── DU FIX ACCESS (one place, used by every paid path) ───────
const DU_FIX_TAG_ID = 212305; // "6-Wk DU Fix Purchased" (fires the welcome DM workflow)
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A name Circle can always use: never empty, split into first + last.
// Checkout only asks for a first name; Link and cards send just that, Apple Pay
// and Google Pay send the wallet's full name. Fall back to the Stripe customer
// name, the payment method's billing name, then the part of the email before @.
function nameFromEmail(email) {
  const local = String(email || '').split('@')[0].split('+')[0];
  const words = local.replace(/[0-9]+/g, ' ').replace(/[._\-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  return words.map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}
function buyerName(email, ...candidates) {
  const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
  const full  = candidates.map(clean).find(Boolean) || nameFromEmail(email) || 'Athlete';
  const [first, ...rest] = full.split(' ');
  return { full, first, last: rest.join(' ') };
}

async function circleFindMember(email) {
  const url = `https://app.circle.so/api/v1/community_members/search?community_id=${CIRCLE_COMMUNITY_ID}&email=${encodeURIComponent(email)}`;
  const res = await fetch(url, { headers: { 'Authorization': `Token ${CIRCLE_API_TOKEN}` } });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data && data.id ? data : null;
}

// Invite (or find) the member, put them in the DU Fix space, then tag them,
// checking and retrying each step. The outcome is written onto the Stripe payment
// (metadata circle_access = ok | failed) so a buyer who wasn't fully added is
// searchable in Stripe: metadata["circle_access"]:"failed". Never throws.
async function grantDuFixAccess({ email, name, paymentIntentId }) {
  let step = 'member';
  try {
    const create = await circleRequest('POST', 'community_members', {
      community_id:    CIRCLE_COMMUNITY_ID,
      email,
      name,
      skip_invitation: false, // Circle emails the invite (this is also Circle's default)
      space_ids:       DU_FIX_SPACE_IDS,
    });

    let member = null;
    for (const wait of [0, 2000, 5000, 10000]) {
      if (wait) await sleep(wait);
      member = await circleFindMember(email);
      if (member) break;
    }
    if (!member) throw new Error(`member not found after invite (invite answered ${create.status}${create.errorText ? ': ' + create.errorText : ''})`);

    step = 'space';
    for (const space_id of DU_FIX_SPACE_IDS) {
      const r = await circleRequest('POST', 'space_members', { community_id: CIRCLE_COMMUNITY_ID, space_id, email });
      if (!r.ok && !/already/i.test(r.errorText || '')) throw new Error(`space ${space_id} ${r.status}: ${r.errorText}`);
    }

    step = 'tag';
    let tag = { ok: false, error: 'not tried' };
    for (const wait of [0, 3000, 10000]) {
      if (wait) await sleep(wait);
      tag = await circleAddTag(email, DU_FIX_TAG_ID);
      if (tag.ok) break;
    }
    if (!tag.ok) throw new Error(tag.error);

    console.log(`  ✅ DU Fix access complete → ${email} (${name})`);
    await recordCircleAccess(paymentIntentId, { circle_access: 'ok', circle_step: '', circle_error: '' });
  } catch (err) {
    const msg = String(err.message || err).slice(0, 450);
    console.error(`CIRCLE_ACCESS_FAILED email=${email} pi=${paymentIntentId || 'none'} step=${step} error=${msg}`);
    await recordCircleAccess(paymentIntentId, { circle_access: 'failed', circle_step: step, circle_error: msg });
  }
}

async function recordCircleAccess(paymentIntentId, metadata) {
  if (!paymentIntentId) return;
  try { await stripe.paymentIntents.update(paymentIntentId, { metadata }); }
  catch (err) { console.error(`  could not save Circle result on ${paymentIntentId}: ${err.message}`); }
}

// ── EMAIL CHECK ─────────────────────────────────────
// Rejects addresses that can't receive mail before anyone pays: bad syntax,
// common domain typos (gnail.com), and domains with no mail server (no MX, no A).
// If DNS can't answer (timeout), the address is allowed: never block a sale on a hiccup.
const EMAIL_SYNTAX = /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/;
const DOMAIN_TYPOS = {
  'gnail.com': 'gmail.com', 'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gamil.com': 'gmail.com',
  'gmal.com': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com',
  'gmail.cm': 'gmail.com', 'gmail.om': 'gmail.com', 'gmail.comm': 'gmail.com', 'gmali.com': 'gmail.com',
  'hotmial.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmail.co': 'hotmail.com', 'hotmail.con': 'hotmail.com',
  'yahooo.com': 'yahoo.com', 'yaho.com': 'yahoo.com', 'yahoo.co': 'yahoo.com', 'yahoo.con': 'yahoo.com',
  'iclod.com': 'icloud.com', 'icoud.com': 'icloud.com', 'icloud.co': 'icloud.com', 'icloud.con': 'icloud.com',
  'outlok.com': 'outlook.com', 'outlook.co': 'outlook.com', 'outlook.con': 'outlook.com',
};
const mailDomainCache = new Map(); // domain → { mailable: true | false | null, at }

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms))]);
}

// Big providers always take mail: no lookup needed
const KNOWN_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'comcast.net', 'protonmail.com', 'proton.me',
]);

async function domainReceivesMail(domain) {
  if (KNOWN_MAIL_DOMAINS.has(domain)) return true;
  const cached = mailDomainCache.get(domain);
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.mailable;
  let mailable = null;
  try {
    const mx = await withTimeout(dns.resolveMx(domain), 3000);
    // A "null MX" (single record pointing at ".") means the domain says it takes no mail
    mailable = mx.some(r => r.exchange && r.exchange !== '.');
  } catch (err) {
    if (err.code === 'ENOTFOUND') mailable = false;          // domain doesn't exist
    else if (err.code === 'ENODATA') {                        // exists, no MX: mail goes to its A record
      try { mailable = (await withTimeout(dns.resolve4(domain), 3000)).length > 0; }
      catch (e) { mailable = (e.code === 'ENOTFOUND' || e.code === 'ENODATA') ? false : null; }
    }
  }
  // "No mail" only counts if DNS itself works here: if even gmail.com can't be
  // looked up, the server's resolver is down, so don't block anyone.
  if (mailable === false && !(await dnsWorks())) mailable = null;
  if (mailable !== null) mailDomainCache.set(domain, { mailable, at: Date.now() });
  return mailable;
}

let dnsProbe = { ok: false, at: 0 };
async function dnsWorks() {
  if (dnsProbe.ok && Date.now() - dnsProbe.at < 10 * 60 * 1000) return true;
  try {
    const mx = await withTimeout(dns.resolveMx('gmail.com'), 3000);
    dnsProbe = { ok: mx.length > 0, at: Date.now() };
  } catch (_) {
    dnsProbe = { ok: false, at: Date.now() };
  }
  return dnsProbe.ok;
}

async function checkEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!EMAIL_SYNTAX.test(email)) return { ok: false, message: 'Please enter a valid email address.' };
  const [local, domain] = email.split('@');
  if (DOMAIN_TYPOS[domain]) {
    const suggestion = `${local}@${DOMAIN_TYPOS[domain]}`;
    return { ok: false, suggestion, message: `Did you mean ${suggestion}? Your course login is sent to this email.` };
  }
  const mailable = await domainReceivesMail(domain);
  if (mailable === false) return { ok: false, message: `We can't deliver email to "${domain}". Please check the spelling. Your course login is sent here.` };
  return { ok: true, email, verified: mailable === true };
}

async function circleRevokeAccess(email) {
  console.log(`  Revoking Circle access → ${email}`);
  await circleRequest('DELETE', 'community_members', {
    community_id: CIRCLE_COMMUNITY_ID,
    email,
  });
}

// ── APP ──────────────────────────────────────────────
const app = express();

// ── STRIPE WEBHOOK ───────────────────────────────────
// MUST be before express.json() — Stripe signature verification requires the raw body
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig    = req.headers['stripe-signature'];
  const secret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;
  if (secret) {
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, secret);
    } catch (err) {
      console.error('Webhook signature failed:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }
  } else {
    // No webhook secret — skip verification (local test mode only)
    console.warn('⚠️  STRIPE_WEBHOOK_SECRET not set — skipping signature verification');
    try {
      event = JSON.parse(req.body.toString());
    } catch (err) {
      return res.status(400).send('Invalid JSON body');
    }
  }

  // Acknowledge immediately so Stripe doesn't retry
  res.json({ received: true });

  try {
    const obj = event.data.object;

    if (event.type === 'customer.subscription.created') {
      if (obj.status !== 'active' && obj.status !== 'trialing') return;
      const cust = await stripe.customers.retrieve(obj.customer);
      if (cust.email) await circleGrantAccess(cust.email);
      console.log(`✅  Circle GRANTED (new subscription): ${cust.email}`);

    } else if (event.type === 'invoice.paid') {
      // Skip the creation invoice — already handled by subscription.created
      if (obj.billing_reason === 'subscription_create') return;
      if (obj.customer_email) await circleGrantAccess(obj.customer_email);
      console.log(`✅  Circle GRANTED (renewal): ${obj.customer_email}`);

    } else if (event.type === 'customer.subscription.deleted') {
      // Fires after Stripe exhausts all payment retries and cancels
      const cust = await stripe.customers.retrieve(obj.customer);
      if (cust.email) await circleRevokeAccess(cust.email);
      console.log(`🚫  Circle REVOKED (subscription cancelled): ${cust.email}`);
    }

  } catch (err) {
    // Already sent 200 — just log, don't crash
    console.error('Webhook processing error:', err.message);
  }
});

app.use(express.json());

// ── PUBLIC FILES ─────────────────────────────────────
// Only the funnel pages and their images are served as files. Everything else in
// this folder (server.js, package files, logs) stays private.
const PUBLIC_FILES = new Set([
  'index.html', 'index-v2.html', 'checkout.html', 'upsell-1.html', 'upsell-2.html',
  'downsell.html', 'thank-you.html', 'subscription-portal.html', 'terms.html',
  '6 wk DU Fix.png', 'DU Course Product MockUp-2.png', 'du-course-mockup.webp',
]);
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/:file', (req, res, next) => {
  if (!PUBLIC_FILES.has(req.params.file)) return next();
  res.sendFile(path.join(__dirname, req.params.file));
});

// ── ONE-TIME PRICES (cents) ──────────────────────────
const PRICES = {
  main:        3700,   // $37  — 6-Week Double Under Fix
  springLoaded: 2700,  // $27  — Spring Loaded
  tracker:      700,   // $7   — DU Progression Tracker
};

// ── UPSELL PRICES (one-time, cents) ─────────────────
const UPSELL_PRICES = {
  coaching:    9700,   // $97  — Video Coaching 3-Pack
  rxBlueprint: 2700,   // $27  — RX Starter Kit (downsell)
  diagnostic:  6700,   // $67  — DU Diagnostic
};
const UPSELL_NAMES = {
  coaching:    'Video Coaching 3-Pack',
  rxBlueprint: 'RX Starter Kit',
  diagnostic:  'DU Diagnostic',
};

// ── SUBSCRIPTION PRICE IDs ───────────────────────────
// Populated on startup via ensureSubscriptionPrices()
// Can be overridden by setting WODB_MONTHLY_PRICE_ID / WODB_ANNUAL_PRICE_ID in .env
let WODB_MONTHLY_PRICE_ID = process.env.WODB_MONTHLY_PRICE_ID || null;
let WODB_ANNUAL_PRICE_ID  = process.env.WODB_ANNUAL_PRICE_ID  || null;

async function ensureSubscriptionPrices() {
  if (WODB_MONTHLY_PRICE_ID && WODB_ANNUAL_PRICE_ID) {
    console.log('  Subscription price IDs loaded from .env');
    return;
  }
  try {
    // Find or create the WOD BOD Method product
    const allProducts = await stripe.products.list({ limit: 100 });
    let product = allProducts.data.find(p => p.name === 'WOD BOD Method' && p.active);
    if (!product) {
      product = await stripe.products.create({
        name: 'WOD BOD Method',
        description: 'Complete CrossFit skill, strength & conditioning membership',
      });
      console.log(`  Created product: ${product.id}`);
    }

    // Monthly — $50/month
    const monthlyList = await stripe.prices.list({ lookup_keys: ['wodb_monthly_50'], limit: 1 });
    if (monthlyList.data.length > 0) {
      WODB_MONTHLY_PRICE_ID = monthlyList.data[0].id;
    } else {
      const monthly = await stripe.prices.create({
        product:    product.id,
        unit_amount: 5000,
        currency:   'usd',
        recurring:  { interval: 'month' },
        lookup_key: 'wodb_monthly_50',
        nickname:   'WOD BOD Monthly – $50/mo',
      });
      WODB_MONTHLY_PRICE_ID = monthly.id;
    }

    // Annual — $497/year
    const annualList = await stripe.prices.list({ lookup_keys: ['wodb_annual_497'], limit: 1 });
    if (annualList.data.length > 0) {
      WODB_ANNUAL_PRICE_ID = annualList.data[0].id;
    } else {
      const annual = await stripe.prices.create({
        product:    product.id,
        unit_amount: 49700,
        currency:   'usd',
        recurring:  { interval: 'year' },
        lookup_key: 'wodb_annual_497',
        nickname:   'WOD BOD Annual – $497/yr',
      });
      WODB_ANNUAL_PRICE_ID = annual.id;
    }

    console.log(`  Monthly price ID: ${WODB_MONTHLY_PRICE_ID}`);
    console.log(`  Annual  price ID: ${WODB_ANNUAL_PRICE_ID}`);
  } catch (err) {
    console.error('⚠️  Could not ensure subscription prices:', err.message);
    console.error('   Set WODB_MONTHLY_PRICE_ID and WODB_ANNUAL_PRICE_ID in .env manually.');
  }
}

// ── HELPERS ─────────────────────────────────────────
function calcAmount({ addSpringLoaded, addTracker }) {
  let amount = PRICES.main;
  if (addSpringLoaded) amount += PRICES.springLoaded;
  if (addTracker)      amount += PRICES.tracker;
  return amount;
}

function buildDescription({ addSpringLoaded, addTracker }) {
  const items = ['6-Week Double Under Fix'];
  if (addSpringLoaded) items.push('Spring Loaded');
  if (addTracker)      items.push('DU Progression Tracker');
  return items.join(' + ');
}

// ── ROUTES ──────────────────────────────────────────

app.get('/checkout',              (_req, res) => res.sendFile(path.join(__dirname, 'checkout.html')));
app.get('/upsell-1',              (_req, res) => res.sendFile(path.join(__dirname, 'upsell-1.html')));
app.get('/upsell-2',              (_req, res) => res.sendFile(path.join(__dirname, 'upsell-2.html')));
app.get('/thank-you',             (_req, res) => res.sendFile(path.join(__dirname, 'thank-you.html')));
app.get('/downsell',              (_req, res) => res.sendFile(path.join(__dirname, 'downsell.html')));
app.get('/subscription-portal',  (_req, res) => res.sendFile(path.join(__dirname, 'subscription-portal.html')));
app.get('/terms',                 (_req, res) => res.sendFile(path.join(__dirname, 'terms.html')));

// Frontend config — exposes non-secret price IDs so pages can use them
app.get('/config', (_req, res) => {
  res.json({
    publishableKey:      process.env.STRIPE_PUBLISHABLE_KEY,
    wodbMonthlyPriceId:  WODB_MONTHLY_PRICE_ID,
    wodbAnnualPriceId:   WODB_ANNUAL_PRICE_ID,
  });
});

// Checkout step 1 — save the email before payment so abandoned checkouts can get a follow-up email
app.post('/check-email', async (req, res) => {
  try { res.json(await checkEmail((req.body || {}).email)); }
  catch (_) { res.json({ ok: true, verified: false }); }
});

app.post('/capture-lead', async (req, res) => {
  const { email, firstName } = req.body || {};
  const norm = email ? String(email).trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(norm)) return res.status(400).json({ error: 'Valid email required' });

  const merge = {};
  if (firstName) merge.FNAME = String(firstName).trim().slice(0, 50);
  mailchimpTag(norm, ['DU Checkout Started'], merge).catch(err =>
    console.error('Mailchimp lead error:', err.message)
  );
  res.json({ ok: true });
});

// Create a new PaymentIntent
app.post('/create-payment-intent', async (req, res) => {
  try {
    const { addSpringLoaded = false, addTracker = false, email = '' } = req.body || {};
    const amount = calcAmount({ addSpringLoaded, addTracker });
    const paymentIntent = await stripe.paymentIntents.create({
      amount,
      currency: 'usd',
      receipt_email: email || undefined,
      description:   buildDescription({ addSpringLoaded, addTracker }),
      metadata: {
        product:        '6-Week Double Under Fix',
        addSpringLoaded: String(addSpringLoaded),
        addTracker:      String(addTracker),
      },
      payment_method_types: ['card'],
    });
    res.json({ clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id, amount });
  } catch (err) {
    console.error('create-payment-intent error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Update an existing PaymentIntent (order bump toggle)
app.post('/update-payment-intent', async (req, res) => {
  try {
    const { paymentIntentId, addSpringLoaded = false, addTracker = false } = req.body;
    const amount = calcAmount({ addSpringLoaded, addTracker });
    await stripe.paymentIntents.update(paymentIntentId, {
      amount,
      description: buildDescription({ addSpringLoaded, addTracker }),
      metadata: {
        addSpringLoaded: String(addSpringLoaded),
        addTracker:      String(addTracker),
      },
    });
    res.json({ amount });
  } catch (err) {
    console.error('update-payment-intent error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Called after initial purchase succeeds — saves PM to a Customer for upsell reuse
app.post('/confirm-purchase', async (req, res) => {
  try {
    const { paymentIntentId, email, name, addTracker, addSpringLoaded, freeOrder } = req.body;
    if (!paymentIntentId && !freeOrder) throw new Error('paymentIntentId required');

    let pmId = null;
    if (!freeOrder) {
      const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
      pmId = pi.payment_method;
      if (!pmId) throw new Error('No payment method on PaymentIntent');
      if (pi.status === 'succeeded' || pi.status === 'processing') {
        sendMetaEvent({ name: 'Purchase', eventId: 'purchase_' + pi.id, valueCents: pi.amount,
          email, fullName: name, contentName: pi.description, ctx: metaContext(req) });
      }
    }

    const existing = await stripe.customers.list({ email: email || '', limit: 1 });
    let customer;
    if (existing.data.length > 0) {
      customer = existing.data[0];
    } else {
      customer = await stripe.customers.create({ email: email || undefined, name: name || undefined });
    }

    // Attach PM to customer (non-fatal — upsells degrade gracefully if this fails)
    let pmIdToUse = pmId;
    if (pmId) {
      try {
        await stripe.paymentMethods.attach(pmId, { customer: customer.id });
        await stripe.customers.update(customer.id, {
          invoice_settings: { default_payment_method: pmId },
        });
      } catch (attachErr) {
        console.warn('PM attach warning (non-fatal):', attachErr.message);
        // Fall back to any existing card on this customer for future upsells
        try {
          const methods = await stripe.paymentMethods.list({ customer: customer.id, type: 'card' });
          if (methods.data.length > 0) pmIdToUse = methods.data[0].id;
        } catch (_) {}
      }
    }

    // Generate unique tracker URL if they bought the DU Progression Tracker
    let trackerUrl = null;
    if (addTracker && email) {
      const norm  = String(email).trim().toLowerCase();
      const token = crypto.createHmac('sha256', process.env.TRACKER_TOKEN_SECRET || 'dev')
        .update(norm).digest('hex').slice(0, 16);
      trackerUrl = `https://dutracker.wodbodmethod.com/?u=${token}`;
    }

    // Grant Circle access to 6-Week DU Fix space (fire-and-forget — non-blocking)
    if (email) {
      const who = buyerName(email, name, customer.name);
      grantDuFixAccess({ email, name: who.full, paymentIntentId: freeOrder ? null : paymentIntentId });
    }

    // Tag in Mailchimp + set merge fields (fire-and-forget)
    if (email) {
      const mcTags   = ['Purchased DU Masterclass'];
      const mcMerge  = {};
      if (addSpringLoaded) { mcTags.push('spring-loaded'); mcMerge.BOUGHT_SL  = 'yes'; }
      if (addTracker)      { mcTags.push('du-tracker');   mcMerge.TRACKER    = 'yes'; }
      if (addTracker && trackerUrl) { mcMerge.TRACK_URL = trackerUrl; }
      mailchimpTag(email, mcTags, mcMerge).catch(err =>
        console.error('Mailchimp tag error:', err.message)
      );
    }

    res.json({ customerId: customer.id, paymentMethodId: pmIdToUse, trackerUrl });
  } catch (err) {
    console.error('confirm-purchase error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Validate a promo/coupon code and return discount info
app.post('/apply-coupon', async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) throw new Error('No code provided');

    const coupon = await stripe.coupons.retrieve(code.toUpperCase());
    if (!coupon.valid) throw new Error('This code is expired or no longer valid.');

    res.json({
      valid:      true,
      percentOff: coupon.percent_off || null,
      amountOff:  coupon.amount_off  || null,
    });
  } catch (err) {
    const msg = err.raw?.code === 'resource_missing'
      ? 'Invalid promo code.'
      : (err.message || 'Invalid promo code.');
    res.status(400).json({ error: msg });
  }
});

// ── MAIN ORDER: duplicate-charge guard ───────────────
// A buyer whose page lost the server's reply (slow network, an in-app browser
// reloading during Google/Apple Pay) can pay again with a fresh wallet token.
// Before charging, look for a main-course payment already made for this order
// (same order key) or, as a backstop, the same amount for the same customer in
// the last few minutes, and hand that one back instead of charging twice.
const MAIN_PRODUCT        = '6-Week Double Under Fix';
const DUPLICATE_WINDOW_S  = 10 * 60;
const inFlightOrders      = new Map(); // customer id → Promise, serialises concurrent attempts

async function findRecentMainPayment(customerId, { orderKey, amount }) {
  const since = Math.floor(Date.now() / 1000) - DUPLICATE_WINDOW_S;
  const recent = await stripe.paymentIntents.list({ customer: customerId, created: { gte: since }, limit: 20 });
  return recent.data.find(pi =>
    (pi.status === 'succeeded' || pi.status === 'processing') &&
    pi.metadata && pi.metadata.product === MAIN_PRODUCT &&
    ((orderKey && pi.metadata.order_key === orderKey) || (amount != null && pi.amount === amount))
  ) || null;
}

function trackerUrlFor(email) {
  const norm  = String(email).trim().toLowerCase();
  const token = crypto.createHmac('sha256', process.env.TRACKER_TOKEN_SECRET || 'dev')
    .update(norm).digest('hex').slice(0, 16);
  return `https://dutracker.wodbodmethod.com/?u=${token}`;
}

// Everything after Stripe says "paid". Never throws: the money has moved, so the
// buyer must always be sent on to the upsells, whatever fails here.
async function finishMainOrder(pi, customer, { email, name, addSpringLoaded, addTracker, addDiagnostic, grant, metaCtx }) {
  // Use pi.customer as the authoritative customer — this is who Stripe actually charged
  const authorizedCustomerId = pi.customer || customer.id;
  const pmId    = pi.payment_method;
  let pmIdToUse = pmId;
  const trackerUrl = addTracker && email ? trackerUrlFor(email) : null;

  try {
    console.log(`  create-and-confirm: customer.id=${customer.id} pi.customer=${pi.customer} authorizedCustomerId=${authorizedCustomerId} pm=${pmId}`);
    if (pmId) {
      // When a PI confirms with customer:, Stripe auto-attaches the PM. Check that first
      // before attempting a manual attach (which would throw if already attached).
      const pm = await stripe.paymentMethods.retrieve(pmId);
      if (pm.customer === authorizedCustomerId) {
        await stripe.customers.update(authorizedCustomerId, { invoice_settings: { default_payment_method: pmId } });
        console.log(`  PM auto-attached by Stripe, set as default: ${pmId} → ${authorizedCustomerId}`);
      } else {
        try {
          await stripe.paymentMethods.attach(pmId, { customer: authorizedCustomerId });
          await stripe.customers.update(authorizedCustomerId, { invoice_settings: { default_payment_method: pmId } });
          console.log(`  PM manually attached + set default: ${pmId} → ${authorizedCustomerId}`);
        } catch (err) {
          console.warn(`  PM attach failed (${err.message}) — scanning all PMs on customer`);
          // List all types (card, link, etc.) — prior fallback only checked 'card'
          const methods = await stripe.paymentMethods.list({ customer: authorizedCustomerId });
          console.log(`  fallback PM scan: found ${methods.data.length} PM(s) on ${authorizedCustomerId}`);
          if (methods.data.length > 0) pmIdToUse = methods.data[0].id;
        }
      }
    }
  } catch (err) {
    console.error(`  finishMainOrder: saving the card for upsells failed on ${pi.id} (payment is fine): ${err.message}`);
  }
  console.log(`  create-and-confirm: returning customerId=${authorizedCustomerId} paymentMethodId=${pmIdToUse}`);

  // Report the sale to Meta from the server (skipped for an order handed back again)
  if (grant) {
    sendMetaEvent({ name: 'Purchase', eventId: 'purchase_' + pi.id, valueCents: pi.amount,
      email, fullName: name, contentName: buildDescription({ addSpringLoaded, addTracker }), ctx: metaCtx });
  }

  // Course access + tags (skipped when handing back an order that was already granted)
  if (email && grant) {
    // One step that creates the member, adds the space, then tags (in that order)
    let billingName = '';
    if (!name && !customer.name && pmId) {
      try { billingName = ((await stripe.paymentMethods.retrieve(pmId)).billing_details || {}).name || ''; } catch (_) {}
    }
    const who = buyerName(email, name, customer.name, billingName);
    grantDuFixAccess({ email, name: who.full, paymentIntentId: pi.id });

    const mcTags  = ['Purchased DU Masterclass'];
    const mcMerge = {};
    if (addSpringLoaded)  { mcTags.push('spring-loaded'); mcMerge.BOUGHT_SL = 'yes'; }
    if (addTracker)       { mcTags.push('du-tracker');   mcMerge.TRACKER   = 'yes'; }
    if (addTracker && trackerUrl) { mcMerge.TRACK_URL = trackerUrl; }
    if (addDiagnostic)    { mcTags.push('du-diagnostic'); mcMerge.DIAG = 'yes'; mcMerge.DIAG_URL = 'https://dudiagnostic.wodbodmethod.com?email=' + encodeURIComponent(email); }
    mailchimpTag(email, mcTags, mcMerge).catch(err =>
      console.error('Mailchimp tag error:', err.message)
    );
  }

  return {
    success:         true,
    paymentIntentId: pi.id,
    amount:          pi.amount,
    customerId:      authorizedCustomerId,
    paymentMethodId: pmIdToUse,
    trackerUrl,
  };
}

// Create + confirm PaymentIntent atomically (deferred intent flow from checkout)
app.post('/create-and-confirm', async (req, res) => {
  let charged = null; // set once Stripe has taken the money
  try {
    const { confirmationToken, addSpringLoaded = false, addTracker = false, addDiagnostic = false, couponCode, email, name, orderKey } = req.body;
    if (!confirmationToken) throw new Error('confirmationToken required');

    // Never charge an address that can't receive the course invite
    if (email) {
      const check = await checkEmail(email);
      if (!check.ok) throw new Error(check.message);
    }

    let amount = calcAmount({ addSpringLoaded, addTracker });

    // Apply coupon discount if provided
    if (couponCode) {
      try {
        const coupon = await stripe.coupons.retrieve(couponCode.toUpperCase());
        if (coupon.valid) {
          if (coupon.percent_off) amount = Math.max(0, Math.round(amount * (1 - coupon.percent_off / 100)));
          if (coupon.amount_off)  amount = Math.max(0, amount - coupon.amount_off);
        }
      } catch (_) { /* invalid coupon — proceed at full price */ }
    }

    // Find or create customer BEFORE PI so Stripe can properly save the PM
    const normEmail = email ? String(email).trim().toLowerCase() : null;
    const existing  = normEmail ? await stripe.customers.list({ email: normEmail, limit: 1 }) : { data: [] };
    let customer    = existing.data[0] || await stripe.customers.create({ email: normEmail || undefined, name: name || undefined });

    // One attempt at a time per customer, so two taps can't both pass the duplicate check
    const prev = inFlightOrders.get(customer.id);
    if (prev) await prev.catch(() => {});
    let release;
    const gate = new Promise(r => { release = r; });
    inFlightOrders.set(customer.id, gate);
    try {
      const already = await findRecentMainPayment(customer.id, { orderKey, amount });
      if (already) {
        console.warn(`  create-and-confirm: DUPLICATE blocked for ${customer.id} — returning existing ${already.id} (order_key=${orderKey || 'none'})`);
        charged = already;
        const out = await finishMainOrder(already, customer, { email, name, addSpringLoaded, addTracker, addDiagnostic, grant: false, metaCtx: metaContext(req) });
        return res.json({ ...out, duplicate: true });
      }

      const pi = await stripe.paymentIntents.create({
        amount,
        currency:                  'usd',
        confirm:                   true,
        confirmation_token:        confirmationToken,
        customer:                  customer.id,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        return_url:                'https://dufix.wodbodmethod.com/thank-you',
        receipt_email:             email || undefined,
        description:               buildDescription({ addSpringLoaded, addTracker }),
        metadata: {
          product:         MAIN_PRODUCT,
          addSpringLoaded: String(addSpringLoaded),
          addTracker:      String(addTracker),
          order_key:       orderKey ? String(orderKey).slice(0, 64) : '',
        },
      });

      // 3D Secure or other next-action required — client handles it, then calls /confirm-purchase
      if (pi.status === 'requires_action') {
        return res.json({ requiresAction: true, clientSecret: pi.client_secret, paymentIntentId: pi.id });
      }

      if (pi.status !== 'succeeded' && pi.status !== 'processing') {
        throw new Error(`Unexpected payment status: ${pi.status}`);
      }

      charged = pi;
      const out = await finishMainOrder(pi, customer, { email, name, addSpringLoaded, addTracker, addDiagnostic, grant: true, metaCtx: metaContext(req) });
      return res.json(out);
    } finally {
      if (inFlightOrders.get(customer.id) === gate) inFlightOrders.delete(customer.id);
      release();
    }
  } catch (err) {
    console.error('create-and-confirm error:', err.message);
    // Never tell the page "failed" once the card was charged
    if (charged) return res.json({ success: true, paymentIntentId: charged.id, amount: charged.amount });
    res.status(400).json({ error: err.message });
  }
});

// Checkout lost the server's reply? Ask whether this order was actually paid
// before telling the buyer anything, so they are never invited to pay twice.
app.post('/order-status', async (req, res) => {
  try {
    const { email, orderKey } = req.body || {};
    const normEmail = email ? String(email).trim().toLowerCase() : '';
    if (!normEmail || !orderKey) return res.status(400).json({ error: 'email and orderKey required' });
    const existing = await stripe.customers.list({ email: normEmail, limit: 1 });
    const customer = existing.data[0];
    if (!customer) return res.json({ paid: false });
    const pi = await findRecentMainPayment(customer.id, { orderKey });
    if (!pi) return res.json({ paid: false });
    res.json({
      paid:            true,
      paymentIntentId: pi.id,
      amount:          pi.amount,
      customerId:      pi.customer || customer.id,
      paymentMethodId: pi.payment_method,
    });
  } catch (err) {
    console.error('order-status error:', err.message);
    res.status(500).json({ error: 'status unavailable' });
  }
});

// One-click charge for one-time upsells (coaching, rxBlueprint)
app.post('/charge-upsell', async (req, res) => {
  try {
    const { customerId, paymentMethodId, product } = req.body;
    if (!UPSELL_PRICES[product]) throw new Error('Invalid upsell product');

    console.log(`  charge-upsell: product=${product} customerId=${customerId} paymentMethodId=${paymentMethodId}`);

    const pi = await stripe.paymentIntents.create({
      amount:         UPSELL_PRICES[product],
      currency:       'usd',
      customer:       customerId,
      payment_method: paymentMethodId,
      description:    UPSELL_NAMES[product],
      confirm:        true,
      off_session:    true,
      metadata: { product: UPSELL_NAMES[product], upsell: 'true' },
    });

    // Diagnostic: generate unique URL synchronously so it can be returned to client
    let diagnosticUrl = null;
    if (product === 'diagnostic') {
      const cust = await stripe.customers.retrieve(customerId);
      if (cust.email) {
        const norm  = String(cust.email).trim().toLowerCase();
        const token = crypto.createHmac('sha256', process.env.TRACKER_TOKEN_SECRET || 'dev')
          .update(norm).digest('hex').slice(0, 16);
        diagnosticUrl = `https://dudiagnostic.wodbodmethod.com/?u=${token}`;
        mailchimpTag(cust.email, ['du-diagnostic'], { DIAG: 'yes', DIAG_URL: diagnosticUrl }).catch(() => {});
      }
    }

    // Circle + Mailchimp for upsells (fire-and-forget)
    if (product === 'rxBlueprint' || product === 'coaching') {
      stripe.customers.retrieve(customerId).then(cust => {
        if (!cust.email) return;
        if (product === 'rxBlueprint') {
          circleAddToSpaces(cust.email, RX_STARTER_KIT_SPACE_IDS).catch(err =>
            console.error('Circle RX Starter Kit error:', err.message)
          );
          mailchimpTag(cust.email, ['rx-starter-kit'], { RXKIT: 'yes' }).catch(() => {});
        }
        if (product === 'coaching') {
          mailchimpTag(cust.email, ['video-coaching'], {}).catch(() => {});
        }
      }).catch(() => {});
    }

    console.log(`  charge-upsell: PI created ${pi.id} status=${pi.status}`);
    const metaCtx = metaContext(req);
    stripe.customers.retrieve(customerId).then(cust => sendMetaEvent({
      name: 'UpsellPurchase', eventId: 'upsell_' + pi.id, valueCents: pi.amount,
      email: cust.email, fullName: cust.name, contentName: UPSELL_NAMES[product], ctx: metaCtx,
    })).catch(() => {});
    res.json({ success: true, paymentIntentId: pi.id, diagnosticUrl });
  } catch (err) {
    console.error(`  charge-upsell error: ${err.message} (code=${err?.raw?.code})`);
    res.status(400).json({ error: err.message });
  }
});

// Create a recurring subscription (WOD BOD membership)
app.post('/create-subscription', async (req, res) => {
  try {
    const { customerId, paymentMethodId, priceId } = req.body;
    if (!customerId || !paymentMethodId || !priceId) {
      throw new Error('customerId, paymentMethodId, and priceId are required');
    }

    // Ensure the payment method is the default for this customer
    await stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });

    const subscription = await stripe.subscriptions.create({
      customer:         customerId,
      items:            [{ price: priceId }],
      default_payment_method: paymentMethodId,
      payment_behavior: 'error_if_incomplete',
      expand:           ['latest_invoice.payment_intent'],
      metadata:         { source: 'double-under-fix-upsell' },
    });

    // Tag in Mailchimp + report to Meta (fire-and-forget)
    const metaCtx  = metaContext(req);
    const paidCents = (subscription.latest_invoice && subscription.latest_invoice.amount_paid) || 0;
    stripe.customers.retrieve(customerId).then(cust => {
      if (cust.email) mailchimpTag(cust.email, ['RX Inner Circle Member'], { BOUGHT_RX: 'yes' }).catch(() => {});
      if (paidCents > 0) sendMetaEvent({
        name: 'UpsellPurchase', eventId: 'upsell_' + subscription.id, valueCents: paidCents,
        email: cust.email, fullName: cust.name, contentName: 'RX Inner Circle membership', ctx: metaCtx,
      });
    }).catch(() => {});

    res.json({ success: true, subscriptionId: subscription.id, status: subscription.status });
  } catch (err) {
    console.error('create-subscription error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// Redirect customer to Stripe hosted billing portal
app.get('/billing-portal', async (req, res) => {
  try {
    const { customerId } = req.query;
    if (!customerId) throw new Error('customerId required');

    const session = await stripe.billingPortal.sessions.create({
      customer:   customerId,
      return_url: 'https://subscriptions.wodbodmethod.com',
    });

    res.redirect(session.url);
  } catch (err) {
    console.error('billing-portal error:', err.message);
    res.status(400).send(`<p style="font-family:sans-serif;padding:40px;color:#888;">Could not open billing portal: ${err.message}</p>`);
  }
});

// Look up a Stripe customer by email (for subscription portal)
app.get('/lookup-customer', async (req, res) => {
  try {
    const { email } = req.query;
    if (!email) return res.json({ found: false });

    const list = await stripe.customers.list({ email: email.trim(), limit: 1 });
    if (!list.data.length) return res.json({ found: false });

    res.json({ found: true, customerId: list.data[0].id });
  } catch (err) {
    console.error('lookup-customer error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// ── START ────────────────────────────────────────────
const PORT = process.env.PORT || 3457;

ensureSubscriptionPrices().then(() => {
  app.listen(PORT, () => {
    console.log(`\n✅  Double Under Fix server → http://localhost:${PORT}`);
    console.log(`    Landing page        : http://localhost:${PORT}/index.html`);
    console.log(`    Checkout            : http://localhost:${PORT}/checkout`);
    console.log(`    Subscription portal : http://localhost:${PORT}/subscription-portal`);
  });
});
