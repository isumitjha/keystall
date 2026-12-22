// The only stylesheet, served by this server: no third-party scripts, styles or fonts.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f7f6f2; --fg: #1c1b18; --muted: #67625a; --line: #e2ddd2; --card: #fffefb;
  --accent: #2f5bd3; --accent-fg: #fff; --soft: #ece8de; --ok: #2c7a3f; --warn: #9a5b00; --bad: #a33a32;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141412; --fg: #ebe8e1; --muted: #a29d92; --line: #2d2b27; --card: #1c1b18;
    --accent: #8fb0ff; --accent-fg: #0f1730; --soft: #26241f; --ok: #7cc98c; --warn: #e3a64a; --bad: #ef8d84;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.55; font-size: 15px; }
a { color: var(--accent); }
.testmode { background: var(--warn); color: #fff; text-align: center; font-size: .82rem; padding: .25rem 1rem; }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar { max-width: 64rem; margin: 0 auto; padding: .65rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1.2rem; }
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; font-size: 1.05rem; }
header.top nav { display: flex; gap: 1rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
main { max-width: 64rem; margin: 0 auto; padding: 1.4rem 1rem 3rem; }
footer { max-width: 64rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.6rem; margin: .2rem 0 .5rem; overflow-wrap: anywhere; }
h2 { font-size: 1.1rem; margin: 1.8rem 0 .6rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem 1.1rem; }
.stack > * + * { margin-top: .9rem; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); }
.grid .card { display: flex; flex-direction: column; gap: .4rem; text-decoration: none; color: var(--fg); }
.grid .card:hover { border-color: var(--accent); }
.grid .card .name { font-weight: 650; font-size: 1.05rem; overflow-wrap: anywhere; }
.price { font-weight: 650; }
.product { display: grid; gap: 1.5rem; grid-template-columns: minmax(0, 3fr) minmax(16rem, 2fr); align-items: start; }
@media (max-width: 720px) { .product { grid-template-columns: 1fr; } }
.description { white-space: pre-wrap; overflow-wrap: anywhere; }
form { margin: 0; }
label { display: block; font-size: .88rem; font-weight: 600; margin: .7rem 0 .25rem; }
label.choice { display: flex; gap: .6rem; align-items: center; font-weight: 500; border: 1px solid var(--line); border-radius: 10px; padding: .55rem .7rem; margin: .4rem 0; cursor: pointer; }
label.choice:has(input:checked) { border-color: var(--accent); }
label.choice .price { margin-left: auto; }
input[type=text], input[type=email], input[type=password], input[type=number], input[type=search], select, textarea {
  width: 100%; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: .5rem .6rem;
}
textarea { min-height: 6rem; }
button, .button {
  display: inline-block; font: inherit; font-weight: 600; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg);
  border-radius: 9px; padding: .55rem 1.1rem; cursor: pointer; text-decoration: none; margin-top: .9rem;
}
button.secondary { background: transparent; color: var(--accent); }
button.small { padding: .2rem .6rem; font-size: .8rem; margin: 0; }
button.wide { width: 100%; }
.error { color: var(--bad); font-weight: 600; }
.notice { border-left: 3px solid var(--accent); padding: .4rem .8rem; background: var(--soft); border-radius: 6px; }
code, .key { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; overflow-wrap: anywhere; }
.key { display: inline-block; background: var(--soft); border-radius: 6px; padding: .15rem .45rem; user-select: all; }
pre { background: var(--soft); border-radius: 8px; padding: .7rem; overflow-x: auto; font-size: .82rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.table { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
table { border-collapse: collapse; width: 100%; font-size: .9rem; }
th, td { text-align: left; padding: .5rem .7rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: .78rem; text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
tr:last-child td { border-bottom: 0; }
.badge { display: inline-block; border-radius: 999px; padding: 0 .55rem; font-size: .74rem; font-weight: 650; border: 1px solid currentColor; white-space: nowrap; }
.s-paid, .s-active, .s-inactive, .s-published { color: var(--ok); }
.s-pending, .s-partially_refunded, .s-draft, .s-past_due { color: var(--warn); }
.s-refunded, .s-disputed, .s-test, .s-failed, .s-expired, .s-disabled, .s-archived, .s-canceled { color: var(--bad); }
.row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: end; }
.row > * { flex: 1 1 10rem; }
.inline { display: inline; }
.narrow { max-width: 30rem; }
ul.plain { list-style: none; padding: 0; margin: .3rem 0; }
ul.plain li { padding: .25rem 0; }
`;
