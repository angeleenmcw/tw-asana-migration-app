// api.js — all HTTP calls to Teamwork and Asana
// Depends on: state.js, utils.js

const RATE_DELAY_TW    = 250;  // ms between Teamwork calls
const RATE_DELAY_ASANA = 150;  // ms between Asana calls
const MAX_RETRIES      = 3;

// ── Teamwork ──────────────────────────────────────────────
async function twFetch(path) {
  await sleep(RATE_DELAY_TW);
  const url = `${S.twBase}${path}`;
  let lastErr;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const r = await fetch(url, {
        headers: {
          'Authorization': 'Basic ' + btoa(S.twKey + ':x'),
          'Content-Type':  'application/json',
        },
      });

      if (r.status === 429) {
        const wait = parseInt(r.headers.get('Retry-After') || '10', 10) * 1000;
        await sleep(wait);
        continue;
      }

      if (!r.ok) throw new Error(`TW ${r.status} ${r.statusText}`);
      return await r.json();
    } catch (e) {
      lastErr = e;
      await sleep(500 * (attempt + 1));
    }
  }

  throw lastErr || new Error(`TW fetch failed: ${path}`);
}

// ── Asana GET ─────────────────────────────────────────────
async function asanaFetch(path) {
  await sleep(RATE_DELAY_ASANA);
  const url = `https://app.asana.com/api/1.0${path}`;
  let lastErr;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const r = await fetch(url, {
        headers: { 'Authorization': `Bearer ${S.asanaPat}` },
      });

      if (r.status === 429) {
        const wait = parseInt(r.headers.get('Retry-After') || '10', 10) * 1000;
        await sleep(wait);
        continue;
      }

      if (!r.ok) {
        const txt = await r.text();
        throw new Error(`Asana ${r.status}: ${txt.slice(0, 120)}`);
      }

      return await r.json();
    } catch (e) {
      lastErr = e;
      await sleep(500 * (attempt + 1));
    }
  }

  throw lastErr || new Error(`Asana fetch failed: ${path}`);
}

// ── Asana POST ────────────────────────────────────────────
async function asanaPost(path, data) {
  await sleep(RATE_DELAY_ASANA);
  const url = `https://app.asana.com/api/1.0${path}`;
  let lastErr;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const r = await fetch(url, {
        method:  'POST',
        headers: {
          'Authorization': `Bearer ${S.asanaPat}`,
          'Content-Type':  'application/json',
        },
        body: JSON.stringify({ data }),
      });

      if (r.status === 429) {
        const wait = parseInt(r.headers.get('Retry-After') || '10', 10) * 1000;
        await sleep(wait);
        continue;
      }

      if (!r.ok) {
        const txt = await r.text();
        throw new Error(`Asana POST ${r.status}: ${txt.slice(0, 120)}`);
      }

      return await r.json();
    } catch (e) {
      lastErr = e;
      await sleep(500 * (attempt + 1));
    }
  }

  throw lastErr || new Error(`Asana POST failed: ${path}`);
}

// ── Asana PUT ─────────────────────────────────────────────
async function asanaPut(path, data) {
  await sleep(RATE_DELAY_ASANA);
  const url = `https://app.asana.com/api/1.0${path}`;

  const r = await fetch(url, {
    method:  'PUT',
    headers: {
      'Authorization': `Bearer ${S.asanaPat}`,
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({ data }),
  });

  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`Asana PUT ${r.status}: ${txt.slice(0, 120)}`);
  }

  return await r.json();
}

// ── Asana multipart (attachments) ─────────────────────────
async function asanaUploadAttachment(taskGid, filename, blob) {
  const fd = new FormData();
  fd.append('file', blob, filename);
  fd.append('parent', taskGid);

  const r = await fetch('https://app.asana.com/api/1.0/attachments', {
    method:  'POST',
    headers: { 'Authorization': `Bearer ${S.asanaPat}` },
    body:    fd,
  });

  if (!r.ok) throw new Error(`Attachment upload failed: ${r.status}`);
  return await r.json();
}
