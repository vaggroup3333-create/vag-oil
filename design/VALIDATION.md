# Director design validation — 2026-12-12

Scope: isolated visual proposal on GitHub main
`69fcede429699533e304fc14c538f797b71721ef`, not installed on the VPS.

Passed:

- PostCSS parses the final stylesheet. Visual selectors are scoped to the
  explicit `data-vag-design="compact"` attribute; the test badge has its own
  unique class.
- TypeScript 5.9.3 transpiles the two touched TSX files without syntax diagnostics.
- Isolated component checks: ordinary URLs leave the design disabled;
  `?design=compact` enables it; cashier URLs are excluded; reverting removes
  the design flag while preserving unrelated query parameters; cleanup removes
  the attribute.
- The preview component contains no business API calls, localStorage or
  sessionStorage writes.
- Standalone preview tested in headless Chromium at 390, 768, 1024, 1440 and
  1920 CSS pixels. No horizontal page overflow or JavaScript page errors.
- Design comparison, demo navigation, opening/closing the demo action dialog,
  and mobile drawer navigation work. The mobile drawer starts closed.
- Desktop and mobile screenshots inspected locally.

Not claimed:

- Full application dependency installation, production build or live financial
  flows. They are outside this styling-only proposal.
- Testing on a physical iPhone or Android device.
- Compatibility with the exact VPS source copy. Its full identity remains
  unverified; no VPS deployment was attempted.

Preview data is fictional. No production data was read or modified.

## Blue color revision

The royal-blue palette was checked in Chromium at 390, 768, 1024, 1440
and 1920 CSS pixels. Primary controls resolve to rgb(47, 99, 220). Switching
between the blue proposal and classic appearance works. No page overflow
or JavaScript errors. Final stylesheet parses with PostCSS.

## Graphite-and-orange revision

Validated graphite sidebar rgb(37, 39, 43) and orange primary controls
rgb(182, 80, 22). CSS parses. Browser checks passed at 390, 768, 1024,
1440 and 1920 CSS pixels; classic comparison and mobile navigation work.
No page overflow or JavaScript errors. Screenshots inspected locally.

## Three additional palette alternatives

The standalone color-options preview includes burgundy, purple and dark
palettes. Chromium checks covered palette switching, classic reset, widths
390, 768, 1024 and 1920 CSS pixels, demo navigation and the demo dialog.
No horizontal page overflow or JavaScript errors were observed. The palette
stylesheet parses with PostCSS. Desktop screenshots were inspected locally.
These palettes are preview-only and are not imported by the application.
