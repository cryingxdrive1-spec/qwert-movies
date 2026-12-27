// Qwert Movies stream extractor — Qwert Plus style.
// Server-side, with a cookie jar like the app: walk Drive's endpoints,
// verify each candidate really serves video bytes (Range probe, headers
// only) BEFORE handing it to the player, and return verified streams
// best-first. The virus-scan check is never bypassed: if Google serves
// its warning page instead of video, that endpoint simply yields nothing.

const ITAG_QUALITY = { 37: 1080, 22: 720, 59: 480, 18: 360, 45: 720, 44: 480, 43: 360 };
const PROGRESSIVE_ITAGS = new Set(Object.keys(ITAG_QUALITY).map(Number));
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

/* PARSER_START */
function unescapeUrl(s) {
  return s
    .replace(/\\u0026/g, "&")
    .replace(/\\\//g, "/")
    .replace(/\\u003d/g, "=")
    .replace(/&amp;/g, "&");
}
function parseStreams(html) {
  const found = new Map();
  const re = /https?:(?:\\\/|\\u[0-9a-fA-F]{4}|\/|[^\s"'<>\\|,])+videoplayback(?:\\\/|\\u[0-9a-fA-F]{4}|\/|[^\s"'<>\\|,])*/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const url = unescapeUrl(m[0]).replace(/\\+$/, "");
    const im = url.match(/[?&]itag=(\d+)/) || url.match(/itag=(\d+)/);
    const itag = im ? Number(im[1]) : null;
    if (itag !== null && PROGRESSIVE_ITAGS.has(itag) && !found.has(itag)) {
      found.set(itag, url);
    }
  }
  return [...found.entries()]
    .map(([itag, url]) => ({ itag, quality: ITAG_QUALITY[itag] || 0, url }))
    .sort((a, b) => b.quality - a.quality);
}
/* PARSER_END */

function makeJar() {
  const jar = new Map();
  const debug = [];
  return {
    absorb(res) {
      const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const line of raw) {
        const pair = line.split(";")[0];
        const eq = pair.indexOf("=");
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
    header() {
      return [...jar.entries()].map(([k, v]) => k + "=" + v).join("; ");
    }
  };
}

async function fetchJar(jar, url, opts = {}) {
  const headers = { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", ...(opts.headers || {}) };
  const cookie = jar.header();
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(url, { ...opts, headers, redirect: "manual" });
  jar.absorb(res);
  return res;
}

/* Follow redirects by hand with the cookie jar; return the final response
   plus the final URL. Body is not consumed here. */
async function walk(jar, startUrl, maxHops = 6) {
  let url = startUrl;
  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetchJar(jar, url);
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      try { await res.body?.cancel(); } catch {}
      url = new URL(loc, url).toString();
      continue;
    }
    return { res, url };
  }
  return { res: null, url };
}

function isVideoType(ct) {
  return !!ct && (ct.startsWith("video/") || ct === "application/octet-stream");
}

/* Header-first Range probe: does this URL really serve video bytes? */
async function probe(jar, url) {
  try {
    const res = await fetchJar(jar, url, { headers: { Range: "bytes=0-1023" } });
    const ct = (res.headers.get("content-type") || "").split(";")[0].trim();
    const loc = res.headers.get("location");
    try { await res.body?.cancel(); } catch {}
    if (res.status >= 300 && res.status < 400 && loc) {
      return probe(jar, new URL(loc, url).toString());
    }
    if ((res.status === 200 || res.status === 206) && isVideoType(ct)) {
      return { ok: true, url, contentType: ct };
    }
    return { ok: false, url, contentType: ct, status: res.status };
  } catch {
    return { ok: false, url };
  }
}

async function handleExtract(req) {
  const id = new URL(req.url).searchParams.get("id") || "";
  if (!/^[-\w]{10,}$/.test(id)) {
    return Response.json({ ok: false, error: "bad id" }, { status: 400 });
  }
  const jar = makeJar();
  const streams = [];
  const seen = new Set();
  const add = (s) => {
    if (s && s.url && !seen.has(s.url)) { seen.add(s.url); streams.push(s); }
  };

  try {
    /* 1) Drive viewer page -> direct googlevideo streams (quality ladder) */
    const view = await walk(jar, "https://drive.google.com/file/d/" + encodeURIComponent(id) + "/view");
    if (view.res && view.res.ok) {
      const html = await view.res.text();
      for (const s of parseStreams(html)) {
        const p = await probe(jar, s.url);
        if (p.ok) add({ url: p.url, quality: s.quality, source: "viewer" });
      }
    } else if (view.res) {
      try { await view.res.body?.cancel(); } catch {}
    }

    /* 2) Qwert Plus endpoints: uc download + usercontent, cookie session,
          verified video content-type before they are offered */
    const endpoints = [
      "https://drive.google.com/uc?export=download&id=" + encodeURIComponent(id),
      "https://drive.usercontent.google.com/download?id=" + encodeURIComponent(id) + "&export=download"
    ];
    for (const ep of endpoints) {
      const { res, url } = await walk(jar, ep);
      if (!res) continue;
      const ct = (res.headers.get("content-type") || "").split(";")[0].trim();
      try { await res.body?.cancel(); } catch {}
      if (res.ok && isVideoType(ct)) {
        add({ url, quality: 0, source: "direct" });
      }
      /* text/html here = Google's warning/quota page. Never bypassed. */
    }
  } catch {
    /* fall through with whatever verified streams we have */
  }

  /* Fresh-session retry, Qwert Plus style: one more clean attempt */
  if (!streams.length) {
    try {
      const jar2 = makeJar();
      const view2 = await walk(jar2, "https://drive.google.com/file/d/" + encodeURIComponent(id) + "/view");
      if (view2.res && view2.res.ok) {
        const html2 = await view2.res.text();
        for (const s of parseStreams(html2)) {
          const p = await probe(jar2, s.url);
          if (p.ok) add({ url: p.url, quality: s.quality, source: "viewer-retry" });
        }
      } else if (view2.res) {
        try { await view2.res.body?.cancel(); } catch {}
      }
    } catch {}
  }

  streams.sort((a, b) => (b.quality || 0) - (a.quality || 0));
  return Response.json({ ok: streams.length > 0, streams });
};

async function handleStream(req) {
  const u = new URL(req.url).searchParams.get("u") || "";
  let target;
  try { target = new URL(u); } catch { return new Response("bad url", { status: 400 }); }
  const host = target.hostname;
  const allowed = host.endsWith(".googlevideo.com") || host === "drive.usercontent.google.com" || host === "docs.google.com" || host === "drive.google.com";
  if (!allowed) return new Response("host not allowed", { status: 403 });
  const headers = { "User-Agent": UA };
  const range = req.headers.get("Range");
  if (range) headers["Range"] = range;
  const res = await fetch(target.toString(), { headers, redirect: "follow" });
  const out = new Headers();
  for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  if (!out.has("accept-ranges")) out.set("accept-ranges", "bytes");
  out.set("content-disposition", "inline");
  out.set("cache-control", "private, no-store");
  return new Response(res.body, { status: res.status, headers: out });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/extract") return handleExtract(req);
    if (url.pathname === "/stream") return handleStream(req);
    return env.ASSETS.fetch(req);
  }
};
