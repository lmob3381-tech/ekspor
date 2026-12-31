import axios from "axios";
import AdmZip from "adm-zip";
import path from "path";
import zlib from "zlib";

const ALIGHT_STORAGE_HOST = "firebasestorage.googleapis.com";
const ALIGHT_STORAGE_ROOT = "/v0/b/alight-creative.appspot.com/o/";
const ALIGHT_ID_RE = "[A-Za-z0-9_-]{1,128}";
const ALIGHT_SHARE_PATH_RE = new RegExp(`^/am/(share/u/${ALIGHT_ID_RE}/p/${ALIGHT_ID_RE})/?$`);
const ALIGHT_SHORT_PATH_RE = /^\/[A-Za-z0-9_-]{1,256}\/?$/;
const MAX_PRESET_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const LAYER_TAGS = new Set([
  "shape",
  "text",
  "drawing",
  "embedScene",
  "camera",
  "audio",
  "nullobj",
  "model",
  "light",
  "image",
  "video"
]);

export const AM_EXPORT_RESOLUTIONS = [
  { id: "1080p60", label: "1080p 60fps", shortSide: 1080, fps: 60 },
  { id: "720p60", label: "720p 60fps", shortSide: 720, fps: 60 },
  { id: "1080p", label: "1080p 30fps", shortSide: 1080, fps: 30 },
  { id: "720p", label: "720p 30fps", shortSide: 720, fps: 30 }
];

export function matchAmResolution(input) {
  const clean = String(input || "").trim().toLowerCase().replace(/\s+/g, "");
  if (!clean) return null;
  if (/^[1-4]$/.test(clean)) {
    return AM_EXPORT_RESOLUTIONS[Number(clean) - 1] || null;
  }
  const map = {
    "1080p60": "1080p60",
    "1080p60fps": "1080p60",
    "108060": "1080p60",
    "108060fps": "1080p60",
    "720p60": "720p60",
    "720p60fps": "720p60",
    "72060": "720p60",
    "72060fps": "720p60",
    "1080p": "1080p",
    "1080": "1080p",
    "1080p30": "1080p",
    "1080p30fps": "1080p",
    "108030": "1080p",
    "108030fps": "1080p",
    "720p": "720p",
    "720": "720p",
    "720p30": "720p",
    "720p30fps": "720p",
    "72030": "720p",
    "72030fps": "720p"
  };
  const id = map[clean];
  return id ? AM_EXPORT_RESOLUTIONS.find((r) => r.id === id) || null : null;
}

export function isAlightShareHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return (
    h === "alightcreative.com" ||
    h === "www.alightcreative.com" ||
    h === "alight.link" ||
    h === "alight.page.link"
  );
}

export function extractAlightShareUrl(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const match = raw.match(
    /https?:\/\/(?:www\.)?(?:alightcreative\.com\/am\/share\/u\/[A-Za-z0-9_-]+\/p\/[A-Za-z0-9_-]+\/?|alight\.(?:link|page\.link)\/[^\s<>'"]+)/i
  );
  if (match) return match[0];

  const bareMatch = raw.match(
    /(?:www\.)?(?:alightcreative\.com\/am\/share\/u\/[A-Za-z0-9_-]+\/p\/[A-Za-z0-9_-]+\/?|alight\.(?:link|page\.link)\/[^\s<>'"]+)/i
  );
  if (bareMatch) return `https://${bareMatch[0]}`;
  return null;
}

export function alightPackageUrlFromShare(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host !== "alightcreative.com" && host !== "www.alightcreative.com") {
    return null;
  }
  const m = ALIGHT_SHARE_PATH_RE.exec(u.pathname);
  if (!m) return null;
  const objectPath = m[1];
  return `https://${ALIGHT_STORAGE_HOST}${ALIGHT_STORAGE_ROOT}${objectPath.replace(/\//g, "%2F")}%2Fprojectfiles.zip?alt=media`;
}

export async function resolveAlightPackageUrl(shareUrl) {
  const normalized = String(shareUrl || "").trim().replace(/^http:\/\//i, "https://");
  let u;
  try {
    u = new URL(normalized);
  } catch {
    throw new Error("Link preset Alight Motion tidak valid.");
  }
  if (!isAlightShareHost(u.hostname)) {
    throw new Error("Link harus berasal dari alightcreative.com/am/share/... atau alight.link / alight.page.link");
  }

  const direct = alightPackageUrlFromShare(u.href);
  if (direct) return { shareUrl: u.href, packageUrl: direct };

  const host = u.hostname.toLowerCase();
  if ((host === "alight.link" || host === "alight.page.link") && !(ALIGHT_SHORT_PATH_RE.test(u.pathname) || u.pathname === "/")) {
    throw new Error("Format shortlink Alight Motion tidak valid.");
  }

  // Follow redirects for shortlinks (alight.link / alight.page.link)
  let currentUrl = u.href;
  for (let hop = 0; hop < 8; hop++) {
    const res = await axios.get(currentUrl, {
      headers: { "User-Agent": BROWSER_UA },
      maxRedirects: 0,
      timeout: 20000,
      responseType: "text",
      validateStatus: (s) => s >= 200 && s < 400
    });

    const loc = res.headers?.location;
    if (loc && res.status >= 300 && res.status < 400) {
      const nextUrl = new URL(loc, currentUrl).href;
      const pkg = alightPackageUrlFromShare(nextUrl);
      if (pkg) return { shareUrl: nextUrl, packageUrl: pkg };
      currentUrl = nextUrl;
      continue;
    }

    if (typeof res.data === "string") {
      const found = res.data.match(
        /https?:\/\/(?:www\.)?alightcreative\.com\/am\/share\/u\/[A-Za-z0-9_-]+\/p\/[A-Za-z0-9_-]+\/?/i
      );
      if (found) {
        const pkg = alightPackageUrlFromShare(found[0]);
        if (pkg) return { shareUrl: found[0], packageUrl: pkg };
      }
      const metaRefresh = res.data.match(/content=["']\d+;\s*url=([^"']+)["']/i);
      if (metaRefresh?.[1]) {
        const nextUrl = new URL(decodeXmlEntities(metaRefresh[1]), currentUrl).href;
        const pkg = alightPackageUrlFromShare(nextUrl);
        if (pkg) return { shareUrl: nextUrl, packageUrl: pkg };
        currentUrl = nextUrl;
        continue;
      }
    }
    break;
  }

  throw new Error("Gagal membuka link preset Alight Motion atau paket tidak tersedia.");
}

// ---------------------------------------------------------------------------
// Minimal dependency-free XML parser & serializer (safe for AM scene XML)
// ---------------------------------------------------------------------------
function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return _;
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return _;
      }
    })
    .replace(/&amp;/g, "&");
}

