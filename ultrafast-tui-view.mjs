// Pure terminal renderer. The caller owns terminal modes, cursor and clearing.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const kinds = ["all", "agent", "frame", "system"];
const fmt = /\p{Cf}/u;
const zero = /[\p{M}\p{Cf}]/u;
const emoji = /[\p{Emoji_Presentation}\p{Regional_Indicator}\uFE0F\u20E3]/u;

function sequenceEnd(text, start, mode) {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 9) break;
    if (mode === "csi") {
      if (code >= 0x40 && code <= 0x7e) return i + 1;
      if (code < 0x20 || code > 0x3f) break;
    } else {
      if (code === 0x9c || (mode === "osc" && code === 7)) return i + 1;
      if (code === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    }
    i++;
  }
  return i;
}

/** Strip terminal sequences and controls, retaining LF and TAB. */
export function sanitize(text) {
  text = String(text ?? "");
  if (!/[^\x09\x0a\x20-\x7e]/.test(text)) return text;
  let result = "";
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i++);
    if (code === 0x1b) {
      const next = text.charCodeAt(i);
      if (next === 0x5b) i = sequenceEnd(text, i + 1, "csi");
      else if (next === 0x5d) i = sequenceEnd(text, i + 1, "osc");
      else if ([0x50, 0x58, 0x5e, 0x5f].includes(next)) i = sequenceEnd(text, i + 1, "string");
      else {
        while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i++;
        if (text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x7e) i++;
      }
      continue;
    }
    if (code === 0x9b || code === 0x9d || [0x90, 0x98, 0x9e, 0x9f].includes(code)) {
      i = sequenceEnd(text, i, code === 0x9b ? "csi" : code === 0x9d ? "osc" : "string");
      continue;
    }
    if (code !== 9 && code !== 10 && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) continue;
    const point = text.codePointAt(i - 1);
    const char = String.fromCodePoint(point);
    i += char.length - 1;
    if (point === 0x2028 || point === 0x2029) result += "\n";
    else if (point >= 0xd800 && point <= 0xdfff) result += "\uFFFD";
    else if (!fmt.test(char) || point === 0x200c || point === 0x200d) result += char;
  }
  return result;
}

function wide(cp) {
  return cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x16fe0 && cp <= 0x18dff) || (cp >= 0x1b000 && cp <= 0x1b2ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd));
}

function cells(cluster) {
  const bases = Array.from(cluster).filter(char => !zero.test(char));
  if (!bases.length) return 0;
  if (emoji.test(cluster) || bases.some(char => wide(char.codePointAt(0)))) return 2;
  return 1;
}

function clip(text, width, ellipsis = false) {
  if (width < 1) return "";
  if (!/[^ -~]/.test(text)) {
    if (text.length <= width) return text;
    return ellipsis ? text.slice(0, width - 1) + "…" : text.slice(0, width);
  }
  let result = "", used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = cells(segment);
    if (!size) continue;
    if (used + size > width) return ellipsis ? clip(result, width - 1) + "…" : result;
    result += segment;
    used += size;
  }
  return result;
}

const single = text => sanitize(text).replace(/[\t\n]+/g, " ");
const natural = (n, fallback = 0) => Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;

// Wrap tokens once. Marker lives in the same coordinate space as wrapped text.
function wrap(text, width, cursor = -1, showCursor = true) {
  const lines = [];
  // Printable ASCII is one cell per code unit. Slice rows instead of segmenting every character.
  if (!/[^\n -~]/.test(text)) {
    const at = Math.min(cursor, text.length);
    let start = 0, caret = -1;
    for (let end = text.indexOf("\n");; end = text.indexOf("\n", start)) {
      const last = end < 0;
      if (last) end = text.length;
      let part = text.slice(start, end);
      if (at >= start && at <= end) {
        const offset = at - start;
        // Without a marker, a cursor after a full row still belongs to that row.
        caret = lines.length + Math.floor((showCursor ? offset : Math.max(0, offset - 1)) / width);
        if (showCursor) part = part.slice(0, offset) + "▏" + part.slice(offset);
      }
      if (!part.length) lines.push("");
      for (let i = 0; i < part.length; i += width) lines.push(part.slice(i, i + width));
      if (last) break;
      start = end + 1;
    }
    return { lines, caret };
  }
  let line = "", count = 0, caret = -1, marked = false;
  const flush = () => { lines.push(line); line = ""; count = 0; };
  const append = (token, size) => {
    if (size > width) { token = "?"; size = 1; }
    if (count + size > width) flush();
    line += token;
    count += size;
  };
  const mark = () => {
    if (showCursor) append("▏", 1);
    caret = lines.length;
    marked = true;
  };
  for (const { segment, index } of graphemes.segment(text)) {
    // A UTF-16 position inside a grapheme snaps to its leading boundary.
    if (!marked && cursor >= 0 && cursor < index + segment.length) mark();
    if (segment === "\n") flush();
    else if (segment === "\t") {
      const spaces = 4 - count % 4;
      for (let i = 0; i < spaces; i++) append(" ", 1);
    } else {
      const size = cells(segment);
      if (size) append(segment, size);
    }
  }
  if (!marked && cursor >= 0) mark();
  flush();
  return { lines, caret };
}

