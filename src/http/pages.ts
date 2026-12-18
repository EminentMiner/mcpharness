/**
 * HTML for the admin console and its login page.
 *
 * The dashboard is a static shell plus one client script. Initial data is embedded as a JSON data
 * block (never executed) and the script renders it with createElement/textContent only, so no
 * stored string (client names, tool summaries, paths) can ever become markup. Both the script and the
 * stylesheet carry the per-response CSP nonce supplied by admin.ts; there are no external resources.
 */

import { escapeHtml } from '../retention/ansi.ts'

export interface LoginPageOptions {
  readonly csrfToken: string
  readonly nonce: string
  readonly error?: string
  readonly bootstrapToken?: string
}

export interface DashboardPageOptions {
  readonly csrfToken: string
  readonly nonce: string
  /** Same payload as GET /api/state; rendered client-side. */
  readonly state: Record<string, unknown>
}

/** Serialize for a `<script type="application/json">` block: `<` and line separators cannot end it early. */
const SCRIPT_UNSAFE = new RegExp(`[<${String.fromCharCode(0x2028, 0x2029)}]`, 'g')
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(
    SCRIPT_UNSAFE,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

/** The stroked M glyph; it doubles as the "m" of the wordmark and as the favicon. */
const M_PATH = 'M9 21V11l7 7 7-7v10'

const FAVICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>path{stroke:#18181b}@media (prefers-color-scheme:dark){path{stroke:#f4f4f5}}</style><path d="' +
      M_PATH +
      '" fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  )

/** [M glyph]cph: the glyph is cap-height, sits on the baseline and takes the text colour (currentColor). */
const WORDMARK =
  '<span class="wordmark"><span class="sr-only">m</span><svg class="m" viewBox="7.8 9.8 16.4 12.4" aria-hidden="true" focusable="false"><path d="' +
  M_PATH +
  '" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>cph</span>'

/** Runs in <head> before first paint. Dark is the default; only an explicit saved "light" overrides it. */
const THEME_BOOT = String.raw`try{if(localStorage.getItem('mcph-theme')==='light')document.documentElement.dataset.theme='light'}catch(e){}`

/** Header toggle shared by the dashboard and login page. */
const THEME_JS = String.raw`
(function () {
  var b = document.getElementById('theme');
  if (!b) return;
  function light() { return document.documentElement.dataset.theme === 'light'; }
  function paint() {
    b.textContent = light() ? 'Dark theme' : 'Light theme';
    b.setAttribute('aria-label', light() ? 'Switch to dark theme' : 'Switch to light theme');
  }
  b.addEventListener('click', function () {
    var next = light() ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('mcph-theme', next); } catch (e) { /* theme just will not persist */ }
    paint();
  });
  paint();
})();
`

/** Shared tokens, reset and primitives (buttons, badges, focus ring). One neutral palette plus one accent. */
const BASE_CSS = String.raw`
/*
 * Design tokens. One neutral (zinc) palette, one accent, flat surfaces, hairline borders.
 * Spacing: 4 / 8 / 12 / 16 / 24 / 32.  Type: 12 / 13 / 14 / 16 / 20, weights 400 / 500 / 600.
 * Radii are concentric: a shape nested inside a rounded parent gets (parent radius - inset),
 * clamped at 0. Controls (buttons, inputs, tags) share --r-ctl; containers use --r-box
 * (dialogs --r-dialog). The one flush nesting here is the table inside its panel, inset by the
 * panel's 1px border, so it uses --r-box-inner.
 */
:root {
  color-scheme: dark;
  --bg: light-dark(#fafafa, #0b0b0c);
  --surface: light-dark(#ffffff, #121214);
  --surface-2: light-dark(#f4f4f5, #18181b);
  --border: light-dark(#e4e4e7, #27272a);
  --border-strong: light-dark(#d1d1d6, #3f3f46);
  --text: light-dark(#18181b, #ececee);
  --muted: light-dark(#5d6068, #a1a1aa);
  --accent: light-dark(#0969da, #58a6ff);
  --accent-solid: light-dark(#0969da, #1f6feb);
  --accent-solid-hover: light-dark(#0757b8, #388bfd);
  --ok: light-dark(#1a7f37, #3fb950);
  --ok-bg: light-dark(#dafbe1, #12261a);
  --warn: light-dark(#8a5a00, #d29922);
  --warn-bg: light-dark(#fff4d1, #2a2110);
  --danger: light-dark(#cf222e, #f85149);
  --danger-bg: light-dark(#ffebe9, #2d1214);
  --danger-solid: light-dark(#cf222e, #da3633);
  --info: light-dark(#0969da, #58a6ff);
  --info-bg: light-dark(#ddf4ff, #0d2238);
  --neutral-bg: light-dark(#ececef, #232327);
  --sb-track: light-dark(#f4f4f5, #18181b);
  --sb-thumb: light-dark(#858590, #71717a);
  --s1: 0.25rem; --s2: 0.5rem; --s3: 0.75rem; --s4: 1rem; --s5: 1.5rem; --s6: 2rem;
  --fs-xs: 0.75rem; --fs-sm: 0.8125rem; --fs-md: 0.875rem; --fs-lg: 1rem; --fs-xl: 1.25rem;
  --bw: 1px;
  --r-ctl: 4px;
  --r-box: 8px;
  --r-dialog: 12px;
  --r-box-inner: max(0px, calc(var(--r-box) - var(--bw)));
  --mono: ui-monospace, "Cascadia Code", "SF Mono", Consolas, "Liberation Mono", monospace;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
}
:root[data-theme=light] { color-scheme: light; }
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 400 var(--fs-md)/1.5 var(--sans); }
* { scrollbar-width: thin; scrollbar-color: var(--sb-thumb) var(--sb-track); }
@supports not (scrollbar-color: auto) {
  * { scrollbar-width: auto; }
  ::-webkit-scrollbar { width: 10px; height: 10px; background: var(--sb-track); }
  ::-webkit-scrollbar-thumb { background: var(--sb-thumb); border-radius: var(--r-ctl); border: 2px solid var(--sb-track); }
  ::-webkit-scrollbar-corner { background: var(--sb-track); }
}
h1, h2, h3, h4, p, dl, dd, ul, ol { margin: 0; }
[hidden] { display: none !important; }
code, .mono { font-family: var(--mono); font-size: 0.93em; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.sr-only {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden;
  clip-path: inset(50%); white-space: nowrap; border: 0;
}
.wordmark { display: inline-flex; align-items: baseline; font-size: 1.125rem; font-weight: 600; line-height: 1; letter-spacing: 0.01em; color: var(--text); }
.wordmark .m { height: 0.72em; width: auto; margin-right: 0.05em; flex: none; }

.btn {
  font: 500 var(--fs-sm)/1.2 var(--sans); min-height: 2rem; padding: 0 var(--s3);
  border-radius: var(--r-ctl); border: var(--bw) solid var(--border-strong);
  background: var(--surface); color: var(--text); cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center; gap: var(--s2); text-decoration: none; white-space: nowrap;
}
.btn:hover { background: var(--surface-2); }
.btn:disabled { opacity: 0.55; cursor: progress; }
.btn-primary { background: var(--accent-solid); border-color: var(--accent-solid); color: #fff; }
.btn-primary:hover { background: var(--accent-solid-hover); border-color: var(--accent-solid-hover); }
.btn-danger { background: var(--danger-solid); border-color: var(--danger-solid); color: #fff; }
.btn-danger:hover { filter: brightness(0.92); }
.btn-quiet-danger { color: var(--danger); min-height: 1.75rem; padding: 0 var(--s3); }
.btn-quiet-danger:hover { background: var(--danger-bg); border-color: var(--danger); }
.btn-quiet { border-color: transparent; background: transparent; color: var(--muted); }
.btn-quiet:hover { color: var(--text); }

.badge {
  display: inline-flex; align-items: center; gap: 0.375rem; padding: 0 var(--s2);
  border-radius: var(--r-ctl); font-size: var(--fs-xs); font-weight: 500; line-height: 1.5rem; height: 1.375rem;
  background: var(--neutral-bg); color: var(--muted); white-space: nowrap;
}
.badge::before { content: ""; width: 0.375rem; height: 0.375rem; border-radius: 50%; background: currentColor; }
.badge.ok { background: var(--ok-bg); color: var(--ok); }
.badge.warn { background: var(--warn-bg); color: var(--warn); }
.badge.danger { background: var(--danger-bg); color: var(--danger); }
.badge.info { background: var(--info-bg); color: var(--info); }
.badge.plain::before { display: none; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; scroll-behavior: auto !important; }
}
@media (forced-colors: active) {
  .badge { border: 1px solid CanvasText; }
  .btn-primary, .btn-danger { border-color: ButtonText; }
}
`

const LOGIN_CSS = String.raw`
body { min-height: 100vh; display: grid; place-items: center; padding: var(--s4); }
.card { width: 100%; max-width: 24rem; background: var(--surface); border: var(--bw) solid var(--border); border-radius: var(--r-box); padding: var(--s5); }
.brand { display: flex; align-items: baseline; gap: var(--s2); margin-bottom: var(--s5); }
.brand small { font-weight: 400; color: var(--muted); font-size: var(--fs-sm); }
.theme-fixed { position: fixed; top: var(--s3); right: var(--s3); }
h1 { font-size: var(--fs-xl); line-height: 1.3; font-weight: 600; margin-bottom: var(--s2); }
.lead { color: var(--muted); font-size: var(--fs-sm); margin-bottom: var(--s5); }
.lead code { background: var(--surface-2); padding: 0.1em 0.4em; border-radius: var(--r-ctl); color: var(--text); }
label { display: block; font-size: var(--fs-sm); font-weight: 500; margin-bottom: var(--s2); }
input[type=text] {
  width: 100%; min-height: 2.5rem; padding: 0 var(--s3); font: var(--fs-sm) var(--mono);
  color: var(--text); background: var(--bg); border: var(--bw) solid var(--border-strong); border-radius: var(--r-ctl);
}
input[type=text][aria-invalid=true] { border-color: var(--danger); }
.hint { color: var(--muted); font-size: var(--fs-xs); margin: var(--s2) 0 var(--s5); }
.card .btn { width: 100%; min-height: 2.5rem; font-size: var(--fs-md); }
.error {
  background: var(--danger-bg); color: var(--danger); border: var(--bw) solid var(--danger);
  border-radius: var(--r-ctl); padding: var(--s3); font-size: var(--fs-sm); margin-bottom: var(--s4);
}
`

const DASH_CSS = String.raw`
.skip { position: absolute; left: var(--s4); top: -4rem; background: var(--surface); padding: var(--s2) var(--s3); border-radius: var(--r-ctl); z-index: 30; }
.skip:focus { top: var(--s2); }

.topbar {
  position: sticky; top: 0; z-index: 20; display: flex; align-items: center; justify-content: space-between;
  gap: var(--s3); padding: var(--s2) var(--s5); min-height: 3rem; background: var(--surface); border-bottom: var(--bw) solid var(--border);
}
.brand { display: flex; align-items: baseline; gap: var(--s2); }
.brand small { font-weight: 400; color: var(--muted); font-size: var(--fs-sm); }
.top-actions { display: flex; align-items: center; gap: var(--s3); }
.top-actions form { margin: 0; }

.banner { padding: var(--s2) var(--s5); background: var(--danger-bg); color: var(--danger); border-bottom: var(--bw) solid var(--danger); font-size: var(--fs-sm); font-weight: 500; }
.banner a { color: inherit; font-weight: 600; }

.shell { max-width: 76rem; margin: 0 auto; padding: var(--s5); display: grid; gap: var(--s5); grid-template-columns: 11rem minmax(0, 1fr); align-items: start; }
.nav { position: sticky; top: 4.5rem; display: flex; flex-direction: column; gap: 2px; }
.nav a {
  display: flex; justify-content: space-between; align-items: center; gap: var(--s2); padding: var(--s1) var(--s3); min-height: 2rem;
  border-radius: var(--r-ctl); color: var(--muted); text-decoration: none; font-size: var(--fs-sm); font-weight: 500;
}
.nav a:hover { background: var(--surface-2); color: var(--text); }
.nav .count { min-width: 1.25rem; padding: 0 0.375rem; text-align: center; border-radius: var(--r-ctl); font-size: var(--fs-xs); line-height: 1.25rem; font-variant-numeric: tabular-nums; background: var(--neutral-bg); color: var(--muted); }
.nav .count.hot { background: var(--accent-solid); color: #fff; }
.nav .count:empty { display: none; }

main { display: flex; flex-direction: column; gap: var(--s6); min-width: 0; }
section { scroll-margin-top: 5rem; min-width: 0; }
.sec-head { display: flex; align-items: baseline; gap: var(--s3); margin-bottom: var(--s3); flex-wrap: wrap; }
.grow { flex: 1; }
h2 { font-size: var(--fs-lg); font-weight: 600; }
h3.sub { font-size: var(--fs-xs); color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; margin: var(--s5) 0 var(--s2); }
.sec-note { color: var(--muted); font-size: var(--fs-sm); }

.panel { background: var(--surface); border: var(--bw) solid var(--border); border-radius: var(--r-box); overflow: hidden; }
.empty { padding: var(--s5); color: var(--muted); font-size: var(--fs-sm); text-align: center; }
.empty strong { display: block; color: var(--text); font-weight: 500; margin-bottom: 2px; }

/* Decisions: a quiet empty panel; when something waits it gets the accent border and rows of work. */
#sec-decisions[data-active=true] > .panel { border-color: var(--accent); }
#sec-decisions[data-active=true] > .sec-head h2 { color: var(--accent); }
#sec-decisions h3.sub { margin: 0; padding: var(--s2) var(--s4); background: var(--surface-2); }
.stack > .card { border-top: var(--bw) solid var(--border); }
#sec-decisions h3.sub + .stack > .card:first-child { border-top: 0; }
#sec-decisions .stack:not(:empty) + h3.sub { border-top: var(--bw) solid var(--border); }
.card { padding: var(--s4); display: grid; gap: var(--s3); }
.card-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2) var(--s3); }
.card-head h3 { font-size: var(--fs-lg); font-weight: 600; }
.card-head .spacer { flex: 1; }
.left { font-size: var(--fs-sm); color: var(--muted); font-variant-numeric: tabular-nums; }
.consent-body { display: grid; gap: var(--s4); grid-template-columns: minmax(0, 1fr) auto; align-items: stretch; }
.kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--s1) var(--s4); font-size: var(--fs-sm); align-content: start; }
.kv dt { color: var(--muted); }
.kv dd { overflow-wrap: anywhere; }
.codebox { border: var(--bw) solid var(--border-strong); border-radius: var(--r-ctl); padding: var(--s3) var(--s5); text-align: center; background: var(--surface-2); min-width: 14rem; display: flex; flex-direction: column; justify-content: center; gap: var(--s1); }
.codebox .lbl { font-size: var(--fs-xs); font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.codebox .code { font: 600 1.75rem/1.2 var(--mono); letter-spacing: 0.16em; padding-left: 0.16em; color: var(--text); user-select: all; }
.codebox .hint { font-size: var(--fs-xs); color: var(--muted); }
.actions { display: flex; flex-wrap: wrap; gap: var(--s2); align-items: center; }
.actions .muted { margin-left: auto; }
.summary { overflow-wrap: anywhere; }
.conseq { display: flex; flex-wrap: wrap; gap: var(--s2); align-items: center; }
.paths { margin-top: var(--s2); padding-left: var(--s4); font: var(--fs-xs)/1.6 var(--mono); color: var(--muted); overflow-wrap: anywhere; }
.muted { color: var(--muted); font-size: var(--fs-xs); }
.tool { font: 600 var(--fs-md)/1.4 var(--mono); overflow-wrap: anywhere; }

/* Tables: flush inside the panel border, so their corners are the panel's radius minus the border. */
.table-wrap { position: relative; overflow-x: auto; border-radius: var(--r-box-inner); }
table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); min-width: 36rem; }
th, td { white-space: nowrap; padding: var(--s2) var(--s4); text-align: left; vertical-align: middle; border-bottom: var(--bw) solid var(--border); }
thead th { font-size: var(--fs-xs); text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600; background: var(--surface-2); white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover { background: var(--surface-2); }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.nowrap { white-space: nowrap; }
td.trunc { max-width: 16rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
td.trunc.wide { max-width: 22rem; }
.cell-sub { display: block; color: var(--muted); font-size: var(--fs-xs); overflow: hidden; text-overflow: ellipsis; }
td.act, th.act { text-align: right; width: 1%; white-space: nowrap; }
time { font-variant-numeric: tabular-nums; }

/* Workspaces */
.ws-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 22rem), 1fr)); gap: var(--s4); }
.ws { padding: var(--s4); display: flex; flex-direction: column; gap: var(--s2); }
.ws h3 { font-size: var(--fs-md); font-weight: 600; overflow-wrap: anywhere; }
.ws .path { font: var(--fs-xs) var(--mono); color: var(--muted); overflow-wrap: anywhere; }
.ws .focus { font-weight: 500; }
.ws .note { font-size: var(--fs-sm); color: var(--muted); border-left: 2px solid var(--border-strong); padding-left: var(--s3); overflow-wrap: anywhere; white-space: pre-wrap; }
.ws progress { width: 100%; height: 0.25rem; appearance: none; border: 0; border-radius: 2px; background: var(--neutral-bg); color: var(--accent-solid); overflow: hidden; }
.ws progress::-webkit-progress-bar { background: var(--neutral-bg); }
.ws progress::-webkit-progress-value { background: var(--accent-solid); }
.ws progress::-moz-progress-bar { background: var(--accent-solid); }
.ws details summary { cursor: pointer; font-size: var(--fs-sm); color: var(--muted); }
.ws ol { margin: var(--s2) 0 0; padding-left: 0; list-style: none; display: grid; gap: var(--s1); font-size: var(--fs-sm); }
.ws li { display: flex; gap: var(--s2); align-items: baseline; }
.ws li .badge { flex: none; }
.ws .foot { margin-top: auto; padding-top: var(--s2); }

dialog { border: var(--bw) solid var(--border-strong); border-radius: var(--r-dialog); background: var(--surface); color: var(--text); padding: var(--s5); width: min(26rem, calc(100vw - 2rem)); }
dialog::backdrop { background: rgb(0 0 0 / 0.5); }
dialog h2 { margin-bottom: var(--s2); }
dialog p { color: var(--muted); font-size: var(--fs-sm); margin-bottom: var(--s5); overflow-wrap: anywhere; }
.dialog-actions { display: flex; justify-content: flex-end; gap: var(--s2); }

.toast { position: fixed; left: 50%; bottom: var(--s5); transform: translateX(-50%); z-index: 40; max-width: calc(100vw - 2rem); padding: var(--s2) var(--s4); border-radius: var(--r-ctl); background: var(--text); color: var(--bg); font-size: var(--fs-sm); font-weight: 500; }
.toast.err { background: var(--danger-solid); color: #fff; }
.ctl-grid { display: grid; gap: var(--s4); padding: var(--s4); }
.ctl-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s3); }
.ctl-row label { display: inline-flex; align-items: center; gap: var(--s2); font-size: var(--fs-sm); margin: 0; }
.ctl-row select { min-height: 2rem; padding: 0 var(--s2); font: var(--fs-sm) var(--sans); color: var(--text); background: var(--bg); border: var(--bw) solid var(--border-strong); border-radius: var(--r-ctl); }
.tool-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: var(--s2); }
.tool-chk { display: flex; align-items: center; gap: var(--s2); font-size: var(--fs-sm); padding: var(--s1) var(--s2); border: var(--bw) solid var(--border); border-radius: var(--r-ctl); background: var(--bg); }
.metrics-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: var(--s3); margin-bottom: var(--s4); }
.metric-card { background: var(--surface); border: var(--bw) solid var(--border); border-radius: var(--r-box); padding: var(--s3); }
.metric-card .lbl { font-size: var(--fs-xs); color: var(--muted); }
.metric-card .val { font-size: var(--fs-lg); font-weight: 600; font-variant-numeric: tabular-nums; }
.rules-box { width: 100%; min-height: 10rem; padding: var(--s3); font: var(--fs-sm) var(--mono); color: var(--text); background: var(--bg); border: var(--bw) solid var(--border-strong); border-radius: var(--r-ctl); resize: vertical; }
.rules-pre { margin-top: var(--s2); padding: var(--s3); font: var(--fs-xs) var(--mono); background: var(--bg); border: var(--bw) solid var(--border); border-radius: var(--r-ctl); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 12rem; overflow: auto; }

@media (max-width: 56rem) {
  .shell { grid-template-columns: minmax(0, 1fr); padding: var(--s4); gap: var(--s4); }
  .nav { position: sticky; top: 3rem; z-index: 10; flex-direction: row; overflow-x: auto; background: var(--bg); padding: var(--s2) var(--s4); margin: 0 calc(var(--s4) * -1); border-bottom: var(--bw) solid var(--border); }
  .nav a { flex: none; }
  .topbar { padding: var(--s2) var(--s4); }
  section { scroll-margin-top: 7rem; }
}
@media (max-width: 40rem) {
  .consent-body { grid-template-columns: minmax(0, 1fr); }
  .codebox { min-width: 0; }
  .brand small, #updated { display: none; }
  .actions .btn { flex: 1; }
  .actions .muted { flex-basis: 100%; margin-left: 0; }
  .kv { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .kv dd { margin-bottom: var(--s2); }
}
`

/**
 * The dashboard script. Written without backticks or `${` so it can live in a String.raw literal.
 * Rules it follows: data only ever reaches the DOM via textContent/Text nodes; no data goes into
 * href/src/style/on* attributes; every POST carries the CSRF header.
 */
const DASH_JS = String.raw`
'use strict';
var boot = JSON.parse(document.getElementById('boot').textContent);
var csrf = document.querySelector('input[name="_csrf"]').value;
var skew = 0;
var last = null;
var firstRender = true;
var seen = {};

function $(sel) { return document.querySelector(sel); }
function h(tag, attrs) {
  var e = document.createElement(tag);
  if (attrs) for (var k in attrs) {
    var v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (var i = 2; i < arguments.length; i++) {
    var kids = [].concat(arguments[i]);
    for (var j = 0; j < kids.length; j++) if (kids[j] != null && kids[j] !== false) e.append(kids[j]);
  }
  return e;
}
function now() { return Date.now() + skew; }
function pad(n) { return n < 10 ? '0' + n : String(n); }

function rel(ts) {
  var s = Math.max(0, Math.round((now() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return s + 's ago';
  var m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  var hr = Math.floor(m / 60);
  if (hr < 48) return hr + 'h ago';
  return Math.floor(hr / 24) + 'd ago';
}
function left(ts) {
  var s = Math.round((ts - now()) / 1000);
  if (s <= 0) return 'expired';
  var m = Math.floor(s / 60);
  if (m >= 60) return 'expires in ' + Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  return 'expires in ' + (m > 0 ? m + 'm ' + pad(s % 60) + 's' : s + 's');
}
function dur(ms) {
  if (ms < 1000) return ms + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
  return Math.floor(ms / 60000) + 'm ' + pad(Math.round((ms % 60000) / 1000)) + 's';
}
function fmtKind(kind, ts) {
  return kind === 'left' ? left(ts) : kind === 'dur' ? dur(Math.max(0, now() - ts)) : rel(ts);
}
function stamp(ts, kind) {
  if (!isFinite(ts)) return h('span', { class: 'muted' }, 'unknown');
  var d = new Date(ts);
  var t = h('time', { datetime: d.toISOString(), title: d.toLocaleString(), 'data-ts': ts, 'data-kind': kind });
  t.textContent = fmtKind(kind, ts);
  return t;
}
function tick() {
  var ts = document.querySelectorAll('time[data-ts]');
  for (var i = 0; i < ts.length; i++) {
    var n = Number(ts[i].dataset.ts);
    var txt = fmtKind(ts[i].dataset.kind, n);
    if (ts[i].textContent !== txt) ts[i].textContent = txt;
  }
}
function badge(text, kind, title) {
  return h('span', { class: 'badge ' + (kind || ''), title: title }, text);
}
function dash() { return h('span', { class: 'muted' }, '—'); }
function base(p) { var parts = String(p).split(/[\\/]/).filter(Boolean); return parts.length ? parts[parts.length - 1] : String(p); }
function short(id) { return String(id || '').slice(0, 8); }
function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; }

var toastTimer;
function toast(msg, isErr) {
  var t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.hidden = true; }, 5000);
}

/* Keyed, in-place list update: unchanged rows keep their DOM node (and focus); changed rows are swapped. */
function reconcile(parent, items, key, build, sigOf) {
  var old = {};
  for (var c = parent.firstElementChild; c; c = c.nextElementSibling) old[c.dataset.key] = c;
  var prev = null;
  items.forEach(function (it) {
    var k = String(key(it));
    var sig = JSON.stringify(sigOf ? sigOf(it) : it);
    var node = old[k];
    delete old[k];
    if (!node || node.dataset.sig !== sig) {
      var fresh = build(it);
      fresh.dataset.key = k;
      fresh.dataset.sig = sig;
      var fid = node && node.contains(document.activeElement) && document.activeElement.dataset.fid;
      if (node) node.replaceWith(fresh);
      node = fresh;
      if (fid) { var f = node.querySelector('[data-fid="' + fid + '"]'); if (f) f.focus(); }
    }
    var ref = prev ? prev.nextElementSibling : parent.firstElementChild;
    if (node !== ref) parent.insertBefore(node, ref);
    prev = node;
  });
  for (var rest in old) old[rest].remove();
}

/* ---- confirm dialog (native <dialog>) ---- */
var dlg = $('#confirm');
var dlgResolve = null;
function confirmAction(title, body, okLabel) {
  $('#cf-title').textContent = title;
  $('#cf-body').textContent = body;
  $('#cf-ok').textContent = okLabel;
  return new Promise(function (resolve) {
    dlgResolve = resolve;
    dlg.showModal();
  });
}
dlg.addEventListener('close', function () {
  if (dlgResolve) dlgResolve(dlg.returnValue === 'ok');
  dlgResolve = null;
  dlg.returnValue = '';
});

/* ---- actions ---- */
function errText(status, code) {
  if (status === 403) return 'Your session or page token expired. Reload the page.';
  if (status === 404) return 'That item is already resolved or no longer exists.';
  if (status === 409) return 'That item is no longer pending (' + String(code || 'conflict').toLowerCase() + ').';
  return 'Request failed (' + status + ').';
}
function act(btn, path, body, okMsg) {
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  return fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body || {}),
  }).then(function (r) {
    if (!r.ok) {
      return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(errText(r.status, j.error)); });
    }
    toast(okMsg);
    return poll();
  }).catch(function (e) {
    toast(e instanceof TypeError ? 'Could not reach the harness. Nothing was changed.' : e.message, true);
  }).then(function () {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
  });
}
function actBtn(label, cls, fid, handler) {
  return h('button', { type: 'button', class: 'btn ' + cls, 'data-fid': fid, onclick: function (ev) { handler(ev.currentTarget); } }, label);
}

/* ---- builders ---- */
function buildConsent(c) {
  var decide = function (decision, okMsg) {
    return function (btn) {
      var card = btn.closest('.card');
      card.querySelectorAll('button').forEach(function (b) { if (b !== btn) b.disabled = true; });
      act(btn, '/api/oauth/consent', { tx_id: c.txId, decision: decision }, okMsg).then(function () {
        card.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
      });
    };
  };
  return h('article', { class: 'card', 'aria-label': 'Connection request from ' + c.clientName },
    h('div', { class: 'card-head' },
      h('h3', null, c.clientName),
      c.selfRegistered
        ? badge('Self-registered, name not verified', 'warn', 'Anyone can register a client with any name')
        : badge('Configured client', 'plain'),
      h('span', { class: 'spacer' }),
      h('span', { class: 'left' }, stamp(c.expiresAt, 'left'))),
    h('div', { class: 'consent-body' },
      h('dl', { class: 'kv' },
        h('dt', null, 'Sends the code to'), h('dd', { class: 'mono' }, c.redirectUri),
        h('dt', null, 'Scope'), h('dd', { class: 'mono' }, c.scope),
        h('dt', null, 'Client ID'), h('dd', { class: 'mono' }, c.clientId),
        h('dt', null, 'Requested'), h('dd', null, stamp(c.createdAt, 'rel'))),
      h('div', { class: 'codebox' },
        h('span', { class: 'lbl' }, 'Match code'),
        h('output', { class: 'code', 'aria-label': 'Match code ' + String(c.matchCode).split('').join(' ') }, c.matchCode),
        h('span', { class: 'hint' }, 'Approve only if it is identical to the code on the page that asked to connect.'))),
    h('div', { class: 'actions' },
      actBtn('Approve connection', 'btn-primary', 'approve', decide('approve', 'Connection approved')),
      actBtn('Deny', '', 'deny', decide('deny', 'Connection denied'))));
}

var CATEGORY_KIND = { read: '', write: 'warn', delete: 'danger', exec: 'warn', network: 'warn', secret: 'danger', system: 'danger' };
function buildApproval(a) {
  var cq = {};
  try { cq = JSON.parse(a.consequences_json || '{}') || {}; } catch (e) { cq = {}; }
  var paths = Array.isArray(cq.affectedPaths) ? cq.affectedPaths : [];
  var tierKind = a.tier === 'T3' ? 'danger' : a.tier === 'T2' ? 'warn' : '';
  var decide = function (action, okMsg) {
    return function (btn) {
      var card = btn.closest('.card');
      card.querySelectorAll('button').forEach(function (b) { if (b !== btn) b.disabled = true; });
      act(btn, '/api/approvals/' + encodeURIComponent(a.approval_id) + '/' + action, {}, okMsg).then(function () {
        card.querySelectorAll('button').forEach(function (b) { b.disabled = false; });
      });
    };
  };
  return h('article', { class: 'card', 'aria-label': 'Approval request for ' + a.tool_name },
    h('div', { class: 'card-head' },
      badge('Tier ' + a.tier, tierKind, 'Policy tier'),
      h('h3', { class: 'tool' }, a.tool_name),
      h('span', { class: 'spacer' }),
      h('span', { class: 'left' }, stamp(a.expires_at, 'left'))),
    h('p', { class: 'summary' }, a.summary),
    (cq.category || paths.length || cq.reversible === false) ? h('div', null,
      h('div', { class: 'conseq' },
        cq.category ? badge(String(cq.category), CATEGORY_KIND[cq.category] || '', 'Consequence category') : null,
        cq.reversible === false ? badge('Not reversible', 'danger') : cq.reversible === true ? badge('Reversible', 'ok') : null,
        paths.length ? h('span', { class: 'muted' }, paths.length + (paths.length === 1 ? ' path affected' : ' paths affected')) : null),
      paths.length ? h('ul', { class: 'paths' },
        paths.slice(0, 5).map(function (p) { return h('li', null, String(p)); }),
        paths.length > 5 ? h('li', null, '+' + (paths.length - 5) + ' more') : null) : null) : null,
    h('div', { class: 'actions' },
      actBtn('Approve once', 'btn-primary', 'approve', decide('approve', 'Approved for this call')),
      actBtn('Deny', '', 'deny', decide('deny', 'Denied')),
      h('span', { class: 'muted' }, 'Requested ', stamp(a.created_at, 'rel'))));
}

function familyLabel(f) { return (f.client_name || f.client_id) + (f.subject ? ' · ' + f.subject : ''); }

function buildFamily(f) {
  return h('tr', null,
    h('td', { class: 'trunc' }, f.subject || h('span', { class: 'muted' }, 'unknown')),
    h('td', null, f.client_name || f.client_id, h('span', { class: 'cell-sub mono' }, f.client_id)),
    h('td', { class: 'nowrap' }, stamp(f.created_at, 'rel')),
    h('td', { class: 'nowrap' }, f.last_seen_at ? stamp(f.last_seen_at, 'rel') : h('span', { class: 'muted' }, 'never connected')),
    h('td', { class: 'num' }, String(f.open_sessions)),
    h('td', { class: 'act' }, actBtn('Revoke', 'btn-quiet-danger', 'revoke', function (btn) {
      confirmAction('Revoke this connection?',
        familyLabel(f) + ' loses access immediately: its tokens are invalidated and it must be approved again to reconnect.',
        'Revoke access').then(function (ok) {
        if (ok) act(btn, '/api/families/' + encodeURIComponent(f.family_id) + '/revoke', {}, 'Connection revoked');
      });
    })));
}

function buildSession(s) {
  var f = (last.families || []).filter(function (x) { return x.family_id === s.family_id; })[0];
  return h('tr', null,
    h('td', { class: 'mono nowrap' }, short(s.session_id)),
    h('td', { class: 'trunc' }, f ? familyLabel(f) : h('span', { class: 'muted' }, 'unknown grant')),
    h('td', { class: 'trunc wide mono', title: s.cwd }, s.cwd),
    h('td', { class: 'nowrap' }, stamp(s.created_at, 'rel')),
    h('td', { class: 'nowrap' }, stamp(s.last_seen_at, 'rel')));
}

var OUTCOME_KIND = { ok: 'ok', error: 'danger', running: 'info', cancelled: '', interrupted: 'warn' };
function buildCall(c) {
  var running = c.outcome === 'running' || c.ended_at == null;
  return h('tr', null,
    h('td', { class: 'mono' }, c.tool_name),
    h('td', null, badge(c.outcome, OUTCOME_KIND[c.outcome] || '')),
    h('td', { class: 'mono' }, c.error_code ? c.error_code : dash()),
    h('td', { class: 'num' }, running ? dash() : dur(c.ended_at - c.started_at)),
    h('td', { class: 'nowrap' }, stamp(c.started_at, 'rel')));
}

function auditKind(o) {
  o = String(o).toLowerCase();
  if (/(den|fail|error|revok|block|reject|expire|invalid)/.test(o)) return 'danger';
  if (/^(ok|approved|allow|success|granted|consumed)/.test(o)) return 'ok';
  return '';
}
function buildAudit(a) {
  var detail = a.detail_json ? String(a.detail_json) : '';
  return h('tr', null,
    h('td', { class: 'nowrap' }, stamp(a.ts, 'rel')),
    h('td', null, a.actor),
    h('td', { class: 'mono' }, a.action),
    h('td', { class: 'trunc mono', title: a.target || '' }, a.target || dash()),
    h('td', null, badge(a.outcome, auditKind(a.outcome))),
    h('td', { class: 'trunc wide mono', title: detail }, detail ? clip(detail, 120) : dash()));
}

function jobBadge(j) {
  if (j.status === 'running') return badge('running', 'info');
  if (j.status === 'exited') return badge('exited ' + j.exitCode, j.exitCode === 0 ? 'ok' : 'danger');
  if (j.status === 'killed') return badge('killed', 'warn');
  if (j.status === 'timeout') return badge('timeout', 'warn');
  return badge(j.status, 'danger');
}
function buildJob(j) {
  var running = j.status === 'running';
  return h('tr', null,
    h('td', null, jobBadge(j)),
    h('td', { class: 'trunc wide mono', title: j.commandPreview }, j.commandPreview,
      h('span', { class: 'cell-sub', title: j.cwd }, j.shell + ' in ' + clip(j.cwd, 60))),
    h('td', { class: 'nowrap' }, stamp(j.startedAt, 'rel')),
    h('td', { class: 'num' }, running ? stamp(j.startedAt, 'dur') : dur((j.endedAt || j.startedAt) - j.startedAt)),
    h('td', { class: 'act' }, running ? actBtn('Kill', 'btn-quiet-danger', 'kill', function (btn) {
      confirmAction('Kill this job?', 'Terminates "' + clip(j.commandPreview, 80) + '" and its whole process tree. Unsaved output may be lost.', 'Kill job')
        .then(function (ok) { if (ok) act(btn, '/api/jobs/' + encodeURIComponent(j.jobId) + '/kill', {}, 'Job killed'); });
    }) : null));
}

function buildWorkspace(w) {
  var steps = w.steps || [];
  var done = steps.filter(function (s) { return /^(done|complete)/i.test(s.status); }).length;
  var by = [w.client_name || w.client_id, w.subject].filter(Boolean).join(' · ');
  return h('article', { class: 'panel ws', 'aria-label': 'Workspace ' + base(w.workspace) },
    h('h3', null, base(w.workspace)),
    h('p', { class: 'path', title: w.workspace }, w.workspace),
    w.focus ? h('p', { class: 'focus' }, w.focus) : null,
    w.note ? h('p', { class: 'note' }, w.note) : null,
    steps.length ? h('div', null,
      h('p', { class: 'muted' }, done + ' of ' + steps.length + ' steps done'),
      h('progress', { max: steps.length, value: done, 'aria-label': 'Steps done' }),
      h('details', null, h('summary', null, 'Show steps'),
        h('ol', null, steps.map(function (s) {
          var d = /^(done|complete)/i.test(s.status);
          return h('li', null, badge(s.status || 'pending', d ? 'ok' : /progress|active/i.test(s.status) ? 'info' : '', 'Step status'), s.title);
        })))) : h('p', { class: 'muted' }, 'No plan steps recorded.'),
    h('p', { class: 'muted foot' }, 'Updated ', stamp(w.updated_at, 'rel'), by ? ' by ' + by : ''));
}

/* ---- render ---- */
function setCount(id, n, hot) {
  var el = $('#n-' + id);
  el.textContent = n > 0 ? String(n) : '';
  el.classList.toggle('hot', !!hot && n > 0);
}
function toggle(emptyId, tableId, n) {
  $(emptyId).hidden = n > 0;
  $(tableId).hidden = n === 0;
}
function announce(s) {
  var fresh = [];
  s.pendingConsents.forEach(function (c) { if (!seen['c' + c.txId]) { seen['c' + c.txId] = 1; fresh.push('connection request from ' + c.clientName); } });
  s.pendingApprovals.forEach(function (a) { if (!seen['a' + a.approval_id]) { seen['a' + a.approval_id] = 1; fresh.push('approval request for ' + a.tool_name); } });
  if (!firstRender && fresh.length) $('#announce').textContent = 'New: ' + fresh.join('; ') + '.';
}

function render(s) {
  announce(s);
  var nDecide = s.pendingConsents.length + s.pendingApprovals.length;
  $('#sec-decisions').dataset.active = nDecide > 0 ? 'true' : 'false';
  document.title = (nDecide > 0 ? '(' + nDecide + ') ' : '') + 'mcph admin';
  $('#consents-h').hidden = s.pendingConsents.length === 0;
  $('#approvals-h').hidden = s.pendingApprovals.length === 0;
  $('#decisions-empty').hidden = nDecide > 0;
  reconcile($('#consents'), s.pendingConsents, function (c) { return c.txId; }, buildConsent);
  reconcile($('#approvals'), s.pendingApprovals, function (a) { return a.approval_id; }, buildApproval);

  reconcile($('#families'), s.families, function (f) { return f.family_id; }, buildFamily);
  toggle('#families-empty', '#families-wrap', s.families.length);
  reconcile($('#sessions'), s.sessions, function (x) { return x.session_id; }, buildSession,
    function (x) { return [x, last && last.families.length]; });
  toggle('#sessions-empty', '#sessions-wrap', s.sessions.length);

  reconcile($('#calls'), s.recentCalls, function (c) { return c.call_id; }, buildCall);
  toggle('#calls-empty', '#calls-wrap', s.recentCalls.length);
  reconcile($('#audit'), s.recentAudit, function (a) { return a.audit_id; }, buildAudit);
  toggle('#audit-empty', '#audit-wrap', s.recentAudit.length);

  var jobs = s.jobs.slice().sort(function (a, b) {
    return (b.status === 'running') - (a.status === 'running') || b.startedAt - a.startedAt;
  }).slice(0, 25);
  var running = s.jobs.filter(function (j) { return j.status === 'running'; }).length;
  reconcile($('#jobs'), jobs, function (j) { return j.jobId; }, buildJob, function (j) {
    return [j.jobId, j.status, j.exitCode, j.endedAt, j.commandPreview, j.cwd, j.shell];
  });
  toggle('#jobs-empty', '#jobs-wrap', jobs.length);
  $('#kill-all').hidden = running === 0;
  $('#jobs-note').textContent = running + ' running';

  reconcile($('#workspaces'), s.handoffs, function (w) { return w.workspace; }, buildWorkspace);
  $('#workspaces-empty').hidden = s.handoffs.length > 0;

  var st = s.settings;
  var secCtl = $('#sec-controls');
  if (secCtl) {
    secCtl.hidden = !st;
    if (st) {
      var pauseBtn = $('#pause-btn');
      var pauseBadge = $('#pause-badge');
      pauseBtn.textContent = st.paused ? 'Resume all tools' : 'Pause all tools';
      pauseBtn.className = st.paused ? 'btn btn-primary' : 'btn btn-danger';
      pauseBadge.textContent = st.paused ? 'Paused' : 'Active';
      pauseBadge.className = st.paused ? 'badge danger' : 'badge ok';
      if (document.activeElement !== $('#set-policy')) $('#set-policy').value = st.policyMode || 'turbo';
      if (document.activeElement !== $('#set-profile')) $('#set-profile').value = st.toolProfile || 'full';
      $('#set-codemode').checked = !!st.enableCodeMode;
      if (document.activeElement !== $('#set-compact')) $('#set-compact').value = st.outputCompaction || 'off';
      $('#set-drift').checked = !!st.driftNudges;
      reconcile($('#tool-toggles'), st.tools || [], function (t) { return t.name; }, function (t) {
        var disabled = (st.disabledTools || []).indexOf(t.name) >= 0;
        var cb = h('input', { type: 'checkbox', 'data-tool': t.name });
        cb.checked = !disabled;
        cb.addEventListener('change', function () {
          var next = (st.disabledTools || []).filter(function (x) { return x !== t.name; });
          if (!cb.checked) next.push(t.name);
          act(cb, '/api/settings', { disabledTools: next }, t.name + (cb.checked ? ' enabled' : ' disabled'));
        });
        return h('label', { class: 'tool-chk' }, cb, h('span', { class: 'mono' }, t.name));
      });
    }
  }

  var mt = s.metrics;
  var strip = $('#metrics-strip');
  if (strip) {
    strip.hidden = !mt;
    if (mt) {
      $('#m-calls').textContent = String(mt.totalCalls || 0);
      $('#m-saved').textContent = String(mt.bytesSaved || 0) + ' B';
      $('#m-spill').textContent = String(mt.spillBytes || 0) + ' B (' + String(mt.spillFiles || 0) + ')';
      $('#m-cm').textContent = String(mt.avgInnerCallsPerCodeMode || 0) + ' / run';
    }
  }

  var rl = s.rules;
  var secRules = $('#sec-rules');
  if (secRules) {
    secRules.hidden = !rl;
    if (rl) {
      var ed = $('#rules-editor');
      if (firstRender || (document.activeElement !== ed && !ed.dataset.dirty)) {
        ed.value = rl.customRules || '';
      }
      $('#rules-global').textContent = rl.globalRules || '(none)';
      $('#rules-ws').textContent = rl.workspaceRules || '(none)';
      var sk = rl.skills || [];
      reconcile($('#skills-list'), sk, function (x) { return x.name; }, function (x) {
        return h('tr', null,
          h('td', { class: 'mono' }, x.name),
          h('td', null, x.description),
          h('td', { class: 'trunc mono', title: x.sourcePath }, x.sourcePath));
      });
      toggle('#skills-empty', '#skills-wrap', sk.length);
    }
  }

  setCount('decisions', nDecide, true);
  setCount('connections', s.families.length);
  setCount('jobs', running);
  setCount('workspaces', s.handoffs.length);
  tick();
  firstRender = false;
}

function apply(s) {
  skew = s.serverTime - Date.now();
  last = s;
  render(s);
  $('#updated').textContent = 'Updated ' + new Date().toLocaleTimeString();
}

/* ---- connection state + polling ---- */
function setStatus(kind) {
  var pill = $('#live'), banner = $('#banner');
  document.body.dataset.conn = kind;
  if (kind === 'live') { pill.textContent = 'Live'; pill.className = 'badge ok'; banner.hidden = true; return; }
  pill.className = 'badge danger';
  banner.hidden = false;
  banner.textContent = '';
  if (kind === 'signed-out') {
    pill.textContent = 'Signed out';
    banner.append('Your session ended. ', h('a', { href: '/login' }, 'Sign in again'), ' to keep managing the harness.');
  } else {
    pill.textContent = 'Offline';
    banner.append('Connection to the harness lost. Showing the last data' + (last ? ' (' + $('#updated').textContent.toLowerCase() + ')' : '') + '. Retrying every few seconds; actions are unavailable until it returns.');
  }
}
var inflight = null, timer = null;
function poll() {
  if (inflight) return inflight;
  clearTimeout(timer);
  var again = true;
  inflight = fetch('/api/state', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
    .then(function (r) {
      if (r.redirected || !(r.headers.get('content-type') || '').includes('json')) { again = false; setStatus('signed-out'); return null; }
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    })
    .then(function (s) { if (s) { apply(s); setStatus('live'); } })
    .catch(function () { setStatus('offline'); })
    .then(function () {
      inflight = null;
      if (again) timer = setTimeout(poll, document.hidden ? 10000 : 2000);
    });
  return inflight;
}

$('#kill-all').addEventListener('click', function (ev) {
  var btn = ev.currentTarget;
  confirmAction('Kill all running jobs?', 'Every running background job and its process tree is terminated.', 'Kill all jobs')
    .then(function (ok) { if (ok) act(btn, '/api/jobs/kill-all', {}, 'All jobs killed'); });
});
if ($('#pause-btn')) {
  $('#pause-btn').addEventListener('click', function (ev) {
    var btn = ev.currentTarget;
    var next = !(last && last.settings && last.settings.paused);
    act(btn, '/api/control/pause', { paused: next }, next ? 'All tools paused' : 'Tools resumed');
  });
}
if ($('#set-policy')) {
  $('#set-policy').addEventListener('change', function (ev) {
    act(ev.currentTarget, '/api/settings', { policyMode: ev.currentTarget.value }, 'Policy mode updated');
  });
}
if ($('#set-profile')) {
  $('#set-profile').addEventListener('change', function (ev) {
    act(ev.currentTarget, '/api/settings', { toolProfile: ev.currentTarget.value }, 'Tool profile updated');
  });
}
if ($('#set-codemode')) {
  $('#set-codemode').addEventListener('change', function (ev) {
    act(ev.currentTarget, '/api/settings', { enableCodeMode: ev.currentTarget.checked }, 'Code Mode updated');
  });
}
if ($('#set-compact')) {
  $('#set-compact').addEventListener('change', function (ev) {
    act(ev.currentTarget, '/api/settings', { outputCompaction: ev.currentTarget.value }, 'Output compaction updated');
  });
}
if ($('#set-drift')) {
  $('#set-drift').addEventListener('change', function (ev) {
    act(ev.currentTarget, '/api/settings', { driftNudges: ev.currentTarget.checked }, 'Drift nudges updated');
  });
}
if ($('#rules-editor')) {
  $('#rules-editor').addEventListener('input', function (ev) { ev.currentTarget.dataset.dirty = '1'; });
  $('#rules-save').addEventListener('click', function (ev) {
    var ed = $('#rules-editor');
    act(ev.currentTarget, '/api/rules', { content: ed.value }, 'mcph rules saved').then(function () { delete ed.dataset.dirty; });
  });
  $('#rules-export-md').addEventListener('click', function () {
    var blob = new Blob([$('#rules-editor').value], { type: 'text/markdown;charset=utf-8' });
    var a = h('a', { href: URL.createObjectURL(blob), download: 'mcph-rules.md' });
    a.click();
  });
  $('#rules-export-json').addEventListener('click', function () {
    var blob = new Blob([JSON.stringify({ rules: $('#rules-editor').value }, null, 2)], { type: 'application/json' });
    var a = h('a', { href: URL.createObjectURL(blob), download: 'mcph-rules.json' });
    a.click();
  });
  $('#rules-import-btn').addEventListener('click', function () { $('#rules-import-file').click(); });
  $('#rules-import-file').addEventListener('change', function (ev) {
    var f = ev.currentTarget.files && ev.currentTarget.files[0];
    if (!f) return;
    if (f.size > 262144) { toast('Import rejected: file exceeds 256 KB limit.', true); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      if (f.name.toLowerCase().endsWith('.json')) {
        try { var j = JSON.parse(text); if (typeof j.rules === 'string') text = j.rules; } catch (e) { toast('Invalid JSON rules file.', true); return; }
      }
      var ed = $('#rules-editor');
      ed.value = text;
      ed.dataset.dirty = '1';
      toast('Loaded into editor. Click Save rules to apply.');
    };
    reader.readAsText(f);
  });
}
document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });
try {
  var es = new EventSource('/api/events');
  es.onmessage = function () { poll(); };
} catch (e) { /* polling alone is enough */ }

apply(boot);
setStatus('live');
setInterval(tick, 1000);
timer = setTimeout(poll, 2000);
`

/** Pasting the whole sign-in link is fine: pull the token out of it. */
const LOGIN_JS = String.raw`
var t = document.getElementById('token');
t.addEventListener('input', function () {
  var m = t.value.match(/[?&]token=([0-9a-f]+)/i);
  if (m) t.value = m[1];
});
`

/**
 * Render the admin login HTML page.
 */
export function renderLoginPage(options: LoginPageOptions): string {
  const nonce = escapeHtml(options.nonce)
  const errorHtml = options.error
    ? `<p class="error" id="login-error" role="alert">${escapeHtml(options.error)}</p>`
    : ''
  const bootstrapValue = options.bootstrapToken ? escapeHtml(options.bootstrapToken) : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark light">
  <script nonce="${nonce}">${THEME_BOOT}</script>
  <meta name="robots" content="noindex">
  <title>Sign in - mcph admin</title>
  <link rel="icon" href="${FAVICON}">
  <style nonce="${nonce}">${BASE_CSS}${LOGIN_CSS}</style>
</head>
<body>
  <button type="button" id="theme" class="btn btn-quiet theme-fixed">Light theme</button>
  <main class="card">
    <div class="brand">${WORDMARK}<small>Admin console</small></div>
    <h1>Sign in</h1>
    <p class="lead">Run <code>npm run admin-link</code> on this PC. Open the link it prints, or paste its token below.</p>
    ${errorHtml}
    <form method="POST" action="/login">
      <input type="hidden" name="_csrf" value="${escapeHtml(options.csrfToken)}">
      <label for="token">Sign-in token</label>
      <input type="text" id="token" name="token" value="${bootstrapValue}" placeholder="Paste token or full link" autocomplete="off" autocapitalize="off" spellcheck="false" autofocus required aria-describedby="token-hint${options.error ? ' login-error' : ''}"${options.error ? ' aria-invalid="true"' : ''}>
      <p class="hint" id="token-hint">Links work once and expire after 10 minutes.</p>
      <button type="submit" class="btn btn-primary">Sign in</button>
    </form>
  </main>
  <script nonce="${nonce}">${THEME_JS}${LOGIN_JS}</script>
</body>
</html>`
}

const NAV: ReadonlyArray<readonly [string, string]> = [
  ['decisions', 'Needs your decision'],
  ['controls', 'Controls'],
  ['connections', 'Connections'],
  ['activity', 'Activity'],
  ['jobs', 'Jobs'],
  ['workspaces', 'Workspaces'],
  ['rules', 'Rules & Skills'],
]

const th = (label: string, cls = '') =>
  `<th scope="col"${cls ? ` class="${cls}"` : ''}>${label}</th>`

/** A titled table that starts hidden; the client toggles it against its empty-state message. */
function tableBlock(id: string, caption: string, heads: string, empty: string): string {
  return `<div class="panel">
        <p class="empty" id="${id}-empty"><strong>No ${escapeHtml(caption.toLowerCase())} yet</strong>${escapeHtml(empty)}</p>
        <div class="table-wrap" id="${id}-wrap" role="region" aria-label="${escapeHtml(caption)}" tabindex="0" hidden>
          <table>
            <caption class="sr-only">${escapeHtml(caption)}</caption>
            <thead><tr>${heads}</tr></thead>
            <tbody id="${id}"></tbody>
          </table>
        </div>
      </div>`
}

/**
 * Render the admin dashboard HTML page.
 */
export function renderDashboardPage(options: DashboardPageOptions): string {
  const csrf = escapeHtml(options.csrfToken)
  const nonce = escapeHtml(options.nonce)
  const nav = NAV.map(
    ([id, label]) =>
      `<a href="#sec-${id}">${escapeHtml(label)}<span class="count" id="n-${id}"></span></a>`,
  ).join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark light">
  <script nonce="${nonce}">${THEME_BOOT}</script>
  <meta name="robots" content="noindex">
  <title>mcph admin</title>
  <link rel="icon" href="${FAVICON}">
  <style nonce="${nonce}">${BASE_CSS}${DASH_CSS}</style>
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="topbar">
    <div class="brand">${WORDMARK}<small>Admin console</small></div>
    <div class="top-actions">
      <span id="updated" class="muted"></span>
      <span id="live" class="badge" role="status">Connecting</span>
      <button type="button" id="theme" class="btn btn-quiet">Light theme</button>
      <form method="POST" action="/logout">
        <input type="hidden" name="_csrf" value="${csrf}">
        <button type="submit" class="btn btn-quiet">Sign out</button>
      </form>
    </div>
  </header>
  <div id="banner" class="banner" role="alert" hidden></div>
  <div class="shell">
    <nav class="nav" aria-label="Sections">${nav}</nav>
    <main id="main">
      <section id="sec-decisions" data-active="false" aria-labelledby="h-decisions">
        <div class="sec-head"><h2 id="h-decisions">Needs your decision</h2><span class="sec-note">Nothing is approved until you say so.</span></div>
        <div class="panel">
          <p class="empty" id="decisions-empty"><strong>Nothing is waiting for you.</strong>New connection requests and held tool calls appear here the moment they arrive.</p>
          <div class="body">
            <h3 class="sub" id="consents-h" hidden>Connection requests</h3>
            <div id="consents" class="stack"></div>
            <h3 class="sub" id="approvals-h" hidden>Policy approvals</h3>
            <div id="approvals" class="stack"></div>
          </div>
        </div>
      </section>

      <section id="sec-controls" aria-labelledby="h-controls" hidden>
        <div class="sec-head"><h2 id="h-controls">Controls</h2><span class="sec-note">Changes apply immediately and persist to mcph.config.json.</span><span class="grow"></span><span id="pause-badge" class="badge ok">Active</span><button type="button" class="btn btn-danger" id="pause-btn">Pause all tools</button></div>
        <div class="panel ctl-grid">
          <div class="ctl-row">
            <label>Policy mode <select id="set-policy"><option value="turbo">turbo</option><option value="strict">strict</option></select></label>
            <label>Tool profile <select id="set-profile"><option value="full">full</option><option value="coding">coding</option><option value="web">web</option></select></label>
            <label>Output compaction <select id="set-compact"><option value="off">off</option><option value="on">on</option></select></label>
            <label><input type="checkbox" id="set-codemode"> Code Mode</label>
            <label><input type="checkbox" id="set-drift"> Drift nudges</label>
          </div>
          <div class="tool-grid" id="tool-toggles"></div>
        </div>
      </section>

      <section id="sec-connections" aria-labelledby="h-connections">
        <div class="sec-head"><h2 id="h-connections">Connections</h2><span class="sec-note">One grant per connected account. Revoking cuts it off immediately.</span></div>
        ${tableBlock('families', 'Active grants', [th('Account'), th('Client'), th('Connected'), th('Last activity'), th('Sessions', 'num'), th('<span class="sr-only">Actions</span>', 'act')].join(''), 'Accounts that connect through OAuth will be listed here.')}
        <h3 class="sub">Active MCP sessions</h3>
        ${tableBlock('sessions', 'Active sessions', [th('Session'), th('Grant'), th('Working directory'), th('Started'), th('Last seen')].join(''), 'Open MCP sessions will be listed here.')}
      </section>

      <section id="sec-activity" aria-labelledby="h-activity">
        <div class="sec-head"><h2 id="h-activity">Activity</h2><span class="sec-note">Most recent first.</span><span class="grow"></span><a class="btn" href="/api/audit/export?format=json">Export JSON</a><a class="btn" href="/api/audit/export?format=csv">Export CSV</a></div>
        <div class="metrics-strip" id="metrics-strip" hidden>
          <div class="metric-card"><div class="lbl">Total calls</div><div class="val" id="m-calls">0</div></div>
          <div class="metric-card"><div class="lbl">Compaction saved</div><div class="val" id="m-saved">0 B</div></div>
          <div class="metric-card"><div class="lbl">Spill storage</div><div class="val" id="m-spill">0 B</div></div>
          <div class="metric-card"><div class="lbl">Avg inner calls</div><div class="val" id="m-cm">0</div></div>
        </div>
        <h3 class="sub">Tool calls</h3>
        ${tableBlock('calls', 'Recent tool calls', [th('Tool'), th('Outcome'), th('Error code'), th('Duration', 'num'), th('Started')].join(''), 'Calls made by connected clients will be listed here.')}
        <h3 class="sub">Audit log</h3>
        ${tableBlock('audit', 'Audit log entries', [th('When'), th('Actor'), th('Action'), th('Target'), th('Outcome'), th('Detail')].join(''), 'Security-relevant events (approvals, revocations, sign-ins) will be listed here.')}
      </section>

      <section id="sec-jobs" aria-labelledby="h-jobs">
        <div class="sec-head"><h2 id="h-jobs">Jobs</h2><span class="sec-note" id="jobs-note"></span><span class="grow"></span><button type="button" class="btn btn-quiet-danger" id="kill-all" hidden>Kill all running</button></div>
        ${tableBlock('jobs', 'Background jobs', [th('Status'), th('Command'), th('Started'), th('Runtime', 'num'), th('<span class="sr-only">Actions</span>', 'act')].join(''), 'Background commands started by clients will be listed here.')}
      </section>

      <section id="sec-workspaces" aria-labelledby="h-workspaces">
        <div class="sec-head"><h2 id="h-workspaces">Workspaces</h2><span class="sec-note">Latest plan and notes per workspace, shared by every account so a new chat can resume.</span></div>
        <p class="panel empty" id="workspaces-empty"><strong>No handoffs yet.</strong>When a client saves a plan or note for a workspace, it appears here.</p>
        <div class="ws-grid" id="workspaces"></div>
      </section>

      <section id="sec-rules" aria-labelledby="h-rules" hidden>
        <div class="sec-head"><h2 id="h-rules">Rules &amp; Skills</h2><span class="sec-note">mcph rules live in your mcph data dir and do not modify ~/.gemini/GEMINI.md.</span></div>
        <div class="panel ctl-grid">
          <textarea id="rules-editor" class="rules-box" aria-label="mcph custom rules"></textarea>
          <div class="ctl-row">
            <button type="button" class="btn btn-primary" id="rules-save">Save rules</button>
            <button type="button" class="btn" id="rules-export-md">Export MD</button>
            <button type="button" class="btn" id="rules-export-json">Export JSON</button>
            <button type="button" class="btn" id="rules-import-btn">Import</button>
            <input type="file" id="rules-import-file" accept=".md,.txt,.json" hidden>
          </div>
          <details><summary>Effective global rules (read-only)</summary><pre id="rules-global" class="rules-pre"></pre></details>
          <details><summary>Effective workspace rules (read-only)</summary><pre id="rules-ws" class="rules-pre"></pre></details>
        </div>
        <h3 class="sub">Discovered skills</h3>
        ${tableBlock('skills-list', 'Discovered skills', [th('Name'), th('Description'), th('Source')].join(''), 'Skills from workspace and plugin directories will appear here.')}
      </section>
    </main>
  </div>

  <dialog id="confirm" aria-labelledby="cf-title" aria-describedby="cf-body" closedby="any">
    <form method="dialog">
      <h2 id="cf-title"></h2>
      <p id="cf-body"></p>
      <div class="dialog-actions">
        <button type="submit" value="cancel" class="btn" autofocus>Cancel</button>
        <button type="submit" value="ok" class="btn btn-danger" id="cf-ok"></button>
      </div>
    </form>
  </dialog>
  <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
  <div id="announce" class="sr-only" role="status" aria-live="assertive"></div>
  <noscript><p class="banner">This console needs JavaScript to show live data and take actions.</p></noscript>

  <script type="application/json" id="boot">${jsonForScript(options.state)}</script>
  <script nonce="${nonce}">${THEME_JS}${DASH_JS}</script>
</body>
</html>`
}