function escapeXmlAttr(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeXmlText(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function parseXml(xmlString) {
  const src = String(xmlString || "").replace(/^\uFEFF/, "");
  let i = 0;
  const len = src.length;
  let prolog = "";

  const skipWs = () => {
    while (i < len && /\s/.test(src[i])) i++;
  };

  while (i < len) {
    skipWs();
    if (src.startsWith("<?", i)) {
      const end = src.indexOf("?>", i + 2);
      if (end === -1) break;
      prolog += src.slice(i, end + 2) + "\n";
      i = end + 2;
    } else if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      if (end === -1) break;
      i = end + 3;
    } else {
      break;
    }
  }

  function parseAttrs() {
    const attrs = {};
    while (i < len) {
      skipWs();
      if (i >= len || src[i] === ">" || src.startsWith("/>", i)) break;
      let nameStart = i;
      while (i < len && !/[\s=/>]/.test(src[i])) i++;
      const name = src.slice(nameStart, i);
      if (!name) {
        i++;
        continue;
      }
      skipWs();
      let val = "";
      if (src[i] === "=") {
        i++;
        skipWs();
        const quote = src[i];
        if (quote === '"' || quote === "'") {
          i++;
          const valStart = i;
          while (i < len && src[i] !== quote) i++;
          val = decodeXmlEntities(src.slice(valStart, i));
          if (src[i] === quote) i++;
        } else {
          const valStart = i;
          while (i < len && !/[\s/>]/.test(src[i])) i++;
          val = decodeXmlEntities(src.slice(valStart, i));
        }
      }
      attrs[name] = val;
    }
    return attrs;
  }

  function parseElement() {
    if (src[i] !== "<") return null;
    i++; // skip '<'
    const nameStart = i;
    while (i < len && !/[\s/>]/.test(src[i])) i++;
    const name = src.slice(nameStart, i);
    if (!name) return null;

    const attrs = parseAttrs();
    skipWs();

    if (src.startsWith("/>", i)) {
      i += 2;
      return { name, attrs, children: [], text: "" };
    }

    if (src[i] === ">") i++;

    const children = [];
    let text = "";

    while (i < len) {
      if (src.startsWith("</", i)) {
        const endClose = src.indexOf(">", i + 2);
        if (endClose === -1) {
          i = len;
        } else {
          i = endClose + 1;
        }
        break;
      }
      if (src.startsWith("<!--", i)) {
        const endC = src.indexOf("-->", i + 4);
        i = endC === -1 ? len : endC + 3;
        continue;
      }
      if (src.startsWith("<![CDATA[", i)) {
        const endCd = src.indexOf("]]>", i + 9);
        if (endCd === -1) {
          text += src.slice(i + 9);
          i = len;
        } else {
          text += src.slice(i + 9, endCd);
          i = endCd + 3;
        }
        continue;
      }
      if (src[i] === "<") {
        const child = parseElement();
        if (child) children.push(child);
        else i++;
        continue;
      }
      const nextLt = src.indexOf("<", i);
      if (nextLt === -1) {
        text += decodeXmlEntities(src.slice(i));
        i = len;
      } else {
        text += decodeXmlEntities(src.slice(i, nextLt));
        i = nextLt;
      }
    }

    return { name, attrs, children, text: children.length > 0 ? text.trim() : text };
  }

  const root = parseElement();
  if (!root) {
    throw new Error("File XML preset Alight Motion tidak valid atau kosong.");
  }
  return { prolog: prolog || '<?xml version="1.0" encoding="UTF-8"?>\n', root };
}

export function serializeXml(doc) {
  function renderNode(node) {
    if (!node) return "";
    const attrEntries = Object.entries(node.attrs || {})
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`)
      .join("");
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const hasText = typeof node.text === "string" && node.text.length > 0;

    if (!hasChildren && !hasText) {
      return `<${node.name}${attrEntries}/>`;
    }
    const inner = hasChildren
      ? node.children.map(renderNode).join("")
      : escapeXmlText(node.text);
    return `<${node.name}${attrEntries}>${inner}</${node.name}>`;
  }

  const prolog = doc.prolog || '<?xml version="1.0" encoding="UTF-8"?>\n';
  return `${prolog}${renderNode(doc.root)}\n`;
}

// ---------------------------------------------------------------------------
// Media URI helpers & Slot Extraction (matching SourceLeleMotion Media.kt)
// ---------------------------------------------------------------------------
function safeFileName(name, fallback = "media") {
  const cleaned = path
    .basename(String(name || fallback))
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function usesMediaFill(node) {
  if (node?.attrs?.fillImage || node?.attrs?.fillVideo) return true;
  if ((node?.name === "image" || node?.name === "video") && node?.attrs?.src) return true;
  const ft = String(node?.attrs?.fillType || "").toLowerCase();
  return ft === "" || ft === "media" || ft === "image" || ft === "video";
}

function guessNameFromUri(uri, mediaDeclMap) {
  const decl = mediaDeclMap.get(uri);
  if (decl?.filename) return decl.filename;
  if (decl?.title) return decl.title;
  try {
    const u = new URL(uri);
    const base = path.basename(decodeURIComponent(u.pathname));
    if (base) return base;
  } catch {}
  const tail = String(uri || "").split(/[:/\\]/).filter(Boolean).pop();
  return tail || "media";
}

function mapMediaUrisInNode(node, mapper) {
  const keys =
    node.name === "media" || node.name === "facepath"
      ? ["uri"]
      : node.name === "ai"
        ? ["original", "result"]
        : ["fillImage", "fillVideo", "src"];

  const nextAttrs = { ...(node.attrs || {}) };
  for (const key of keys) {
    if (nextAttrs[key]) {
      nextAttrs[key] = mapper(nextAttrs[key]);
    }
  }
  const nextChildren = Array.isArray(node.children)
    ? node.children.map((ch) => mapMediaUrisInNode(ch, mapper))
    : [];
  return { ...node, attrs: nextAttrs, children: nextChildren };
}

function extractNodeTextContent(textNode) {
  const parts = [];
  if (textNode.attrs?.text) parts.push(textNode.attrs.text);
  if (textNode.text) parts.push(textNode.text);
  for (const ch of textNode.children || []) {
    if (ch.name === "content" || ch.name === "text") {
      if (ch.text) parts.push(ch.text);
      if (ch.attrs?.value) parts.push(ch.attrs.value);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Automatic Creator Watermark / Credit / Placeholder Text Cleaner
// ---------------------------------------------------------------------------
function normalizeForWmCheck(str) {
  return String(str || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\uFEFF\u2060]/g, "")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const WATERMARK_LABEL_RE =
  /\b(wm|watermark|credit|cr|preset\s*by|edit\s*by|edited\s*by|made\s*by|created\s*by|author|copyright|follow\s*me|subscribe|ig|tiktok|tt|youtube|yt|tele|telegram|no\s*repost|don'?t\s*repost|repost|placeholder|your\s*pict?|your\s*photo|your\s*foto|foto\s*disini|ganti\s*foto|text\s*here|teks\s*disini)\b/i;

const WATERMARK_TEXT_RE = new RegExp(
  [
    // Watermark & credit pembuat preset
    "\\bwatermark\\b",
    "\\bwm\\s*[:\\-–—@]",
    "^\\s*wm\\s*$",
    "\\bpreset\\s*(?:by|from|ori|original|@|:)",
    "\\bcredit\\s*[:\\-–—@]",
    "\\bcr\\s*[:\\-–—@]",
    "\\bedit(?:ed)?\\s*by\\b",
    "\\bmade\\s*by\\b",
    "\\bcreated\\s*by\\b",
    "\\bcopyright\\b",
    "©",
    "\\bdon'?t\\s*(?:steal|repost|remove|delete|claim)\\b",
    "\\bno\\s*(?:repost|steal|wm|credit)\\b",
    "\\bjangan\\s*(?:hapus|repost|nyolong|curi|claim)\\b",
    "\\bjangan\\s*lupa\\s*(?:follow|sub|subscribe|like)\\b",
    "\\bfollow\\s*(?:for\\s*more|me|ig|tt|tiktok|@)\\b",
    "\\bsubscribe\\b",
    "\\b(?:ig|instagram|tt|tiktok|yt|youtube|tele|telegram|fb|twitter|x)\\s*[:\\-–—@]",
    "t\\.me\\/",
    "instagram\\.com\\/",
    "tiktok\\.com\\/",
    "youtu(?:be\\.com|\\.be)\\/",
    "alight\\s*motion\\s*preset",
    // Placeholder / teks petunjuk foto preset (contoh: "your pict 9:16", "foto kamu", dll.)
    "\\byour\\s*(?:pict?|picture|photo|foto|image|img|vid|video|clip|media)\\b",
    "\\b(?:put|add|insert|replace|change|use|drop)\\s*(?:your\\s*)?(?:pict?|picture|photo|foto|image|img|vid|video|media)\\b",
    "\\b(?:ganti|masukin|masukkan|taruh|tambah|isi|tempel|ubah)\\s*(?:dengan\\s*)?(?:foto|pict?|gambar|video|media)\\b",
    "\\bfoto\\s*(?:disini|di\\s*sini|kamu|anda|mu|ke\\s*\\d+|\\d+)\\b",
    "\\b(?:photo|pict?|picture|image|img)\\s*(?:here|disini|di\\s*sini)\\b",
    "\\b(?:text|teks)\\s*(?:here|disini|di\\s*sini)\\b",
    "\\b(?:mentahan|polosan)\\b",
    "\\b(?:pict?|picture|photo|foto|image|img)\\s*(?:\\d+\\s*)?(?:9\\s*:\\s*16|16\\s*:\\s*9|1\\s*:\\s*1|4\\s*:\\s*5|4\\s*:\\s*3|3\\s*:\\s*4|2\\s*:\\s*3)\\b",
    "\\bpreset\\s*(?:jj|jedag|jedug|am|alight|motion|viral|baru|keren|by)\\b"
  ].join("|"),
  "i"
);

// Label slot / rasio saja (mis. "9:16", "1:1", "foto 1 (9:16)", "pict 2")
const PLACEHOLDER_ONLY_RE =
  /^\s*(?:(?:foto|photo|pict?|picture|gambar|video|vid|slot|your)\s*\d*\s*)?(?:\(?\s*(?:9\s*:\s*16|16\s*:\s*9|1\s*:\s*1|4\s*:\s*5|4\s*:\s*3|3\s*:\s*4|2\s*:\s*3)\s*\)?)\s*$/i;

const HANDLE_ONLY_RE = /^\s*(?:@[\w.]{2,32}(?:\s*[/|•·]\s*@?[\w.]{2,32})*)\s*$/;

function getNumericFontSize(textNode) {
  const direct = parseFloat(textNode.attrs?.size || textNode.attrs?.fontSize || "");
  if (!Number.isNaN(direct) && direct > 0) return direct;
  const content = (textNode.children || []).find((c) => c.name === "content");
  const fromContent = parseFloat(content?.attrs?.size || content?.attrs?.fontSize || "");
  if (!Number.isNaN(fromContent) && fromContent > 0) return fromContent;
  return null;
}

export function isLikelyWatermarkTextLayer(node) {
  if (!node || node.name !== "text") return false;
  const rawLabel = String(node.attrs?.label || "").trim();
  const rawContent = extractNodeTextContent(node);
  const label = normalizeForWmCheck(rawLabel);
  const content = normalizeForWmCheck(rawContent);

  if (WATERMARK_LABEL_RE.test(label) || WATERMARK_LABEL_RE.test(rawLabel)) {
    return true;
  }
  if (!content && !rawContent) return false;
  if (WATERMARK_TEXT_RE.test(content) || WATERMARK_TEXT_RE.test(rawContent)) {
    return true;
  }
  if (PLACEHOLDER_ONLY_RE.test(content)) {
    return true;
  }
  if (HANDLE_ONLY_RE.test(rawContent) || HANDLE_ONLY_RE.test(content)) {
    return true;
  }
  if (/@[\w.]{2,32}/.test(rawContent) && content.length <= 48 && /(?:preset|pict?|photo|foto|9\s*:\s*16|16\s*:\s*9|1\s*:\s*1|4\s*:\s*5)/i.test(content)) {
    return true;
  }
  const fontSize = getNumericFontSize(node);
  if (fontSize !== null && fontSize <= 18 && /@[\w.]{2,}/.test(rawContent)) {
    return true;
  }
  return false;
}

export function cleanCreatorWatermarks(sceneRoot) {
  const removedLabels = [];

  function walk(node) {
    if (!Array.isArray(node.children) || node.children.length === 0) {
      return node;
    }
    const nextChildren = [];
    for (const child of node.children) {
      if (isLikelyWatermarkTextLayer(child)) {
        const label = String(child.attrs?.label || "").trim();
        const text = extractNodeTextContent(child);
        removedLabels.push(label || text.slice(0, 40) || "text-layer");
        continue;
      }
      nextChildren.push(walk(child));
    }
    return { ...node, children: nextChildren };
  }

  const cleanedRoot = walk(sceneRoot);
  return {
    cleanedRoot,
    removedCount: removedLabels.length,
    removedLabels
  };
}

// ---------------------------------------------------------------------------
// Find matching bundled entry inside original ZIP
// ---------------------------------------------------------------------------
function findZipEntryForUri(zipEntriesMap, uri, filename) {
  if (!uri && !filename) return null;
  const candidates = [];

  if (uri && uri.startsWith("amproj:")) {
    candidates.push(uri.slice("amproj:".length));
  }
  if (uri && uri.startsWith("am-docs:")) {
    candidates.push(uri.slice("am-docs:".length));
  }
  if (filename) {
    candidates.push(filename);
    candidates.push(`media/${filename}`);
  }
  const tail = String(uri || "").split(/[:/\\]/).filter(Boolean).pop();
  if (tail) {
    candidates.push(tail);
    candidates.push(`media/${tail}`);
  }

  for (const cand of candidates) {
    const norm = String(cand).replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    if (zipEntriesMap.has(norm)) return zipEntriesMap.get(norm);
  }

  // Fallback suffix match
  const baseName = safeFileName(filename || tail || "").toLowerCase();
  if (baseName) {
    for (const [k, entry] of zipEntriesMap.entries()) {
      if (k.endsWith(`/${baseName}`) || k === baseName) return entry;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main: Download & Parse Alight Motion Preset Package
// ---------------------------------------------------------------------------
export async function downloadAndParseAlightPreset(rawUrl) {
  const shareUrl = extractAlightShareUrl(rawUrl) || String(rawUrl || "").trim();
  const { shareUrl: resolvedShareUrl, packageUrl } = await resolveAlightPackageUrl(shareUrl);

  const res = await axios.get(packageUrl, {
    headers: { "User-Agent": BROWSER_UA },
    responseType: "arraybuffer",
    timeout: 60000,
    maxContentLength: MAX_PRESET_DOWNLOAD_BYTES,
    maxBodyLength: MAX_PRESET_DOWNLOAD_BYTES,
    validateStatus: (s) => s >= 200 && s < 300
  });

  const ctype = String(res.headers?.["content-type"] || "").toLowerCase();
  if (ctype.includes("text/html") || ctype.includes("application/xhtml")) {
    throw new Error("Server mengembalikan halaman web, bukan file paket preset Alight Motion.");
  }

  const zipBuf = Buffer.from(res.data);
  if (!zipBuf.length) {
    throw new Error("Paket preset Alight Motion kosong.");
  }

  const zip = new AdmZip(zipBuf);
  const allEntries = zip.getEntries().filter((e) => !e.isDirectory);
  const entriesByLower = new Map();
  for (const e of allEntries) {
    entriesByLower.set(e.entryName.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase(), e);
  }

  // Locate main XML scene
  let mainXmlEntry = null;
  let manifestJson = null;
  const manifestEntry = allEntries.find((e) => e.entryName.toLowerCase().endsWith("manifest.json"));
  if (manifestEntry) {
    try {
      manifestJson = JSON.parse(manifestEntry.getData().toString("utf8"));
      if (manifestJson?.project) {
        mainXmlEntry = allEntries.find(
          (e) => e.entryName.replace(/\\/g, "/").toLowerCase() === String(manifestJson.project).toLowerCase()
        );
      }
    } catch {}
  }
  if (!mainXmlEntry) {
    mainXmlEntry =
      allEntries.find((e) => e.entryName.toLowerCase() === "project.xml") ||
      allEntries.find((e) => e.entryName.toLowerCase().endsWith(".xml") && /<scene[\s>]/i.test(e.getData().toString("utf8")));
  }
  if (!mainXmlEntry) {
    throw new Error("Tidak menemukan file scene XML di dalam paket preset Alight Motion.");
  }

  const xmlText = mainXmlEntry.getData().toString("utf8");
  const xmlDoc = parseXml(xmlText);
  const root = xmlDoc.root;
  if (root.name !== "scene") {
    throw new Error(`Root XML preset tidak valid (<${root.name}>, seharusnya <scene>).`);
  }

  // Map <media> declarations recursively (termasuk di dalam nested <scene> / <embedScene>)
  const mediaDeclMap = new Map();
  function collectMediaDecls(node) {
    if (!node) return;
    if (node.name === "media" && node.attrs?.uri) {
      if (!mediaDeclMap.has(node.attrs.uri)) {
        mediaDeclMap.set(node.attrs.uri, node.attrs);
      }
    }
    if (Array.isArray(node.children)) {
      for (const ch of node.children) collectMediaDecls(ch);
    }
  }
  collectMediaDecls(root);

  // Collect photo/video slots (with detailed overlay/FX/WM/sticker/PNG-alpha filtering) and audio slots
  const OVERLAY_MEDIA_RE =
    /\b(overlay|particle|partikel|spark|sparkle|flare|lens\s*flare|leak|light\s*leak|dust|debu|snow|salju|smoke|asap|bokeh|grain|noise|glitch|vhs|chroma|green\s*screen|black\s*screen|vignette|texture|tekstur|sprite|pixel|minecraft|orb|xp|sword|axe|pickaxe|helmet|armor|chestplate|boot|legging|redstone|emoji|spotify|progress|subtitle)\b/i;
  const WM_MEDIA_RE =
    /\b(wm|watermark|credit|logo|sticker|stiker|badge|stamp|subscribe|follow)\b/i;
  const NON_NORMAL_BLEND_RE =
    /^(screen|add|plus|lighten|overlay|softlight|soft_light|hardlight|hard_light|colordodge|color_dodge|lineardodge|linear_dodge|multiply|colorburn|color_burn|difference|exclusion|hue|saturation|color|luminosity)$/i;

  function getStaticOpacity(node) {
    if (node?.attrs?.opacity !== undefined && node.attrs.opacity !== "") {
      const v = parseFloat(node.attrs.opacity);
      if (!Number.isNaN(v)) return v > 1 ? v / 100 : v;
    }
    const opProp = (node?.children || []).find((c) => c.name === "property" && c.attrs?.name === "opacity");
    if (opProp?.attrs?.value !== undefined && opProp.attrs.value !== "") {
      const v = parseFloat(opProp.attrs.value);
      if (!Number.isNaN(v)) return v > 1 ? v / 100 : v;
    }
    return null;
  }

  function parsePair(str) {
    if (!str) return null;
    const parts = String(str).split(/[\s,;]+/).map(Number).filter((n) => Number.isFinite(n));
    if (parts.length >= 2) return [parts[0], parts[1]];
    if (parts.length === 1) return [parts[0], parts[0]];
    return null;
  }

  function readVecProp(node, propName) {
    for (const ch of node?.children || []) {
      if (ch.name === "transform") {
        const res = readVecProp(ch, propName);
        if (res) return res;
      }
      if (ch.name === "property" && ch.attrs?.name === propName) {
        if (ch.attrs?.value) return parsePair(ch.attrs.value);
        const kfs = (ch.children || []).filter((k) => k.name === "kf" && k.attrs?.v);
        if (kfs.length > 0) {
          if (propName === "scale") {
            let maxX = 0;
            let maxY = 0;
            for (const kf of kfs) {
              const pair = parsePair(kf.attrs.v);
              if (!pair) continue;
              if (Math.abs(pair[0]) > maxX) maxX = Math.abs(pair[0]);
              if (Math.abs(pair[1]) > maxY) maxY = Math.abs(pair[1]);
            }
            if (maxX > 0 || maxY > 0) return [maxX, maxY];
          }
          return parsePair(kfs[0].attrs.v);
        }
      }
    }
    return null;
  }

  function inspectPngAlpha(buf, width, height, bitDepth, colorType, hasTrns) {
    if (hasTrns) return { hasTransparency: true, transparentRatio: 1 };
    if (colorType !== 4 && colorType !== 6) return { hasTransparency: false, transparentRatio: 0 };
    if (bitDepth !== 8 || !width || !height || width * height > 2500000 || buf.length > 4 * 1024 * 1024) {
      // Unknown exact ratio for huge PNGs; mark as maybe-alpha without forcing exclusion
      return { hasTransparency: false, transparentRatio: 0, maybeAlpha: true };
    }
    try {
      const idats = [];
      let off = 8;
      while (off + 8 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString("ascii", off + 4, off + 8);
        if (off + 12 + len > buf.length) break;
        if (type === "IDAT") idats.push(buf.subarray(off + 8, off + 8 + len));
        if (type === "IEND") break;
        off += 12 + len;
      }
      if (!idats.length) return { hasTransparency: false, transparentRatio: 0 };
      const raw = zlib.inflateSync(Buffer.concat(idats));
      const bpp = colorType === 6 ? 4 : 2;
      const stride = width * bpp;
      if (raw.length < height * (stride + 1)) return { hasTransparency: false, transparentRatio: 0 };

      let prev = Buffer.alloc(stride);
      let curr = Buffer.alloc(stride);
      const rowStep = Math.max(1, Math.floor(height / 48));
      const colStep = Math.max(1, Math.floor(width / 48));
      let sampled = 0;
      let transparent = 0;

      const paeth = (a, b, c) => {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        if (pa <= pb && pa <= pc) return a;
        if (pb <= pc) return b;
        return c;
      };

      for (let y = 0; y < height; y++) {
        const rOff = y * (stride + 1);
        const fType = raw[rOff];
        for (let i = 0; i < stride; i++) {
          const x = raw[rOff + 1 + i];
          const a = i >= bpp ? curr[i - bpp] : 0;
          const b = prev[i];
          const c = i >= bpp ? prev[i - bpp] : 0;
          if (fType === 0) curr[i] = x;
          else if (fType === 1) curr[i] = (x + a) & 0xff;
          else if (fType === 2) curr[i] = (x + b) & 0xff;
          else if (fType === 3) curr[i] = (x + ((a + b) >> 1)) & 0xff;
          else if (fType === 4) curr[i] = (x + paeth(a, b, c)) & 0xff;
          else curr[i] = x;
        }
        if (y % rowStep === 0) {
          for (let x = 0; x < width; x += colStep) {
            const alpha = curr[x * bpp + (bpp - 1)];
            sampled += 1;
            if (alpha < 245) transparent += 1;
          }
        }
        const tmp = prev;
        prev = curr;
        curr = tmp;
      }
      const ratio = sampled > 0 ? transparent / sampled : 0;
      return { hasTransparency: ratio >= 0.15, transparentRatio: ratio };
    } catch {
      return { hasTransparency: false, transparentRatio: 0 };
    }
  }

  function inspectImageMeta(buf, decl) {
    let width = Number(decl?.width || 0) || 0;
    let height = Number(decl?.height || 0) || 0;
    let format = "unknown";
    let hasTransparency = false;
    let transparentRatio = 0;

    if (buf && buf.length >= 24) {
      // PNG
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        format = "png";
        width = buf.readUInt32BE(16) || width;
        height = buf.readUInt32BE(20) || height;
        const bitDepth = buf[24];
        const colorType = buf[25];
        let hasTrns = false;
        let off = 8;
        while (off + 8 <= buf.length) {
          const len = buf.readUInt32BE(off);
          const type = buf.toString("ascii", off + 4, off + 8);
          if (type === "tRNS") {
            hasTrns = true;
            break;
          }
          if (type === "IDAT" || type === "IEND") break;
          off += 12 + len;
        }
        const alphaInfo = inspectPngAlpha(buf, width, height, bitDepth, colorType, hasTrns);
        hasTransparency = alphaInfo.hasTransparency;
        transparentRatio = alphaInfo.transparentRatio;
      } else if (buf[0] === 0xff && buf[1] === 0xd8) {
        // JPEG
        format = "jpeg";
        let off = 2;
        while (off + 9 < buf.length) {
          if (buf[off] !== 0xff) break;
          const marker = buf[off + 1];
          if (
            marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3 ||
            marker === 0xc5 || marker === 0xc6 || marker === 0xc7 ||
            marker === 0xc9 || marker === 0xca || marker === 0xcb ||
            marker === 0xcd || marker === 0xce || marker === 0xcf
          ) {
            height = buf.readUInt16BE(off + 5) || height;
            width = buf.readUInt16BE(off + 7) || width;
            break;
          }
          const segLen = buf.readUInt16BE(off + 2);
          if (segLen < 2) break;
          off += 2 + segLen;
        }
      } else if (
        buf.toString("ascii", 0, 4) === "RIFF" &&
        buf.toString("ascii", 8, 12) === "WEBP"
      ) {
        format = "webp";
        const chunk = buf.toString("ascii", 12, 16);
        if (chunk === "VP8X" && buf.length >= 30) {
          const flags = buf[20];
          hasTransparency = Boolean(flags & 0x10);
          width = 1 + buf.readUIntLE(24, 3);
          height = 1 + buf.readUIntLE(27, 3);
        } else if (chunk === "VP8L" && buf.length >= 25) {
          const bits = buf.readUInt32LE(21);
          width = (bits & 0x3fff) + 1;
          height = ((bits >> 14) & 0x3fff) + 1;
          hasTransparency = Boolean((bits >> 28) & 1);
        } else if (chunk === "VP8 " && buf.length >= 30) {
          width = buf.readUInt16LE(26) & 0x3fff;
          height = buf.readUInt16LE(28) & 0x3fff;
        }
      }
    }

    return { width, height, format, hasTransparency, transparentRatio };
  }

  function getLayerAreaRatio(node, canvasW, canvasH, meta) {
    if (!canvasW || !canvasH) return null;
    const sizeAttr =
      parsePair(node.attrs?.size) ||
      readVecProp(node, "size") ||
      (node.attrs?.width && node.attrs?.height
        ? [Number(node.attrs.width), Number(node.attrs.height)]
        : null);
    const scale = readVecProp(node, "scale") || [1, 1];
    let baseW = sizeAttr ? Math.abs(sizeAttr[0]) : 0;
    let baseH = sizeAttr ? Math.abs(sizeAttr[1]) : 0;
    // Alight Motion shapes with fillImage sometimes store half-size or full-size; fallback to media dimensions
    if ((!baseW || !baseH) && meta?.width && meta?.height) {
      baseW = meta.width;
      baseH = meta.height;
    }
    if (!baseW || !baseH) return null;
    const rw = baseW * Math.abs(scale[0] || 1);
    const rh = baseH * Math.abs(scale[1] || 1);
    const areaRatio = (rw * rh) / (canvasW * canvasH);
    const maxDimRatio = Math.max(rw / canvasW, rh / canvasH);
    return { rw, rh, areaRatio, maxDimRatio };
  }

  const canvasW = Number(root.attrs?.width || 1080) || 1080;
  const canvasH = Number(root.attrs?.height || 1920) || 1920;
  const rawMediaCandidates = new Map();
  const audioSlotMap = new Map();

  function walkSlots(node) {
    if (!node || node.name === "media" || node.name === "facepath") return;

    if (node.name === "audio" && node.attrs?.src) {
      const uri = node.attrs.src;
      if (!audioSlotMap.has(uri)) {
        const fname = guessNameFromUri(uri, mediaDeclMap);
        const bundledEntry = findZipEntryForUri(entriesByLower, uri, fname);
        audioSlotMap.set(uri, {
          uri,
          filename: fname,
          title: mediaDeclMap.get(uri)?.title || node.attrs?.label || fname,
          duration: Number(mediaDeclMap.get(uri)?.duration || 0) || 0,
          hasBundled: Boolean(bundledEntry),
          bundledBuffer: bundledEntry ? bundledEntry.getData() : null
        });
      }
    } else if (LAYER_TAGS.has(node.name) && usesMediaFill(node)) {
      const imgUri = node.attrs?.fillImage || (node.name === "image" ? node.attrs?.src : "");
      const vidUri = node.attrs?.fillVideo || (node.name === "video" ? node.attrs?.src : "");
      const targetUri = imgUri || vidUri;
      if (targetUri) {
        const kind = imgUri ? "image" : "video";
        const decl = mediaDeclMap.get(targetUri);
        const fname = guessNameFromUri(targetUri, mediaDeclMap);
        const declTitle = decl?.title || "";
        const label = node.attrs?.label || "";
        const bundledEntry = findZipEntryForUri(entriesByLower, targetUri, fname);
        const bundledBuf = bundledEntry ? bundledEntry.getData() : null;
        const startTime = Number(node.attrs?.startTime || 0) || 0;
        const endTime = Number(node.attrs?.endTime || 0) || 0;
        const durMs = endTime > startTime ? endTime - startTime : null;
        const blend = String(node.attrs?.blending || node.attrs?.blendMode || "").trim();
        const opacity = getStaticOpacity(node);
        const isHidden =
          String(node.attrs?.visible || "").toLowerCase() === "false" ||
          String(node.attrs?.hidden || "").toLowerCase() === "true" ||
          String(node.attrs?.enabled || "").toLowerCase() === "false";
        const combinedText = normalizeForWmCheck(`${label} ${fname} ${declTitle}`);

        const occReasons = [];
        if (isHidden) occReasons.push("hidden");
        if (durMs !== null && durMs <= 50) occReasons.push("tiny-duration");
        if (WM_MEDIA_RE.test(combinedText)) occReasons.push("watermark");
        if (OVERLAY_MEDIA_RE.test(combinedText)) occReasons.push("overlay");
        if (blend && NON_NORMAL_BLEND_RE.test(blend)) occReasons.push(`blend:${blend}`);
        if (opacity !== null && opacity > 0 && opacity < 0.45) occReasons.push(`opacity:${opacity.toFixed(2)}`);

        if (!rawMediaCandidates.has(targetUri)) {
          const meta = kind === "image" ? inspectImageMeta(bundledBuf, decl) : { width: Number(decl?.width || 0) || 0, height: Number(decl?.height || 0) || 0, format: "video", hasTransparency: false, transparentRatio: 0 };
          rawMediaCandidates.set(targetUri, {
            uri: targetUri,
            kind,
            label,
            filename: fname,
            startTime,
            endTime,
            hasBundled: Boolean(bundledEntry),
            bundledBuffer: bundledBuf,
            meta,
            maxAreaRatio: null,
            maxDimRatio: null,
            filledBuffer: null,
            filledMime: null,
            filledExt: null,
            occurrences: 0,
            flaggedOccurrences: 0,
            reasons: new Set()
          });
        }
        const entry = rawMediaCandidates.get(targetUri);
        const areaInfo = getLayerAreaRatio(node, canvasW, canvasH, entry.meta);
        if (areaInfo) {
          if (entry.maxAreaRatio === null || areaInfo.areaRatio > entry.maxAreaRatio) {
            entry.maxAreaRatio = areaInfo.areaRatio;
          }
          if (entry.maxDimRatio === null || areaInfo.maxDimRatio > entry.maxDimRatio) {
            entry.maxDimRatio = areaInfo.maxDimRatio;
          }
        }
        entry.occurrences += 1;
        if (occReasons.length > 0) {
          entry.flaggedOccurrences += 1;
          for (const r of occReasons) entry.reasons.add(r);
        }
      }
    }

    if (Array.isArray(node.children)) {
      for (const ch of node.children) walkSlots(ch);
    }
  }
  walkSlots(root);

  // Safety sweep: tangkap <media> bertipe gambar yang belum ikut masuk dari walkSlots
  // (misal dipakai oleh efek/mask/matte, nested scene, atau atribut non-standar).
  const IMAGE_EXT_RE = /\.(jpe?g|png|webp|bmp)$/i;
  for (const [uri, decl] of mediaDeclMap.entries()) {
    if (!uri || rawMediaCandidates.has(uri) || audioSlotMap.has(uri)) continue;
    const dtype = String(decl?.type || "").toLowerCase();
    const fname = guessNameFromUri(uri, mediaDeclMap);
    const isImg = dtype.startsWith("image/") || IMAGE_EXT_RE.test(fname) || IMAGE_EXT_RE.test(uri);
    if (!isImg) continue;
    const bundledEntry = findZipEntryForUri(entriesByLower, uri, fname);
    const bundledBuf = bundledEntry ? bundledEntry.getData() : null;
    const declTitle = decl?.title || "";
    const combinedText = normalizeForWmCheck(`${fname} ${declTitle}`);
    const reasons = new Set();
    if (WM_MEDIA_RE.test(combinedText)) reasons.add("watermark");
    if (OVERLAY_MEDIA_RE.test(combinedText)) reasons.add("overlay");
    const meta = inspectImageMeta(bundledBuf, decl);
    rawMediaCandidates.set(uri, {
      uri,
      kind: "image",
      label: declTitle || fname,
      filename: fname,
      startTime: 0,
      endTime: 0,
      hasBundled: Boolean(bundledEntry),
      bundledBuffer: bundledBuf,
      meta,
      maxAreaRatio: null,
      maxDimRatio: null,
      filledBuffer: null,
      filledMime: null,
      filledExt: null,
      occurrences: 1,
      flaggedOccurrences: reasons.size > 0 ? 1 : 0,
      reasons
    });
  }

  const allCandidates = Array.from(rawMediaCandidates.values());
  const maxCanvasDim = Math.max(canvasW, canvasH);

  // Check if there is at least one solid/opaque full-frame-ish image candidate
  const hasOpaqueLargeImage = allCandidates.some((c) => {
    if (c.kind !== "image") return false;
    if (c.flaggedOccurrences >= c.occurrences && c.occurrences > 0) return false;
    if (c.meta?.hasTransparency) return false;
    if (c.hasBundled && c.meta?.width > 0 && c.meta?.height > 0 && Math.max(c.meta.width, c.meta.height) <= 450 && maxCanvasDim >= 720) {
      return false;
    }
    return true;
  });

  const hasLargerCandidate = allCandidates.some((c) => {
    if (c.flaggedOccurrences >= c.occurrences && c.occurrences > 0) return false;
    if (c.meta?.hasTransparency) return false;
    if (c.maxAreaRatio !== null && c.maxAreaRatio >= 0.25) return true;
    if (c.meta?.width > 0 && c.meta?.height > 0 && Math.max(c.meta.width, c.meta.height) > 450) return true;
    return false;
  });

  const hasRealImageSlots = allCandidates.some(
    (c) =>
      c.kind === "image" &&
      c.flaggedOccurrences < c.occurrences &&
      !(hasOpaqueLargeImage && c.hasBundled && c.meta?.hasTransparency) &&
      !(hasLargerCandidate && c.hasBundled && c.meta?.width > 0 && c.meta?.height > 0 && Math.max(c.meta.width, c.meta.height) <= 450 && maxCanvasDim >= 720)
  );

  const photoSlotMap = new Map();
  const preservedMedia = [];

  for (const c of allCandidates) {
    const allOccFlagged = c.flaggedOccurrences >= c.occurrences && c.occurrences > 0;
    const isBundledVideoAlongsidePhotos = c.kind === "video" && c.hasBundled && hasRealImageSlots;
    const isSmallBundledIcon =
      c.kind === "image" &&
      c.hasBundled &&
      hasLargerCandidate &&
      c.meta?.width > 0 &&
      c.meta?.height > 0 &&
      Math.max(c.meta.width, c.meta.height) <= 450 &&
      maxCanvasDim >= 720;
    const isBundledTransparentCutout =
      c.kind === "image" &&
      c.hasBundled &&
      hasOpaqueLargeImage &&
      c.meta?.hasTransparency;
    const isTinyFootprintOverlay =
      c.kind === "image" &&
      c.hasBundled &&
      hasLargerCandidate &&
      c.maxAreaRatio !== null &&
      c.maxAreaRatio < 0.20 &&
      c.maxDimRatio !== null &&
      c.maxDimRatio < 0.50;

    if (isSmallBundledIcon) c.reasons.add("small-icon");
    if (isBundledTransparentCutout) c.reasons.add(`alpha-png:${(c.meta.transparentRatio * 100).toFixed(0)}%`);
    if (isTinyFootprintOverlay) c.reasons.add("small-overlay");

    const shouldExclude =
      allOccFlagged ||
      isBundledVideoAlongsidePhotos ||
      isSmallBundledIcon ||
      isBundledTransparentCutout ||
      isTinyFootprintOverlay;

    if (shouldExclude) {
      if (isBundledVideoAlongsidePhotos) c.reasons.add("bundled-video-fx");
      preservedMedia.push({
        uri: c.uri,
        kind: c.kind,
        filename: c.filename,
        label: c.label,
        bundledBuffer: c.bundledBuffer,
        reasons: Array.from(c.reasons)
      });
    } else {
      photoSlotMap.set(c.uri, {
        index: photoSlotMap.size + 1,
        uri: c.uri,
        kind: c.kind,
        label: c.label,
        filename: c.filename,
        startTime: c.startTime,
        endTime: c.endTime,
        hasBundled: c.hasBundled,
        bundledBuffer: c.bundledBuffer,
        filledBuffer: null,
        filledMime: null,
        filledExt: null
      });
    }
  }

  // Fallback keamanan: kalau semua slot terfilter habis tapi ada media, kembalikan slot non-WM/non-hidden (prioritaskan yg paling besar/opaque)
  if (photoSlotMap.size === 0 && allCandidates.length > 0) {
    preservedMedia.length = 0;
    const fallbackCandidates = allCandidates.filter(
      (c) => !c.reasons.has("watermark") && !c.reasons.has("hidden")
    );
    const nonTransparent = fallbackCandidates.filter((c) => !c.meta?.hasTransparency);
    const chosen = nonTransparent.length > 0 ? nonTransparent : fallbackCandidates;
    const chosenSet = new Set(chosen.map((c) => c.uri));

    for (const c of allCandidates) {
      if (!chosenSet.has(c.uri)) {
        preservedMedia.push({
          uri: c.uri,
          kind: c.kind,
          filename: c.filename,
          label: c.label,
          bundledBuffer: c.bundledBuffer,
          reasons: Array.from(c.reasons)
        });
      } else {
        photoSlotMap.set(c.uri, {
          index: photoSlotMap.size + 1,
          uri: c.uri,
          kind: c.kind,
          label: c.label,
          filename: c.filename,
          startTime: c.startTime,
          endTime: c.endTime,
          hasBundled: c.hasBundled,
          bundledBuffer: c.bundledBuffer,
          filledBuffer: null,
          filledMime: null,
          filledExt: null
        });
      }
    }
  }

  // Collect bundled fonts
  const bundledFonts = [];
  for (const e of allEntries) {
    const low = e.entryName.toLowerCase();
    if (/\.(ttf|otf|woff2?)$/i.test(low)) {
      bundledFonts.push({
        name: path.basename(e.entryName),
        buffer: e.getData()
      });
    }
  }

  // Preview watermark detection
  const wmPreview = cleanCreatorWatermarks(root);

  const width = Number(root.attrs?.width || 1080) || 1080;
  const height = Number(root.attrs?.height || 1920) || 1920;
  const fps = Number(root.attrs?.fps || 30) || 30;
  const totalTimeMs = Number(root.attrs?.totalTime || 0) || 0;
  const title =
    String(root.attrs?.title || manifestJson?.title || "Alight Motion Preset").trim() ||
    "Alight Motion Preset";

  return {
    shareUrl: resolvedShareUrl,
    packageUrl,
    title,
    width,
    height,
    fps,
    totalTimeMs,
    durationSec: totalTimeMs > 0 ? (totalTimeMs / 1000).toFixed(1) : "-",
    xmlDoc,
    photoSlots: Array.from(photoSlotMap.values())
      .sort((a, b) => (a.startTime || 0) - (b.startTime || 0) || (a.index || 0) - (b.index || 0))
      .map((slot, idx) => ({ ...slot, index: idx + 1 })),
    preservedMedia,
    preservedOverlayCount: preservedMedia.length,
    audioSlots: Array.from(audioSlotMap.values()),
    bundledFonts,
    watermarkPreviewCount: wmPreview.removedCount,
    watermarkPreviewLabels: wmPreview.removedLabels,
    debugInfo: {
      xmlFiles: allEntries.filter((e) => e.entryName.toLowerCase().endsWith(".xml")).map((e) => path.basename(e.entryName)),
      mediaDecls: mediaDeclMap.size,
      rawCandidates: rawMediaCandidates.size,
      zipMedia: allEntries
        .filter((e) => /\.(jpe?g|png|webp|bmp|mp4|mov|mkv|webm)$/i.test(e.entryName))
        .map((e) => path.basename(e.entryName))
        .slice(0, 12),
      candidates: allCandidates.map((c) => ({
        name: c.label || c.filename || c.kind,
        kind: c.kind,
        occ: c.occurrences,
        flagged: c.flaggedOccurrences,
        reasons: Array.from(c.reasons || []),
        bundled: Boolean(c.hasBundled),
        w: c.meta?.width || 0,
        h: c.meta?.height || 0
      })).slice(0, 12)
    }
  };
}

// ---------------------------------------------------------------------------
// Build .absproj (absentmotion-package) ready for LeleMotion Cloud Export
// ---------------------------------------------------------------------------
export function buildAbsprojFromPreset(preset) {
  const wmResult = cleanCreatorWatermarks(preset.xmlDoc.root);
  const uriRewriteMap = new Map();
  const manifestMedia = [];
  const outZip = new AdmZip();

  let mediaCounter = 0;

  // 1. Add user-filled photo slots (or fallback to bundled original if available)
  for (const slot of preset.photoSlots) {
    const buf = slot.filledBuffer || slot.bundledBuffer;
    if (!buf || !buf.length) continue;

    mediaCounter += 1;
    const ext = slot.filledBuffer
      ? slot.filledExt || (slot.kind === "video" ? ".mp4" : ".jpg")
      : path.extname(slot.filename || "") || (slot.kind === "video" ? ".mp4" : ".jpg");
    const baseName = safeFileName(
      slot.filledBuffer ? `foto_${slot.index}${ext}` : slot.filename || `media_${slot.index}${ext}`,
      `media_${mediaCounter}${ext}`
    );
    const entryName = `media/${mediaCounter}_${baseName}`;
    const amprojUri = `amproj:${entryName}`;

    outZip.addFile(entryName, buf);
    uriRewriteMap.set(slot.uri, amprojUri);
    manifestMedia.push({
      uri: amprojUri,
      file: baseName,
      entry: entryName
    });
  }

  // 1b. Preserve overlay / FX / logo / bundled background videos untouched inside .absproj
  for (const pm of preset.preservedMedia || []) {
    const buf = pm.bundledBuffer;
    if (!buf || !buf.length || uriRewriteMap.has(pm.uri)) continue;
    mediaCounter += 1;
    const ext = path.extname(pm.filename || "") || (pm.kind === "video" ? ".mp4" : ".png");
    const baseName = safeFileName(pm.filename || `overlay_${mediaCounter}${ext}`, `overlay_${mediaCounter}${ext}`);
    const entryName = `media/${mediaCounter}_${baseName}`;
    const amprojUri = `amproj:${entryName}`;
    outZip.addFile(entryName, buf);
    uriRewriteMap.set(pm.uri, amprojUri);
    manifestMedia.push({ uri: amprojUri, file: baseName, entry: entryName });
  }

  // 2. Add bundled audio tracks (or user-supplied customAudio when missing)
  let usedCustomAudio = false;
  let extraAudioLayer = null;
  for (const aud of preset.audioSlots) {
    const useBuf = aud.bundledBuffer && aud.bundledBuffer.length
      ? aud.bundledBuffer
      : (!usedCustomAudio && preset.customAudio?.buffer?.length ? preset.customAudio.buffer : null);
    if (!useBuf) continue;
    const isCustom = useBuf === preset.customAudio?.buffer;
    if (isCustom) usedCustomAudio = true;

    mediaCounter += 1;
    const ext = isCustom
      ? (preset.customAudio.ext || ".mp3")
      : (path.extname(aud.filename || "") || ".mp3");
    const rawName = isCustom
      ? (preset.customAudio.filename || `audio_user${ext}`)
      : (aud.filename || `audio_${mediaCounter}${ext}`);
    const baseName = safeFileName(rawName, `audio_${mediaCounter}${ext}`);
    const entryName = `media/${mediaCounter}_${baseName}`;
    const amprojUri = `amproj:${entryName}`;

    outZip.addFile(entryName, useBuf);
    uriRewriteMap.set(aud.uri, amprojUri);
    manifestMedia.push({
      uri: amprojUri,
      file: baseName,
      entry: entryName
    });
  }

  // Preset tanpa layer <audio> sama sekali -> tambahkan layer <audio> dari kiriman user
  if (!usedCustomAudio && preset.customAudio?.buffer?.length) {
    mediaCounter += 1;
    const ext = preset.customAudio.ext || ".mp3";
    const baseName = safeFileName(preset.customAudio.filename || `audio_user${ext}`, `audio_${mediaCounter}${ext}`);
    const entryName = `media/${mediaCounter}_${baseName}`;
    const amprojUri = `amproj:${entryName}`;

    outZip.addFile(entryName, preset.customAudio.buffer);
    manifestMedia.push({
      uri: amprojUri,
      file: baseName,
      entry: entryName
    });
    const endTime = Number(preset.totalTimeMs || 10000) || 10000;
    extraAudioLayer = {
      name: "audio",
      attrs: {
        id: String(900000 + Math.floor(Math.random() * 99999)),
        label: "Audio",
        startTime: "0",
        endTime: String(endTime),
        src: amprojUri
      },
      children: [],
      text: ""
    };
  }

  // 3. Rewrite all media URIs inside XML (+ inject extra <audio> layer if user supplied one)
  const rewrittenRoot = mapMediaUrisInNode(wmResult.cleanedRoot, (uri) => uriRewriteMap.get(uri) || uri);
  if (extraAudioLayer) {
    rewrittenRoot.children = [...(rewrittenRoot.children || []), extraAudioLayer];
  }
  const finalXml = serializeXml({
    prolog: preset.xmlDoc.prolog,
    root: rewrittenRoot
  });

  // 4. Add bundled fonts
  const manifestFonts = [];
  let fontCounter = 0;
  for (const f of preset.bundledFonts || []) {
    if (!f?.buffer?.length) continue;
    fontCounter += 1;
    const safeFont = safeFileName(f.name, `font_${fontCounter}.ttf`);
    const entryName = `fonts/${fontCounter}_${safeFont}`;
    outZip.addFile(entryName, f.buffer);
    manifestFonts.push({
      font: f.name,
      entry: entryName
    });
  }

  // 5. Write project.xml and manifest.json
  outZip.addFile("project.xml", Buffer.from(finalXml, "utf8"));
  const manifest = {
    format: "absentmotion-package",
    version: 1,
    title: preset.title || "Alight Motion Preset",
    project: "project.xml",
    media: manifestMedia,
    fonts: manifestFonts
  };
  outZip.addFile("manifest.json", Buffer.from(JSON.stringify(manifest, null, 1), "utf8"));

  return {
    absprojBuffer: outZip.toBuffer(),
    removedWatermarkCount: wmResult.removedCount,
    removedWatermarkLabels: wmResult.removedLabels,
    totalTimeMs: preset.totalTimeMs || 0,
    title: preset.title || "Alight Motion Preset"
  };
}

// ---------------------------------------------------------------------------
// Build 3 frame-aligned .absproj chunks for owner Parallel Cloud Export
// ---------------------------------------------------------------------------
function cloneXmlNode(node) {
  if (!node) return node;
  return {
    name: node.name,
    attrs: { ...(node.attrs || {}) },
    children: Array.isArray(node.children) ? node.children.map(cloneXmlNode) : [],
    text: node.text
  };
}

export function buildParallelAbsprojParts(preset, { parts = 3, fps = 60 } = {}) {
  const wmResult = cleanCreatorWatermarks(preset.xmlDoc.root);
  const totalTimeMs = Number(preset.totalTimeMs || 0) || 10000;
  const safeFps = Math.max(1, Number(fps) || Number(preset.fps) || 30);
  const totalFrames = Math.max(parts, Math.round((totalTimeMs / 1000) * safeFps));

  // Extract full audio track (bundled first, else user customAudio) for clean final mux
  let fullAudio = null;
  for (const aud of preset.audioSlots || []) {
    if (aud.bundledBuffer && aud.bundledBuffer.length) {
      fullAudio = {
        buffer: aud.bundledBuffer,
        ext: path.extname(aud.filename || "") || ".mp3"
      };
      break;
    }
  }
  if (!fullAudio && preset.customAudio?.buffer?.length) {
    fullAudio = {
      buffer: preset.customAudio.buffer,
      ext: preset.customAudio.ext || ".mp3"
    };
  }

  // Pre-build shared media & fonts once so each segment ZIP is fast and identical
  const sharedEntries = [];
  const uriRewriteMap = new Map();
  const manifestMedia = [];
  let mediaCounter = 0;

  for (const slot of preset.photoSlots || []) {
    const buf = slot.filledBuffer || slot.bundledBuffer;
    if (!buf || !buf.length) continue;

    mediaCounter += 1;
    const ext = slot.filledBuffer
      ? slot.filledExt || (slot.kind === "video" ? ".mp4" : ".jpg")
      : path.extname(slot.filename || "") || (slot.kind === "video" ? ".mp4" : ".jpg");
    const baseName = safeFileName(
      slot.filledBuffer ? `foto_${slot.index}${ext}` : slot.filename || `media_${slot.index}${ext}`,
      `media_${mediaCounter}${ext}`
    );
    const entryName = `media/${mediaCounter}_${baseName}`;
    const amprojUri = `amproj:${entryName}`;

    sharedEntries.push({ entryName, buffer: buf });
    uriRewriteMap.set(slot.uri, amprojUri);
    manifestMedia.push({ uri: amprojUri, file: baseName, entry: entryName });
  }

  for (const pm of preset.preservedMedia || []) {
    const buf = pm.bundledBuffer;
    if (!buf || !buf.length || uriRewriteMap.has(pm.uri)) continue;
    mediaCounter += 1;
    const ext = path.extname(pm.filename || "") || (pm.kind === "video" ? ".mp4" : ".png");
    const baseName = safeFileName(pm.filename || `overlay_${mediaCounter}${ext}`, `overlay_${mediaCounter}${ext}`);
    const entryName = `media/${mediaCounter}_${baseName}`;
    const amprojUri = `amproj:${entryName}`;
    sharedEntries.push({ entryName, buffer: buf });
    uriRewriteMap.set(pm.uri, amprojUri);
    manifestMedia.push({ uri: amprojUri, file: baseName, entry: entryName });
  }

  const fontEntries = [];
  const manifestFonts = [];
  let fontCounter = 0;
  for (const f of preset.bundledFonts || []) {
    if (!f?.buffer?.length) continue;
    fontCounter += 1;
    const safeFont = safeFileName(f.name, `font_${fontCounter}.ttf`);
    const entryName = `fonts/${fontCounter}_${safeFont}`;
    fontEntries.push({ entryName, buffer: f.buffer });
    manifestFonts.push({ font: f.name, entry: entryName });
  }

  const baseRewrittenRoot = mapMediaUrisInNode(wmResult.cleanedRoot, (uri) => uriRewriteMap.get(uri) || uri);

  // Frame-aligned cut boundaries so concat has zero dropped/duplicated frames
  const cuts = [0];
  for (let i = 1; i < parts; i++) {
    const cutFrame = Math.floor((totalFrames * i) / parts);
    cuts.push(Math.round((cutFrame * 1000) / safeFps));
  }
  cuts.push(totalTimeMs);

  const builtParts = [];
  for (let i = 0; i < parts; i++) {
    const startMs = cuts[i];
    const endMs = cuts[i + 1];
    const durationMs = Math.max(100, endMs - startMs);
    const segFrames = Math.max(1, Math.round((durationMs / 1000) * safeFps));

    const segRoot = cloneXmlNode(baseRewrittenRoot);
    segRoot.attrs.totalTime = String(durationMs);

    const nextChildren = [];
    for (const child of segRoot.children || []) {
      if (child.name === "audio") continue; // audio di-mux ulang secara utuh di akhir
      if (LAYER_TAGS.has(child.name)) {
        const oldStart = Number(child.attrs?.startTime || 0) || 0;
        const oldEnd = Number(child.attrs?.endTime || totalTimeMs) || totalTimeMs;
        child.attrs = {
          ...(child.attrs || {}),
          startTime: String(oldStart - startMs),
          endTime: String(oldEnd - startMs)
        };
      }
      nextChildren.push(child);
    }
    segRoot.children = nextChildren;

    const finalXml = serializeXml({ prolog: preset.xmlDoc.prolog, root: segRoot });
    const outZip = new AdmZip();
    for (const m of sharedEntries) outZip.addFile(m.entryName, m.buffer);
    for (const f of fontEntries) outZip.addFile(f.entryName, f.buffer);
    outZip.addFile("project.xml", Buffer.from(finalXml, "utf8"));
    outZip.addFile(
      "manifest.json",
      Buffer.from(
        JSON.stringify(
          {
            format: "absentmotion-package",
            version: 1,
            title: `${preset.title || "Alight Motion Preset"} [part ${i + 1}/${parts}]`,
            project: "project.xml",
            media: manifestMedia,
            fonts: manifestFonts
          },
          null,
          1
        ),
        "utf8"
      )
    );

    builtParts.push({
      index: i + 1,
      startMs,
      endMs,
      durationMs,
      estFrames: segFrames,
      absprojBuffer: outZip.toBuffer()
    });
  }

  return {
    parts: builtParts,
    fullAudio,
    totalTimeMs,
    totalFrames,
    removedWatermarkCount: wmResult.removedCount,
    removedWatermarkLabels: wmResult.removedLabels,
    title: preset.title || "Alight Motion Preset"
  };
}