const helpLines = [
  "Enter: send | Alt+Enter: newline",
  "Up/Down: edit or recall history | PgUp/PgDn: scroll",
  "Ctrl+Home: jump to oldest output | Ctrl+End: return to live output",
  "Ctrl+F: cycle filter | Ctrl+R: toggle search | F1: close help",
  "/parallel <task>: opt in to lead-led worker dispatch, integration, and testing",
  "/reset: new thread | /clear: clear view | /exit: quit",
];

function editor(raw, index, width, prefix, showCursor) {
  const text = String(raw ?? "");
  const cursor = Math.min(text.length, natural(index, text.length));
  const clean = sanitize(text);
  const cleanCursor = Math.min(clean.length, sanitize(text.slice(0, cursor)).length);
  return wrap(clean, width - prefix.length, cleanCursor, showCursor);
}

const entryCache = new WeakMap();
const entryBodyRows = 24;

function entryRoute(entry) {
  const route = entry.route ?? entry.kind;
  return route === "agent" || route === "frame" ? route : "system";
}

function entryText(entry) {
  let cached = entryCache.get(entry);
  if (!cached || cached.raw !== entry.text) {
    cached = { raw: entry.text, text: sanitize(entry.text) };
    entryCache.set(entry, cached);
  }
  return cached;
}

function timestamp(value) {
  if (typeof value !== "number") return single(value);
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().split("T")[1].slice(0, 8) : "";
}

function entryBody(text, width) {
  const unitLimit = Math.min(4096, width * entryBodyRows);
  let sample = text;
  const cropped = text.length > unitLimit;
  if (cropped) {
    sample = text.slice(-unitLimit);
    // Discard the first possibly partial grapheme from the suffix.
    sample = sample.slice(graphemes.segment(sample).containing(0).segment.length);
  }
  const body = wrap(sample, width).lines;
  if (!cropped && body.length <= entryBodyRows) return body;
  return [clip("… earlier output omitted", width, true), ...body.slice(-(entryBodyRows - 1))];
}

function entryRows(entry, route, width, cached) {
  const { kind: rawKind, time: rawTime, id: rawId } = entry;
  const old = cached.view;
  if (old && old.width === width && old.route === route && old.rawKind === rawKind &&
      old.rawTime === rawTime && old.rawId === rawId) return old;
  const kind = single(rawKind).trim() || route;
  const label = route !== kind && width >= 18 ? `${route}/${kind}` : kind;
  const time = width >= 16 ? timestamp(rawTime) : "";
  const id = width >= 64 ? single(rawId) : "";
  const meta = clip(`${label}${time ? ` ${time}` : ""}${id ? ` #${id}` : ""}`, width, true);
  const prefix = meta + " | ";
  let prefixWidth = 0;
  for (const { segment } of graphemes.segment(prefix)) prefixWidth += cells(segment);
  let lines;
  if (prefixWidth <= width - 16) {
    const indent = " ".repeat(prefixWidth);
    lines = entryBody(cached.text, width - prefixWidth).map((line, i) => (i ? indent : prefix) + line);
  } else {
    lines = [meta, ...entryBody(cached.text, width)];
  }
  const code = kind === "error" || kind === "stderr" ? "1;31" : kind === "input" ? "1;32" :
    route === "agent" ? "36" : route === "frame" ? "33" : "2";
  return cached.view = { width, route, rawKind, rawTime, rawId, lines, code };
}

// Walk cached row groups from the end and materialize only the visible slice.
function transcriptWindow(groups, total, start, end, paint) {
  const visible = new Array(end - start);
  for (let group = groups.length - 1; group >= 0 && total > start; group--) {
    const { lines, code } = groups[group];
    const first = total - lines.length;
    const limit = Math.min(total, end);
    for (let row = Math.max(first, start); row < limit; row++) {
      const i = row - first;
      visible[row - start] = i ? lines[i] : paint(lines[i], code);
    }
    total = first;
  }
  return visible;
}

/** Render visible rows and report the maximum wrapped-row scroll offset. */
export function renderScreen(state = {}, { columns = 80, rows = 24, color = false } = {}) {
  const width = natural(columns, 80), height = natural(rows, 24);
  if (!width || !height) return { lines: [], maxScroll: 0 };
  const paint = (text, code) => color && text ? `\x1b[${code}m${text}\x1b[0m` : text;
  const filter = kinds.includes(state.filter) ? state.filter : "all";
  const query = sanitize(state.query);
  const needle = query.toLowerCase();
  const scroll = natural(state.scroll);
  const history = natural(state.historySize);
  const entries = Array.isArray(state.entries) ? state.entries : [];
  const transcript = [];
  let transcriptLength = 0;

  if (!state.help) for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const route = entryRoute(entry);
    if (filter !== "all" && filter !== route) continue;
    const cached = entryText(entry);
    if (needle && !(cached.lower ??= cached.text.toLowerCase()).includes(needle)) continue;
    const group = entryRows(entry, route, width, cached);
    transcript.push(group);
    transcriptLength += group.lines.length;
  }

  const searching = Boolean(state.searching);
  const draftPrefix = width >= 6 ? "> " : "";
  const composer = editor(state.draft, state.cursor, width, draftPrefix, !searching);
  const draftLimit = height >= 18 && width >= 60 ? 4 : height >= 10 && width >= 40 ? 2 : 1;
  const composerHeight = Math.min(composer.lines.length, draftLimit, height - Number(searching));
  const draftStart = Math.max(0, Math.min(composer.caret, composer.lines.length - composerHeight));
  const composerRows = composer.lines.slice(draftStart, draftStart + composerHeight).map((line, i) => {
    const prefix = i + draftStart === 0 ? draftPrefix : " ".repeat(draftPrefix.length);
    return paint(prefix, "1;32") + line;
  });
  if (searching) {
    const prefix = width >= 14 ? "Find: " : width >= 4 ? "? " : "";
    const search = editor(state.searchDraft ?? state.query, state.searchCursor, width, prefix, true);
    composerRows.push(paint(prefix, "1;33") + search.lines[search.caret]);
  }

  const top = [];
  const legendRows = height >= 10 && width >= 35 ? 1 : 0;
  const status = state.busy === "agent" || state.busy === "frame" ? `busy:${state.busy}` : state.busy ? "busy" : "idle";
  const thread = single(state.thread);
  const workspace = single(state.workspace);
  const notice = single(state.notice).trim();
  const searchLabel = query ? ` q:${single(query) || '""'}` : "";
  const spare = height - composerRows.length - legendRows;
  const noticeRows = notice && spare >= 2 ? 1 : 0;
  const names = state.workingAgents ?? [];
  const roster = names.length ? `Working (${names.length}): ${names.map(single).join(", ")}` : "";
  const rosterRows = roster && spare - noticeRows >= 3 ? 1 : 0;
  const viewHeight = Math.max(0, spare - 1 - noticeRows - rosterRows);
  let help;
  if (state.help) {
    help = [paint(clip("Keyboard help (F1 closes)", width, true), "1")];
    for (const line of helpLines) help.push(...wrap(line, width).lines);
  }
  const contentLength = help?.length ?? transcriptLength;
  const maxScroll = viewHeight ? Math.max(0, contentLength - viewHeight) : 0;
  const offset = Math.min(scroll, maxScroll);
  if (spare > 0) {
    const position = offset ? ` +${offset}L` : "";
    const summary = width >= 32 ? `${state.title ?? "UltraFast"} | ${status} | ${filter}${position}` :
      width >= 13 ? `${status} ${filter}${position}` : `${status[0]}/${filter[0]}${offset ? `+${offset}` : ""}`;
    const extra = width >= 32 ? `${thread ? ` | t:${thread}` : ""}${searchLabel}${workspace ? ` | ${workspace}` : ""}${history ? ` | hist:${history}` : ""}` : searchLabel;
    const header = roster && !rosterRows ? `${roster} | ${summary}${extra}` : summary + extra;
    top.push(notice && !noticeRows ? paint(clip(notice, width, true), "1;33") : paint(clip(header, width, true), "1;36"));
  }
  if (rosterRows) top.push(paint(clip(roster, width, true), "1;32"));
  if (viewHeight > 0 && contentLength) {
    if (help) top.push(...help.slice(offset, offset + viewHeight));
    else {
      const end = contentLength - offset;
      top.push(...transcriptWindow(transcript, contentLength, Math.max(0, end - viewHeight), end, paint));
    }
  } else if (viewHeight > 0) {
    const empty = query || filter !== "all" ? "No matching entries." : "No entries yet.";
    top.push(paint(clip(empty, width, true), "2"));
  }
  // Fill the transcript region before appending the bottom-anchored controls.
  const transcriptEnd = height - noticeRows - legendRows - composerRows.length;
  while (top.length < transcriptEnd) top.push("");
  if (noticeRows) top.push(paint(clip(notice, width, true), "1;33"));
  if (legendRows) {
    const legend = searching ? "Enter apply search  Esc cancel  F1 help" :
      width >= 88 ? "Enter send  Alt+Enter newline  Up/Down history  PgUp/PgDn scroll  ^F filter  ^R find  F1 help" :
      width >= 57 ? "Enter send  Alt+Enter newline  PgUp/PgDn scroll  ^F/^R  F1" : "Enter send  ^F filter  ^R find  F1";
    top.push(paint(clip(legend, width, true), "2"));
  }
  top.push(...composerRows);
  return { lines: top, maxScroll };
}

/** Render visible rows joined by LF; the caller positions and clears the terminal. */
export function renderView(state = {}, dimensions) {
  return renderScreen(state, dimensions).lines.join("\n");
}

/** Maximum scroll offset in wrapped rows for the current view. */
export function measureScroll(state = {}, dimensions) {
  return renderScreen(state, dimensions).maxScroll;
}
